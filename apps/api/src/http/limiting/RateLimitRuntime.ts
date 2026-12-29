import type { Store } from 'express-rate-limit';

export interface RateLimitRuntime {
  start(): Promise<void>;
  probe(): Promise<void>;
  shutdown(): Promise<void>;
  store(budget: string): Store;
  cleanup(signal?: AbortSignal): Promise<void>;
}
