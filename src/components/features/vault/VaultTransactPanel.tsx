'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Image from 'next/image';
import { MorphoVaultData, getVaultLogo } from '@/types/vault';
import { Button, Modal } from '@/components/ui';
import { TransactionFlow, TransactionProgressBar } from '@/components/features/transactions';
import {
  useScopedVaultTransaction,
  type VaultTransactionTab,
} from '@/hooks/useScopedVaultTransaction';
import {
  formatAssetAmount,
  formatAssetBalance,
  formatCurrency,
  formatPercentage,
  formatVaultDetailTokenAmount,
} from '@/lib/formatter';
import { usePrices } from '@/contexts/PriceContext';
import { ACCESS_REQUEST_EMAIL, DEPOSIT_GATE_MESSAGE } from '@/lib/vault-gates';
import { ConnectButton } from '@/components/features/wallet';
import { parseTransactionAmount } from '@/lib/liquidity-utils';
import {
  buildPastEarningsRows,
  hasNoEarnings,
  buildProjectedEarningsRows,
  type PeriodEarnings,
} from '@/lib/interest-utils';

type RewardsMode = 'past' | 'future';

interface VaultTransactPanelProps {
  vaultData: MorphoVaultData;
  initialTab: VaultTransactionTab;
  onTabChange: (tab: VaultTransactionTab) => void;
  positionDecimals: number;
  /** Null while the on-chain balance is still loading. */
  currentAssetsRaw: bigint | null;
  /** Morpho's earnings per past period; null while loading or when the read failed. */
  pastEarnings: PeriodEarnings | null;
  pastEarningsLoading: boolean;
  assetPriceUsd: number;
  isConnected: boolean;
  canDeposit: boolean;
  /** A successful gate read says this wallet cannot deposit. */
  depositGateBlocked: boolean;
}

/** The gate message with its email turned into a mailto link (one source: `DEPOSIT_GATE_MESSAGE`). */
const [GATE_MESSAGE_BEFORE_EMAIL, GATE_MESSAGE_AFTER_EMAIL] =
  DEPOSIT_GATE_MESSAGE.split(ACCESS_REQUEST_EMAIL);

function amountUsdValue(amount: string, priceUsd: number | null): number {
  const parsed = parseFloat(amount);
  if (!Number.isFinite(parsed) || parsed <= 0 || !priceUsd || priceUsd <= 0) return 0;
  return parsed * priceUsd;
}

function StatsRow({
  label,
  value,
  icon,
}: {
  label: ReactNode;
  value: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <div className="flex items-center gap-2 min-w-0 text-sm text-[var(--foreground-secondary)]">
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className="text-sm font-medium text-[var(--foreground)] tabular-nums shrink-0 text-right">
        {value}
      </div>
    </div>
  );
}

