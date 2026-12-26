import { fetchPendingConfigItems } from '@/lib/vault-v2-pending-submits';
import { isMorphoRestNotFound, isMorphoRestRateLimited } from '@/lib/morpho-rest';
import {
  allRestCaps,
  getRestVault,
  getRestVaultAllocations,
  managementFeePerYear,
  wadToFraction,
} from '@/lib/morpho-rest-data';
import { loadMarketDetails } from '@/lib/vault-v2-markets';
import { logger } from '@/lib/logger';

/**
 * A curator change waiting out its timelock. `add`: raises risk or cost (new
 * adapter, higher cap, higher fee, new allocator). `remove`: takes something away
 * (adapter, allocator, lower fee, a function given up for good). `change`: anything else.
 */
export type PendingChangeDirection = 'add' | 'remove' | 'change';

export interface VaultPendingChange {
  id: string;
  direction: PendingChangeDirection;
  title: string;
  /** Unix seconds when it can be applied; 0 when Morpho did not report it. */
  validAt: number;
}

type NumericLike = string | number | null | undefined;

/** Input to `mapVaultV2Pending`, built from Morpho REST and on-chain reads. */
export interface VaultPendingInput {
  performanceFee?: number | null;
  managementFee?: number | null;
  caps?: {
    items?: Array<{
      id?: string | null;
      data?: {
        market?: {
          collateralAsset?: { symbol?: string | null } | null;
          loanAsset?: { symbol?: string | null } | null;
        } | null;
      } | null;
    } | null> | null;
  } | null;
  pendingConfigs?: {
    items?: Array<{
      functionName?: string | null;
      data?: string | null;
      txHash?: string | null;
      validAt?: NumericLike;
      decodedData?: {
        __typename?: string | null;
        functionName?: string | null;
        cap?: NumericLike;
        config?: { id?: string | null; type?: string | null; label?: string | null } | null;
        isAllocator?: boolean | null;
        managementFee?: NumericLike;
        performanceFee?: NumericLike;
        forceDeallocatePenalty?: NumericLike;
        timelock?: NumericLike;
      } | null;
    } | null> | null;
  } | null;
}

/** WAD-scaled fee or penalty (1e18 = 100%) as a percent label, e.g. `10%`. */
function wadPercentLabel(value: NumericLike): string | null {
  if (value === null || value === undefined || value === '') return null;
  const percent = Number(value) / 1e16;
  if (!Number.isFinite(percent)) return null;
  return `${Math.round(percent * 100) / 100}%`;
}

/** `camelCaseName` → `camel case name`. */
function readableFunctionName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

function capTargetLabel(
  config: { id?: string | null; type?: string | null; label?: string | null } | null | undefined,
  labels: ReadonlyMap<string, string>
): string {
  const known = config?.id ? labels.get(config.id.toLowerCase()) : undefined;
  if (known) return known;
  if (config?.label) return config.label;
  switch (config?.type) {
    case 'MarketV1':
      return 'a market';
    case 'Collateral':
      return 'a collateral token';
    case 'Adapter':
      return 'an adapter';
    default:
      return 'a cap';
  }
}

/** Fee change direction against the current fee (Morpho reports both as fractions or WAD). */
function feeDirection(pendingWad: NumericLike, currentFraction: number | null | undefined): PendingChangeDirection {
  const pending = Number(pendingWad) / 1e18;
  const current = Number(currentFraction ?? 0);
  if (!Number.isFinite(pending)) return 'change';
  if (pending > current) return 'add';
  if (pending < current) return 'remove';
  return 'change';
}

