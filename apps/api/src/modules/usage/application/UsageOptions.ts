export interface UsageOptions {
  enabled: boolean;
  defaultMeter: string;
  reservationTtlSeconds: number;
  metronomeIngestBatchSize: number;
  metronomeFlushIntervalMs: number;
  retryBackoffMs: number;
}
