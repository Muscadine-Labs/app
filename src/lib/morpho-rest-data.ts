import { isMorphoRestNotFound, morphoRestGet, morphoRestList, morphoSelector } from '@/lib/morpho-rest';

/** Typed Morpho REST reads shared by the API routes, each cached for how often it changes. */

export const SECONDS_PER_YEAR = 31_536_000;
const WAD = 1e18;

/** Vault config changes only through timelocked governance; 5 minutes is plenty. */
const VAULT_CONFIG_REVALIDATE = 300;
/** Token and market params never change. */
const STATIC_REVALIDATE = 3600;

export type RestVault = {
  address: string;
  name: string | null;
  symbol: string | null;
  asset: { address: string; decimals: number; name: string | null; symbol: string | null };
  owner: string | null;
  curator: string | null;
  governance?: {
    timelocks?: Array<{
      function_name: string;
      timelock_seconds: string | number | null;
      is_abdicated: boolean | null;
    }> | null;
  } | null;
  management_fee_wad: string | null;
  performance_fee_wad: string | null;
  max_rate_per_second_wad: string | null;
  liquidity_adapter: string | null;
  liquidity_data: string | null;
};

export type RestVaultState = {
  total_assets: string;
  total_supply: string;
  withdrawable_assets: string;
  idle_assets: string;
  share_price_ray: string;
};

export type RestCap = {
  cap_id?: string | null;
  /** The bytes that hash to `cap_id` (the vault's `idData`). */
  cap_data?: string | null;
  cap_type?: string | null;
  absolute_cap?: string | null;
  relative_cap_wad?: string | null;
  allocated_assets?: string | null;
  /** Market caps: the adapter's live supply in that market (interest included). */
  expected_supply_assets?: string | null;
  /** Adapter caps: the adapter's live assets. */
  real_assets?: string | null;
  market_id?: string | null;
  collateral_address?: string | null;
};

export type RestAllocations = {
  allocations?: Array<{
    adapter_address?: string | null;
    adapter_kind?: string | null;
    target?: { type?: string | null } | null;
    caps?: RestCap[] | null;
  } | null> | null;
  unscoped_caps?: RestCap[] | null;
};

export type RestToken = {
  address: string;
  decimals: number;
  symbol: string | null;
  name: string | null;
  logo_uri: string | null;
};

export type RestMarket = {
  market_id: string;
  loan_token: string;
  collateral_token: string | null;
  oracle_address: string | null;
  irm_address: string | null;
  lltv_wad: string | null;
};

export type RestMarketState = {
  last_accrual_timestamp: number;
  total_supply_assets: string;
  total_borrow_assets: string;
  fee_wad: string | null;
  rate_at_target_per_second_wad: string | null;
};

export type RestVaultApyLookback = 'one_hour' | 'six_hours' | 'one_day' | 'seven_days' | 'thirty_days';

const vaultPath = (chainId: number, vault: string) =>
  `/v0/vaults-v2/${morphoSelector(chainId, vault)}`;

export function getRestVault(chainId: number, vault: string): Promise<RestVault> {
  return morphoRestGet<RestVault>(vaultPath(chainId, vault), undefined, {
    revalidate: VAULT_CONFIG_REVALIDATE,
  });
}

export function getRestVaultState(chainId: number, vault: string): Promise<RestVaultState> {
  return morphoRestGet<RestVaultState>(`/v1/vaults-v2/${morphoSelector(chainId, vault)}/state`);
}

export function getRestVaultAllocations(chainId: number, vault: string): Promise<RestAllocations> {
  return morphoRestGet<RestAllocations>(`${vaultPath(chainId, vault)}/allocations`);
}

/** Net APY averaged over `lookback` (Morpho has no instant vault APY). */
export async function getRestVaultApy(
  chainId: number,
  vault: string,
  lookback: RestVaultApyLookback
): Promise<number | null> {
  const data = await morphoRestGet<{ apy: number | null }>(
    `/v1/vaults-v2/${morphoSelector(chainId, vault)}/apy-averages`,
    { lookback }
  );
  return typeof data.apy === 'number' && Number.isFinite(data.apy) ? data.apy : null;
}

export async function getRestVaultRoleAddresses(
  chainId: number,
  vault: string,
  role: 'sentinels' | 'allocators'
): Promise<string[]> {
  const rows = await morphoRestList<{ role_address?: string | null }>(
    `${vaultPath(chainId, vault)}/${role}`,
    {},
    { revalidate: VAULT_CONFIG_REVALIDATE }
  );
  return rows.map((row) => row.role_address).filter((a): a is string => !!a);
}

export function getRestToken(chainId: number, token: string): Promise<RestToken> {
  return morphoRestGet<RestToken>(`/v0/tokens/${morphoSelector(chainId, token)}`, undefined, {
    revalidate: STATIC_REVALIDATE,
  });
}

/** Spot USD price (Morpho's provider, e.g. DefiLlama). `null` when Morpho has none. */
export async function getRestTokenPriceUsd(chainId: number, token: string): Promise<number | null> {
  const data = await morphoRestGet<{ price: number | null }>(
    `/v0/tokens/${morphoSelector(chainId, token)}/price`
  );
  return typeof data.price === 'number' && Number.isFinite(data.price) && data.price > 0
    ? data.price
    : null;
}

/**
 * Spot price, or `null` only when Morpho has no price for the token (404 or an empty price).
 * A failed read (outage, rate limit, timeout) throws, so callers fail instead of valuing a
 * position with a made-up price.
 */
