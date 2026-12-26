import { decodeMidnightCapIdData, midnightDurationLabel } from '@/lib/midnight-adapter';
import {
  createPublicClient,
  decodeAbiParameters,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toFunctionSelector,
  type Hex,
} from 'viem';
import { base } from 'viem/chains';
import { morphoRestList, morphoSelector } from '@/lib/morpho-rest';
import { SECONDS_PER_YEAR } from '@/lib/morpho-rest-data';

/** Vault V2 functions a curator can submit through the timelock, plus `Submit` / `executableAt`. */
const VAULT_V2_TIMELOCK_ABI = parseAbi([
  'event Submit(bytes4 indexed selector, bytes data, uint256 executableAt)',
  'function executableAt(bytes data) view returns (uint256)',
  'function abdicate(bytes4 selector)',
  'function addAdapter(address account)',
  'function removeAdapter(address account)',
  'function increaseAbsoluteCap(bytes idData, uint256 newAbsoluteCap)',
  'function increaseRelativeCap(bytes idData, uint256 newRelativeCap)',
  'function increaseTimelock(bytes4 selector, uint256 newDuration)',
  'function decreaseTimelock(bytes4 selector, uint256 newDuration)',
  'function setIsAllocator(address account, bool newIsAllocator)',
  'function setPerformanceFee(uint256 newPerformanceFee)',
  'function setManagementFee(uint256 newManagementFee)',
  'function setPerformanceFeeRecipient(address newPerformanceFeeRecipient)',
  'function setManagementFeeRecipient(address newManagementFeeRecipient)',
  'function setForceDeallocatePenalty(address adapter, uint256 newForceDeallocatePenalty)',
  'function setAdapterRegistry(address newAdapterRegistry)',
  'function setReceiveSharesGate(address newReceiveSharesGate)',
  'function setSendSharesGate(address newSendSharesGate)',
  'function setReceiveAssetsGate(address newReceiveAssetsGate)',
  'function setSendAssetsGate(address newSendAssetsGate)',
  'function setOwner(address newOwner)',
  'function setCurator(address newCurator)',
  'function setIsSentinel(address account, bool newIsSentinel)',
  'function setName(string newName)',
  'function setSymbol(string newSymbol)',
  'function setMaxRate(uint256 newMaxRate)',
  'function setLiquidityAdapterAndData(address newLiquidityAdapter, bytes newLiquidityData)',
]);

const FUNCTION_BY_SELECTOR = new Map<string, string>(
  VAULT_V2_TIMELOCK_ABI.filter((item) => item.type === 'function').map((fn) => [
    toFunctionSelector(fn).toLowerCase(),
    fn.name,
  ])
);

/** A pending change in the shape `mapVaultV2Pending` reads. */
export type PendingConfigItem = {
  functionName: string;
  data: string;
  txHash: string;
  validAt: number;
  decodedData: {
    functionName?: string | null;
    cap?: string | null;
    config?: { id?: string | null; type?: string | null; label?: string | null } | null;
    isAllocator?: boolean | null;
    managementFee?: string | null;
    performanceFee?: string | null;
    forceDeallocatePenalty?: string | null;
    timelock?: string | null;
  };
};

/** Plain name for a cap that needs no lookup: Midnight loan lengths and loan terms. */
function capLabelFromIdData(idData: Hex): string | null {
  const target = decodeMidnightCapIdData(idData);
  if (!target) return null;
  return target.kind === 'duration' ? `fixed-rate ${midnightDurationLabel(target.seconds)}` : 'a fixed-rate market';
}

/** `"this"` → Adapter, `"collateralToken"` → Collateral, `"this/marketParams"` → MarketV1. */
export function capTypeFromIdData(idData: Hex): string | null {
  try {
    const [tag] = decodeAbiParameters([{ type: 'string' }], idData);
    if (tag === 'this') return 'Adapter';
    if (tag === 'collateralToken') return 'Collateral';
    if (tag === 'this/marketParams') return 'MarketV1';
  } catch {
    /* not a cap idData */
  }
  return null;
}

