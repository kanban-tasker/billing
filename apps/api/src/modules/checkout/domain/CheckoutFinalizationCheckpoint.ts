export interface CheckoutFinalizationCheckpoint {
  beforeFinalize(input: { productCode: string; accountId: number; checkoutId: number;
    provider: string; providerSessionId: string }): Promise<void>;
}
