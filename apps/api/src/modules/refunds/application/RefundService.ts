import { createHash } from 'node:crypto';
import type { CreateRefundInput, BillingProviderAdapter } from '@billing/core';
import type { PurchaseDto } from '@billing/types';
import type { BillingAccountRepository } from '../../accounts/domain/BillingAccountRepository.js';
import { ProviderOperationService } from '../../providers/application/ProviderOperationService.js';
import type {
  ProviderOperationInput,
  ProviderOperationEnvironments
} from '../../providers/domain/ProviderOperationRepository.js';
import { inject, injectable } from 'inversify';
import type { PurchaseLifecycleEventDto } from '@billing/types';
import { TYPES } from '../../../di/types.js';
import { badRequest, conflict, notFound } from '../../../http/errors.js';
import type { AuditLogRepository } from '../../audit-logs/domain/AuditLogRepository.js';
import type { BillingProviderRegistry } from '../../providers/domain/BillingProviderRegistry.js';
import type { PurchaseRepository } from '../../purchases/domain/PurchaseRepository.js';
import type { TimelineService } from '../../timeline/application/TimelineService.js';
import type { AdminIdentity } from '../../service-auth/domain/AuthTypes.js';
import type { LifecycleEventFilters, RefundRepository } from '../domain/RefundRepository.js';

