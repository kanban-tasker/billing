// The acceptance seam remains typed for the test doubles. The hosted rule
// parser and any activation policy are absent from community builds.
export type StagingFaultRule = { ruleId: string; expiresAt: string } & (
  | { kind: 'checkout-rate-limit'; productCode: string; accountId: number; checkoutId: number; provider: 'stripe';
      sessionHash: string; retryAfterSeconds: number }
  | { kind: 'provider-recovery-pause'; providerEventId: number; provider: 'stripe' | 'google_play'; pauseSeconds: number }
);

/** Community builds do not support hosted fault injection. */
export class StagingFaultConfiguration {
  static read(
    environment: NodeJS.ProcessEnv, _publicUrl: string, _now = Date.now(), _topology: 'single' | 'multi' = 'single'
  ): StagingFaultRule | undefined {
    if (environment.BILLING_STAGING_ACCEPTANCE_RULE) {
      throw new Error('Hosted acceptance fault injection is unavailable in this build.');
    }
    return undefined;
  }
}
