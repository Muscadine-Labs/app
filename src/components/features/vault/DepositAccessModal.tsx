'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useConnection } from 'wagmi';
import { Button, Modal } from '@/components/ui';
import { useAdvisoryAgreement } from '@/contexts/AdvisoryAgreementContext';
import { useExplorerVaults } from '@/contexts/ExplorerVaultsContext';
import { useTransactionState } from '@/contexts/TransactionContext';
import { useVaultData } from '@/contexts/VaultDataContext';
import { useVaultDepositGates } from '@/hooks/useVaultDepositGates';
import {
  ACCESS_REQUEST_EMAIL,
  DEPOSIT_ACCESS_NOTICE_STORAGE_KEY,
  depositAccessNoticeKey,
} from '@/lib/vault-gates';
import { preferredVaultName } from '@/lib/vault-utils';

function readClosedKey(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(DEPOSIT_ACCESS_NOTICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Tells a connected wallet once which vaults refuse its deposits. Only successful gate reads
 * count (`blockedVaultAddresses`), so a failed read never opens it.
 */
export function DepositAccessModal() {
  const router = useRouter();
  const { address } = useConnection();
  const { blockedVaultAddresses, isResolving } = useVaultDepositGates();
  const { explorerRegistryVaults } = useExplorerVaults();
  const { getVaultData } = useVaultData();
  const { shouldShowModal: termsOpen } = useAdvisoryAgreement();
  const { status } = useTransactionState();
  const [closedKey, setClosedKey] = useState(readClosedKey);

  const noticeKey = isResolving ? null : depositAccessNoticeKey(address, blockedVaultAddresses);
  const isOpen = noticeKey !== null && noticeKey !== closedKey && !termsOpen && status === 'idle';

  const close = () => {
    if (!noticeKey) return;
    setClosedKey(noticeKey);
    try {
      localStorage.setItem(DEPOSIT_ACCESS_NOTICE_STORAGE_KEY, noticeKey);
    } catch {
      // Storage unavailable: stays closed until the page reloads.
    }
  };

  const blocked = explorerRegistryVaults.filter((vault) =>
    blockedVaultAddresses.has(vault.address.toLowerCase())
  );
  const all = blocked.length === explorerRegistryVaults.length;

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title="Deposits need approval"
      closeOnOverlayClick
      layout="sheet"
      panelClassName="sm:max-w-md"
    >
      <div className="space-y-4 text-sm text-[var(--foreground-secondary)]">
        <p>
          {all
            ? 'This wallet is not approved to deposit into any of our vaults:'
            : `This wallet is not approved to deposit into ${blocked.length} of our ${explorerRegistryVaults.length} vaults:`}
        </p>
        <ul className="space-y-1 font-medium text-[var(--foreground)]">
          {blocked.map((vault) => (
            <li key={vault.address}>
              {preferredVaultName(getVaultData(vault.address)?.name, vault.name, vault.address)}
            </li>
          ))}
        </ul>
        <p>You can still look at every vault, see your positions and withdraw.</p>
        <p>
          To request access, email{' '}
          <a href={`mailto:${ACCESS_REQUEST_EMAIL}`} className="underline hover:text-[var(--foreground)]">
            {ACCESS_REQUEST_EMAIL}
          </a>
          .
        </p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button variant="primary" onClick={close} fullWidth>
            Continue
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              close();
              router.push('/vaults');
            }}
            fullWidth
          >
            View vaults
          </Button>
        </div>
      </div>
    </Modal>
  );
}
