import type { BillingJob } from '../../jobs/domain/JobQueue.js';

export type AppleStatusTarget = {
  productCode: string;
  billingAccountId: number;
  chainId: string;
  environment: 'sandbox' | 'production';
};

export type AppleStatusOptions = {
  enabled: boolean;
  staging: boolean;
  mode: string;
  enforceTestPurchases: boolean;
  batchSize: number;
};

export interface AppleStatusQueue {
  schedule(environments: AppleStatusTarget['environment'][], limit: number): Promise<number>;
  target(job: BillingJob, environments: AppleStatusTarget['environment'][]): Promise<AppleStatusTarget | null>;
}
