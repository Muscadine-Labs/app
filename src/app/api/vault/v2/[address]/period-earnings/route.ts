import { NextRequest, NextResponse } from 'next/server';
import { isValidChainId } from '@/lib/api-utils';
import { BASE_CHAIN_ID } from '@/lib/constants';
import {
  EARNINGS_PERIOD_SECONDS,
  earningsStartDate,
  periodEarningsRaw,
  type PeriodEarnings,
} from '@/lib/interest-utils';
import { logger } from '@/lib/logger';
import { isMorphoRestNotFound } from '@/lib/morpho-rest';
import { fetchPositionNetEarnings } from '@/lib/morpho-rest-wallet';
import { isValidEthereumAddress } from '@/lib/vault-utils';

export const dynamic = 'force-dynamic';

/**
 * One wallet's earnings in one vault over the past week, month, year and all time, in raw asset
 * units: Morpho's lifetime `net_earnings_assets` now minus the same figure at the period start
 * (`as_of_date`). A period Morpho has no history for is `null`; any other failed read is a 503,
 * so an outage never reads as 0 earned.
 */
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
  const nowTs = Math.floor(Date.now() / 1000);
  const read = (periodSeconds?: number) =>
    fetchPositionNetEarnings(
      chainId,
      vaultAddress,
      userAddress,
      periodSeconds === undefined ? undefined : earningsStartDate(nowTs, periodSeconds)
    ).catch((error: unknown) => {
      if (isMorphoRestNotFound(error)) return undefined;
      throw error;
    });

  try {
    const [now, week, month, year] = await Promise.all([
      read(),
      read(EARNINGS_PERIOD_SECONDS.week),
      read(EARNINGS_PERIOD_SECONDS.month),
      read(EARNINGS_PERIOD_SECONDS.year),
    ]);
    const earnings: PeriodEarnings = {
      week: periodEarningsRaw(now, week),
      month: periodEarningsRaw(now, month),
      year: periodEarningsRaw(now, year),
      all: now ?? null,
    };
    return NextResponse.json({ earnings }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    logger.warn('Period earnings unavailable', {
      vaultAddress,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Earnings temporarily unavailable', retryable: true },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
