import type { RecoverableCheckout } from '../../domain/CheckoutCreation.js';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { toCheckoutSession } from '../../../shared/mappers.js';
import type {
  CheckoutSessionCreateInput,
  CheckoutSessionProviderUpdate,
  CheckoutSessionRepository
} from '../../domain/CheckoutSessionRepository.js';
import { CheckoutSessionDao } from './CheckoutSessionDao.js';

@injectable()
export class CheckoutSessionRepositoryImpl implements CheckoutSessionRepository {
  constructor(@inject(TYPES.CheckoutSessionDao) private readonly dao: CheckoutSessionDao) {}

  async findRecoverable(id: number): Promise<RecoverableCheckout | null> {
    return this.dao.findRecoverable(id);
  }

  async list(filters?: {
    productCode?: string | undefined;
    status?: string | undefined;
    externalAccountId?: string | undefined;
    search?: string | undefined;
  }): Promise<Record<string, unknown>[]> {
    return (await this.dao.list(filters)).map(toCheckoutSession);
  }

  async findByIdempotencyKey(
    productCode: string,
    callerIdempotencyKey: string
  ): Promise<Record<string, unknown> | null> {
    return (await this.dao.findByIdempotencyKey(productCode, callerIdempotencyKey)) ?? null;
  }

  async findByProviderSession(provider: string, providerSessionId: string): Promise<Record<string, unknown> | null> {
    return (await this.dao.findByProviderSession(provider, providerSessionId)) ?? null;
  }

  create(input: CheckoutSessionCreateInput): Promise<Record<string, unknown>> {
    return this.dao.create(input);
  }

  markCreated(id: number, input: CheckoutSessionProviderUpdate): Promise<Record<string, unknown>> {
    return this.dao.markCreated(id, input);
  }

  markCompleted(id: number): Promise<Record<string, unknown>> {
    return this.dao.markCompleted(id);
  }

  markFailed(id: number, error: unknown): Promise<void> {
    return this.dao.markFailed(id, error);
  }

  async markExpired(id: number): Promise<Record<string, unknown>> {
    return toCheckoutSession(await this.dao.markExpired(id)) as unknown as Record<string, unknown>;
  }

  markExpiredCandidates(now: Date): Promise<number> {
    return this.dao.markExpiredCandidates(now);
  }
}
