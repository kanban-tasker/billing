import { inject, injectable } from 'inversify';
import type { PaymentAttemptDto } from '@billing/types';
import { TYPES } from '../../../../di/types.js';
import { toPaymentAttempt } from '../../../shared/mappers.js';
import type { PaymentAttemptFilters, PaymentAttemptInput } from '../../application/PaymentAttemptDtos.js';
import type { PaymentAttemptRepository } from '../../domain/PaymentAttemptRepository.js';
import { PaymentAttemptDao } from './PaymentAttemptDao.js';

@injectable()
export class PaymentAttemptRepositoryImpl implements PaymentAttemptRepository {
  constructor(@inject(TYPES.PaymentAttemptDao) private readonly dao: PaymentAttemptDao) {}

  async list(filters?: PaymentAttemptFilters): Promise<PaymentAttemptDto[]> {
    return (await this.dao.list(filters)).map(toPaymentAttempt);
  }

  async upsert(input: PaymentAttemptInput): Promise<PaymentAttemptDto> {
    return toPaymentAttempt(await this.dao.upsert(input));
  }
}
