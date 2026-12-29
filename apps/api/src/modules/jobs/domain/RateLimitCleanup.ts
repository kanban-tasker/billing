export interface RateLimitCleanup {
  cleanup(signal?: AbortSignal): Promise<void>;
}
