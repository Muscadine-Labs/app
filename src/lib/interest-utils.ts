import type { Transaction } from '@/types/api';
import { morphoAmountToRaw, rawAmountToDecimal } from '@/lib/asset-decimals';

export type ActivityFlowEvent = {
  timestamp: number;
  deltaRaw: bigint;
};

function transactionToRaw(value: Transaction['assets']): bigint {
  const raw = morphoAmountToRaw(value as string | number | null | undefined);
  return raw === '0' ? BigInt(0) : BigInt(raw);
}

/**
 * Earned interest = current position − net deposits.
 * Equivalent to: total withdrawn + current position − total deposited.
 * Uses raw asset amounts in the vault's underlying token decimals.
 */
export function computeEarnedInterestFromActivity(options: {
  currentAssetsRaw: bigint;
  deposits: Transaction[];
  withdrawals: Transaction[];
}): bigint {
  const { currentAssetsRaw, deposits, withdrawals } = options;

  let totalDeposits = BigInt(0);
  for (const tx of deposits) {
    totalDeposits += transactionToRaw(tx.assets);
  }

  let totalWithdrawals = BigInt(0);
  for (const tx of withdrawals) {
    totalWithdrawals += transactionToRaw(tx.assets);
  }

  // Lifetime profit = what is held now + everything taken out − everything put in. Floor only
  // the result: withdrawals can exceed deposits (interest taken out before a smaller
  // re-deposit), and that interest must still count.
  const earned = currentAssetsRaw + totalWithdrawals - totalDeposits;
  return earned > BigInt(0) ? earned : BigInt(0);
}

/** Chronological net deposit/withdraw deltas from activity (includes transfer in/out). */
export function buildActivityFlowEvents(
  deposits: Transaction[],
  withdrawals: Transaction[]
): ActivityFlowEvent[] {
  const events: ActivityFlowEvent[] = [];

  for (const tx of deposits) {
    const deltaRaw = transactionToRaw(tx.assets);
    if (deltaRaw <= BigInt(0)) continue;
    events.push({
      timestamp: tx.timestamp ?? 0,
      deltaRaw,
    });
  }

  for (const tx of withdrawals) {
    const deltaRaw = transactionToRaw(tx.assets);
    if (deltaRaw <= BigInt(0)) continue;
    events.push({
      timestamp: tx.timestamp ?? 0,
      deltaRaw: -deltaRaw,
    });
  }

  events.sort((a, b) => a.timestamp - b.timestamp);
  return events;
}

/** Cumulative net deposits (principal) at or before `timestamp`. */
export function netDepositRawAtTime(
  events: ReadonlyArray<ActivityFlowEvent>,
  timestamp: number
): bigint {
  let net = BigInt(0);
  for (const event of events) {
    if (event.timestamp <= timestamp) {
      net += event.deltaRaw;
    }
  }
  return net > BigInt(0) ? net : BigInt(0);
}

/** Split position value into principal (deposited) and earned interest. */
export function splitPositionValueAtPoint(options: {
  positionValueRaw: bigint;
  netDepositRaw: bigint;
}): { depositedRaw: bigint; interestRaw: bigint } {
  const { positionValueRaw, netDepositRaw } = options;
  const depositedRaw =
    netDepositRaw > positionValueRaw ? positionValueRaw : netDepositRaw;
  const interestRaw =
    positionValueRaw > depositedRaw ? positionValueRaw - depositedRaw : BigInt(0);
  return { depositedRaw, interestRaw };
}

export const EARNINGS_PERIOD_SECONDS = {
  week: 7 * 24 * 60 * 60,
  month: 30 * 24 * 60 * 60,
  year: 365 * 24 * 60 * 60,
} as const;

export type EarningsPeriodId = keyof typeof EARNINGS_PERIOD_SECONDS | 'all';

/** Earnings per period in raw asset units; `null` = Morpho has no figure for it (not 0). */
export type PeriodEarnings = Record<EarningsPeriodId, string | null>;

const DAY_SECONDS = 24 * 60 * 60;

