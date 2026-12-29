import { inject, injectable } from 'inversify';
import type { Knex } from 'knex';
import { TYPES } from '../../../../di/types.js';
import type { BillingMutationIdentity, BillingMutationState } from '../../domain/BillingMutationRepository.js';

export interface MutationRow {
  product_code: string; account_id: string; operation_id: string; kind: string;
  fingerprint: string; state: BillingMutationState; updated_at: Date | string;
}
const TABLE = 'billing_mutation_receipts';

@injectable()
export class BillingMutationDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  private key(input: BillingMutationIdentity) {
    return { product_code: input.productCode, account_id: input.accountId, operation_id: input.operationId };
  }

  async admit(input: BillingMutationIdentity, fingerprint: string): Promise<boolean> {
    const inserted = await this.db(TABLE).insert({ ...this.key(input), kind: input.kind, fingerprint,
      state: 'executing', created_at: this.db.fn.now(), updated_at: this.db.fn.now()
    }).onConflict(['product_code', 'account_id', 'operation_id']).ignore().returning('operation_id');
    return inserted.length === 1;
  }

  async finish(input: BillingMutationIdentity, state: 'succeeded' | 'rejected' | 'uncertain', failureCode?: string): Promise<void> {
    const changed = await this.db(TABLE).where({ ...this.key(input), kind: input.kind, state: 'executing' })
      .update({ state, failure_code: failureCode ?? null, updated_at: this.db.fn.now() });
    if (changed !== 1) throw new Error('Mutation receipt ownership was lost.');
  }

  async reconcile(input: BillingMutationIdentity): Promise<MutationRow> {
    // Atomically fence an absent request. A delayed original request can no longer
    // execute after recovery has established that it was never admitted.
    await this.db(TABLE).insert({ ...this.key(input), kind: input.kind, fingerprint: '',
      state: 'not_admitted', created_at: this.db.fn.now(), updated_at: this.db.fn.now()
    }).onConflict(['product_code', 'account_id', 'operation_id']).ignore();
    const row = await this.db<MutationRow>(TABLE).where(this.key(input)).first();
    if (!row) throw new Error('Mutation receipt is unavailable.');
    if (input.kind === 'Apple' && (row.state === 'uncertain' || row.state === 'executing')) {
      const key = { operation_id:input.operationId,external_account:input.accountId,product_code:input.productCode };
      const op = await this.db('billing_apple_recovery_operations').where(key).first();
      if (op?.settlement_state) {
        // This conditional update serializes against the transaction that delivers the benefits.
        // On rollback the fence wins; a late worker can never grant against a fenced operation.
        await this.db('billing_apple_recovery_operations').where({...key,settlement_state:'ready'}).update({settlement_state:'fenced'});
        const current = await this.db('billing_apple_recovery_operations').where(key).first();
        if (current?.settlement_state === 'settled') return {...row,state:'succeeded'};
        const delivered = await this.db('billing_apple_deliveries').where({product_code:op.product_code,
          environment:op.environment,account_id:op.account_id,transaction_id:op.transaction_id,store_product_id:op.store_product_id}).first();
        return {...row,state:delivered ? 'succeeded' : 'rejected'};
      }
      const proof = await this.db('billing_apple_recovery_operations as op')
        .join('billing_apple_deliveries as delivery', join => {
          for (const field of ['product_code', 'account_id', 'environment', 'transaction_id', 'store_product_id'])
            join.on('op.' + field, 'delivery.' + field);
        }).where({ 'op.operation_id': input.operationId, 'op.external_account': input.accountId, 'op.product_code': input.productCode }).first('op.operation_id');
      if (proof) return { ...row, state: 'succeeded' };
    }
    return row;
  }
}
