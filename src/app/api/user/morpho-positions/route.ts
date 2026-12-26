import { NextRequest, NextResponse } from 'next/server';
import { BASE_CHAIN_ID } from '@/lib/constants';
import { MORPHO_RATE_LIMIT_BODY } from '@/lib/api-utils';
import {
  getAssetDecimalsForSymbol,
  morphoAmountToRaw,
  normalizeMorphoShares,
  rawAmountToDecimal,
  signedRawAmountToDecimal,
} from '@/lib/asset-decimals';
import { isValidEthereumAddress, findVaultByAddress, preferredVaultName } from '@/lib/vault-utils';
import { logger } from '@/lib/logger';
import { isMorphoRestRateLimited, MorphoRestError, morphoRestList } from '@/lib/morpho-rest';
import { getRestVault, getRestVaultState, tryGetRestTokenPriceUsd, toBigInt } from '@/lib/morpho-rest-data';
import { fetchPositionNetEarnings } from '@/lib/morpho-rest-wallet';

/** User positions must be fresh — never cached. */
export const dynamic = 'force-dynamic';

type RestUserPosition = {
  chain_id: number;
  vault_address: string;
  shares: string;
  assets: string;
};

function mapPosition(
  vaultAddress: string,
  vaultName: string,
  assetSymbol: string,
  assetDecimals: number,
  shares: number | string,
  assets: number | string,
  assetsUsd: number,
  pnl: number | string | undefined,
  pnlUsd: number | undefined
) {
  const registryVault = findVaultByAddress(vaultAddress);
  // 0 is a real decimals value; fall back only when Morpho gave none.
  const decimals = Number.isInteger(assetDecimals) && assetDecimals >= 0 ? assetDecimals : getAssetDecimalsForSymbol(assetSymbol);

  return {
    vault: {
      address: vaultAddress,
      // Morpho has no name for some external vaults; never send an undefined name.
      name: preferredVaultName(vaultName, registryVault?.name, vaultAddress),
      symbol: assetSymbol,
      vaultSymbol: registryVault?.vaultSymbol,
      strategy: registryVault?.strategy,
      isCurated: !!registryVault,
    },
    version: 'v2' as const,
    assetDecimals: decimals,
    shares: normalizeMorphoShares(shares),
    assets: morphoAmountToRaw(assets),
    assetsUsd,
    // Signed: a loss must show as a loss, not 0.
    pnl: pnl !== undefined && pnl !== null ? signedRawAmountToDecimal(BigInt(morphoAmountToRaw(pnl)), decimals) : undefined,
    pnlUsd,
    pnlRaw: pnl !== undefined && pnl !== null ? morphoAmountToRaw(pnl) : undefined,
  };
}

/**
 * Shares × the vault's current `total_assets / total_supply` (cached 60s with vault state).
 * `null` when the cached state is from before the vault's first deposit (no supply yet): the
 * caller then uses the list row's own amount instead of showing 0.
 */
async function liveAssetsForShares(chainId: number, vault: string, shares: string): Promise<bigint | null> {
  const state = await getRestVaultState(chainId, vault);
  const totalSupply = toBigInt(state.total_supply);
  if (totalSupply <= BigInt(0)) return null;
  return (toBigInt(shares) * toBigInt(state.total_assets)) / totalSupply;
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const userAddress = searchParams.get('address');
  const chainIdParam = searchParams.get('chainId') || String(BASE_CHAIN_ID);

  if (!userAddress || !isValidEthereumAddress(userAddress)) {
    return NextResponse.json({ error: 'Invalid user address' }, { status: 400 });
  }

  const chainId = Number(chainIdParam);
  if (!Number.isInteger(chainId) || chainId !== BASE_CHAIN_ID) {
    return NextResponse.json({ error: 'Unsupported chainId' }, { status: 400 });
  }
  const includeEmpty = searchParams.get('includeEmpty') === 'true';

  try {
    // REST rows carry shares and assets only; name, asset, USD and profit come from other reads.
    const rows = await morphoRestList<RestUserPosition>(
      `/v0/vaults-v2/users/${encodeURIComponent(userAddress)}/positions`,
      { chain_ids: chainId, active_only: includeEmpty ? false : true },
      { revalidate: 0, timeoutMs: 20_000 }
    );
    const kept = rows.filter((row) => includeEmpty || toBigInt(row.shares) > BigInt(0));

    const positions = await Promise.all(
      kept.map(async (row) => {
        const registryVault = findVaultByAddress(row.vault_address);
        // Asset and decimals come from Morpho, never a guess: a failed read fails the route
        // (503, the client keeps its last snapshot) instead of valuing a position wrongly.
        const vault = await getRestVault(chainId, row.vault_address);
        const assetSymbol = vault.asset.symbol?.trim() || registryVault?.symbol || '';
        const decimals = vault.asset.decimals;
        const open = toBigInt(row.shares) > BigInt(0);
        const [price, pnl, liveAssets] = await Promise.all([
          tryGetRestTokenPriceUsd(chainId, vault.asset.address),
          // Profit only matters for an open position (an emptied row shows nothing).
          open ? fetchPositionNetEarnings(chainId, row.vault_address, userAddress).catch(() => undefined) : undefined,
          // The list row's `assets` moves only on the wallet's own deposits and transfers, so an
          // external vault's interest since then would be missing. Value its shares at the
          // vault's current totals. Registry vaults are replaced by the on-chain read anyway.
          open && !registryVault ? liveAssetsForShares(chainId, row.vault_address, row.shares) : undefined,
        ]);
        const assetsRaw = liveAssets ?? toBigInt(row.assets);
        // No Morpho price for this token: USD is unknown (0), never assumed.
        const priceUsd = price ?? 0;
        const assetsUsd = rawAmountToDecimal(assetsRaw, decimals) * priceUsd;
        const pnlUsd = pnl !== undefined ? signedRawAmountToDecimal(toBigInt(pnl), decimals) * priceUsd : undefined;
        return mapPosition(
          row.vault_address,
          vault.name ?? '',
          assetSymbol,
          decimals,
          row.shares,
          assetsRaw.toString(),
          assetsUsd,
          pnl,
          pnlUsd
        );
      })
    );

    return NextResponse.json({ positions }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    if (isMorphoRestRateLimited(err)) {
      return NextResponse.json({ ...MORPHO_RATE_LIMIT_BODY, positions: [] }, { status: 503 });
    }
    if (err instanceof MorphoRestError && (err.status === 0 || err.status >= 500)) {
      logger.warn('Morpho positions upstream temporarily unavailable', { userAddress, status: err.status });
      return NextResponse.json(
        { error: 'Morpho API temporarily unavailable', positions: [], retryable: true },
        { status: 503 }
      );
    }
    logger.error('Failed to fetch Morpho user positions', err);
    return NextResponse.json(
      { error: 'Failed to fetch positions', positions: [], retryable: false },
      { status: 502 }
    );
  }
}
