export type TrafficReceipt = { httpRequests: number; unexpectedErrors: number; seconds: number; requestsPerSecond: number;
  p95Milliseconds: number; p99Milliseconds: number };

export function trafficQualified(receipt: TrafficReceipt): boolean {
  return receipt.unexpectedErrors === 0 && receipt.httpRequests === receipt.seconds * receipt.requestsPerSecond
    && receipt.p95Milliseconds <= 1000 && receipt.p99Milliseconds <= 2000;
}

export function campaignQualified(stages: Array<{ qualified: boolean }>): boolean {
  return stages.length === 9 && stages.every(stage => stage.qualified);
}