export async function tryGetRestTokenPriceUsd(chainId: number, token: string): Promise<number | null> {
  try {
    return await getRestTokenPriceUsd(chainId, token);
  } catch (error) {
    if (isMorphoRestNotFound(error)) return null;
    throw error;
  }
}

export function getRestMarket(chainId: number, marketId: string): Promise<RestMarket> {
  return morphoRestGet<RestMarket>(`/v0/blue/markets/${morphoSelector(chainId, marketId)}`, undefined, {
    revalidate: STATIC_REVALIDATE,
  });
}

export function getRestMarketState(chainId: number, marketId: string): Promise<RestMarketState> {
  return morphoRestGet<RestMarketState>(`/v0/blue/markets/${morphoSelector(chainId, marketId)}/state`);
}

export function toBigInt(value: string | number | null | undefined): bigint {
  if (value === null || value === undefined || value === '') return BigInt(0);
  try {
    return BigInt(typeof value === 'number' ? Math.trunc(value) : value.split('.')[0]!);
  } catch {
    return BigInt(0);
  }
}

/** Raw base units → decimal number (display / USD math only). */
export function rawToNumber(raw: string | bigint | null | undefined, decimals: number): number {
  const value = typeof raw === 'bigint' ? raw : toBigInt(raw);
  return Number(value) / 10 ** decimals;
}

/** WAD fraction (1e18 = 100%) → fraction, `null` stays `null`. */
export function wadToFraction(wad: string | null | undefined): number | null {
  if (wad === null || wad === undefined) return null;
  const n = Number(wad) / WAD;
  return Number.isFinite(n) ? n : null;
}

/** REST `management_fee_wad` is per second; the UI shows a yearly fraction. */
export function managementFeePerYear(perSecondWad: string | null | undefined): number {
  return (wadToFraction(perSecondWad) ?? 0) * SECONDS_PER_YEAR;
}

/** Morpho Blue's Adaptive Curve IRM on Base. */
export const ADAPTIVE_CURVE_IRM = '0x46415998764c29ab2a25cbea6254146d50d22687';
const CURVE_STEEPNESS = 4;
const TARGET_UTILIZATION = 0.9;

/**
 * Current supply APY of a Blue market from its indexed state: Morpho's Adaptive Curve IRM at
 * the current utilization with the rate at target stored at the last accrual (what Morpho's
 * GraphQL `supplyApy` and app show; adapting it for the time since then overstates a market
 * that has not accrued in days), then borrow APY × utilization × (1 − fee). REST only has
 * window averages for markets, so this is how the app keeps an instant market APY.
 * Returns `null` for any other IRM or missing data (callers then use a REST average).
 */
export function marketSupplyApy(
  market: Pick<RestMarket, 'irm_address'>,
  state: RestMarketState
): number | null {
  if (market.irm_address?.toLowerCase() !== ADAPTIVE_CURVE_IRM) return null;
  // `Number(null)` is 0: a missing rate at target would read as a 0% market, not unknown.
  if (state.rate_at_target_per_second_wad == null || state.rate_at_target_per_second_wad === '') return null;
  const supply = Number(state.total_supply_assets);
  const borrow = Number(state.total_borrow_assets);
  const rateAtTarget = Number(state.rate_at_target_per_second_wad) / WAD;
  if (!Number.isFinite(supply) || !Number.isFinite(borrow) || !Number.isFinite(rateAtTarget)) return null;
  if (supply <= 0 || borrow <= 0 || rateAtTarget <= 0) return 0;

  const utilization = Math.min(1, borrow / supply);
  const errNorm = utilization > TARGET_UTILIZATION ? 1 - TARGET_UTILIZATION : TARGET_UTILIZATION;
  const err = (utilization - TARGET_UTILIZATION) / errNorm;
  const coeff = err < 0 ? 1 - 1 / CURVE_STEEPNESS : CURVE_STEEPNESS - 1;
  const borrowRate = rateAtTarget * (coeff * err + 1);
  const fee = wadToFraction(state.fee_wad) ?? 0;
  // Morpho's blue-sdk `Market.getSupplyApy`: utilization and fee scale the per-second borrow
  // rate, which is then compounded (`rateToApy(borrowRate × utilization × (1 − fee))`).
  const apy = Math.expm1(borrowRate * utilization * (1 - fee) * SECONDS_PER_YEAR);
  return Number.isFinite(apy) ? apy : null;
}

/** Every cap of a vault (adapter-scoped and unscoped), from `/allocations`. */
export function allRestCaps(allocations: RestAllocations): Array<RestCap & { adapter_address?: string | null; adapter_kind?: string | null }> {
  return [
    ...(allocations.unscoped_caps ?? []),
    ...(allocations.allocations ?? []).flatMap((a) =>
      (a?.caps ?? []).map((cap) => ({ ...cap, adapter_address: a?.adapter_address, adapter_kind: a?.adapter_kind }))
    ),
  ];
}

/** REST adapter kind → the adapter type name the UI labels (GraphQL `__typename`). */
export function adapterTypeName(kind: string | null | undefined): string | null {
  if (!kind) return null;
  if (kind.startsWith('morpho_market_v1')) return 'MorphoMarketV1Adapter';
  if (kind.startsWith('morpho_vault_v2')) return 'MorphoVaultV2Adapter';
  if (kind.startsWith('midnight')) return 'MidnightAdapter';
  if (kind.startsWith('morpho_vault_v1') || kind.startsWith('meta_morpho')) return 'MetaMorphoAdapter';
  return kind;
}
