'use client';

import { useQuery } from '@tanstack/react-query';
import { useConnection } from 'wagmi';
import { BASE_CHAIN_ID } from '@/lib/constants';
import type { PeriodEarnings } from '@/lib/interest-utils';

/**
 * The connected wallet's earnings in a vault for the past week, month, year and all time.
 * `sharesRaw` is in the key so a deposit or withdraw refetches; `enabled` waits for it.
 */
export function useVaultPeriodEarnings(
  vaultAddress: string,
  sharesRaw: string | undefined,
  enabled: boolean
) {
  const { address } = useConnection();
  return useQuery({
    queryKey: ['vault-period-earnings', vaultAddress, address, sharesRaw],
    queryFn: async ({ signal }): Promise<PeriodEarnings> => {
      const params = new URLSearchParams({
        userAddress: address!,
        chainId: String(BASE_CHAIN_ID),
      });
      const response = await fetch(`/api/vault/v2/${vaultAddress}/period-earnings?${params}`, {
        signal,
      });
      if (!response.ok) throw new Error('Failed to load period earnings');
      return (await response.json()).earnings;
    },
    enabled: enabled && Boolean(address),
    staleTime: 60_000,
    retry: 1,
  });
}
