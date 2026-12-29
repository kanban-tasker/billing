import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import type {
  AccountDeletionAcceptance, AccountDeletionAcceptanceResult, AccountDeletionClaim,
  AccountDeletionIdentity, AccountDeletionRepository, AccountDeletionSnapshot,
  AccountDeletionStage, AccountDeletionStatus, AccountDeletionResult, AccountDeletionCanceledSubscription
} from '../../domain/AccountDeletionRepository.js';
import { AccountDeletionDao } from './AccountDeletionDao.js';
import type { AccountDeletionLegacyAdmissionRepository } from '../../domain/AccountDeletionLegacyAdmissionRepository.js';

const statuses: ReadonlySet<string> = new Set<AccountDeletionStatus>([
  'pending', 'processing', 'attention', 'ready_for_product_confirmation', 'completed'
]);
const stages: ReadonlySet<string> = new Set<AccountDeletionStage>([
  'snapshot_subscriptions', 'snapshot_customers', 'provider_cleanup', 'local_cleanup', 'product_confirmation', 'completed'
]);

@injectable()
export class AccountDeletionRepositoryImpl implements AccountDeletionRepository, AccountDeletionLegacyAdmissionRepository {
  constructor(@inject(TYPES.AccountDeletionDao) private readonly dao: AccountDeletionDao) {}

  async accept(input: AccountDeletionAcceptance): Promise<AccountDeletionAcceptanceResult> {
    const result = await this.dao.accept(input);

    return 'row' in result ? { status: result.status, operation: this.map(result.row) } : result;
  }

  async acceptForAccount(input: Omit<AccountDeletionAcceptance, 'operationId'>): Promise<AccountDeletionAcceptanceResult> {
    const result = await this.dao.acceptLegacy(input);

    return 'row' in result ? { status: result.status, operation: this.map(result.row) } : result;
  }

  async find(identity: AccountDeletionIdentity): Promise<AccountDeletionSnapshot | null> {
    const row = await this.dao.find(identity);

    return row ? this.map(row) : null;
  }

  claim(operationId: string, owner: string): Promise<AccountDeletionClaim | null> {
    return this.dao.claim(operationId, owner);
  }

  async readCanceledSubscriptions(identity: AccountDeletionIdentity): Promise<readonly AccountDeletionCanceledSubscription[] | null> {
    const rows = await this.dao.readCanceledSubscriptions(identity);

    if (rows === null)
      return null;

    return rows.map(row => {
      const parsed: unknown = typeof row.result_json === 'string' ? JSON.parse(row.result_json) : row.result_json;

      if (!parsed || typeof parsed !== 'object')
        throw new Error('Stored cancellation result is invalid.');

      const result = parsed as Record<string, unknown>;

      if (result.kind !== 'canceled' || result.provider !== row.provider ||
        typeof result.provider !== 'string' || typeof result.providerSubscriptionId !== 'string' ||
        !result.providerSubscriptionId || typeof result.status !== 'string' || !result.status) {
        throw new Error('Stored cancellation result is invalid.');
      }

      return {
        provider: result.provider,
        providerSubscriptionId: result.providerSubscriptionId,
        status: result.status
      };
    });
  }

  renew(claim: AccountDeletionClaim): Promise<boolean> {
    return this.dao.renew(claim);
  }

  defer(claim: AccountDeletionClaim, delayMs: number, failureCode: string | null): Promise<boolean> {
    return this.dao.defer(claim, delayMs, failureCode);
  }

  confirmProductDeletion(identity: AccountDeletionIdentity): Promise<boolean> {
    return this.dao.confirmProductDeletion(identity);
  }

  private map(row: Record<string, unknown>): AccountDeletionSnapshot {
    const status = String(row.status);
    const stage = String(row.stage);

    if (!statuses.has(status) || !stages.has(stage) || Number(row.workflow_version) !== 1) {
      throw new Error('Account deletion workflow version or state is not supported.');
    }

    return {
      operationId: String(row.operation_id),
      status: status as AccountDeletionStatus,
      stage: stage as AccountDeletionStage,
      failureCode: row.failure_code == null ? null : String(row.failure_code),
      result: this.result(row.result_json)
    };
  }

  private result(value: unknown): AccountDeletionResult | null {
    if (value == null)
      return null;

    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;

    if (!parsed || typeof parsed !== 'object')
      throw new Error('Stored deletion result is invalid.');

    const result = parsed as Record<string, unknown>;

    if (!Number.isSafeInteger(result.canceledSubscriptionCount) || Number(result.canceledSubscriptionCount) < 0 ||
      typeof result.contactAnonymized !== 'boolean' || !Array.isArray(result.warningCodes) || result.warningCodes.length > 20 ||
      !result.warningCodes.every(code => typeof code === 'string' && /^[a-z][a-z0-9_]{0,119}$/.test(code))) {
      throw new Error('Stored deletion result is invalid.');
    }

    return {
      canceledSubscriptionCount: Number(result.canceledSubscriptionCount),
      contactAnonymized: result.contactAnonymized,
      warningCodes: result.warningCodes
    };
  }
}
