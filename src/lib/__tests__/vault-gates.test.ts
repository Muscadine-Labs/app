import { describe, expect, it } from 'vitest';
import { zeroAddress } from 'viem';
import { depositAccessNoticeKey, gatesOpenFrom, resolveDepositBlocked, resolveDepositEligibility } from '@/lib/vault-gates';
import { getRegistryVaultList } from '@/lib/vaults';

describe('deposit gates', () => {
  const vaults = getRegistryVaultList();
  const [first, second] = vaults;
  const a = first.address.toLowerCase();
  const b = second.address.toLowerCase();

  it('eligible only on a successful yes', () => {
    const eligible = resolveDepositEligibility(vaults, { [a]: true, [b]: false }, { [b]: true });
    expect(eligible.has(a)).toBe(true);
    expect(eligible.has(b)).toBe(true);
    expect(resolveDepositEligibility(vaults, undefined, undefined).size).toBe(0);
  });

  it('blocked only on a successful no; a failed read is never blocked', () => {
    expect(resolveDepositBlocked(vaults, { [a]: false }, { [a]: false }, true).has(a)).toBe(true);
    expect(resolveDepositBlocked(vaults, { [a]: false }, { [a]: true }, true).has(a)).toBe(false);
    expect(resolveDepositBlocked(vaults, { [a]: false }, undefined, true).has(a)).toBe(false);
    expect(resolveDepositBlocked(vaults, undefined, undefined, false).size).toBe(0);
    // No wallet connected: no "approved wallets only" warning yet.
    expect(resolveDepositBlocked(vaults, { [a]: false }, undefined, false).has(a)).toBe(false);
  });
});

describe('gatesOpenFrom', () => {
  it('treats an unset gate as open, a set gate as closed and a failed read as unknown', () => {
    const gate = '0x0000000000000000000000000000000000000abc';
    expect(gatesOpenFrom({ a: zeroAddress, b: gate, c: null })).toEqual({ a: true, b: false, c: null });
    expect(gatesOpenFrom(undefined)).toBeUndefined();
  });
});

describe('depositAccessNoticeKey', () => {
  it('changes with the wallet and the refused vaults, not their order', () => {
    const key = depositAccessNoticeKey('0xAb', new Set(['0x2', '0x1']));
    expect(key).toBe(depositAccessNoticeKey('0xab', new Set(['0x1', '0x2'])));
    expect(key).not.toBe(depositAccessNoticeKey('0xcd', new Set(['0x1', '0x2'])));
    expect(key).not.toBe(depositAccessNoticeKey('0xab', new Set(['0x1'])));
  });

  it('is null without a wallet or a refusal', () => {
    expect(depositAccessNoticeKey(undefined, new Set(['0x1']))).toBeNull();
    expect(depositAccessNoticeKey('0xab', new Set())).toBeNull();
  });
});
