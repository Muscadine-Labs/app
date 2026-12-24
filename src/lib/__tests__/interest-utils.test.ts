import { describe, expect, it } from 'vitest';
import type { Transaction } from '@/types/api';
import {
  buildPastEarningsRows,
  hasNoEarnings,
  computeEarnedInterestFromActivity,
  EARNINGS_PERIOD_SECONDS,
  earningsStartDate,
  periodEarningsRaw,
} from '@/lib/interest-utils';

const tx = (assets: string) => ({ assets }) as unknown as Transaction;

describe('computeEarnedInterestFromActivity', () => {
  it('is current + withdrawals − deposits', () => {
    expect(
      computeEarnedInterestFromActivity({
        currentAssetsRaw: BigInt(105),
        deposits: [tx('100')],
        withdrawals: [],
      })
    ).toBe(BigInt(5));
  });
  it('keeps interest taken out before a smaller re-deposit', () => {
    // Deposit 100, withdraw 110 (10 interest), re-deposit 50, now worth 52.
    expect(
      computeEarnedInterestFromActivity({
        currentAssetsRaw: BigInt(52),
        deposits: [tx('100'), tx('50')],
        withdrawals: [tx('110')],
      })
    ).toBe(BigInt(12));
  });
  it('floors a net loss at zero', () => {
    expect(
      computeEarnedInterestFromActivity({
        currentAssetsRaw: BigInt(90),
        deposits: [tx('100')],
        withdrawals: [],
      })
    ).toBe(BigInt(0));
  });
});

describe('earningsStartDate', () => {
  const at = (iso: string) => Date.parse(iso) / 1000;
  it('picks the UTC midnight nearest to one period ago', () => {
    const { week, month, year } = EARNINGS_PERIOD_SECONDS;
    expect(earningsStartDate(at('2026-12-24T06:00:00Z'), week)).toBe('2026-12-17');
    expect(earningsStartDate(at('2026-12-24T18:00:00Z'), week)).toBe('2026-12-18');
    expect(earningsStartDate(at('2026-12-24T06:00:00Z'), month)).toBe('2026-11-24');
    expect(earningsStartDate(at('2026-12-24T06:00:00Z'), year)).toBe('2025-12-24');
  });
});

describe('periodEarningsRaw', () => {
  it('is lifetime earnings now minus at the start', () => {
    expect(periodEarningsRaw('130084583', '77529920')).toBe('52554663');
  });
  it('is 0 for a position closed before the period, and negative for a loss', () => {
    expect(periodEarningsRaw('445807', '445807')).toBe('0');
    expect(periodEarningsRaw('10', '15')).toBe('-5');
  });
  it('is unknown, not 0, when either figure is missing', () => {
    expect(periodEarningsRaw('10', undefined)).toBeNull();
    expect(periodEarningsRaw(undefined, '0')).toBeNull();
  });
});

describe('hasNoEarnings', () => {
  it('needs every period to be a known 0', () => {
    expect(hasNoEarnings({ week: '0', month: '0', year: '0', all: '0' })).toBe(true);
    expect(hasNoEarnings({ week: null, month: '0', year: '0', all: '0' })).toBe(false);
    expect(hasNoEarnings({ week: '0', month: '5', year: '0', all: '0' })).toBe(false);
  });
});

describe('buildPastEarningsRows', () => {
  it('lists week, month, year and all time, keeping unknown periods unknown', () => {
    const rows = buildPastEarningsRows({
      earnings: { week: '1000000', month: '-5', year: null, all: '3000000' },
      decimals: 6,
      assetPriceUsd: 2,
    });
    expect(rows).toEqual([
      { label: 'Past week', raw: BigInt(1000000), usd: 2 },
      { label: 'Past month', raw: BigInt(0), usd: 0 },
      { label: 'Past year', raw: null, usd: 0 },
      { label: 'All time', raw: BigInt(3000000), usd: 6 },
    ]);
  });
});
