import type { BillingMutationRouter } from './modules/mutations/infrastructure/http/BillingMutationRouter.js';
import { providerHealth } from './hosting/ProviderHealth.js';
import type { RuntimeRouter } from './hosting/RuntimeRouter.js';
import type { Container } from 'inversify';
import { Router } from 'express';
import { createIpLimiter } from './http/rateLimits.js';
import type { AccountRouter } from './modules/accounts/infrastructure/http/AccountRouter.js';
import type { AuditLogRouter } from './modules/audit-logs/infrastructure/http/AuditLogRouter.js';
import type { BillingActivityRouter } from './modules/billing-activity/infrastructure/http/BillingActivityRouter.js';
import type { UsageAdminRouter } from './modules/usage/infrastructure/http/UsageAdminRouter.js';
import type { UsageInternalRouter } from './modules/usage/infrastructure/http/UsageInternalRouter.js';
import type { EntitlementRouter } from './modules/entitlements/infrastructure/http/EntitlementRouter.js';
import type { InternalRouter } from './modules/internal/infrastructure/http/InternalRouter.js';
import type { AccountDeletionInternalRouter } from './modules/accounts/infrastructure/http/AccountDeletionInternalRouter.js';
import type { AppleAdminRouter } from './modules/apple/infrastructure/http/AppleAdminRouter.js';
import type { AppleInternalRouter } from './modules/apple/infrastructure/http/AppleInternalRouter.js';
import type { GooglePlayInternalRouter } from './modules/google-play/infrastructure/http/GooglePlayInternalRouter.js';
import type { GooglePlayRtdnRouter } from './modules/google-play/infrastructure/http/GooglePlayRtdnRouter.js';
import type { JobRouter } from './modules/jobs/infrastructure/http/JobRouter.js';
import type { PlanRouter } from './modules/plans/infrastructure/http/PlanRouter.js';
import type { ProductRouter } from './modules/products/infrastructure/http/ProductRouter.js';
import type { ProviderMappingRouter } from './modules/provider-mappings/infrastructure/http/ProviderMappingRouter.js';
import type { PurchaseRouter } from './modules/purchases/infrastructure/http/PurchaseRouter.js';
import type { RefundRouter } from './modules/refunds/infrastructure/http/RefundRouter.js';
import type { DisputeRouter } from './modules/disputes/infrastructure/http/DisputeRouter.js';
import type { PaymentAttemptRouter } from './modules/payment-attempts/infrastructure/http/PaymentAttemptRouter.js';
import type { CheckoutMaintenanceRouter } from './modules/checkout-maintenance/infrastructure/http/CheckoutMaintenanceRouter.js';
import type { SubscriptionActionRouter } from './modules/subscription-actions/infrastructure/http/SubscriptionActionRouter.js';
import type { ProductEventRouter } from './modules/product-events/infrastructure/http/ProductEventRouter.js';
import type { ReconciliationRouter } from './modules/reconciliation/infrastructure/http/ReconciliationRouter.js';
import type { OAuthRouter } from './modules/service-auth/infrastructure/http/OAuthRouter.js';
import type { ServiceClientRouter } from './modules/service-clients/infrastructure/http/ServiceClientRouter.js';
import type { ServiceIdentityRouter } from './modules/service-identities/infrastructure/http/ServiceIdentityRouter.js';
import type { SubscriptionRouter } from './modules/subscriptions/infrastructure/http/SubscriptionRouter.js';
import type { ProviderEventRouter } from './modules/webhooks/infrastructure/http/ProviderEventRouter.js';
import type { PayPalWebhookRouter } from './modules/webhooks/infrastructure/http/PayPalWebhookRouter.js';
import type { AppleWebhookRouter } from './modules/webhooks/infrastructure/http/AppleWebhookRouter.js';
import type { StripeWebhookRouter } from './modules/webhooks/infrastructure/http/StripeWebhookRouter.js';
import type { MetronomeWebhookRouter } from './modules/metronome/infrastructure/http/MetronomeWebhookRouter.js';
import type { TimelineRouter } from './modules/timeline/infrastructure/http/TimelineRouter.js';
import type { ReviewAccessAdminRouter } from './modules/review-access/infrastructure/http/ReviewAccessAdminRouter.js';
import { TYPES } from './di/types.js';
import { configService } from './config.js';

