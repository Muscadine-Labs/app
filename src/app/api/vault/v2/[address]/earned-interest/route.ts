import { NextRequest, NextResponse } from 'next/server';
import type { Transaction } from '@/types/api';
import {
  morphoAmountToDecimal,
  morphoAmountToRaw,
  normalizeMorphoShares,
  rawAmountToDecimal,
  resolveAssetDecimals,
  resolveMorphoAssetSymbol,
} from '@/lib/asset-decimals';
import { isValidEthereumAddress, findVaultByAddress } from '@/lib/vault-utils';
import { isValidChainId } from '@/lib/api-utils';
import { isMorphoRestNotFound } from '@/lib/morpho-rest';
import { getRestVault, toBigInt, tryGetRestTokenPriceUsd } from '@/lib/morpho-rest-data';
import { fetchPosition, fetchPositionNetEarnings } from '@/lib/morpho-rest-wallet';
import { computeEarnedInterestFromActivity } from '@/lib/interest-utils';
import { fetchVaultV2ActivityData } from '@/lib/vault-v2-activity';
import { logger } from '@/lib/logger';
import { BASE_CHAIN_ID } from '@/lib/constants';

interface VaultV2PositionData {
  assets: number | string;
  assetsUsd: number;
  shares: number | string;
  pnl?: number | string;
  pnlUsd?: number;
  vault?: {
    asset?: { symbol?: string; decimals?: number };
  };
}

/** Upstream read failed: the client shows a dash and can retry, instead of showing 0 earned. */
function earnedInterestUnavailable(reason: string) {
  logger.warn('Earned interest unavailable', { reason });
  return NextResponse.json(
    { error: 'Earned interest temporarily unavailable', retryable: true },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );
}

function zeroEarnedInterestResponse(
  assetDecimals: number,
  source: string,
  currentAssets = 0,
  currentAssetsUsd = 0
) {
  return NextResponse.json({
    earnedInterest: 0,
    earnedInterestUsd: 0,
    earnedInterestRaw: '0',
    assetDecimals,
    source,
    hasDeposited: false,
    currentAssets,
    currentAssetsUsd,
  });
}