/** Decoded fields `mapVaultV2Pending` reads, from the submitted calldata itself. */
export function decodeSubmittedCall(
  data: Hex
): { functionName: string; decodedData: PendingConfigItem['decodedData'] } | null {
  let call: { functionName: string; args?: readonly unknown[] };
  try {
    call = decodeFunctionData({ abi: VAULT_V2_TIMELOCK_ABI, data }) as typeof call;
  } catch {
    return null;
  }
  const args = call.args ?? [];
  const str = (i: number) => (args[i] == null ? null : String(args[i]));
  switch (call.functionName) {
    case 'increaseAbsoluteCap':
    case 'increaseRelativeCap': {
      const idData = args[0] as Hex;
      const label = capLabelFromIdData(idData);
      return {
        functionName: call.functionName,
        decodedData: { cap: str(1), config: { id: keccak256(idData), type: capTypeFromIdData(idData), ...(label && { label }) } },
      };
    }
    case 'setPerformanceFee':
      return { functionName: call.functionName, decodedData: { performanceFee: str(0) } };
    case 'setManagementFee':
      // The call takes a per-second WAD rate; the label and direction use a yearly rate.
      return {
        functionName: call.functionName,
        decodedData: { managementFee: args[0] == null ? null : (BigInt(String(args[0])) * BigInt(SECONDS_PER_YEAR)).toString() },
      };
    case 'setIsAllocator':
      return { functionName: call.functionName, decodedData: { isAllocator: Boolean(args[1]) } };
    case 'setForceDeallocatePenalty':
      return { functionName: call.functionName, decodedData: { forceDeallocatePenalty: str(1) } };
    case 'abdicate':
      return {
        functionName: call.functionName,
        decodedData: { functionName: FUNCTION_BY_SELECTOR.get(String(args[0]).toLowerCase()) ?? null },
      };
    case 'increaseTimelock':
    case 'decreaseTimelock':
      return {
        functionName: call.functionName,
        decodedData: {
          functionName: FUNCTION_BY_SELECTOR.get(String(args[0]).toLowerCase()) ?? null,
          timelock: str(1),
        },
      };
    default:
      return { functionName: call.functionName, decodedData: {} };
  }
}

function baseClient() {
  const key = process.env.NEXT_PUBLIC_ALCHEMY_API_KEY;
  return createPublicClient({
    chain: base,
    transport: http(key ? `https://base-mainnet.g.alchemy.com/v2/${key}` : undefined),
  });
}

/** One row of REST `/v0/vaults-v2/{v}/pending-governance-actions`. */
export type RestPendingAction = {
  submitted_transaction_hash?: string | null;
  action_type?: string | null;
  parameters?: Record<string, unknown> | null;
};

/** REST `action_type` → Vault V2 function and its argument list built from `parameters`. */
const ACTION_ENCODERS: Record<string, (p: Record<string, unknown>) => { functionName: string; args: unknown[] }> = {
  set_is_allocator: (p) => ({ functionName: 'setIsAllocator', args: [p.account, p.is_allocator] }),
  set_receive_shares_gate: (p) => ({ functionName: 'setReceiveSharesGate', args: [p.new_gate] }),
  set_send_shares_gate: (p) => ({ functionName: 'setSendSharesGate', args: [p.new_gate] }),
  set_receive_assets_gate: (p) => ({ functionName: 'setReceiveAssetsGate', args: [p.new_gate] }),
  set_send_assets_gate: (p) => ({ functionName: 'setSendAssetsGate', args: [p.new_gate] }),
  set_adapter_registry: (p) => ({ functionName: 'setAdapterRegistry', args: [p.new_adapter_registry] }),
  add_adapter: (p) => ({ functionName: 'addAdapter', args: [p.adapter] }),
  remove_adapter: (p) => ({ functionName: 'removeAdapter', args: [p.adapter] }),
  increase_timelock: (p) => ({ functionName: 'increaseTimelock', args: [p.selector, BigInt(String(p.new_duration_seconds))] }),
  decrease_timelock: (p) => ({ functionName: 'decreaseTimelock', args: [p.selector, BigInt(String(p.new_duration_seconds))] }),
  abdicate: (p) => ({ functionName: 'abdicate', args: [p.selector] }),
  set_performance_fee: (p) => ({ functionName: 'setPerformanceFee', args: [BigInt(String(p.new_fee_wad))] }),
  set_management_fee: (p) => ({ functionName: 'setManagementFee', args: [BigInt(String(p.new_fee_wad))] }),
  set_performance_fee_recipient: (p) => ({ functionName: 'setPerformanceFeeRecipient', args: [p.new_recipient] }),
  set_management_fee_recipient: (p) => ({ functionName: 'setManagementFeeRecipient', args: [p.new_recipient] }),
  increase_absolute_cap: (p) => ({ functionName: 'increaseAbsoluteCap', args: [p.id_data, BigInt(String(p.new_absolute_cap))] }),
  increase_relative_cap: (p) => ({ functionName: 'increaseRelativeCap', args: [p.id_data, BigInt(String(p.new_relative_cap_wad))] }),
  set_force_deallocate_penalty: (p) => ({
    functionName: 'setForceDeallocatePenalty',
    args: [p.adapter, BigInt(String(p.new_penalty_wad))],
  }),
};