/** Plain-language list of the vault's pending timelocked changes. */
export function mapVaultV2Pending(vault: VaultPendingInput): VaultPendingChange[] {
  const capLabels = new Map<string, string>();
  for (const cap of vault.caps?.items ?? []) {
    if (!cap?.id) continue;
    const market = cap.data?.market;
    if (market?.collateralAsset?.symbol) {
      capLabels.set(
        cap.id.toLowerCase(),
        `the ${market.collateralAsset.symbol} / ${market.loanAsset?.symbol ?? '?'} market`
      );
    }
  }

  const changes: VaultPendingChange[] = [];
  (vault.pendingConfigs?.items ?? []).forEach((item, index) => {
    if (!item?.functionName) return;
    const fn = item.functionName;
    const decoded = item.decodedData ?? {};
    const rawValidAt = Number(item.validAt ?? 0);
    const validAt = Number.isFinite(rawValidAt) && rawValidAt > 0 ? rawValidAt : 0;
    const base = { id: `${item.txHash ?? 'pending'}-${index}`, validAt };

    switch (fn) {
      case 'addAdapter':
        changes.push({ ...base, direction: 'add', title: 'Add a new adapter (a new place funds can be allocated)' });
        return;
      case 'removeAdapter':
        changes.push({ ...base, direction: 'remove', title: 'Remove an adapter' });
        return;
      case 'increaseAbsoluteCap':
      case 'increaseRelativeCap':
        changes.push({
          ...base,
          direction: 'add',
          title: `Raise the cap on ${capTargetLabel(decoded.config, capLabels)}`,
        });
        return;
      case 'setPerformanceFee': {
        const label = wadPercentLabel(decoded.performanceFee);
        changes.push({
          ...base,
          direction: feeDirection(decoded.performanceFee, vault.performanceFee),
          title: label ? `Set the performance fee to ${label}` : 'Change the performance fee',
        });
        return;
      }
      case 'setManagementFee': {
        const label = wadPercentLabel(decoded.managementFee);
        changes.push({
          ...base,
          direction: feeDirection(decoded.managementFee, vault.managementFee),
          title: label ? `Set the management fee to ${label}` : 'Change the management fee',
        });
        return;
      }
      case 'setIsAllocator':
        changes.push({
          ...base,
          direction: decoded.isAllocator === false ? 'remove' : 'add',
          title: decoded.isAllocator === false ? 'Remove an allocator' : 'Add an allocator',
        });
        return;
      case 'abdicate':
        changes.push({
          ...base,
          direction: 'remove',
          title: decoded.functionName
            ? `Give up ${readableFunctionName(decoded.functionName)} for good`
            : 'Give up a curator function for good',
        });
        return;
      case 'setForceDeallocatePenalty': {
        const label = wadPercentLabel(decoded.forceDeallocatePenalty);
        changes.push({
          ...base,
          direction: 'change',
          title: label ? `Set the force-withdraw penalty to ${label}` : 'Change the force-withdraw penalty',
        });
        return;
      }
      case 'increaseTimelock':
      case 'decreaseTimelock':
        changes.push({
          ...base,
          direction: 'change',
          title: decoded.functionName
            ? `${fn === 'increaseTimelock' ? 'Lengthen' : 'Shorten'} the ${readableFunctionName(decoded.functionName)} timelock`
            : `${fn === 'increaseTimelock' ? 'Lengthen' : 'Shorten'} a timelock`,
        });
        return;
      default:
        changes.push({ ...base, direction: 'change', title: `Change: ${readableFunctionName(fn)}` });
    }
  });

  return changes.sort((a, b) => (a.validAt || Infinity) - (b.validAt || Infinity));
}

/** Cap id → plain label ("the cbBTC / USDC market") for the vault's market caps. */
async function marketCapLabels(
  chainId: number,
  allocations: Awaited<ReturnType<typeof getRestVaultAllocations>>
): Promise<NonNullable<NonNullable<VaultPendingInput['caps']>['items']>> {
  const marketCaps = allRestCaps(allocations).filter((c) => c.cap_type === 'market_v1' && c.cap_id && c.market_id);
  const markets = await loadMarketDetails(
    chainId,
    [...new Set(marketCaps.map((c) => c.market_id!.toLowerCase()))]
  ).catch(() => []);
  const byId = new Map(markets.map((m) => [m.marketId, m]));
  return marketCaps.map((cap) => {
    const m = byId.get(cap.market_id!.toLowerCase());
    return {
      id: cap.cap_id,
      data: m
        ? { market: { collateralAsset: { symbol: m.collateralToken?.symbol ?? null }, loanAsset: { symbol: m.loanToken.symbol } } }
        : null,
    };
  });
}

export async function fetchVaultV2Pending(
  vaultAddress: string,
  chainId: number
): Promise<{ pending: VaultPendingChange[] | null; error?: string; rateLimited?: boolean }> {
  try {
    // The list comes from the chain (REST has no calldata); fees and labels from Morpho REST.
    const [pendingConfigs, vault] = await Promise.all([
      fetchPendingConfigItems(vaultAddress, chainId),
      getRestVault(chainId, vaultAddress),
    ]);
    // Allocations only name cap changes: read them only when a cap change is pending, and a
    // failed read keeps the proposals with generic cap labels instead of hiding them.
    const capItems = pendingConfigs.some((item) => item.decodedData.config?.id)
      ? await getRestVaultAllocations(chainId, vaultAddress)
          .then((allocations) => marketCapLabels(chainId, allocations))
          .catch((error: unknown) => {
            logger.warn('Pending cap labels unavailable', {
              vaultAddress,
              error: error instanceof Error ? error.message : String(error),
            });
            return [];
          })
      : [];
    return {
      pending: mapVaultV2Pending({
        performanceFee: wadToFraction(vault.performance_fee_wad) ?? 0,
        managementFee: managementFeePerYear(vault.management_fee_wad),
        caps: { items: capItems },
        pendingConfigs: { items: pendingConfigs },
      }),
    };
  } catch (error) {
    if (isMorphoRestNotFound(error)) return { pending: null, error: 'Vault not found' };
    if (isMorphoRestRateLimited(error)) {
      return { pending: null, error: 'Morpho API rate limit exceeded', rateLimited: true };
    }
    logger.error(
      'Vault pending fetch failed',
      error instanceof Error ? error : new Error(String(error)),
      { vaultAddress, chainId }
    );
    return { pending: null, error: 'Failed to load pending changes' };
  }
}
