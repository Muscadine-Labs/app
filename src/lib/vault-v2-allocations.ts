import { isMorphoRestNotFound, isMorphoRestRateLimited } from '@/lib/morpho-rest';
import {
  allRestCaps,
  getRestVault,
  getRestVaultAllocations,
  getRestVaultState,
  rawToNumber,
  toBigInt,
  type RestAllocations,
  type RestCap,
} from '@/lib/morpho-rest-data';
import { loadMarketDetails, loadPrices } from '@/lib/vault-v2-markets';
import {
  formatMorphoMarketName,
  getMorphoMarketUrl,
  type MorphoMarketRateType,
} from '@/lib/morpho-market-url';
import { formatMaturityDate, fundedMidnightAdapters, loadMidnightLoans, midnightLoanApy } from '@/lib/midnight-adapter';
import { resolveAssetDecimals } from '@/lib/asset-decimals';
import { logger } from '@/lib/logger';

export type VaultAllocationKind = 'market' | 'idle';

export interface VaultMarketAllocation {
  id: string;
  kind: VaultAllocationKind;
  marketId?: string;
  name: string;
  morphoUrl?: string;
  allocatedUsd: number;
  /** Null for idle — not applicable. */
  marketSizeUsd: number | null;
  liquidityUsd: number | null;
  /** Supply APY decimal (e.g. 0.051 = 5.1%). Null when unknown. */
  apy: number | null;
  /** Allocated amount in smallest token units (loan asset for markets, vault asset for idle). */
  allocatedAssetsRaw: string;
  tokenSymbol: string;
  tokenDecimals: number;
  loanSymbol?: string;
  collateralSymbol?: string;
  /** Morpho Blue variable vs fixed rate market. */
  rateType?: MorphoMarketRateType;
  /** LLTV raw from Morpho (1e18 scale). */
  lltv?: string | number | null;
}

export interface VaultAllocationData {
  allocations: VaultMarketAllocation[];
}

/** Market caps with nothing allocated and a cap of 0 are removed markets and stay out. */
function isListedMarketCap(cap: RestCap): boolean {
  return toBigInt(cap.absolute_cap) > BigInt(0) || toBigInt(cap.allocated_assets) > BigInt(0);
}

/** The adapter's live supply in the market (interest included), else the booked allocation. */
function capSuppliedRaw(cap: RestCap): bigint {
  const live = toBigInt(cap.expected_supply_assets);
  return live > BigInt(0) ? live : toBigInt(cap.allocated_assets);
}

/** Cash not lent to a market. Always present, including at zero: it earns nothing, and its liquidity is the cash itself. */
function buildIdleRow(args: {
  assetSymbol: string;
  assetDecimals: number;
  idleAssetsRaw: bigint;
  priceUsd: number;
}): VaultMarketAllocation {
  const idleAllocatedUsd = rawToNumber(args.idleAssetsRaw, args.assetDecimals) * args.priceUsd;
  return {
    id: 'idle',
    kind: 'idle',
    name: `${args.assetSymbol} (Idle)`,
    allocatedUsd: idleAllocatedUsd,
    allocatedAssetsRaw: args.idleAssetsRaw.toString(),
    tokenSymbol: args.assetSymbol,
    tokenDecimals: args.assetDecimals,
    marketSizeUsd: null,
    liquidityUsd: idleAllocatedUsd,
    apy: 0,
  };
}

/**
 * One row per fixed-rate loan. When an adapter's loans cannot be read or valued, one row with the adapter's
 * total, so the table still adds up to the vault.
 */
