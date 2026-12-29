export interface InternalBillingRepository {
  findProviderCustomerId(billingAccountId: number, provider: string): Promise<string | null>;
  listProviderCustomers(billingAccountId: number): Promise<Array<{ provider: string; providerCustomerId: string }>>;
  createProviderCustomer(billingAccountId: number, provider: string, providerCustomerId: string): Promise<void>;
}
