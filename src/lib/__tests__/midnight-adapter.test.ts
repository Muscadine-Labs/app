import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { clearMorphoRestCache } from '@/lib/morpho-rest';
import { adapterTypeName } from '@/lib/morpho-rest-data';
import {
  decodeMidnightCapIdData,
  fundedMidnightAdapters,
  midnightAdapterApy,
  midnightLoanApy,
  midnightLoanValue,
} from '@/lib/midnight-adapter';
import { planForceWithdrawV2 } from '@/lib/force-withdraw-v2';
import { loadVaultV2Allocations } from '@/lib/vault-v2-allocations';
import { fetchVaultV2Caps, mapVaultV2Caps } from '@/lib/vault-v2-caps';
import { decodeSubmittedCall } from '@/lib/vault-v2-pending-submits';
import { mapVaultV2Pending } from '@/lib/vault-v2-pending';
import fixtures from './fixtures-midnight.json';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const VAULT = '0x89712980Cb434eF5aE4AB29349419eb976B0b496';
const ADAPTER = fixtures.adapter.adapter_address;
const abi = parseAbi(['function increaseAbsoluteCap(bytes idData, uint256 newAbsoluteCap)']);

describe('Midnight caps (real cap data)', () => {
  it('lists loan lengths shortest first and names fixed-rate markets', () => {
    const { caps } = mapVaultV2Caps({
      asset: { symbol: 'USDC', decimals: 6 },
      adapters: { items: [{ __typename: 'MidnightAdapter', address: ADAPTER }] },
      caps: {
        items: [
          { absoluteCap: 5, relativeCap: 1, allocation: 1, data: { adapterAddress: ADAPTER } },
          ...[...fixtures.durationCaps, ...fixtures.familyCaps].map((c) => ({
            absoluteCap: c.absolute_cap,
            relativeCap: c.relative_cap_wad,
            allocation: c.allocated_assets,
            data: { raw: { capId: c.cap_id, idData: c.cap_data } },
          })),
          { absoluteCap: 5, relativeCap: 1, allocation: 1, data: { raw: { capId: `0x${'ab'.repeat(32)}`, idData: '0x1234' } } },
        ],
      },
    });
    expect(caps.filter((c) => c.kind === 'market').every((c) => c.rateType === 'fixed')).toBe(true);
    expect(caps.filter((c) => c.kind === 'market')).toHaveLength(fixtures.familyCaps.length);
    expect(caps.filter((c) => c.kind === 'maturity').map((c) => c.label)).toEqual(
      [3, 7, 14, 30, 60, 90].map((d) => `Loans due in ${d} days or more`)
    );
    expect(caps.find((c) => c.kind === 'adapter')?.label).toMatch(/^Midnight fixed-rate adapter/);
    expect(caps.at(-1)).toMatchObject({ kind: 'other' });
  });

  it('describes the caps pending on mpUSDC in plain words', () => {
    const changes = mapVaultV2Pending({
      pendingConfigs: {
        items: fixtures.pendingDurationCaps.map((p, i) => {
          const data = encodeFunctionData({ abi, functionName: 'increaseAbsoluteCap', args: [p.idData as Hex, BigInt(p.cap)] });
          const call = decodeSubmittedCall(data)!;
          return { functionName: call.functionName, decodedData: call.decodedData, txHash: '0x1', validAt: 1_000 + i };
        }),
      },
    } as Parameters<typeof mapVaultV2Pending>[0]);
    expect(changes.map((c) => c.title)).toContain('Raise the cap on fixed-rate loans due in 30 days or more');
  });

  it('ignores other idData', () => {
    expect(decodeMidnightCapIdData('0x1234')).toBeNull();
    expect(decodeMidnightCapIdData(`${fixtures.durationCaps[0]!.cap_data}00`)).toBeNull();
  });
});

