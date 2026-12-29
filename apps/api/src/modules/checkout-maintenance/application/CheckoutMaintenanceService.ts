import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { CheckoutSessionRepository } from '../../checkout/domain/CheckoutSessionRepository.js';

@injectable()
export class CheckoutMaintenanceService {
  constructor(@inject(TYPES.CheckoutSessionRepository) private readonly sessions: CheckoutSessionRepository) {}

  list(filters?: { productCode?: string | undefined; status?: string | undefined; externalAccountId?: string | undefined; search?: string | undefined }) {
    return this.sessions.list(filters);
  }

  markExpiredCandidates(now = new Date()): Promise<number> {
    return this.sessions.markExpiredCandidates(now);
  }
}