export function createApiRouter(container: Container): Router {
  const router = Router();
  const oauthLimiter = createIpLimiter(30, 'oauth');
  const internalLimiter = createIpLimiter(configService.getNumber('rateLimits.sourceIp'));
  const adminLimiter = createIpLimiter(600, 'admin');

  router.get('/health', (_req, res) => {
    const health = providerHealth();
    res.setHeader('Cache-Control', 'no-store');
    res.status(health.status === 'ok' ? 200 : 503).json(health);
  });
  router.use('/admin', adminLimiter);
  router.use(container.get<RuntimeRouter>(TYPES.RuntimeRouter).router);
  router.use(
    '/google-play',
    createIpLimiter(configService.getNumber('rateLimits.notifications'), 'google-play-notifications'),
    container.get<GooglePlayRtdnRouter>(TYPES.GooglePlayRtdnRouter).router
  );
  router.use('/oauth', oauthLimiter, container.get<OAuthRouter>(TYPES.OAuthRouter).router);
  router.use('/internal', internalLimiter);
  router.use('/internal', container.get<BillingMutationRouter>(TYPES.BillingMutationRouter).router);
  router.use('/internal', container.get<InternalRouter>(TYPES.InternalRouter).router);
  router.use('/internal', container.get<AccountDeletionInternalRouter>(TYPES.AccountDeletionInternalRouter).router);
  router.use('/internal/apple', container.get<AppleInternalRouter>(TYPES.AppleInternalRouter).router);
  router.use('/internal/google-play', container.get<GooglePlayInternalRouter>(TYPES.GooglePlayInternalRouter).router);
  router.use('/internal/usage', container.get<UsageInternalRouter>(TYPES.UsageInternalRouter).router);

  const admin = Router();
  admin.use('/products', container.get<ProductRouter>(TYPES.ProductRouter).router);
  admin.use('/products', container.get<PlanRouter>(TYPES.PlanRouter).router);
  admin.use('/products', container.get<EntitlementRouter>(TYPES.EntitlementRouter).router);
  admin.use(container.get<ProviderMappingRouter>(TYPES.ProviderMappingRouter).router);
  admin.use(container.get<ServiceClientRouter>(TYPES.ServiceClientRouter).router);
  admin.use(container.get<ServiceIdentityRouter>(TYPES.ServiceIdentityRouter).router);
  admin.use(container.get<AccountRouter>(TYPES.AccountRouter).router);
  admin.use(container.get<ReviewAccessAdminRouter>(TYPES.ReviewAccessAdminRouter).router);
  admin.use(container.get<SubscriptionRouter>(TYPES.SubscriptionRouter).router);
  admin.use(container.get<SubscriptionActionRouter>(TYPES.SubscriptionActionRouter).router);
  admin.use(container.get<PurchaseRouter>(TYPES.PurchaseRouter).router);
  admin.use(container.get<RefundRouter>(TYPES.RefundRouter).router);
  admin.use(container.get<DisputeRouter>(TYPES.DisputeRouter).router);
  admin.use(container.get<PaymentAttemptRouter>(TYPES.PaymentAttemptRouter).router);
  admin.use(container.get<CheckoutMaintenanceRouter>(TYPES.CheckoutMaintenanceRouter).router);
  admin.use(container.get<ProviderEventRouter>(TYPES.ProviderEventRouter).router);
  admin.use(container.get<ProductEventRouter>(TYPES.ProductEventRouter).router);
  admin.use(container.get<BillingActivityRouter>(TYPES.BillingActivityRouter).router);
  admin.use(container.get<UsageAdminRouter>(TYPES.UsageAdminRouter).router);
  admin.use(container.get<AppleAdminRouter>(TYPES.AppleAdminRouter).router);
  admin.use(container.get<ReconciliationRouter>(TYPES.ReconciliationRouter).router);
  admin.use(container.get<TimelineRouter>(TYPES.TimelineRouter).router);
  admin.use(container.get<JobRouter>(TYPES.JobRouter).router);
  admin.use(container.get<AuditLogRouter>(TYPES.AuditLogRouter).router);
  router.use('/admin', admin);

  return router;
}

export function createStripeRouter(container: Container): Router {
  return container.get<StripeWebhookRouter>(TYPES.StripeWebhookRouter).router;
}

export function createPayPalRouter(container: Container): Router {
  return container.get<PayPalWebhookRouter>(TYPES.PayPalWebhookRouter).router;
}

export function createAppleRouter(container: Container): Router {
  return container.get<AppleWebhookRouter>(TYPES.AppleWebhookRouter).router;
}

export function createMetronomeRouter(container: Container): Router {
  return container.get<MetronomeWebhookRouter>(TYPES.MetronomeWebhookRouter).router;
}
