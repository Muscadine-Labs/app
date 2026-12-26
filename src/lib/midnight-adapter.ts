import {
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  parseAbiParameters,
  type Hex,
} from 'viem';
import { morphoRestList } from '@/lib/morpho-rest';
import { getRestToken, toBigInt, type RestAllocations } from '@/lib/morpho-rest-data';
import { logger } from '@/lib/logger';

/**
 * Midnight adapter: a Vault V2 adapter that lends at a fixed rate until a set date. The vault
 * cannot pull this money back before maturity, so it is never withdraw liquidity and the force
 * withdraw planner skips it (`forceDeallocate` there means buying the loans, not a cash exit).
 */

const FAMILY_TAG = 'collateralParams/rcfThreshold/liquidatorGate/enterGate';
const DURATION_TAG = 'this/duration';

const FAMILY_ABI = parseAbiParameters([
  'string tag, CollateralParams[] collaterals, uint256 rcfThreshold, address liquidatorGate, address enterGate',
  'struct CollateralParams { address token; uint256 lltv; uint256 liquidationCursor; address oracle; }',
]);
const DURATION_ABI = parseAbiParameters('string tag, address adapter, uint256 duration');

export type MidnightCapTarget =
  /** One set of loan terms, across every maturity. */
  | { kind: 'family'; collaterals: Array<{ token: string; lltv: string }> }
  /** Loans with at least this much time left. */
  | { kind: 'duration'; adapter: string; seconds: number };

/** Midnight cap idData → what it limits; null for any other idData. */
export function decodeMidnightCapIdData(idData: string): MidnightCapTarget | null {
  const data = idData as Hex;
  try {
    const [tag] = decodeAbiParameters([{ type: 'string' }], data);
    if (tag === DURATION_TAG) {
      const args = decodeAbiParameters(DURATION_ABI, data);
      if (encodeAbiParameters(DURATION_ABI, args).toLowerCase() !== data.toLowerCase()) return null;
      const seconds = Number(args[2]);
      return Number.isSafeInteger(seconds) ? { kind: 'duration', adapter: args[1], seconds } : null;
    }
    if (tag === FAMILY_TAG) {
      const args = decodeAbiParameters(FAMILY_ABI, data);
      if (encodeAbiParameters(FAMILY_ABI, args).toLowerCase() !== data.toLowerCase()) return null;
      return { kind: 'family', collaterals: args[1].map((c) => ({ token: c.token, lltv: c.lltv.toString() })) };
    }
  } catch {
    /* not a Midnight cap */
  }
  return null;
}

/** `loans due in 30 days or more`. */
export function midnightDurationLabel(seconds: number): string {
  const days = seconds / 86_400;
  const text = Number.isInteger(days) ? String(days) : days.toFixed(1);
  return `loans due in ${text} day${days === 1 ? '' : 's'} or more`;
}

/** `Mar 15, 2027` (UTC, like the maturity itself). */
export function formatMaturityDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

const SECONDS_PER_YEAR = 31_536_000;
const RATE_SCALE = BigInt(1_000_000_000_000);
const ZERO = BigInt(0);

/**
 * A loan's value before maturity: `credit / (1 + rate × time left)`, as in the adapter's
 * `realAssets()` (checked against a live adapter in the test). Full credit from maturity on.
 * Null when the rate is unknown before maturity: never assumed to be the full credit.
 */
export function midnightLoanValue(credit: bigint, apr: number | null, maturity: number, nowSeconds: number): bigint | null {
  const left = maturity - nowSeconds;
  if (credit <= ZERO) return ZERO;
  if (left <= 0 || apr === 0) return credit;
  if (apr === null || !Number.isFinite(apr) || apr < 0) return null;
  const growth = BigInt(Math.round(((apr * left) / SECONDS_PER_YEAR) * Number(RATE_SCALE)));
  return (credit * RATE_SCALE) / (RATE_SCALE + growth);
}

/**
 * What a loan-length cap holds: face value of the adapter's loans with at least that much time
 * left. The adapter enforces these caps itself; the vault and Morpho REST always book them at 0.
 */
export function midnightDurationExposure(
  loans: ReadonlyArray<Pick<MidnightLoan, 'credit' | 'maturity'>>,
  seconds: number,
  nowSeconds: number
): bigint {
  return loans.reduce((sum, loan) => (loan.maturity - nowSeconds >= seconds ? sum + loan.credit : sum), ZERO);
}

export type MidnightLoan = {
  marketId: string;
  /** Unix seconds. */
  maturity: number;
  /** Owed at maturity, raw vault-asset units. */
  credit: bigint;
  /** Worth now, raw vault-asset units. Null when Morpho has no rate for it. */
  value: bigint | null;
  /** Fixed yearly rate (fraction). 0 once matured: the loan no longer earns. */
  apr: number | null;
  collaterals: Array<{ symbol: string | null; lltv: string | null }>;
};

