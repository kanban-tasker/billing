export interface GooglePlayOptions {
  enabled: boolean;
  packageName: string;
  reconciliation: {
    batchSize: number;
    voidedLookbackHours: number;
  };
}
