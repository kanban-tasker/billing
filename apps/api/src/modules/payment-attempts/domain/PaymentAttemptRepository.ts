import type { PaymentAttemptDto } from '@billing/types';
import type { PaymentAttemptFilters, PaymentAttemptInput } from '../application/PaymentAttemptDtos.js';

export interface PaymentAttemptRepository {
  list(filters?: PaymentAttemptFilters): Promise<PaymentAttemptDto[]>;
  upsert(input: PaymentAttemptInput): Promise<PaymentAttemptDto>;
}