export function VaultTransactPanel({
  vaultData,
  initialTab: requestedTab,
  onTabChange,
  positionDecimals,
  currentAssetsRaw,
  pastEarnings,
  pastEarningsLoading,
  assetPriceUsd,
  isConnected,
  canDeposit,
  depositGateBlocked: gateBlocked,
}: VaultTransactPanelProps) {
  const { priceForVault } = usePrices();
  // A wallet the vault's gate refuses only gets the withdraw form.
  const initialTab: VaultTransactionTab = gateBlocked ? 'withdraw' : requestedTab;
  const [rewardsModeOverride, setRewardsModeOverride] = useState<RewardsMode | null>(
    null
  );
  const tx = useScopedVaultTransaction({
    vaultAddress: vaultData.address,
    vaultName: vaultData.name,
    vaultSymbol: vaultData.symbol,
    isOpen: true,
    initialTab,
  });

  const { status, effectiveActiveTab, handleTabChange } = tx;
  const reviewOpen = status !== 'idle';
  const reviewTitle =
    status === 'success' ? 'Transaction confirmed' : 'Review transaction';

  useEffect(() => {
    if (status !== 'idle') return;
    if (effectiveActiveTab === initialTab) return;
    handleTabChange(initialTab);
  }, [initialTab, status, effectiveActiveTab, handleTabChange]);

  const handleTabClick = (tab: VaultTransactionTab) => {
    if (reviewOpen) return;
    handleTabChange(tab);
    onTabChange(tab);
  };

  const handleSuccessComplete = () => {
    tx.handleResetToIdle();
  };

  const handleReviewClose = () => {
    if (!tx.canClose) return;
    tx.handleResetToIdle();
  };

  const vaultClosed = vaultData.status === 'paused' || vaultData.status === 'deprecated';
  const depositsDisabled = !canDeposit || vaultClosed;

  const inputUsd = amountUsdValue(tx.amount, priceForVault(vaultData.address));

  const availableLabel = useMemo(() => {
    const symbol = tx.derivedAsset?.symbol || vaultData.symbol;
    if (tx.maxAmount === null || tx.isWithdrawMaxLoading) return `0.00 ${symbol}`;
    return formatAssetBalance(tx.maxAmount, symbol, undefined, true);
  }, [tx.derivedAsset?.symbol, tx.maxAmount, tx.isWithdrawMaxLoading, vaultData.symbol]);

  const positionKnown = currentAssetsRaw !== null;
  const positionAssets = currentAssetsRaw ?? BigInt(0);

  const pastRows = useMemo(
    () =>
      pastEarnings
        ? buildPastEarningsRows({
            earnings: pastEarnings,
            decimals: positionDecimals,
            assetPriceUsd,
          })
        : [],
    [assetPriceUsd, pastEarnings, positionDecimals]
  );
  // Nothing held and nothing ever earned: say so instead of four zero rows.
  const neverEarned = positionAssets <= BigInt(0) && !!pastEarnings && hasNoEarnings(pastEarnings);

  // Until the balance loads, stay on Past so a holder does not see Future flash first.
  const rewardsMode: RewardsMode =
    rewardsModeOverride ??
    (!positionKnown || positionAssets > BigInt(0) ? 'past' : 'future');

  const futureProjection = useMemo(() => {
    const decimals = tx.derivedAsset?.decimals ?? positionDecimals;
    const typedRaw = parseTransactionAmount(
      tx.amount.trim().replace(/\.$/, ''),
      decimals
    );
    let projectedAssets = positionAssets;
    if (typedRaw > BigInt(0)) {
      if (tx.effectiveActiveTab === 'deposit') {
        projectedAssets = positionAssets + typedRaw;
      } else if (positionAssets > typedRaw) {
        projectedAssets = positionAssets - typedRaw;
      } else {
        projectedAssets = BigInt(0);
      }
    }
    const rows = buildProjectedEarningsRows({
      currentAssetsRaw: projectedAssets,
      netApy: vaultData.apy,
      decimals: positionDecimals,
      assetPriceUsd,
    });
    return { typedRaw, rows };
  }, [
    assetPriceUsd,
    positionAssets,
    positionDecimals,
    tx.amount,
    tx.derivedAsset?.decimals,
    tx.effectiveActiveTab,
    vaultData.apy,
  ]);
  const futureRows = futureProjection.rows;
  const includesTypedAmount = futureProjection.typedRaw > BigInt(0);

  const logo = getVaultLogo(vaultData.symbol);
  const isDepositTab = tx.effectiveActiveTab === 'deposit';
  const actionLabel = isDepositTab ? 'Deposit' : 'Withdraw';
  const actionDisabled =
    reviewOpen ||
    (depositsDisabled && isDepositTab) ||
    tx.depositCapFull ||
    tx.isCheckingDepositCap ||
    !tx.fromAccount ||
    !tx.toAccount ||
    !tx.derivedAsset ||
    !tx.hasValidAmount ||
    tx.blockContinueForBalance;

  // While the review popup is open the form behind it is frozen, but balances and
  // deposit caps refresh as soon as the transaction lands. The amount still in
  // the input then reads as "over balance" / "over cap" behind the popup even
  // though nothing is wrong, so amount warnings only show while the form is in use.
  // The send path re-checks balance and caps itself.
  const showAmountWarnings = !reviewOpen;

  const ctaLabel = reviewOpen
    ? actionLabel
    : depositsDisabled && isDepositTab
      ? 'Deposits are disabled'
      : tx.depositCapFull
        ? 'Deposit cap reached'
        : tx.isCheckingDepositCap
          ? 'Checking…'
          : actionLabel;

  const formatDepositCap = (raw: bigint) =>
    formatAssetAmount(
      raw,
      tx.derivedAsset?.decimals ?? positionDecimals,
      tx.derivedAsset?.symbol || vaultData.symbol
    );

  const tabClass = (active: boolean) =>
    `px-3 py-1.5 rounded-md text-sm font-medium transition-colors cursor-pointer ${
      active
        ? 'bg-[var(--surface-elevated)] text-[var(--foreground)] border border-[var(--border)] shadow-sm'
        : 'text-[var(--foreground-secondary)] hover:text-[var(--foreground)]'
    }`;

  return (
    <div className="w-full flex flex-col gap-3">
      <div className="flex items-center gap-1">
            {!gateBlocked && (
              <button
                type="button"
                onClick={() => handleTabClick('deposit')}
                className={tabClass(tx.effectiveActiveTab === 'deposit')}
              >
                Deposit
              </button>
            )}
            <button
              type="button"
              onClick={() => handleTabClick('withdraw')}
              className={tabClass(tx.effectiveActiveTab === 'withdraw')}
            >
              Withdraw
            </button>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
            <div className="flex items-center justify-between gap-2 mb-3">
              <p className="text-sm text-[var(--foreground-secondary)]">
                {tx.effectiveActiveTab === 'deposit' ? 'Deposit' : 'Withdraw'} {vaultData.symbol}
              </p>
              <div className="flex items-center gap-2">
                <Image
                  src={logo}
                  alt={vaultData.symbol}
                  width={22}
                  height={22}
                  className="rounded-full shrink-0"
                />
              </div>
            </div>

            <input
              type="text"
              inputMode="decimal"
              value={tx.amount}
              onChange={(e) => tx.handleAmountChange(e.target.value)}
              placeholder="0.00"
              disabled={reviewOpen}
              className="w-full bg-transparent text-3xl font-semibold text-[var(--foreground)] placeholder-[var(--foreground-muted)] outline-none tabular-nums disabled:opacity-60"
            />

            <div className="flex items-center justify-between gap-2 mt-3">
              <p className="text-sm text-[var(--foreground-muted)] tabular-nums">
                {formatCurrency(inputUsd)}
              </p>
              <div className="flex items-center gap-2 min-w-0">
                <p className="text-sm text-[var(--foreground-muted)] truncate tabular-nums">
                  {availableLabel}
                </p>
                <button
                  type="button"
                  onClick={tx.calculateMaxAmount}
                  disabled={tx.maxAmount === null || tx.isWithdrawMaxLoading}
                  className="text-sm font-medium text-[var(--foreground-secondary)] hover:text-[var(--foreground)] disabled:text-[var(--foreground-muted)] disabled:cursor-not-allowed cursor-pointer"
                >
                  MAX
                </button>
              </div>
            </div>

            {showAmountWarnings && tx.exceedsBalance && (
              <p className="mt-2 text-xs text-[var(--warning)]">
                Amount exceeds available balance.
              </p>
            )}
            {gateBlocked && !vaultClosed && isConnected && !reviewOpen && (
              <p className="mt-2 text-xs text-[var(--foreground-muted)]">
                {GATE_MESSAGE_BEFORE_EMAIL}
                <a
                  href={`mailto:${ACCESS_REQUEST_EMAIL}`}
                  className="underline hover:text-[var(--foreground)]"
                >
                  {ACCESS_REQUEST_EMAIL}
                </a>
                {GATE_MESSAGE_AFTER_EMAIL}
              </p>
            )}
            {showAmountWarnings && tx.depositCapFull && !depositsDisabled && (
              <p className="mt-2 text-xs text-[var(--warning)]">
                This vault is at its deposit cap right now. Try again later, or contact {ACCESS_REQUEST_EMAIL}.
              </p>
            )}
            {showAmountWarnings && tx.exceedsDepositCap && tx.depositCapRaw !== null && !tx.depositCapFull && (
              <p className="mt-2 text-xs text-[var(--warning)]">
                This is above the vault&apos;s current deposit cap. The most it can accept right
                now is {formatDepositCap(tx.depositCapRaw)}. Pressing Deposit lowers your amount to
                that.
              </p>
            )}
            {showAmountWarnings && tx.depositCapAppliedRaw !== null && (
              <p className="mt-2 text-xs text-[var(--warning)]">
                Lowered to {formatDepositCap(tx.depositCapAppliedRaw)}, the most this vault can
                accept right now because of its deposit caps. Contact {ACCESS_REQUEST_EMAIL} for more information.
              </p>
            )}
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2">
            <StatsRow
              label="Network"
              icon={
                <span
                  className="w-3.5 h-3.5 rounded-sm shrink-0 bg-[var(--primary)]"
                  aria-hidden
                />
              }
              value="Base"
            />
            <StatsRow label="APY" value={formatPercentage(vaultData.apy) || '—'} />

            <div className="flex items-center gap-1 pt-2 mt-1 border-t border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => setRewardsModeOverride('past')}
                className={tabClass(rewardsMode === 'past')}
              >
                Past rewards
              </button>
              <button
                type="button"
                onClick={() => setRewardsModeOverride('future')}
                className={tabClass(rewardsMode === 'future')}
              >
                Future rewards
              </button>
            </div>

            {rewardsMode === 'past' ? (
              isConnected && (!positionKnown || pastEarningsLoading) ? (
                <p className="py-2 text-xs text-[var(--foreground-muted)]">Loading rewards…</p>
              ) : (
              <>
                {(neverEarned ? [] : pastRows).map((row) => (
                  <StatsRow
                    key={row.label}
                    label={row.label}
                    value={
                      row.raw === null ? (
                        '—'
                      ) : (
                      <span className="flex flex-col items-end">
                        <span>
                          {formatVaultDetailTokenAmount(
                            row.raw.toString(),
                            positionDecimals,
                            vaultData.symbol
                          )}
                        </span>
                        <span className="text-xs font-normal text-[var(--foreground-muted)]">
                          {formatCurrency(Math.max(0, row.usd))}
                        </span>
                      </span>
                      )
                    }
                  />
                ))}
                <p className="pb-2 text-[10px] text-[var(--foreground-muted)] leading-relaxed">
                  {!isConnected
                    ? 'Connect a wallet to see past rewards.'
                    : !pastEarnings
                      ? 'Past rewards could not be loaded. Try again in a moment.'
                      : neverEarned
                        ? 'No rewards earned in this vault yet.'
                        : 'Periods start at midnight UTC.'}
                </p>
              </>
              )
            ) : (
              <>
                {futureRows.map((row) => (
                  <StatsRow
                    key={row.label}
                    label={row.label}
                    value={
                      <span className="flex flex-col items-end">
                        <span>
                          {formatVaultDetailTokenAmount(
                            row.raw.toString(),
                            positionDecimals,
                            vaultData.symbol
                          )}
                        </span>
                        <span className="text-xs font-normal text-[var(--foreground-muted)]">
                          {formatCurrency(Math.max(0, row.usd))}
                        </span>
                      </span>
                    }
                  />
                ))}
                <p className="pb-2 text-[10px] text-[var(--foreground-muted)] leading-relaxed">
                  {includesTypedAmount
                    ? tx.effectiveActiveTab === 'deposit'
                      ? 'Includes this deposit, if current net APY holds. Not a guarantee.'
                      : 'After this withdrawal, if current net APY holds. Not a guarantee.'
                    : 'If current net APY holds. Estimates are not a guarantee.'}
                </p>
              </>
            )}
          </div>

          {!isConnected ? (
            <div className="flex justify-center">
              <ConnectButton />
            </div>
          ) : (
            <Button
              onClick={tx.handleStartTransaction}
              disabled={actionDisabled}
              variant="primary"
              size="lg"
              fullWidth
              className="min-h-11 rounded-xl"
            >
              {ctaLabel}
            </Button>
          )}

      <Modal
        isOpen={reviewOpen}
        onClose={handleReviewClose}
        title={reviewTitle}
        showCloseButton={tx.canClose}
        closeOnOverlayClick={tx.canClose}
        closeOnEscape={tx.canClose}
        layout="sheet"
        panelClassName="max-w-md max-h-[min(92dvh,720px)] bg-[var(--background)] border-[var(--border-subtle)] sm:max-w-md sm:max-h-[90vh]"
        headerClassName="px-4 py-3 sm:px-4 sm:py-3 border-[var(--border-subtle)]/80 bg-[var(--background)] shrink-0"
        titleClassName="text-base font-semibold truncate pr-2"
        contentClassName="px-4 py-4 sm:px-4 sm:py-4 bg-[var(--background)] pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-4"
      >
        <div className="space-y-3">
          <TransactionProgressBar
            steps={tx.getProgressSteps()}
            isSuccess={tx.status === 'success'}
            compact
          />
          <TransactionFlow
            embedded
            onSuccessComplete={handleSuccessComplete}
            onReturnToIdle={tx.handleReturnToIdle}
          />
        </div>
      </Modal>
    </div>
  );
}