describe('Midnight loans', () => {
  it("values loans like the live adapter's real assets", () => {
    const real = BigInt(fixtures.adapter.caps[0]!.real_assets);
    const total = fixtures.positions.reduce(
      (sum, p) => sum + (midnightLoanValue(BigInt(p.credit), p.effective_apr, p.maturity, 1_798_133_480) ?? BigInt(0)),
      BigInt(0)
    );
    expect(Math.abs(Number(total - real)) / 1e6).toBeLessThan(5);
    expect(midnightLoanValue(BigInt(10), 0.05, 100, 100)).toBe(BigInt(10));
  });

  it('is a Midnight adapter with its live value, not its face value', () => {
    expect(adapterTypeName('midnight')).toBe('MidnightAdapter');
    expect(fundedMidnightAdapters({ allocations: [fixtures.adapter] })).toEqual([
      { address: ADAPTER, value: BigInt(fixtures.adapter.caps[0]!.real_assets) },
    ]);
  });
});

describe('allocation table', () => {
  let positionsStatus = 200;
  let positions: Array<Record<string, unknown>> = fixtures.positions;
  let durationCaps = fixtures.durationCaps;
  beforeEach(() => {
    positions = fixtures.positions;
    durationCaps = fixtures.durationCaps;
    clearMorphoRestCache();
    positionsStatus = 200;
    const markets = fixtures.positions.map((p) => ({ market_id: p.market_id, collaterals: [{ token: USDC, lltv: '860000000000000000' }] }));
    vi.stubGlobal('fetch', async (input: string) => {
      const path = new URL(input).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
      if (path.endsWith('/positions')) return positionsStatus === 200 ? ok(positions) : new Response('{}', { status: positionsStatus });
      if (path === '/v0/midnight/markets') return ok(markets);
      if (path.endsWith('/allocations')) return ok({ allocations: [fixtures.adapter], unscoped_caps: durationCaps });
      if (path.endsWith('/state')) return ok({ idle_assets: '0', total_assets: '0', total_supply: '0' });
      if (path.endsWith('/price')) return ok({ price: 1 });
      if (path.includes('/tokens/')) return ok({ address: USDC, decimals: 6, symbol: 'USDC' });
      return ok({ address: VAULT, name: 'V', asset: { address: USDC, decimals: 6, symbol: 'USDC', name: 'USD Coin' } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('counts loans toward every loan-length cap they reach (Morpho books them at 0)', async () => {
    vi.useFakeTimers({ now: 1_798_133_480_000, toFake: ['Date'] });
    const { data } = await fetchVaultV2Caps(VAULT, 8453);
    vi.useRealTimers();
    const all = fixtures.positions.reduce((s, p) => s + BigInt(p.credit), BigInt(0)).toString();
    expect(data!.caps.filter((c) => c.kind === 'maturity').map((c) => c.allocationRaw)).toEqual([all, all, all, all, '0', '0']);
  });

  it('keeps a loan-length cap lowered to 0 while loans still count toward it', async () => {
    durationCaps = fixtures.durationCaps.map((c) => ({ ...c, absolute_cap: '0' }));
    vi.useFakeTimers({ now: 1_798_133_480_000, toFake: ['Date'] });
    const { data } = await fetchVaultV2Caps(VAULT, 8453);
    vi.useRealTimers();
    // Four lengths hold loans; the two that hold nothing are removed caps.
    expect(data!.caps.filter((c) => c.kind === 'maturity')).toHaveLength(4);
  });

  it('shows one fixed-rate row per loan', async () => {
    const { allocations } = await loadVaultV2Allocations(VAULT, 8453);
    const loans = allocations.filter((r) => r.rateType === 'fixed');
    expect(loans).toHaveLength(fixtures.positions.length);
    expect(loans[0]!.name).toMatch(/, due [A-Z][a-z]{2} \d+, 20\d\d$/);
    expect(loans[0]!.morphoUrl).toContain('markets.morpho.org');
  });

  it('shows each loan at its APY, not its simple rate', async () => {
    vi.useFakeTimers({ now: 1_798_133_480_000, toFake: ['Date'] });
    const { allocations } = await loadVaultV2Allocations(VAULT, 8453);
    vi.useRealTimers();
    const rows = allocations.filter((r) => r.rateType === 'fixed');
    for (const p of fixtures.positions) {
      const apr = Number(p.effective_apr);
      const apy = rows.find((r) => r.marketId === p.market_id)!.apy;
      expect(apy).toBeCloseTo(midnightLoanApy(apr, Number(p.maturity), 1_798_133_480)!, 12);
      expect(apy).not.toBe(apr);
    }
  });

  it('keeps the adapter total when a loan has no rate or no date, never its full credit', async () => {
    vi.useFakeTimers({ now: 1_798_133_480_000, toFake: ['Date'] });
    for (const missing of [{ effective_apr: null }, { maturity: null }]) {
      clearMorphoRestCache();
      positions = fixtures.positions.map((p, i) => (i === 0 ? { ...p, ...missing } : p));
      const { allocations } = await loadVaultV2Allocations(VAULT, 8453);
      expect(allocations.filter((r) => r.rateType === 'fixed').map((r) => r.allocatedAssetsRaw)).toEqual([
        fixtures.adapter.caps[0]!.real_assets,
      ]);
    }
    vi.useRealTimers();
  });

  it('keeps the adapter total when the loans cannot be read', async () => {
    positionsStatus = 404;
    const { allocations } = await loadVaultV2Allocations(VAULT, 8453);
    const loans = allocations.filter((r) => r.rateType === 'fixed');
    expect(loans).toHaveLength(1);
    expect(loans[0]).toMatchObject({ allocatedAssetsRaw: fixtures.adapter.caps[0]!.real_assets, apy: null });
  });
});

it('force withdraw never counts Midnight loans as cash', async () => {
  // The real adapters revert on `morpho()` (checked on Base 2026-12-24).
  const reads: string[] = [];
  const client = {
    readContract: async ({ functionName, abi: a, address }: { functionName: string; abi: never; address: Address }) => {
      reads.push(functionName);
      const values: Record<string, unknown> = {
        asset: USDC, liquidityAdapter: '0x0000000000000000000000000000000000000000', liquidityData: '0x',
        adaptersLength: BigInt(1), adapters: ADAPTER, balanceOf: BigInt(5), marketIdsLength: BigInt(2),
      };
      if (functionName === 'morpho') {
        throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: a, functionName }), {
          abi: a, functionName, contractAddress: address,
        });
      }
      if (!(functionName in values)) throw new Error(`unexpected read ${functionName}`);
      return values[functionName];
    },
  };
  await expect(
    planForceWithdrawV2(client as unknown as PublicClient, VAULT, BigInt(100), ADAPTER as Address)
  ).rejects.toMatchObject({ name: expect.stringMatching(/Withdraw|Liquidity|Shortfall/) });
  expect(reads).not.toContain('marketIds');
});

describe('midnightAdapterApy', () => {
  const YEAR = 31_536_000;
  const loan = (value: bigint | null, apr: number | null, maturity: number) => ({ value: value, apr, maturity });

  it('is how fast the value grows now, weighted by value', () => {
    // Two values of one loan a day apart give the same yearly rate.
    const credit = BigInt(10) ** BigInt(18);
    const [a, b] = [0, 86_400].map((t) => Number(midnightLoanValue(credit, 0.05, YEAR / 2, t)));
    const measured = Math.expm1((Math.log(b! / a!) * YEAR) / 86_400);
    expect(midnightAdapterApy([loan(BigInt(1), 0.05, YEAR / 2)], 43_200)).toBeCloseTo(measured, 6);
    // A matured loan earns nothing but still weighs in.
    expect(midnightAdapterApy([loan(BigInt(1), 0.05, YEAR), loan(BigInt(3), 0.05, 0)], 10)).toBeCloseTo(Math.expm1(0.05 / 1.05) / 4, 5);
  });

  it('is unknown, never 0, without loans or with an unknown rate', () => {
    expect(midnightAdapterApy([], 0)).toBeNull();
    expect(midnightAdapterApy([loan(BigInt(1), null, YEAR)], 0)).toBeNull();
    expect(midnightAdapterApy([loan(null, 0.05, YEAR)], 0)).toBeNull();
  });
});
