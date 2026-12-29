// A permission for a prior missed period must never enable a new checkout.
export const missedTestReasonPrefix = 'apple_missed_';

export interface ReviewAccessOptions {
  apple: {
    verificationMode: 'sandbox' | 'production' | 'dual';
    recoveryEnvironment?: 'disabled' | 'sandbox' | 'production' | 'dual';
    bundleId: string;
  };
  testPurchaseAuthorizationMode: 'disabled' | 'audit' | 'enforce';
}
