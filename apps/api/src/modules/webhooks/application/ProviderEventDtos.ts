export interface ProviderEventCreateInput {
  provider: string;
  providerEnvironment?: 'default' | 'production' | 'sandbox' | 'test' | null | undefined;
  providerEventId: string;
  eventType: string;
  payload: unknown;
  recoveryNotBefore?: Date | undefined;
}

export interface ProviderEventAttemptInput {
  providerEventRowId: number;
  triggeredBy: string;
  status: string;
  errorMessage?: string | null | undefined;
  metadata?: unknown;
}