/**
 * The submitted calldata, rebuilt from REST's decoded `parameters`. Null for `unknown` rows
 * (Morpho could not decode the call), a type this map lacks, or parameters that do not encode;
 * those are read from the submit transaction's receipt instead.
 */
export function encodePendingAction(action: RestPendingAction): Hex | null {
  const encoder = action.action_type ? ACTION_ENCODERS[action.action_type] : undefined;
  if (!encoder || !action.parameters) return null;
  try {
    const { functionName, args } = encoder(action.parameters);
    return encodeFunctionData({
      abi: VAULT_V2_TIMELOCK_ABI,
      functionName,
      args,
    } as Parameters<typeof encodeFunctionData>[0]);
  } catch {
    return null;
  }
}

/**
 * Pending timelocked changes. REST `/pending-governance-actions` decodes each submitted
 * call (`action_type` + `parameters`); the calldata is rebuilt from those with
 * `encodeFunctionData`. A row REST could not decode (`unknown`) falls back to its submit
 * transaction's receipt, whose `Submit` events from this vault give the exact calldata.
 * `executableAt(data)` on chain then keeps only what is still pending (0 once applied or
 * revoked; the indexer can keep listing those) and is the countdown. Throws on any failed
 * read so a short list is never shown as whole.
 */
export async function fetchPendingConfigItems(
  vaultAddress: string,
  chainId: number
): Promise<PendingConfigItem[]> {
  const vault = getAddress(vaultAddress);
  const actions = await morphoRestList<RestPendingAction>(
    `/v0/vaults-v2/${morphoSelector(chainId, vault)}/pending-governance-actions`
  );
  if (actions.length === 0) return [];

  const submits = new Map<string, { data: Hex; txHash: string }>();
  const receiptHashes = new Set<string>();
  for (const action of actions) {
    const txHash = action.submitted_transaction_hash?.toLowerCase();
    if (!txHash) continue;
    const data = encodePendingAction(action);
    if (data) submits.set(data.toLowerCase(), { data, txHash });
    else receiptHashes.add(txHash);
  }

  const client = baseClient();
  const receipts = await Promise.all(
    [...receiptHashes].map((hash) => client.getTransactionReceipt({ hash: hash as Hex }))
  );
  for (const receipt of receipts) {
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== vault.toLowerCase()) continue;
      try {
        const event = decodeEventLog({ abi: VAULT_V2_TIMELOCK_ABI, data: log.data, topics: log.topics });
        if (event.eventName !== 'Submit') continue;
        const data = event.args.data;
        submits.set(data.toLowerCase(), { data, txHash: receipt.transactionHash });
      } catch {
        /* another event */
      }
    }
  }
  if (submits.size === 0) return [];

  const rows = [...submits.values()];
  const executableAt = await client.multicall({
    allowFailure: false,
    contracts: rows.map((row) => ({
      address: vault,
      abi: VAULT_V2_TIMELOCK_ABI,
      functionName: 'executableAt' as const,
      args: [row.data] as const,
    })),
  });

  const items: PendingConfigItem[] = [];
  rows.forEach((row, i) => {
    const validAt = Number(executableAt[i]);
    if (!(validAt > 0)) return;
    const call = decodeSubmittedCall(row.data);
    items.push({
      functionName: call?.functionName ?? row.data.slice(0, 10),
      data: row.data,
      txHash: row.txHash,
      validAt,
      decodedData: call?.decodedData ?? {},
    });
  });
  return items;
}
