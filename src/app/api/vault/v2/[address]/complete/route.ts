import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { isValidEthereumAddress } from '@/lib/vault-utils';
import { isValidChainId, MORPHO_RATE_LIMIT_BODY } from '@/lib/api-utils';
import { BASE_CHAIN_ID, MORPHO_REST_REVALIDATE_SECONDS } from '@/lib/constants';
import { isMorphoRestNotFound, isMorphoRestRateLimited } from '@/lib/morpho-rest';
import {
  adapterTypeName,
  allRestCaps,
  getRestVault,
  getRestVaultAllocations,
  getRestVaultApy,
  getRestVaultRoleAddresses,
  getRestVaultState,
  managementFeePerYear,
  rawToNumber,
  toBigInt,
  tryGetRestTokenPriceUsd,
  wadToFraction,
  type RestAllocations,
  type RestVault,
} from '@/lib/morpho-rest-data';
import { fundedMidnightAdapters, loadMidnightLoans, midnightAdapterApy } from '@/lib/midnight-adapter';
import { loadMarketDetails, type MarketDetails } from '@/lib/vault-v2-markets';

type FundedMarkets = {
  /** The vault's live supply per funded Blue market (all adapters). */
  supplied: Map<string, bigint>;
  /** The liquidity adapter's own supply per market (already counted as instant liquidity). */
  suppliedByLiquidityAdapter: Map<string, bigint>;
  markets: MarketDetails[];
  /** Funds sit in an adapter this route cannot rate (not a Blue market adapter). */
  hasUnratedAdapter: boolean;
};

