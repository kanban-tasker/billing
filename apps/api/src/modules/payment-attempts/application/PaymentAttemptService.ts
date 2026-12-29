import { inject, injectable } from 'inversify';
import type { PaymentAttemptDto } from '@billing/types';
import { TYPES } from '../../../di/types.js';
import type { PaymentAttemptFilters, PaymentAttemptInput } from './PaymentAttemptDtos.js';
import type { PaymentAttemptRepository } from '../domain/PaymentAttemptRepository.js';

@injectable()
export class PaymentAttemptService {
  constructor(@inject(TYPES.PaymentAttemptRepository) private readonly attempts: PaymentAttemptRepository) {}

  list(filters?: PaymentAttemptFilters): Promise<PaymentAttemptDto[]> {
    return this.attempts.list(filters);
  }

  upsert(input: PaymentAttemptInput): Promise<PaymentAttemptDto> {
    return this.attempts.upsert(input);
  }
}
