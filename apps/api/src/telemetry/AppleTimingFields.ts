// Only these numeric fields may be exported. Never retain a transaction, account,
// request body, database statement or error in the timing context.
export const appleTimingFields = [
  'appleAdmissionMs', 'appleProofMs', 'appleMappingMs', 'appleAccountMs', 'appleBindingMs',
  'appleAuthorizationMs', 'appleRecoveryMs', 'appleSettlementMs', 'applePreparationMs',
  'appleTransactionOpenMs', 'appleChainLockMs', 'appleLifecycleMs', 'appleAllowanceMs',
  'appleFinalizationMs', 'appleCommitMs', 'applePurchaseMs', 'appleEnqueueMs',
  'appleTimelineMs', 'appleDeliveryMs', 'appleReceiptMs'
] as const;
export type AppleTimingField = typeof appleTimingFields[number];

const fields: ReadonlySet<string> = new Set(appleTimingFields);

export function isAppleTimingField(name: string): name is AppleTimingField {
  return fields.has(name);
}