async function loadFixedRateRows(
  chainId: number,
  allocations: RestAllocations,
  asset: { assetSymbol: string; assetDecimals: number; priceUsd: number }
): Promise<VaultMarketAllocation[]> {
  const row = (fields: Pick<VaultMarketAllocation, 'id' | 'name' | 'apy'> & Partial<VaultMarketAllocation>, value: bigint) => ({
    kind: 'market' as const,
    allocatedUsd: rawToNumber(value, asset.assetDecimals) * asset.priceUsd,
    allocatedAssetsRaw: value.toString(),
    tokenSymbol: asset.assetSymbol,
    tokenDecimals: asset.assetDecimals,
    marketSizeUsd: null,
    liquidityUsd: null,
    rateType: 'fixed' as const,
    ...fields,
  });
  const now = Math.floor(Date.now() / 1000);
  const perAdapter = await Promise.all(
    fundedMidnightAdapters(allocations).map(async ({ address, value }): Promise<VaultMarketAllocation[]> => {
      const loans = await loadMidnightLoans(chainId, address).catch((error: unknown) => {
        logger.warn('Midnight loans unavailable; showing the adapter total', {
          adapter: address,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      });
      // One loan without a value would break the total: show the adapter's own figure instead.
      const valued = loans.flatMap((loan) => (loan.value === null ? [] : [{ ...loan, value: loan.value }]));
      if (loans.length === 0 || valued.length < loans.length) return [row({ id: `midnight-${address}`, name: 'Fixed-rate loans', apy: null }, value)];
      return valued.map((loan) => {
        const collateral = loan.collaterals.map((c) => c.symbol ?? '?').join(' + ') || '?';
        return row(
          {
            id: `${address}-${loan.marketId}`,
            marketId: loan.marketId,
            name: `${loan.collaterals.length > 1 ? `${collateral} / ${asset.assetSymbol}` : formatMorphoMarketName(collateral, asset.assetSymbol)}, due ${formatMaturityDate(loan.maturity)}`,
            morphoUrl: getMorphoMarketUrl(chainId, loan.marketId, collateral, asset.assetSymbol, 'fixed'),
            // APY like the variable rows and the headline, not the loan's simple rate.
            apy: midnightLoanApy(loan.apr, loan.maturity, now),
            // Nothing can be withdrawn before maturity; after it, how much was repaid is unknown.
            liquidityUsd: loan.maturity > now ? 0 : null,
            loanSymbol: asset.assetSymbol,
            collateralSymbol: collateral,
            lltv: loan.collaterals.length === 1 ? loan.collaterals[0]!.lltv : null,
          },
          loan.value
        );
      });
    })
  );
  return perAdapter.flat();
}

class VaultNotFoundError extends Error {
  constructor() {
    super('Vault not found');
    this.name = 'VaultNotFoundError';
  }
}

/** Allocation table rows from Morpho REST `/allocations` + each market's params and state. */
export async function loadVaultV2Allocations(
  vaultAddress: string,
  chainId: number
): Promise<VaultAllocationData> {
  const [vault, state, allocations] = await Promise.all([
    getRestVault(chainId, vaultAddress),
    getRestVaultState(chainId, vaultAddress),
    getRestVaultAllocations(chainId, vaultAddress),
  ]).catch((error: unknown) => {
    // Only a 404 on the vault's own reads means the vault is unknown; a missing market or token
    // further down is an allocation load error.
    throw isMorphoRestNotFound(error) ? new VaultNotFoundError() : error;
  });
  const assetSymbol = vault.asset.symbol ?? 'Asset';
  const assetDecimals = resolveAssetDecimals(assetSymbol, vault.asset.decimals);

  const supplied = new Map<string, bigint>();
  for (const cap of allRestCaps(allocations)) {
    if (cap.cap_type !== 'market_v1' || !cap.market_id || !isListedMarketCap(cap)) continue;
    const id = cap.market_id.toLowerCase();
    supplied.set(id, (supplied.get(id) ?? BigInt(0)) + capSuppliedRaw(cap));
  }

  const markets = await loadMarketDetails(chainId, [...supplied.keys()]);
  const prices = await loadPrices(chainId, [vault.asset.address, ...markets.map((m) => m.loanToken.address)]);
  const priceOf = (token: string) => prices.get(token.toLowerCase()) ?? 0;

  const marketRows: VaultMarketAllocation[] = markets.map((m) => {
    const raw = supplied.get(m.marketId) ?? BigInt(0);
    const loanSymbol = m.loanToken.symbol ?? assetSymbol;
    const collateralSymbol = m.collateralToken?.symbol ?? '?';
    const loanDecimals = resolveAssetDecimals(loanSymbol, m.loanToken.decimals);
    const price = priceOf(m.loanToken.address);
    const supply = toBigInt(m.state.total_supply_assets);
    const borrow = toBigInt(m.state.total_borrow_assets);
    const rateType: MorphoMarketRateType = 'variable';
    return {
      id: m.marketId,
      kind: 'market',
      marketId: m.marketId,
      name: formatMorphoMarketName(collateralSymbol, loanSymbol),
      morphoUrl: getMorphoMarketUrl(chainId, m.marketId, collateralSymbol, loanSymbol, rateType),
      allocatedUsd: rawToNumber(raw, loanDecimals) * price,
      allocatedAssetsRaw: raw.toString(),
      tokenSymbol: loanSymbol,
      tokenDecimals: loanDecimals,
      marketSizeUsd: rawToNumber(supply, loanDecimals) * price,
      liquidityUsd: rawToNumber(supply > borrow ? supply - borrow : BigInt(0), loanDecimals) * price,
      apy: m.supplyApy,
      loanSymbol,
      collateralSymbol,
      rateType,
      lltv: m.market.lltv_wad ?? null,
    };
  });

  const funded = marketRows.filter((row) => toBigInt(row.allocatedAssetsRaw) > BigInt(0));
  const unfunded = marketRows
    .filter((row) => toBigInt(row.allocatedAssetsRaw) === BigInt(0))
    .sort((a, b) => a.name.localeCompare(b.name));

  const loanRows = await loadFixedRateRows(chainId, allocations, {
    assetSymbol,
    assetDecimals,
    priceUsd: priceOf(vault.asset.address),
  });

  const idleRow = buildIdleRow({
    assetSymbol,
    assetDecimals,
    idleAssetsRaw: toBigInt(state.idle_assets),
    priceUsd: priceOf(vault.asset.address),
  });

  const positions = [...funded, ...loanRows].sort((a, b) => b.allocatedUsd - a.allocatedUsd);
  return { allocations: [idleRow, ...positions, ...unfunded] };
}

export async function fetchVaultV2AllocationData(
  vaultAddress: string,
  chainId: number
): Promise<VaultAllocationData & { error?: string; rateLimited?: boolean }> {
  try {
    return await loadVaultV2Allocations(vaultAddress, chainId);
  } catch (err) {
    if (err instanceof VaultNotFoundError) return { allocations: [], error: 'Vault not found' };
    if (isMorphoRestRateLimited(err)) {
      return { allocations: [], error: 'Morpho API rate limit exceeded', rateLimited: true };
    }
    logger.error(
      'Failed to fetch vault market allocations',
      err instanceof Error ? err : new Error(String(err)),
      { vaultAddress, chainId }
    );
    return { allocations: [], error: 'Failed to load market allocations' };
  }
}
