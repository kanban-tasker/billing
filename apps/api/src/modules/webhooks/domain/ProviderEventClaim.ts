import type { WorkLease } from '../../jobs/domain/WorkLease.js';
export interface ProviderEventClaim {
  id: number;
  attemptRecordId: number;
  row: Record<string, unknown>;
  lease: WorkLease;
  triggeredBy: string;
  attempt: number;
  cycle: number;
}
export type ProviderEventOutcome = 'processed' | 'failed' | 'deferred';
export interface ProviderEventExecutionContext {
  run<T>(claim: ProviderEventClaim, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  current(): ProviderEventClaim | undefined;
}

export interface ProviderEventRetry { terminal?: boolean; retryAfterMs?: number | undefined; }
