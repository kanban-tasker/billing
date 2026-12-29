import type { ProviderEventClaim, ProviderEventOutcome, ProviderEventRetry } from './ProviderEventClaim.js';
import type { ProviderEventCreateInput } from '../application/ProviderEventDtos.js';

export interface ProviderEventRepository {
  listRecent(): Promise<unknown[]>;
  listFailed(): Promise<Array<Record<string, unknown>>>;
  findById(id: number): Promise<Record<string, unknown> | undefined>;
  find(provider: string, providerEventId: string, providerEnvironment?: string): Promise<Record<string, unknown> | undefined>;
  create(input: ProviderEventCreateInput): Promise<number>;
  claim(id: number, triggeredBy: string, manual: boolean): Promise<ProviderEventClaim | undefined>;
  renew(claim: ProviderEventClaim): Promise<boolean>;
  finish(claim: ProviderEventClaim, status: ProviderEventOutcome, metadata?: unknown, error?: unknown, retry?: ProviderEventRetry): Promise<boolean>;
  recoverDue(providers: string[], limit: number): Promise<number>;
  listAttempts(providerEventRowId: number): Promise<unknown[]>;
}