/**
 * What a loan earns now, as a yearly compounded rate like the variable markets' APY. Its value is
 * `credit / (1 + rate × time left)`, so it grows at `rate / (1 + rate × time left)`. 0 once matured;
 * null when the rate is unknown.
 */
export function midnightLoanApy(apr: number | null, maturity: number, nowSeconds: number): number | null {
  const left = maturity - nowSeconds;
  if (left <= 0) return 0;
  if (apr === null || !Number.isFinite(apr) || apr < 0) return null;
  return Math.expm1(apr / (1 + (apr * left) / SECONDS_PER_YEAR));
}

/** Value-weighted APY of an adapter's loans; null when it has none or one is unknown. */
export function midnightAdapterApy(
  loans: ReadonlyArray<{ value: bigint | null; apr: number | null; maturity: number }>,
  nowSeconds: number
): number | null {
  let weighted = 0;
  let total = 0;
  for (const loan of loans) {
    const apy = midnightLoanApy(loan.apr, loan.maturity, nowSeconds);
    if (apy === null || loan.value === null) return null;
    weighted += Number(loan.value) * apy;
    total += Number(loan.value);
  }
  return total > 0 ? weighted / total : null;
}

/** Midnight adapters holding money, with their live value (raw vault-asset units). */
export function fundedMidnightAdapters(allocations: RestAllocations): Array<{ address: string; value: bigint }> {
  return (allocations.allocations ?? []).flatMap((a) => {
    if (!a?.adapter_address || !a.adapter_kind?.startsWith('midnight')) return [];
    const cap = (a.caps ?? []).find((c) => c.cap_type === 'adapter');
    const real = toBigInt(cap?.real_assets);
    const value = real > ZERO ? real : toBigInt(cap?.allocated_assets);
    return value > ZERO ? [{ address: a.adapter_address, value }] : [];
  });
}

type RestPosition = {
  market_id?: string | null;
  maturity?: number | string | null;
  credit?: string | null;
  pending_fee?: string | null;
  effective_apr?: number | null;
};
type RestMidnightMarket = {
  market_id?: string | null;
  collaterals?: Array<{ token?: string | null; lltv?: string | null } | null> | null;
};

/** `market_ids` per request, so the URL stays short. */
const MARKET_IDS_PER_REQUEST = 25;

async function loadCollaterals(chainId: number, marketIds: string[]): Promise<Map<string, MidnightLoan['collaterals']>> {
  const out = new Map<string, MidnightLoan['collaterals']>();
  try {
    const chunks: string[][] = [];
    for (let i = 0; i < marketIds.length; i += MARKET_IDS_PER_REQUEST) chunks.push(marketIds.slice(i, i + MARKET_IDS_PER_REQUEST));
    const markets = (
      await Promise.all(
        chunks.map((ids) =>
          morphoRestList<RestMidnightMarket>('/v0/midnight/markets', {
            chain_ids: chainId,
            market_ids: ids.join(','),
            limit: MARKET_IDS_PER_REQUEST,
          })
        )
      )
    ).flat();
    await Promise.all(
      markets.map(async (m) => {
        if (!m.market_id) return;
        const collaterals = await Promise.all(
          (m.collaterals ?? []).map(async (c) => ({
            symbol: c?.token ? (await getRestToken(chainId, c.token).catch(() => null))?.symbol ?? null : null,
            lltv: c?.lltv ?? null,
          }))
        );
        out.set(m.market_id.toLowerCase(), collaterals);
      })
    );
  } catch (error) {
    // Names only: the loans still show.
    logger.warn('Midnight market terms unavailable', { error: error instanceof Error ? error.message : String(error) });
  }
  return out;
}

/** An adapter's open loans from Morpho REST. Throws when the list cannot be read. */
export async function loadMidnightLoans(
  chainId: number,
  adapter: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<MidnightLoan[]> {
  const rows = await morphoRestList<RestPosition>(
    `/v0/midnight/users/${encodeURIComponent(getAddress(adapter))}/positions`,
    { chain_ids: chainId, types: 'lend' }
  );
  const held = rows.flatMap((row) => {
    const credit = toBigInt(row.credit) - toBigInt(row.pending_fee);
    return row.market_id && credit > ZERO ? [{ row, marketId: row.market_id, credit }] : [];
  });
  if (held.length === 0) return [];
  const collaterals = await loadCollaterals(chainId, held.map((h) => h.marketId));
  return held.map(({ row, marketId, credit }) => {
    const maturity = Number(row.maturity);
    // Without a date a loan cannot be valued or counted against caps: loans are unknown.
    if (!(maturity > 0)) throw new Error(`Midnight position ${marketId} has no maturity`);
    const apr = typeof row.effective_apr === 'number' && Number.isFinite(row.effective_apr) ? row.effective_apr : null;
    return {
      marketId,
      maturity,
      credit,
      value: midnightLoanValue(credit, apr, maturity, nowSeconds),
      apr: maturity > nowSeconds ? apr : 0,
      collaterals: collaterals.get(marketId.toLowerCase()) ?? [],
    };
  });
}
