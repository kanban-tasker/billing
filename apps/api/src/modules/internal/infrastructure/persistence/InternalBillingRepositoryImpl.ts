import { inject, injectable } from 'inversify';
import type { InternalBillingRepository } from '../../domain/InternalBillingRepository.js';
import { TYPES } from '../../../../di/types.js';
import { InternalBillingDao } from './InternalBillingDao.js';

@injectable()
export class InternalBillingRepositoryImpl implements InternalBillingRepository {
  constructor(@inject(TYPES.InternalBillingDao) private readonly dao: InternalBillingDao) {}

  async findProviderCustomerId(billingAccountId: number, provider: string): Promise<string | null> {
    const row = await this.dao.findProviderCustomer(billingAccountId, provider);
    return row ? String(row.provider_customer_id) : null;
  }

  async listProviderCustomers(billingAccountId: number): Promise<Array<{ provider: string; providerCustomerId: string }>> {
    const rows = await this.dao.listProviderCustomers(billingAccountId);
    return rows.map((row) => ({
      provider: String(row.provider),
      providerCustomerId: String(row.provider_customer_id)
    }));
  }

  createProviderCustomer(billingAccountId: number, provider: string, providerCustomerId: string): Promise<void> {
    return this.dao.createProviderCustomer({ billingAccountId, provider, providerCustomerId });
  }
}
