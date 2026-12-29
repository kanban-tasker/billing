import { conflict } from '../../../../http/errors.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';
import type { PurchaseEntitlementGrantInput } from '../../application/EntitlementGrantDtos.js';

@injectable()
export class EntitlementGrantDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  listForAccount(productCode: string, billingAccountId: number): Promise<Record<string, unknown>[]> {
    return this.db('billing_entitlement_grants')
      .where({ product_code: productCode, billing_account_id: billingAccountId, status: 'active' })
      .orderBy('feature_key');
  }

  listForExternalAccount(productCode: string, accountId: string): Promise<Record<string, unknown>[]> {
    return this.db('billing_entitlement_grants as grant')
      .join('billing_accounts as account', 'account.id', 'grant.billing_account_id')
      .select('grant.*')
      .where({
        'account.product_code': productCode,
        'account.external_account_id': accountId,
        'grant.product_code': productCode,
        'grant.status': 'active'
      })
      .orderBy('grant.feature_key');
  }

  async hasRestrictedPurchaseGrant(purchaseId: number): Promise<boolean> {
    return Boolean(
      await this.db('billing_entitlement_grants')
        .where({ purchase_id: purchaseId })
        .whereNot('status', 'active')
        .first()
    );
  }

  async replaceForPurchase(input: PurchaseEntitlementGrantInput): Promise<Record<string, unknown>[]> {
    await this.db.transaction(async (trx) => {
      // Existing grant decisions, including revocation and manual review, survive replay.
      for (const entitlement of input.entitlements) {
        await trx('billing_entitlement_grants')
          .insert({
            billing_account_id: input.billingAccountId,
            purchase_id: input.purchaseId,
            product_code: input.productCode,
            feature_key: entitlement.featureKey,
            value_type: entitlement.value.type,
            value_json: stringifyJson(entitlement.value.value),
            source: 'purchase',
            source_provider_object_id: String(input.purchaseId),
            status: 'active'
          })
          .onConflict(['purchase_id', 'feature_key'])
          .ignore();
      }
    });
    return this.listForAccount(input.productCode, input.billingAccountId);
  }

  async revokeActiveForPurchase(purchaseId: number, reason: string): Promise<void> {
    await this.db('billing_entitlement_grants').where({ purchase_id: purchaseId, status: 'active' }).update({
      status: 'revoked',
      revoked_at: this.db.fn.now(),
      revocation_reason: reason,
      updated_at: this.db.fn.now()
    });
  }

  async markForPurchase(input: {
    purchaseId: number;
    status: 'active' | 'revoked' | 'manual_review';
    reason?: string | undefined;
  }): Promise<void> {
    await this.db.transaction(async (transaction) => {
      const purchase = await transaction('billing_purchases').where({ id: input.purchaseId }).first();
      if (!purchase) return;
      const query = transaction('billing_accounts').where({ id: purchase.billing_account_id });
      if (transaction.client.config.client === 'pg') query.forUpdate();
      const account = await query.first();
      if (!account || account.deleted_at) conflict('Billing account is unavailable.');
      await new WorkLeaseDao(transaction).assertExecutionAuthority();
      await transaction('billing_entitlement_grants')
        .where({ purchase_id: input.purchaseId })
        .update({
          status: input.status,
          revoked_at: input.status === 'revoked' ? transaction.fn.now() : null,
          revocation_reason: input.reason ?? null,
          updated_at: transaction.fn.now()
        });
    });
  }
}
