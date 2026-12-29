import type { ProviderEventClaim } from './ProviderEventClaim.js';

export interface ProviderEventCheckpoint {
  beforeProviderEvent(claim: ProviderEventClaim): Promise<void>;
}