function positiveEarnedFromPnl(
  pnl: number | string,
  pnlUsd: number | undefined,
  assetDecimals: number
) {
  const earnedInterestRaw = morphoAmountToRaw(pnl);
  const earnedBigInt = (() => {
    try {
      return BigInt(earnedInterestRaw);
    } catch {
      return BigInt(0);
    }
  })();
  const clampedRaw = earnedBigInt > BigInt(0) ? earnedBigInt : BigInt(0);

  return {
    earnedInterest: Number(clampedRaw) / 10 ** assetDecimals,
    earnedInterestUsd: (pnlUsd ?? 0) > 0 ? pnlUsd ?? 0 : 0,
    earnedInterestRaw: clampedRaw.toString(),
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  const { searchParams } = new URL(request.url);
  const chainIdParam = searchParams.get('chainId') || String(BASE_CHAIN_ID);
  const userAddress = searchParams.get('userAddress');

  const { address: vaultAddress } = await params;

  if (!userAddress || !isValidEthereumAddress(userAddress)) {
    return NextResponse.json({ error: 'userAddress required' }, { status: 400 });
  }

  if (!isValidEthereumAddress(vaultAddress)) {
    return NextResponse.json({ error: 'Invalid vault address' }, { status: 400 });
  }

  if (!isValidChainId(chainIdParam)) {
    return NextResponse.json({ error: 'Invalid chain ID' }, { status: 400 });
  }

  const chainId = parseInt(chainIdParam, 10);

  try {
    // Position, lifetime profit (Morpho's average-cost `net_earnings_assets`) and the asset.
    let position: VaultV2PositionData | null;
    try {
      // Only a 404 on the position itself means "no position": a metadata or profit failure
      // must stay a retryable error, whichever request finishes first.
      const notFoundAs = <T,>(value: T) => (error: unknown) => {
        if (isMorphoRestNotFound(error)) return value;
        throw error;
      };
      const [restPosition, pnl, vault] = await Promise.all([
        fetchPosition(chainId, vaultAddress, userAddress).catch(notFoundAs(null)),
        fetchPositionNetEarnings(chainId, vaultAddress, userAddress).catch(notFoundAs(undefined)),
        // The vault's own metadata is required: a 404 there is a failed read, not "no position".
        getRestVault(chainId, vaultAddress),
      ]);
      if (!restPosition) {
        position = null;
      } else {
        const price = await tryGetRestTokenPriceUsd(chainId, vault.asset.address);
        const decimals = vault.asset.decimals;
        const usd = (raw: string | undefined) =>
          raw === undefined || price === null ? undefined : rawAmountToDecimal(toBigInt(raw), decimals) * price;
        position = {
          assets: restPosition.assets,
          assetsUsd: usd(restPosition.assets) ?? 0,
          shares: restPosition.shares,
          pnl,
          pnlUsd: usd(pnl),
          vault: { asset: { symbol: vault.asset.symbol ?? undefined, decimals } },
        };
      }
    } catch (error) {
      // A failed or rate-limited read is unknown, never "earned 0".
      return earnedInterestUnavailable(error instanceof Error ? error.message : String(error));
    }

    const registryVault = findVaultByAddress(vaultAddress);
    const assetSymbol = resolveMorphoAssetSymbol({
      registrySymbol: registryVault?.symbol,
      assetSymbol: position?.vault?.asset?.symbol,
      assetDecimals: position?.vault?.asset?.decimals,
    });
    const assetDecimals = resolveAssetDecimals(
      assetSymbol,
      position?.vault?.asset?.decimals
    );

    const sharesRaw = position ? normalizeMorphoShares(position.shares) : '0';
    const hasShares = (() => {
      try {
        return BigInt(sharesRaw) > BigInt(0);
      } catch {
        return false;
      }
    })();

    const resolveCurrentAssetsRaw = (): bigint => {
      const fromQuery = searchParams.get('currentAssetsRaw');
      if (fromQuery && /^\d+$/.test(fromQuery)) {
        try {
          return BigInt(fromQuery);
        } catch {
          // fall through
        }
      }
      if (position) {
        try {
          return BigInt(morphoAmountToRaw(position.assets));
        } catch {
          return BigInt(0);
        }
      }
      return BigInt(0);
    };

    const currentAssetsRaw = resolveCurrentAssetsRaw();
    const hasPosition = hasShares || currentAssetsRaw > BigInt(0);

    const buildActivityEarnedResponse = (
      assetsRaw: bigint,
      activityData: {
        deposits?: Transaction[];
        withdrawals?: Transaction[];
        assetDecimals?: number;
        assetPriceUsd?: number;
      },
      resolvedDecimals: number
    ) => {
      const deposits = activityData.deposits ?? [];
      const withdrawals = activityData.withdrawals ?? [];
      const earnedRaw = computeEarnedInterestFromActivity({
        currentAssetsRaw: assetsRaw,
        deposits,
        withdrawals,
      });
      const earnedDecimal = rawAmountToDecimal(earnedRaw, resolvedDecimals);
      const currentAssetsDecimal = rawAmountToDecimal(assetsRaw, resolvedDecimals);
      const positionAssetsDecimal = position
        ? morphoAmountToDecimal(position.assets, resolvedDecimals)
        : 0;
      const assetPriceUsd =
        activityData.assetPriceUsd ??
        (position && positionAssetsDecimal > 0
          ? position.assetsUsd / positionAssetsDecimal
          : 0);

      return NextResponse.json({
        earnedInterest: earnedDecimal,
        earnedInterestUsd: earnedDecimal * assetPriceUsd,
        earnedInterestRaw: earnedRaw.toString(),
        assetDecimals: resolvedDecimals,
        source: 'activity',
        hasDeposited: true,
        currentAssets: currentAssetsDecimal,
        currentAssetsUsd:
          position?.assetsUsd ??
          (assetPriceUsd > 0 ? currentAssetsDecimal * assetPriceUsd : 0),
      });
    };

    // Morpho keeps lifetime pnl after a full withdraw, so a closed position still counts.
    if (position?.pnl !== undefined && position.pnl !== null) {
      const earned = positiveEarnedFromPnl(position.pnl, position.pnlUsd, assetDecimals);
      if (hasPosition || earned.earnedInterestRaw !== '0') {
        return NextResponse.json({
          ...earned,
          assetDecimals,
          source: 'morpho-pnl',
          hasDeposited: true,
          currentAssets: morphoAmountToDecimal(position.assets, assetDecimals),
          currentAssetsUsd: position.assetsUsd,
        });
      }
    }

    // Activity fallback when Morpho has no pnl.
    let activityData: Awaited<ReturnType<typeof fetchVaultV2ActivityData>> | null = null;
    try {
      activityData = await fetchVaultV2ActivityData(vaultAddress, chainId, userAddress);
      if (activityData.error) {
        throw new Error('Failed to fetch vault activity for earned interest');
      }
    } catch (activityError) {
      // An errored read must not look like "no activity".
      activityData = null;
      logger.warn('Failed to fetch vault activity for earned interest', {
        vaultAddress,
        chainId,
        userAddress,
        error:
          activityError instanceof Error ? activityError.message : String(activityError),
      });
    }

    const resolvedDecimals = activityData?.assetDecimals ?? assetDecimals;
    const deposits = activityData?.deposits ?? [];
    const withdrawals = activityData?.withdrawals ?? [];
    const hasActivityFlow =
      !!activityData && (deposits.length > 0 || withdrawals.length > 0);

    // No pnl and no activity read: the amount is unknown, not 0, with or without a current
    // position (a closed position can still have earned).
    if (!activityData) {
      return earnedInterestUnavailable('Vault activity unavailable');
    }

    if (!hasPosition && !hasActivityFlow) {
      return zeroEarnedInterestResponse(assetDecimals, 'none');
    }

    if (activityData && hasActivityFlow) {
      // A transfer whose value could not be resolved (both share-price reads failed) has no
      // cost basis: counting it as 0 would report the transferred balance as earnings.
      const unvalued = [...deposits, ...withdrawals].some(
        (tx) => tx.assets === undefined || tx.assets === null || tx.assets === ''
      );
      if (unvalued) {
        return earnedInterestUnavailable('A vault transfer could not be valued');
      }
      return buildActivityEarnedResponse(
        currentAssetsRaw,
        activityData,
        resolvedDecimals
      );
    }

    if (hasPosition) {
      const currentAssetsDecimal = rawAmountToDecimal(currentAssetsRaw, resolvedDecimals);
      return NextResponse.json({
        earnedInterest: 0,
        earnedInterestUsd: 0,
        earnedInterestRaw: '0',
        assetDecimals: resolvedDecimals,
        source: 'none',
        hasDeposited: true,
        currentAssets: currentAssetsDecimal,
        currentAssetsUsd: position?.assetsUsd ?? 0,
      });
    }

    return zeroEarnedInterestResponse(resolvedDecimals, 'none');
  } catch (err) {
    logger.error('Failed to compute earned interest', err);
    return NextResponse.json({ error: 'Failed to compute earned interest' }, { status: 500 });
  }
}
