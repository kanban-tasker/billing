import { randomUUID } from 'node:crypto';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { conflict, serviceUnavailable } from '../../../http/errors.js';
import { RenewableWork } from '../../jobs/application/RenewableWork.js';
import { LeaseLostError, type LeaseOptions } from '../../jobs/domain/WorkLease.js';
import type {
  ProviderOperation,
  ProviderOperationInput,
  ProviderOperationRepository,
  ProviderOperationExecutionContext
} from '../domain/ProviderOperationRepository.js';

@injectable()
export class ProviderOperationService {
  private readonly owner = `provider-operation-${randomUUID()}`;
  private readonly leases: RenewableWork;

  constructor(
    @inject(TYPES.ProviderOperationRepository) private readonly operations: ProviderOperationRepository,
    @inject(TYPES.ProviderOperationExecutionContext) private readonly execution: ProviderOperationExecutionContext,
    @inject(TYPES.WorkLeaseOptions) options: LeaseOptions
  ) {
    this.leases = new RenewableWork(options.renewalMs);
  }

  async find(id: string): Promise<ProviderOperation | null> {
    return this.operations.find(id);
  }

  async execute<T>(
    input: ProviderOperationInput,
    perform: (operation: ProviderOperation, signal: AbortSignal) => Promise<T>,
    decode: (value: unknown) => T
  ): Promise<T> {
    const acquired = await this.operations.acquire(input, this.owner);
    if (acquired.status === 'conflict') conflict('The operation identity was already used with different parameters.');
    if (acquired.status === 'busy')
      conflict('A provider operation for this resource is already in progress.', 'billing_operation_in_progress');
    if (acquired.status === 'attention')
      serviceUnavailable('The provider outcome requires operator review.', 'billing_operation_attention');
    if (acquired.status === 'unavailable')
      conflict('The Billing account changed or was deleted.', 'billing_account_changed');
    if (acquired.status === 'succeeded') return decode(acquired.operation.result);
    const operation = acquired.operation;
    try {
      const result = await this.leases.run(
        () => this.operations.renew(operation),
        (signal) => this.execution.run(operation, () => perform(operation, signal), signal)
      );
      if (!(await this.operations.succeed(operation, result))) throw new LeaseLostError();
      return result;
    } catch (error) {
      await this.operations.uncertain(operation);
      throw error;
    }
  }

  abort(): void {
    this.leases.abort();
  }
}
