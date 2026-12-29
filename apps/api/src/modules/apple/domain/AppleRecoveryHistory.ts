export interface AppleRecoveryTransaction {
  transactionId?: string;
  originalTransactionId?: string;
  productId?: string;
  purchaseDate?: number;
  expiresDate?: number;
  price?: number;
  revocationDate?: number;
  isUpgraded?: boolean;
  inAppOwnershipType?: string;
  type?: string;
  subscriptionGroupIdentifier?: string;
  appAccountToken?: string;
  transactionReason?: string;
}

export interface RecoveryPeriod {
  transaction: string;
  product: string;
  start: number;
  end: number;
}

// Only a new purchase following an expired chain can authorize a new owner.
// Renewals carry that proof forward while every signed period remains continuous.
export function qualifyingRecoveryPeriods(current: AppleRecoveryTransaction, history: AppleRecoveryTransaction[],
  deletedAt: number | null): RecoveryPeriod[] {
  const periods = history.filter(tx => tx.originalTransactionId === current.originalTransactionId)
    .sort((a, b) => (a.purchaseDate ?? 0) - (b.purchaseDate ?? 0));
  const anchor = periods.map(tx => tx.transactionReason).lastIndexOf('PURCHASE');
  const purchase = periods[anchor];
  if (!purchase?.purchaseDate || (deletedAt !== null && (anchor < 1 || purchase.purchaseDate <= deletedAt)) ||
      periods.at(-1)?.transactionId !== current.transactionId || !current.appAccountToken) return [];
  if (periods.slice(0, anchor).some(tx => !tx.expiresDate || tx.expiresDate >= purchase.purchaseDate!)) return [];

  const eligible: RecoveryPeriod[] = [];
  for (const tx of periods.slice(anchor)) {
    const last = eligible.at(-1);
    if (!tx.transactionId || !tx.productId || !tx.purchaseDate || !tx.expiresDate || tx.expiresDate <= tx.purchaseDate ||
        !tx.price || tx.price <= 0 || tx.revocationDate || tx.isUpgraded || tx.inAppOwnershipType !== 'PURCHASED' ||
        tx.type !== 'Auto-Renewable Subscription' || tx.productId !== current.productId ||
        tx.subscriptionGroupIdentifier !== current.subscriptionGroupIdentifier ||
        tx.appAccountToken?.toLowerCase() !== current.appAccountToken.toLowerCase() ||
        (last && (tx.transactionReason !== 'RENEWAL' || tx.purchaseDate !== last.end))) return [];
    eligible.push({ transaction: tx.transactionId, product: tx.productId, start: tx.purchaseDate, end: tx.expiresDate });
  }
  return eligible;
}