/**
 * The `as_of_date` a period starts at. Morpho cuts off at 00:00 UTC, so this is the midnight
 * nearest to exactly one period ago (at most 12 hours off).
 */
export function earningsStartDate(nowTs: number, periodSeconds: number): string {
  const midnight = Math.round((nowTs - periodSeconds) / DAY_SECONDS) * DAY_SECONDS;
  return new Date(midnight * 1000).toISOString().slice(0, 10);
}

/** Lifetime earnings now minus lifetime earnings at the period start. */
export function periodEarningsRaw(
  nowRaw: string | null | undefined,
  startRaw: string | null | undefined
): string | null {
  if (nowRaw == null || startRaw == null) return null;
  try {
    return (BigInt(nowRaw) - BigInt(startRaw)).toString();
  } catch {
    return null;
  }
}

export type EarningsDisplayRow = {
  label: string;
  raw: bigint;
  usd: number;
};

/** A past row; `raw` is `null` when the amount is unknown (shown as a dash). */
export type PastEarningsRow = { label: string; raw: bigint | null; usd: number };

const PAST_PERIODS: Array<{ id: EarningsPeriodId; label: string }> = [
  { id: 'week', label: 'Past week' },
  { id: 'month', label: 'Past month' },
  { id: 'year', label: 'Past year' },
  { id: 'all', label: 'All time' },
];

const PROJECTED_PERIODS: Array<{ days: number; label: string }> = [
  { days: 7, label: 'Projected weekly earnings' },
  { days: 30, label: 'Projected monthly earnings' },
  { days: 365, label: 'Projected yearly earnings' },
];

/** Display rows from Morpho's figures. A loss is floored at 0, like the Earned Interest total. */
export function buildPastEarningsRows(options: {
  earnings: PeriodEarnings;
  decimals: number;
  assetPriceUsd: number;
}): PastEarningsRow[] {
  const { earnings, decimals, assetPriceUsd } = options;
  return PAST_PERIODS.map(({ id, label }) => {
    const value = earnings[id];
    if (value === null) return { label, raw: null, usd: 0 };
    const signed = BigInt(value);
    const raw = signed > BigInt(0) ? signed : BigInt(0);
    return { label, raw, usd: rawAmountToDecimal(raw, decimals) * assetPriceUsd };
  });
}

/** True only when every period is known to be 0. An unknown period stays visible as a dash. */
export function hasNoEarnings(earnings: PeriodEarnings): boolean {
  return PAST_PERIODS.every(({ id }) => earnings[id] === '0');
}

export function buildProjectedEarningsRows(options: {
  currentAssetsRaw: bigint;
  netApy: number;
  decimals: number;
  assetPriceUsd: number;
}): EarningsDisplayRow[] {
  const { currentAssetsRaw, netApy, decimals, assetPriceUsd } = options;
  return PROJECTED_PERIODS.map((row) => {
    const raw = projectedInterestRaw(currentAssetsRaw, netApy, row.days);
    const earnedDecimal = rawAmountToDecimal(raw, decimals);
    return { label: row.label, raw, usd: earnedDecimal * assetPriceUsd };
  });
}

const PROJECTED_GROWTH_SCALE = BigInt(1_000_000_000);

/**
 * Estimate interest over `days` if `netApy` holds, with annual compounding:
 * position × ((1 + APY)^(days/365) − 1).
 */
export function projectedInterestRaw(
  currentAssetsRaw: bigint,
  netApy: number,
  days: number
): bigint {
  if (
    currentAssetsRaw <= BigInt(0) ||
    !Number.isFinite(netApy) ||
    netApy <= 0 ||
    days <= 0
  ) {
    return BigInt(0);
  }
  const growth = Math.pow(1 + netApy, days / 365) - 1;
  if (!Number.isFinite(growth) || growth <= 0) return BigInt(0);
  const growthScaled = BigInt(Math.round(growth * Number(PROJECTED_GROWTH_SCALE)));
  if (growthScaled <= BigInt(0)) return BigInt(0);
  return (currentAssetsRaw * growthScaled) / PROJECTED_GROWTH_SCALE;
}