/** The vault's live supply per funded Blue market, with each market's state. `null` on failure. */
async function loadFundedMarkets(
  chainId: number,
  vaultAddress: string,
  allocations: RestAllocations,
  liquidityAdapter: string | null | undefined
): Promise<FundedMarkets | null> {
  const supplied = new Map<string, bigint>();
  const suppliedByLiquidityAdapter = new Map<string, bigint>();
  const routeAdapter = liquidityAdapter?.toLowerCase();
  let hasUnratedAdapter = false;
  for (const cap of allRestCaps(allocations)) {
    const kind = cap.adapter_kind ?? '';
    if (cap.adapter_kind && !kind.startsWith('morpho_market_v1')) {
      // Fixed-rate loans are rated from their own list (`loadFixedRateHoldings`).
      if (kind.startsWith('midnight')) continue;
      // A child vault or other adapter holding money: its yield is not in the market reads.
      const held = toBigInt(cap.real_assets) > BigInt(0) ? toBigInt(cap.real_assets) : toBigInt(cap.allocated_assets);
      if (held > BigInt(0)) hasUnratedAdapter = true;
      continue;
    }
    if (cap.cap_type !== 'market_v1' || !cap.market_id) continue;
    // Live supply when positive; Morpho documents `expected_supply_assets` 0 as "accrual state
    // predates the position", where the booked `allocated_assets` is the better figure.
    const live = toBigInt(cap.expected_supply_assets);
    const amount = live > BigInt(0) ? live : toBigInt(cap.allocated_assets);
    if (amount <= BigInt(0)) continue;
    const id = cap.market_id.toLowerCase();
    supplied.set(id, (supplied.get(id) ?? BigInt(0)) + amount);
    if (routeAdapter && cap.adapter_address?.toLowerCase() === routeAdapter) {
      suppliedByLiquidityAdapter.set(id, (suppliedByLiquidityAdapter.get(id) ?? BigInt(0)) + amount);
    }
  }
  try {
    return {
      supplied,
      suppliedByLiquidityAdapter,
      hasUnratedAdapter,
      markets: await loadMarketDetails(chainId, [...supplied.keys()]),
    };
  } catch (error) {
    logger.warn('Vault market states unavailable', {
      vaultAddress,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

const ZERO = BigInt(0);
const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * What force deallocation could pull out beyond instant liquidity, per funded market: the
 * lesser of the vault's supply and the market's cash. On the liquidity route market, instant
 * liquidity already counts the liquidity adapter's position (up to the market's cash), so only
 * other adapters' supply there counts, against the cash left after it. GraphQL had this as
 * `forceDeallocatableLiquidity`; REST has the same figure per adapter in `/withdrawal-options`
 * (`force_deallocatable_assets`). Computed here because the funded markets are already read for
 * the APY.
 */
function forceDeallocatableLiquidity(vault: RestVault, funded: FundedMarkets): bigint {
  const routeMarket = vault.liquidity_data?.toLowerCase();
  return funded.markets.reduce((sum, m) => {
    const rawCash = toBigInt(m.state.total_supply_assets) - toBigInt(m.state.total_borrow_assets);
    const cash = rawCash > ZERO ? rawCash : ZERO;
    const mine = funded.supplied.get(m.marketId) ?? ZERO;
    if (m.marketId !== routeMarket) return sum + minBig(cash, mine);
    const routeSupply = funded.suppliedByLiquidityAdapter.get(m.marketId) ?? ZERO;
    const cashLeft = cash - minBig(routeSupply, cash);
    const others = mine > routeSupply ? mine - routeSupply : ZERO;
    return sum + minBig(cashLeft, others);
  }, ZERO);
}

/** Money in one Midnight (fixed-rate) adapter and what it earns now (`apy` null = unknown). */
type FixedRateHolding = { value: bigint; apy: number | null };

async function loadFixedRateHoldings(chainId: number, allocations: RestAllocations): Promise<FixedRateHolding[]> {
  return Promise.all(
    fundedMidnightAdapters(allocations).map(async ({ address, value }) => {
      const now = Math.floor(Date.now() / 1000);
      try {
        return { value, apy: midnightAdapterApy(await loadMidnightLoans(chainId, address, now), now) };
      } catch (error) {
        logger.warn('Fixed-rate loans unavailable; the vault APY falls back to the Morpho average', {
          adapter: address,
          error: error instanceof Error ? error.message : String(error),
        });
        return { value, apy: null };
      }
    })
  );
}

/**
 * Instant gross APY, the way Morpho's `netApy` was built: each funded market's current supply
 * APY and each Midnight adapter's fixed rate, weighted by the vault's money there, over total
 * assets (idle earns nothing). `null` when a market's instant APY, a funded adapter's yield or
 * the totals are unknown, so the route uses Morpho's vault average instead of mixing in a
 * lookback figure or a 0%.
 */
function instantGrossApy(
  funded: FundedMarkets,
  fixedRate: readonly FixedRateHolding[],
  totalAssets: bigint
): number | null {
  if (funded.hasUnratedAdapter || totalAssets <= ZERO) return null;
  let weighted = 0;
  for (const { value, apy } of fixedRate) {
    if (apy === null) return null;
    weighted += Number(value) * apy;
  }
  for (const m of funded.markets) {
    if (m.supplyApy === null || m.supplyApySource !== 'instant') return null;
    weighted += Number(funded.supplied.get(m.marketId) ?? ZERO) * m.supplyApy;
  }
  const apy = weighted / Number(totalAssets);
  return Number.isFinite(apy) ? apy : null;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { searchParams } = new URL(request.url);
  const chainIdParam = searchParams.get('chainId') || String(BASE_CHAIN_ID);
  
  let address: string | undefined;
  try {
    const resolvedParams = await params;
    address = resolvedParams.address;

    // Validate inputs
    if (!isValidEthereumAddress(address)) {
      return NextResponse.json(
        { error: 'Invalid vault address format' },
        { status: 400 }
      );
    }

    if (!isValidChainId(chainIdParam)) {
      return NextResponse.json(
        { error: 'Invalid chain ID' },
        { status: 400 }
      );
    }

    const chainId = parseInt(chainIdParam, 10);

    let vault: RestVault;
    let state: Awaited<ReturnType<typeof getRestVaultState>>;
    let allocations: Awaited<ReturnType<typeof getRestVaultAllocations>>;
    let sentinels: string[];
    let allocators: string[];
    try {
      [vault, state, allocations, sentinels, allocators] = await Promise.all([
        getRestVault(chainId, address),
        getRestVaultState(chainId, address),
        getRestVaultAllocations(chainId, address),
        getRestVaultRoleAddresses(chainId, address, 'sentinels'),
        getRestVaultRoleAddresses(chainId, address, 'allocators'),
      ]);
    } catch (error) {
      if (isMorphoRestRateLimited(error)) {
        return NextResponse.json(MORPHO_RATE_LIMIT_BODY, { status: 503 });
      }
      if (isMorphoRestNotFound(error)) {
        return NextResponse.json({ error: 'Vault not found' }, { status: 404 });
      }
      throw error;
    }

    const assetDecimals = vault.asset.decimals;
    let price: number;
    try {
      price = (await tryGetRestTokenPriceUsd(chainId, vault.asset.address)) ?? 0;
    } catch (error) {
      if (isMorphoRestRateLimited(error)) {
        return NextResponse.json(MORPHO_RATE_LIMIT_BODY, { status: 503 });
      }
      throw error;
    }
    const usd = (raw: bigint) => rawToNumber(raw, assetDecimals) * price;

    const totalAssetsRaw = toBigInt(state.total_assets);
    const totalSupplyRaw = toBigInt(state.total_supply);
    const instantLiquidityRaw = toBigInt(state.withdrawable_assets);
    const idleLiquidityRaw = toBigInt(state.idle_assets);
    const [funded, fixedRate] = await Promise.all([
      loadFundedMarkets(chainId, address, allocations, vault.liquidity_adapter),
      loadFixedRateHoldings(chainId, allocations),
    ]);
    // Unknown market states are not 0 liquidity: fail, so the client keeps its last data.
    if (!funded) {
      return NextResponse.json(
        { error: 'Morpho API temporarily unavailable', retryable: true },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const deallocatableLiquidityRaw = forceDeallocatableLiquidity(vault, funded);

    const totalAssetsUsd = usd(totalAssetsRaw);
    const totalSupplyDecimal = Number(totalSupplyRaw) / 1e18;
    const sharePrice = state.share_price_ray ? Number(toBigInt(state.share_price_ray) / BigInt(1e9)) / 1e18 : 0;
    const sharePriceUsd = totalSupplyDecimal > 0 ? sharePrice * price : 0;

    const performanceFee = wadToFraction(vault.performance_fee_wad) ?? 0;
    const managementFee = managementFeePerYear(vault.management_fee_wad);
    // REST has no instant vault APY: compute it from the markets (fees after), else Morpho's
    // 6h average (already net).
    const gross = instantGrossApy(funded, fixedRate, totalAssetsRaw);
    // A failed average read fails the route (503 below; the client keeps its last data) instead
    // of reporting a made-up 0% APY. Only an average Morpho genuinely does not have (a vault
    // with no history yet) shows as 0.
    let averageNet: number | null = null;
    if (gross === null) {
      try {
        averageNet = await getRestVaultApy(chainId, address, 'six_hours');
      } catch (error) {
        logger.warn('Vault APY unavailable: no instant rate and the Morpho average failed', {
          address,
          error: error instanceof Error ? error.message : String(error),
        });
        return NextResponse.json(
          { error: 'Morpho API temporarily unavailable', retryable: true },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }
    const headlineApy = gross !== null ? gross * (1 - performanceFee) - managementFee : averageNet ?? 0;
    const grossApy =
      gross ?? (performanceFee < 1 ? (headlineApy + managementFee) / (1 - performanceFee) : headlineApy);

    const liquidityAdapterRaw =
      instantLiquidityRaw > idleLiquidityRaw ? instantLiquidityRaw - idleLiquidityRaw : BigInt(0);
    const liquidityAdapterKind = (allocations.allocations ?? []).find(
      (a) => a?.adapter_address?.toLowerCase() === vault.liquidity_adapter?.toLowerCase()
    )?.adapter_kind;

    const timelocks = (vault.governance?.timelocks ?? [])
      .filter((entry) => !!entry?.function_name)
      .map((entry) => ({
        functionName: entry.function_name,
        duration: Number(entry.timelock_seconds ?? 0),
        abdicated: entry.is_abdicated === true,
      }));

    const vaultByAddress = {
      address: vault.address,
      name: vault.name,
      symbol: vault.symbol,
      asset: {
        address: vault.asset.address,
        symbol: vault.asset.symbol,
        decimals: assetDecimals,
        name: vault.asset.name,
        price: { usd: price || null },
      },
      totalAssets: totalAssetsRaw.toString(),
      totalAssetsUsd,
      totalSupply: totalSupplyRaw.toString(),
      liquidity: instantLiquidityRaw.toString(),
      liquidityUsd: usd(instantLiquidityRaw),
      idleAssets: idleLiquidityRaw.toString(),
      idleAssetsUsd: usd(idleLiquidityRaw),
      liquidityBreakdown: {
        instantLiquidityAssets: instantLiquidityRaw.toString(),
        instantLiquidityUsd: usd(instantLiquidityRaw),
        idleLiquidityAssets: idleLiquidityRaw.toString(),
        idleLiquidityUsd: usd(idleLiquidityRaw),
        liquidityAdapterAssets: liquidityAdapterRaw.toString(),
        liquidityAdapterUsd: usd(liquidityAdapterRaw),
        deallocatableLiquidityAssets: deallocatableLiquidityRaw.toString(),
        deallocatableLiquidityUsd: usd(deallocatableLiquidityRaw),
        totalUnderlyingLiquidityAssets: (instantLiquidityRaw + deallocatableLiquidityRaw).toString(),
        totalUnderlyingLiquidityUsd: usd(instantLiquidityRaw + deallocatableLiquidityRaw),
      },
      performanceFee,
      managementFee,
      allocators: allocators.map((a) => ({ address: a })),
      sentinels,
      timelocks,
      maxRate: vault.max_rate_per_second_wad ?? null,
      liquidityAdapterAddress: vault.liquidity_adapter ?? null,
      liquidityAdapterType: adapterTypeName(liquidityAdapterKind),
      state: {
        totalAssets: totalAssetsRaw.toString(),
        totalAssetsUsd,
        totalSupply: totalSupplyRaw.toString(),
        sharePrice,
        sharePriceUsd,
        apy: headlineApy,
        grossApy,
        netApy: headlineApy,
        owner: vault.owner ?? '',
        curator: vault.curator ?? '',
        guardian: '',
        timelock: 0,
        fee: performanceFee,
        allocation: [],
      },
    };
    const data = { data: { vaultByAddress } };

    return NextResponse.json({
      ...data,
      cached: false,
      timestamp: Date.now(),
    }, {
      headers: {
        'Cache-Control': `public, s-maxage=${MORPHO_REST_REVALIDATE_SECONDS}, stale-while-revalidate=${MORPHO_REST_REVALIDATE_SECONDS * 2}`,
      }
    });

  } catch (error) {
    logger.error(
      'Failed to fetch complete vault data',
      error instanceof Error ? error : new Error(String(error)),
      { address: address ?? 'unknown', chainId: chainIdParam }
    );

    return NextResponse.json(
      { 
        error: 'Failed to fetch complete vault data',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    );
  }
}


