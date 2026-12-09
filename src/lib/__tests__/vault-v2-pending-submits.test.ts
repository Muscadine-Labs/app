import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toFunctionSelector } from 'viem';
import { capTypeFromIdData, decodeSubmittedCall, encodePendingAction } from '@/lib/vault-v2-pending-submits';
import pendingFixtures from './fixtures-pending-governance.json';
import { mapVaultV2Pending } from '@/lib/vault-v2-pending';

const abi = parseAbi([
  'function increaseAbsoluteCap(bytes idData, uint256 newAbsoluteCap)',
  'function setPerformanceFee(uint256 newPerformanceFee)',
  'function abdicate(bytes4 selector)',
]);
const TOKEN = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
const idData = encodeAbiParameters([{ type: 'string' }, { type: 'address' }], ['collateralToken', TOKEN]);

describe('decodeSubmittedCall', () => {
  it('decodes a cap raise into the fields mapVaultV2Pending reads', () => {
    const data = encodeFunctionData({ abi, functionName: 'increaseAbsoluteCap', args: [idData, BigInt(7)] });
    expect(decodeSubmittedCall(data)).toEqual({
      functionName: 'increaseAbsoluteCap',
      decodedData: { cap: '7', config: { id: keccak256(idData), type: 'Collateral' } },
    });
  });

  it('names the function an abdication gives up', () => {
    const data = encodeFunctionData({
      abi,
      functionName: 'abdicate',
      args: [toFunctionSelector('setPerformanceFee(uint256)')],
    });
    expect(decodeSubmittedCall(data)?.decodedData).toEqual({ functionName: 'setPerformanceFee' });
  });

  it('feeds mapVaultV2Pending the same way Morpho GraphQL did', () => {
    const data = encodeFunctionData({ abi, functionName: 'setPerformanceFee', args: [BigInt(1e17)] });
    const call = decodeSubmittedCall(data)!;
    const [change] = mapVaultV2Pending({
      performanceFee: 0.05,
      pendingConfigs: { items: [{ ...call, data, txHash: '0x1', validAt: 100 }] },
    });
    expect(change).toMatchObject({ direction: 'add', title: 'Set the performance fee to 10%', validAt: 100 });
  });

  it('returns null for calldata it cannot decode', () => {
    expect(decodeSubmittedCall('0xdeadbeef')).toBeNull();
    expect(capTypeFromIdData('0x12')).toBeNull();
  });
});

describe('decodeSubmittedCall management fee', () => {
  it('turns the per-second WAD calldata into a yearly WAD (2%/yr reads as 2%)', async () => {
    const { encodeFunctionData, parseAbi } = await import('viem');
    const perSecond = BigInt(Math.round((0.02 / 31_536_000) * 1e18));
    const data = encodeFunctionData({
      abi: parseAbi(['function setManagementFee(uint256 newManagementFee)']),
      args: [perSecond],
    });
    const decoded = decodeSubmittedCall(data);
    expect(Number(decoded?.decodedData.managementFee) / 1e18).toBeCloseTo(0.02, 6);
  });
});

describe('encodePendingAction', () => {
  // Real Base pending actions (REST rows) with the `Submit` calldata from their receipts.
  it.each(pendingFixtures.map((f) => [f.action_type, f] as const))(
    'rebuilds the %s calldata byte for byte',
    (_type, fixture) => {
      const data = encodePendingAction({
        submitted_transaction_hash: fixture.txHash,
        action_type: fixture.action_type,
        parameters: fixture.parameters,
      });
      expect(data).not.toBeNull();
      expect(fixture.submits.map((s) => s.toLowerCase())).toContain(data!.toLowerCase());
    }
  );

  const ADDR = '0x3F32bC09d41eE699844F8296e806417D6bf61Bba';
  const SEL = toFunctionSelector('setPerformanceFee(uint256)');
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['set_is_allocator', { account: ADDR, is_allocator: true }, 'setIsAllocator'],
    ['set_receive_shares_gate', { new_gate: ADDR }, 'setReceiveSharesGate'],
    ['set_send_shares_gate', { new_gate: ADDR }, 'setSendSharesGate'],
    ['set_receive_assets_gate', { new_gate: ADDR }, 'setReceiveAssetsGate'],
    ['set_send_assets_gate', { new_gate: ADDR }, 'setSendAssetsGate'],
    ['set_adapter_registry', { new_adapter_registry: ADDR }, 'setAdapterRegistry'],
    ['add_adapter', { adapter: ADDR }, 'addAdapter'],
    ['remove_adapter', { adapter: ADDR }, 'removeAdapter'],
    ['increase_timelock', { selector: SEL, new_duration_seconds: '604800' }, 'increaseTimelock'],
    ['decrease_timelock', { selector: SEL, new_duration_seconds: '0' }, 'decreaseTimelock'],
    ['abdicate', { selector: SEL }, 'abdicate'],
    ['set_performance_fee', { new_fee_wad: '100000000000000000' }, 'setPerformanceFee'],
    ['set_management_fee', { new_fee_wad: '317097919' }, 'setManagementFee'],
    ['set_performance_fee_recipient', { new_recipient: ADDR }, 'setPerformanceFeeRecipient'],
    ['set_management_fee_recipient', { new_recipient: ADDR }, 'setManagementFeeRecipient'],
    ['increase_absolute_cap', { id_data: idData, new_absolute_cap: '1000000' }, 'increaseAbsoluteCap'],
    ['increase_relative_cap', { id_data: idData, new_relative_cap_wad: '500000000000000000' }, 'increaseRelativeCap'],
    ['set_force_deallocate_penalty', { adapter: ADDR, new_penalty_wad: '1000000000000000' }, 'setForceDeallocatePenalty'],
  ];

  it.each(cases)('encodes %s as %s', (action_type, parameters, functionName) => {
    const data = encodePendingAction({ action_type, parameters });
    expect(data).not.toBeNull();
    expect(decodeSubmittedCall(data!)?.functionName).toBe(functionName);
  });

  it('returns null for rows REST could not decode, so the receipt is read instead', () => {
    expect(encodePendingAction({ action_type: 'unknown', parameters: null })).toBeNull();
    expect(encodePendingAction({ action_type: 'set_new_thing', parameters: { x: 1 } })).toBeNull();
    expect(encodePendingAction({ action_type: 'add_adapter', parameters: { adapter: 'not-an-address' } })).toBeNull();
    expect(encodePendingAction({ action_type: 'increase_absolute_cap', parameters: { id_data: idData } })).toBeNull();
  });
});