@injectable()
export class RefundService {
  constructor(
    @inject(TYPES.RefundRepository) private readonly refunds: RefundRepository,
    @inject(TYPES.PurchaseRepository) private readonly purchases: PurchaseRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.TimelineService) private readonly timeline: TimelineService,
    @inject(TYPES.AuditLogRepository) private readonly audit: AuditLogRepository,
    @inject(TYPES.AccountRepository) private readonly accounts: BillingAccountRepository,
    @inject(TYPES.ProviderOperationService) private readonly operations: ProviderOperationService,
    @inject(TYPES.ProviderOperationEnvironments) private readonly environments: ProviderOperationEnvironments
  ) {}

  list(filters?: LifecycleEventFilters): Promise<PurchaseLifecycleEventDto[]> {
    return this.refunds.list(filters);
  }

  async refundPurchase(input: {
    purchaseId: number;
    admin: AdminIdentity;
    reason?: string | undefined;
    ipAddress?: string | null | undefined;
    userAgent?: string | string[] | null | undefined;
  }) {
    const purchase = await this.purchases.findById(input.purchaseId);
    if (!purchase) notFound('Purchase was not found.');
    if (purchase.checkoutMode !== 'payment') badRequest('Only one-time payment purchases can be refunded here.');
    if (purchase.status !== 'completed' && purchase.status !== 'partially_refunded') {
      conflict('Only completed or partially refunded purchases can be refunded.');
    }
    if (purchase.amount !== null && purchase.refundedAmount >= purchase.amount) {
      conflict('This purchase has already been fully refunded.');
    }
    if (!purchase.providerPaymentIntentId && !purchase.providerChargeId) {
      badRequest('Purchase does not have a provider payment reference.');
    }
    const provider = this.providers.getProvider(purchase.provider);
    if (!provider.createRefund) badRequest(`Provider ${purchase.provider} does not support admin refunds.`);
    const refundAmount = purchase.amount === null ? null : Math.max(0, purchase.amount - purchase.refundedAmount);
    const request: CreateRefundInput = {
      providerPaymentIntentId: purchase.providerPaymentIntentId,
      providerChargeId: purchase.providerChargeId,
      amount: refundAmount,
      reason: input.reason ?? 'requested_by_customer',
      metadata: {
        billing_purchase_id: String(purchase.id),
        product_code: purchase.productCode,
        plan_code: purchase.planCode
      }
    };
    const account = await this.accounts.findById(purchase.billingAccountId);
    if (!account || account.deleted_at) conflict('The Billing account was deleted.', 'billing_account_changed');
    const environment = this.environments[purchase.provider];
    if (!environment) conflict('Provider operation environment is unavailable.');
    const intent: RefundIntent = {
      purchase,
      request,
      admin: input.admin,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent
    };
    return this.executeIntent({
      productCode: purchase.productCode,
      billingAccountId: purchase.billingAccountId,
      accountGeneration: Number(account.lifecycle_generation),
      provider: purchase.provider,
      environment,
      kind: 'purchase.refund',
      scope: `purchase:${purchase.id}`,
      identity: `refund:${purchase.id}:${purchase.refundedAmount}`,
      fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      request: intent,
      replayWindowMs: purchase.provider === 'stripe' ? 23 * 60 * 60 * 1000 : 0,
      recoveryJobType: 'refund.recover'
    });
  }

  async recover(operationId: string): Promise<void> {
    const operation = await this.operations.find(operationId);
    if (!operation || operation.input.kind !== 'purchase.refund')
      throw new Error('Refund recovery operation is invalid.');
    await this.executeIntent(operation.input);
  }

  private async executeIntent(input: ProviderOperationInput) {
    if (this.environments[input.provider] !== input.environment) {
      conflict('Refund belongs to another provider environment.', 'billing_operation_attention');
    }
    const provider = this.providers.getProvider(input.provider);
    if (!provider.createRefund) badRequest('Provider does not support this refund.');
    const createRefund = provider.createRefund.bind(provider);
    return this.operations.execute(
      input,
      async (operation, signal) => {
        const intent = operation.input.request as RefundIntent;
        signal.throwIfAborted();
        const refund = await createRefund({ ...intent.request, idempotencyKey: operation.providerKey });
        signal.throwIfAborted();
        await this.recordRefund(intent, refund, operation.id);
        return refund;
      },
      decodeRefund
    );
  }

  private async recordRefund(input: RefundIntent, refund: RefundResult, operationId: string): Promise<void> {
    const purchase = input.purchase;
    const refundAmount = input.request.amount;
    const updatedPurchase = await this.purchases.applyLifecycleEvent({
      provider: purchase.provider,
      providerObjectId: refund.providerRefundId,
      providerPaymentIntentId: purchase.providerPaymentIntentId,
      providerChargeId: purchase.providerChargeId,
      lifecycleType: 'refund',
      eventType: 'admin.refund.created',
      status: refund.status ?? 'requested',
      amount: refund.amount ?? refundAmount,
      currency: refund.currency ?? purchase.currency,
      metadata: {
        ...refund,
        source: 'admin_action'
      }
    });
    await this.timeline.append({
      deduplicationKey: `refund-operation:${operationId}`,
      productCode: purchase.productCode,
      billingAccountId: purchase.billingAccountId,
      externalAccountId: purchase.externalAccountId,
      category: 'refund',
      eventType: 'refund.requested',
      provider: purchase.provider,
      providerResourceId: refund.providerRefundId,
      relatedResourceType: 'purchase',
      relatedResourceId: purchase.id,
      summary: `Full refund ${updatedPurchase?.status === 'refunded' ? 'recorded' : 'requested'} for ${purchase.planCode}`,
      metadata: { refund, purchaseStatus: updatedPurchase?.status ?? purchase.status }
    });
    await this.audit.record({
      deduplicationKey: `refund-operation:${operationId}`,
      admin: input.admin,
      action: 'purchase.refund.request',
      resourceType: 'purchase',
      resourceId: purchase.id,
      before: purchase,
      after: refund,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent
    });
  }
}

type RefundResult = Awaited<ReturnType<NonNullable<BillingProviderAdapter['createRefund']>>>;

interface RefundIntent {
  purchase: PurchaseDto;
  request: CreateRefundInput;
  admin: AdminIdentity;
  ipAddress?: string | null | undefined;
  userAgent?: string | string[] | null | undefined;
}

function decodeRefund(value: unknown): RefundResult {
  if (!value || typeof value !== 'object' || !('providerRefundId' in value))
    throw new Error('Stored refund result is invalid.');
  return value as RefundResult;
}
