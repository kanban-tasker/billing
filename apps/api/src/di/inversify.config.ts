import { registerBillingMutations } from './registerBillingMutations.js';
import { CheckoutCreationService } from '../modules/checkout/application/CheckoutCreationService.js';
import { ProviderOperationDao } from '../modules/providers/infrastructure/persistence/ProviderOperationDao.js';
import { ProviderOperationRepositoryImpl } from '../modules/providers/infrastructure/persistence/ProviderOperationRepositoryImpl.js';
import { ProviderOperationExecutionContextImpl } from '../modules/providers/infrastructure/ProviderOperationExecutionContextImpl.js';
import { ProviderOperationService } from '../modules/providers/application/ProviderOperationService.js';
import { RuntimeDatabaseDao } from '../hosting/RuntimeDatabaseDao.js';
import { RuntimeReadiness } from '../hosting/RuntimeReadiness.js';
import { rateLimitRuntime } from '../http/limiting/RateLimitStorage.js';
import { RuntimeRouter } from '../hosting/RuntimeRouter.js';
import { ScheduleDao } from '../modules/scheduler/infrastructure/persistence/ScheduleDao.js';
import { ScheduleRepositoryImpl } from '../modules/scheduler/infrastructure/persistence/ScheduleRepositoryImpl.js';
import { StagingFaultConfiguration } from '../modules/acceptance/infrastructure/StagingFaultConfiguration.js';
import { StagingAcceptanceFaults } from '../modules/acceptance/infrastructure/StagingAcceptanceFaults.js';
import { DurableFaultConsumption } from '../modules/acceptance/infrastructure/DurableFaultConsumption.js';
import { JobExecutionContextImpl } from '../modules/jobs/infrastructure/JobExecutionContextImpl.js';
import { ProviderEventProcessor } from '../modules/webhooks/application/ProviderEventProcessor.js';
import { ProviderEventRecoveryService } from '../modules/webhooks/application/ProviderEventRecoveryService.js';
import { ProviderEventExecutionContextImpl } from '../modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import { ProductEventRepositoryImpl } from '../modules/product-events/infrastructure/persistence/ProductEventRepositoryImpl.js';
import 'reflect-metadata';
import { Container } from 'inversify';
import { db } from '../db/knex.js';
import type { LoggerService } from '../logging/LoggerService.js';
import { WinstonLoggerService } from '../logging/WinstonLoggerService.js';
import type { MetricsService } from '../metrics/MetricsService.js';
import { BillingTelemetryMetricsService } from '../metrics/BillingTelemetryMetricsService.js';
import { config, configService } from '../config.js';
import { AccountService } from '../modules/accounts/application/AccountService.js';
import { AccountController } from '../modules/accounts/infrastructure/http/AccountController.js';
import { AccountRouter } from '../modules/accounts/infrastructure/http/AccountRouter.js';
import { AccountDao } from '../modules/accounts/infrastructure/persistence/AccountDao.js';
import { BillingAccountRepositoryImpl } from '../modules/accounts/infrastructure/persistence/BillingAccountRepositoryImpl.js';
import { EffectiveAccessService } from '../modules/review-access/application/EffectiveAccessService.js';
import { ApplePurchaseContextService } from '../modules/review-access/application/ApplePurchaseContextService.js';
import { TestPurchaseAuthorizationService } from '../modules/review-access/application/TestPurchaseAuthorizationService.js';
import { ReviewAccessAdminService } from '../modules/review-access/application/ReviewAccessAdminService.js';
import { ReviewAccessExpirationService } from '../modules/review-access/application/ReviewAccessExpirationService.js';
import type { ReviewAccessOptions } from '../modules/review-access/domain/ReviewAccessOptions.js';
import type { ReviewAccessRepository } from '../modules/review-access/domain/ReviewAccessRepository.js';
import { ReviewAccessAdminController } from '../modules/review-access/infrastructure/http/ReviewAccessAdminController.js';
import { ReviewAccessAdminRouter } from '../modules/review-access/infrastructure/http/ReviewAccessAdminRouter.js';
import { ReviewAccessDao } from '../modules/review-access/infrastructure/persistence/ReviewAccessDao.js';
import { ReviewAccessRepositoryImpl } from '../modules/review-access/infrastructure/persistence/ReviewAccessRepositoryImpl.js';
import { BillingActivityService } from '../modules/billing-activity/application/BillingActivityService.js';
import { BillingActivityBackfillService } from '../modules/billing-activity/application/BillingActivityBackfillService.js';
import { BillingActivityController } from '../modules/billing-activity/infrastructure/http/BillingActivityController.js';
import { BillingActivityRouter } from '../modules/billing-activity/infrastructure/http/BillingActivityRouter.js';
import { BillingActivityDao } from '../modules/billing-activity/infrastructure/persistence/BillingActivityDao.js';
import { BillingActivityBackfillRepositoryImpl } from '../modules/billing-activity/infrastructure/persistence/BillingActivityBackfillRepositoryImpl.js';
import { BillingActivityRepositoryImpl } from '../modules/billing-activity/infrastructure/persistence/BillingActivityRepositoryImpl.js';
import { UsageService } from '../modules/usage/application/UsageService.js';
import { UsageOutboxService } from '../modules/usage/application/UsageOutboxService.js';
import type { UsageMeteringSink } from '../modules/usage/domain/UsageMeteringSink.js';
import { UsageInternalController } from '../modules/usage/infrastructure/http/UsageInternalController.js';
import { UsageInternalRouter } from '../modules/usage/infrastructure/http/UsageInternalRouter.js';
import { UsageAdminController } from '../modules/usage/infrastructure/http/UsageAdminController.js';
import { UsageAdminRouter } from '../modules/usage/infrastructure/http/UsageAdminRouter.js';
import { UsageDao } from '../modules/usage/infrastructure/persistence/UsageDao.js';
import { UsageRepositoryImpl } from '../modules/usage/infrastructure/persistence/UsageRepositoryImpl.js';
import { NoopUsageSink } from '../modules/usage/infrastructure/metronome/NoopUsageSink.js';
import { MetronomeUsageSink } from '../modules/usage/infrastructure/metronome/MetronomeUsageSink.js';
import { MetronomeWebhookService } from '../modules/metronome/infrastructure/metronome/MetronomeWebhookService.js';
import { MetronomeWebhookController } from '../modules/metronome/infrastructure/http/MetronomeWebhookController.js';
import { MetronomeWebhookRouter } from '../modules/metronome/infrastructure/http/MetronomeWebhookRouter.js';
import { MetronomeWebhookDao } from '../modules/metronome/infrastructure/persistence/MetronomeWebhookDao.js';
import { AuditLogService } from '../modules/audit-logs/application/AuditLogService.js';
import { AuditLogController } from '../modules/audit-logs/infrastructure/http/AuditLogController.js';
import { AuditLogRouter } from '../modules/audit-logs/infrastructure/http/AuditLogRouter.js';
import { AuditLogDao } from '../modules/audit-logs/infrastructure/persistence/AuditLogDao.js';
import { AuditLogRepositoryImpl } from '../modules/audit-logs/infrastructure/persistence/AuditLogRepositoryImpl.js';
import { CreateCheckoutSessionUseCase } from '../modules/checkout/application/CreateCheckoutSessionUseCase.js';
import { FinalizeCheckoutSessionUseCase } from '../modules/checkout/application/FinalizeCheckoutSessionUseCase.js';
import { CheckoutMaintenanceService } from '../modules/checkout-maintenance/application/CheckoutMaintenanceService.js';
import { CheckoutMaintenanceController } from '../modules/checkout-maintenance/infrastructure/http/CheckoutMaintenanceController.js';
import { CheckoutMaintenanceRouter } from '../modules/checkout-maintenance/infrastructure/http/CheckoutMaintenanceRouter.js';
import { CheckoutSessionDao } from '../modules/checkout/infrastructure/persistence/CheckoutSessionDao.js';
import { CheckoutSessionRepositoryImpl } from '../modules/checkout/infrastructure/persistence/CheckoutSessionRepositoryImpl.js';
import { DisputeService } from '../modules/disputes/application/DisputeService.js';
import { DisputeController } from '../modules/disputes/infrastructure/http/DisputeController.js';
import { DisputeRouter } from '../modules/disputes/infrastructure/http/DisputeRouter.js';
import { DisputeDao } from '../modules/disputes/infrastructure/persistence/DisputeDao.js';
import { DisputeRepositoryImpl } from '../modules/disputes/infrastructure/persistence/DisputeRepositoryImpl.js';
import { EntitlementService } from '../modules/entitlements/application/EntitlementService.js';
import { ResolveEntitlementsUseCase } from '../modules/entitlements/application/ResolveEntitlementsUseCase.js';
import { EntitlementGrantDao } from '../modules/entitlement-grants/infrastructure/persistence/EntitlementGrantDao.js';
import { EntitlementGrantRepositoryImpl } from '../modules/entitlement-grants/infrastructure/persistence/EntitlementGrantRepositoryImpl.js';
import { EntitlementController } from '../modules/entitlements/infrastructure/http/EntitlementController.js';
import { EntitlementRouter } from '../modules/entitlements/infrastructure/http/EntitlementRouter.js';
import { EntitlementDao } from '../modules/entitlements/infrastructure/persistence/EntitlementDao.js';
import { EntitlementRepositoryImpl } from '../modules/entitlements/infrastructure/persistence/EntitlementRepositoryImpl.js';
import { BillingApplicationService } from '../modules/internal/application/BillingApplicationService.js';
import { InternalController } from '../modules/internal/infrastructure/http/InternalController.js';
import { InternalRouter } from '../modules/internal/infrastructure/http/InternalRouter.js';
import { registerAccountDeletion } from './registerAccountDeletion.js';
import { InternalBillingDao } from '../modules/internal/infrastructure/persistence/InternalBillingDao.js';
import { InternalBillingRepositoryImpl } from '../modules/internal/infrastructure/persistence/InternalBillingRepositoryImpl.js';
import { AppleRecoveryDao } from '../modules/apple/infrastructure/persistence/AppleRecoveryDao.js';
import { AppleStatusQueueDao } from '../modules/apple/infrastructure/persistence/AppleStatusQueueDao.js';
import { AppleReconciliationService } from '../modules/apple/application/AppleReconciliationService.js';
import { AppleTransactionService } from '../modules/apple/application/AppleTransactionService.js';
import { AppleAdminController } from '../modules/apple/infrastructure/http/AppleAdminController.js';
import { AppleAdminRouter } from '../modules/apple/infrastructure/http/AppleAdminRouter.js';
import { AppleInternalController } from '../modules/apple/infrastructure/http/AppleInternalController.js';
import { AppleInternalRouter } from '../modules/apple/infrastructure/http/AppleInternalRouter.js';
import type { GooglePlayPublisher } from '../modules/google-play/domain/GooglePlayPublisher.js';
import type { GooglePlayPurchaseTokenRepository } from '../modules/google-play/domain/GooglePlayPurchaseTokenRepository.js';
import type { GooglePlayTokenVault } from '../modules/google-play/domain/GooglePlayTokenVault.js';
import type { GooglePlayRtdnAuthenticator } from '../modules/google-play/domain/GooglePlayRtdnAuthenticator.js';
import type { GooglePlayOptions } from '../modules/google-play/domain/GooglePlayOptions.js';
import type { GooglePlayTokenHasher } from '../modules/google-play/domain/GooglePlayTokenHasher.js';
import { createConfiguredGooglePlayPublisher } from '../modules/google-play/infrastructure/publisher/ConfiguredGooglePlayPublisher.js';
import { AesGcmGooglePlayTokenVault } from '../modules/google-play/infrastructure/security/AesGcmGooglePlayTokenVault.js';
import { GoogleOidcRtdnAuthenticator } from '../modules/google-play/infrastructure/security/GoogleOidcRtdnAuthenticator.js';
import { Sha256GooglePlayTokenHasher } from '../modules/google-play/infrastructure/security/Sha256GooglePlayTokenHasher.js';
import { GooglePlayPurchaseTokenDao } from '../modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenDao.js';
import { GooglePlayPurchaseTokenRepositoryImpl } from '../modules/google-play/infrastructure/persistence/GooglePlayPurchaseTokenRepositoryImpl.js';
import { GooglePlayPurchaseService } from '../modules/google-play/application/GooglePlayPurchaseService.js';
import { GooglePlayReconciliationService } from '../modules/google-play/application/GooglePlayReconciliationService.js';
import { GooglePlayRtdnService } from '../modules/google-play/application/GooglePlayRtdnService.js';
import { GooglePlayInternalController } from '../modules/google-play/infrastructure/http/GooglePlayInternalController.js';
import { GooglePlayInternalRouter } from '../modules/google-play/infrastructure/http/GooglePlayInternalRouter.js';
import { GooglePlayRtdnController } from '../modules/google-play/infrastructure/http/GooglePlayRtdnController.js';
import { GooglePlayRtdnRouter } from '../modules/google-play/infrastructure/http/GooglePlayRtdnRouter.js';
import { JobService } from '../modules/jobs/application/JobService.js';
import { BillingJobWorkerService } from '../modules/jobs/application/BillingJobWorkerService.js';
import type { JobQueue } from '../modules/jobs/domain/JobQueue.js';
import { JobController } from '../modules/jobs/infrastructure/http/JobController.js';
import { JobRouter } from '../modules/jobs/infrastructure/http/JobRouter.js';
import { BullMqJobQueue } from '../modules/jobs/infrastructure/BullMqJobQueue.js';
import { DatabaseJobQueue } from '../modules/jobs/infrastructure/DatabaseJobQueue.js';
import { JobDao } from '../modules/jobs/infrastructure/persistence/JobDao.js';
import { PlanService } from '../modules/plans/application/PlanService.js';
import { PaymentAttemptService } from '../modules/payment-attempts/application/PaymentAttemptService.js';
import { PaymentAttemptController } from '../modules/payment-attempts/infrastructure/http/PaymentAttemptController.js';
import { PaymentAttemptRouter } from '../modules/payment-attempts/infrastructure/http/PaymentAttemptRouter.js';
import { PaymentAttemptDao } from '../modules/payment-attempts/infrastructure/persistence/PaymentAttemptDao.js';
import { PaymentAttemptRepositoryImpl } from '../modules/payment-attempts/infrastructure/persistence/PaymentAttemptRepositoryImpl.js';
import { ProductEventService } from '../modules/product-events/application/ProductEventService.js';
import { ProductEventHttpDeliveryClient } from '../modules/product-events/infrastructure/delivery/ProductEventHttpDeliveryClient.js';
import { ProductEventController } from '../modules/product-events/infrastructure/http/ProductEventController.js';
import { ProductEventRouter } from '../modules/product-events/infrastructure/http/ProductEventRouter.js';
import { ProductEventDao } from '../modules/product-events/infrastructure/persistence/ProductEventDao.js';
import { PlanController } from '../modules/plans/infrastructure/http/PlanController.js';
import { PlanRouter } from '../modules/plans/infrastructure/http/PlanRouter.js';
import { PlanDao } from '../modules/plans/infrastructure/persistence/PlanDao.js';
import { PlanRepositoryImpl } from '../modules/plans/infrastructure/persistence/PlanRepositoryImpl.js';
import { CreatePortalSessionUseCase } from '../modules/portal/application/CreatePortalSessionUseCase.js';
import { ProductService } from '../modules/products/application/ProductService.js';
import { ProductController } from '../modules/products/infrastructure/http/ProductController.js';
import { ProductRouter } from '../modules/products/infrastructure/http/ProductRouter.js';
import { ProductDao } from '../modules/products/infrastructure/persistence/ProductDao.js';
import { ProductRepositoryImpl } from '../modules/products/infrastructure/persistence/ProductRepositoryImpl.js';
import { ProviderMappingService } from '../modules/provider-mappings/application/ProviderMappingService.js';
import { ProviderMappingController } from '../modules/provider-mappings/infrastructure/http/ProviderMappingController.js';
import { ProviderMappingRouter } from '../modules/provider-mappings/infrastructure/http/ProviderMappingRouter.js';
import { ProviderMappingDao } from '../modules/provider-mappings/infrastructure/persistence/ProviderMappingDao.js';
import { ProviderPriceRepositoryImpl } from '../modules/provider-mappings/infrastructure/persistence/ProviderPriceRepositoryImpl.js';
import { BillingProviderRegistryImpl } from '../modules/providers/infrastructure/BillingProviderRegistryImpl.js';
import { PurchaseService } from '../modules/purchases/application/PurchaseService.js';
import { PurchaseController } from '../modules/purchases/infrastructure/http/PurchaseController.js';
import { PurchaseRouter } from '../modules/purchases/infrastructure/http/PurchaseRouter.js';
import { PurchaseDao } from '../modules/purchases/infrastructure/persistence/PurchaseDao.js';
import { PurchaseRepositoryImpl } from '../modules/purchases/infrastructure/persistence/PurchaseRepositoryImpl.js';
import { ReconciliationService } from '../modules/reconciliation/application/ReconciliationService.js';
import { ReconciliationController } from '../modules/reconciliation/infrastructure/http/ReconciliationController.js';
import { ReconciliationRouter } from '../modules/reconciliation/infrastructure/http/ReconciliationRouter.js';
import { ReconciliationDao } from '../modules/reconciliation/infrastructure/persistence/ReconciliationDao.js';
import { ReconciliationRepositoryImpl } from '../modules/reconciliation/infrastructure/persistence/ReconciliationRepositoryImpl.js';
import { OAuthService } from '../modules/service-auth/application/OAuthService.js';
import { BillingSchedulerService } from '../modules/scheduler/application/BillingSchedulerService.js';
import { OAuthController } from '../modules/service-auth/infrastructure/http/OAuthController.js';
import { OAuthRouter } from '../modules/service-auth/infrastructure/http/OAuthRouter.js';
import { ServiceClientService } from '../modules/service-clients/application/ServiceClientService.js';
import { ServiceClientController } from '../modules/service-clients/infrastructure/http/ServiceClientController.js';
import { ServiceClientRouter } from '../modules/service-clients/infrastructure/http/ServiceClientRouter.js';
import { ServiceClientDao } from '../modules/service-clients/infrastructure/persistence/ServiceClientDao.js';
import { ServiceClientRepositoryImpl } from '../modules/service-clients/infrastructure/persistence/ServiceClientRepositoryImpl.js';
import { ServiceIdentityService } from '../modules/service-identities/application/ServiceIdentityService.js';
import { ServiceIdentityController } from '../modules/service-identities/infrastructure/http/ServiceIdentityController.js';
import { ServiceIdentityRouter } from '../modules/service-identities/infrastructure/http/ServiceIdentityRouter.js';
import { ServiceIdentityDao } from '../modules/service-identities/infrastructure/persistence/ServiceIdentityDao.js';
import { ServiceIdentityRepositoryImpl } from '../modules/service-identities/infrastructure/persistence/ServiceIdentityRepositoryImpl.js';
import { SubscriptionService } from '../modules/subscriptions/application/SubscriptionService.js';
import { SubscriptionActionService } from '../modules/subscription-actions/application/SubscriptionActionService.js';
import { SubscriptionActionController } from '../modules/subscription-actions/infrastructure/http/SubscriptionActionController.js';
import { SubscriptionActionRouter } from '../modules/subscription-actions/infrastructure/http/SubscriptionActionRouter.js';
import { GetBillingStatusUseCase } from '../modules/subscriptions/application/GetBillingStatusUseCase.js';
import { SubscriptionController } from '../modules/subscriptions/infrastructure/http/SubscriptionController.js';
import { SubscriptionRouter } from '../modules/subscriptions/infrastructure/http/SubscriptionRouter.js';
import { SubscriptionDao } from '../modules/subscriptions/infrastructure/persistence/SubscriptionDao.js';
import { SubscriptionRepositoryImpl } from '../modules/subscriptions/infrastructure/persistence/SubscriptionRepositoryImpl.js';
import { TimelineService } from '../modules/timeline/application/TimelineService.js';
import { TimelineController } from '../modules/timeline/infrastructure/http/TimelineController.js';
import { TimelineRouter } from '../modules/timeline/infrastructure/http/TimelineRouter.js';
import { TimelineDao } from '../modules/timeline/infrastructure/persistence/TimelineDao.js';
import { TimelineRepositoryImpl } from '../modules/timeline/infrastructure/persistence/TimelineRepositoryImpl.js';
import { ProviderEventService } from '../modules/webhooks/application/ProviderEventService.js';
import { StripeWebhookService } from '../modules/webhooks/infrastructure/stripe/StripeWebhookService.js';
import { PayPalWebhookService } from '../modules/webhooks/infrastructure/paypal/PayPalWebhookService.js';
import { AppleWebhookService } from '../modules/webhooks/infrastructure/apple/AppleWebhookService.js';
import { ProviderEventController } from '../modules/webhooks/infrastructure/http/ProviderEventController.js';
import { ProviderEventRouter } from '../modules/webhooks/infrastructure/http/ProviderEventRouter.js';
import { AppleWebhookController } from '../modules/webhooks/infrastructure/http/AppleWebhookController.js';
import { AppleWebhookRouter } from '../modules/webhooks/infrastructure/http/AppleWebhookRouter.js';
import { PayPalWebhookController } from '../modules/webhooks/infrastructure/http/PayPalWebhookController.js';
import { PayPalWebhookRouter } from '../modules/webhooks/infrastructure/http/PayPalWebhookRouter.js';
import { StripeWebhookController } from '../modules/webhooks/infrastructure/http/StripeWebhookController.js';
import { StripeWebhookRouter } from '../modules/webhooks/infrastructure/http/StripeWebhookRouter.js';
import { ProviderEventDao } from '../modules/webhooks/infrastructure/persistence/ProviderEventDao.js';
import { ProviderEventRepositoryImpl } from '../modules/webhooks/infrastructure/persistence/ProviderEventRepositoryImpl.js';
import { RefundService } from '../modules/refunds/application/RefundService.js';
import { RefundController } from '../modules/refunds/infrastructure/http/RefundController.js';
import { RefundRouter } from '../modules/refunds/infrastructure/http/RefundRouter.js';
import { RefundDao } from '../modules/refunds/infrastructure/persistence/RefundDao.js';
import { RefundRepositoryImpl } from '../modules/refunds/infrastructure/persistence/RefundRepositoryImpl.js';
import { TYPES } from './types.js';
import type { ProductEventOptions } from '../modules/product-events/domain/ProductEventOptions.js';
import type { ProductEventDeliveryClient } from '../modules/product-events/domain/ProductEventDeliveryClient.js';

export function createContainer(): Container {
  const container = new Container({ defaultScope: 'Singleton' });

  container.bind(TYPES.Knex).toConstantValue(db);
  container.bind<LoggerService>(TYPES.LoggerService).to(WinstonLoggerService);

  const faultRule = StagingFaultConfiguration.read(
    process.env, configService.getString('http.publicUrl'), Date.now(), configService.getString('runtime.topology') as 'single' | 'multi'
  );

  if (faultRule) {
    const faults = new StagingAcceptanceFaults(faultRule,
      new DurableFaultConsumption('/home/billing-acceptance-faults'), container.get<LoggerService>(TYPES.LoggerService));

    container.bind(TYPES.StagingAcceptanceFaults).toConstantValue(faults);
    container.bind(TYPES.CheckoutFinalizationCheckpoint).toConstantValue(faults);
    container.bind(TYPES.ProviderEventCheckpoint).toConstantValue(faults);
    container.bind(TYPES.JobProcessingCheckpoint).toConstantValue(faults);
  }

  container.bind<MetricsService>(TYPES.MetricsService).to(BillingTelemetryMetricsService);
  container.bind(TYPES.JobExecutionContext).to(JobExecutionContextImpl).inSingletonScope();
  container
    .bind(TYPES.WorkLeaseOptions)
    .toDynamicValue(() => ({
      durationMs: configService.getNumber('jobs.queue.leaseDurationMs'),
      renewalMs: configService.getNumber('jobs.queue.leaseRenewalMs')
    }));
  container.bind(TYPES.ProviderEventExecutionContext).to(ProviderEventExecutionContextImpl).inSingletonScope();
  container.bind(TYPES.ProviderEventProcessor).to(ProviderEventProcessor).inSingletonScope();
  container.bind(TYPES.ProviderEventRecoveryService).to(ProviderEventRecoveryService);
  container.bind(TYPES.ProviderEventRecoveryHandlers).toDynamicValue(() => ({
    enabledProviders: () => [
      ...(configService.getBoolean('stripe.enabled') ? ['stripe'] : []),
      ...(configService.getBoolean('paypal.enabled') ? ['paypal'] : []),
      ...(configService.getBoolean('apple.enabled') ? ['apple'] : []),
      ...(configService.getBoolean('googlePlay.enabled') ? ['google_play'] : [])
    ],
    process: async (provider: string, id: number) => {
      if (provider === 'stripe')
        await container.get<StripeWebhookService>(TYPES.StripeWebhookService).reprocess(id, 'recovery');
      else if (provider === 'apple')
        await container.get<AppleWebhookService>(TYPES.AppleWebhookService).reprocess(id, 'recovery');
      else if (provider === 'paypal')
        await container.get<PayPalWebhookService>(TYPES.PayPalWebhookService).reprocess(id, 'recovery');
      else if (provider === 'google_play')
        await container
          .get<GooglePlayReconciliationService>(TYPES.GooglePlayReconciliationService)
          .processRtdn(id, 'recovery');
      else throw new Error('Unsupported provider recovery.');
    }
  }));
  container.bind(TYPES.ProductEventDao).to(ProductEventDao);
  container.bind(TYPES.ProductEventRepository).to(ProductEventRepositoryImpl);
  container
    .bind<ProductEventOptions>(TYPES.ProductEventOptions)
    .toDynamicValue(() => ({
      ...config.productEvents,
      delivery: {
        ...config.productEvents.delivery,
        leaseRenewalMs: configService.getNumber('jobs.queue.leaseRenewalMs')
      }
    }));
  container.bind<ProductEventDeliveryClient>(TYPES.ProductEventDeliveryClient).to(ProductEventHttpDeliveryClient);
  container.bind(TYPES.ProductEventService).to(ProductEventService);
  container.bind(TYPES.ProductEventController).to(ProductEventController);
  container.bind(TYPES.ProductEventRouter).to(ProductEventRouter);
  container.bind(TYPES.JobDao).to(JobDao);
  container.bind(TYPES.DatabaseJobQueue).to(DatabaseJobQueue);
  container.bind(TYPES.BullMqJobQueue).to(BullMqJobQueue);
  container.bind<JobQueue>(TYPES.JobQueue).toDynamicValue(() => {
    if (configService.getString('jobs.queue.provider') === 'bullmq') {
      return container.get<JobQueue>(TYPES.BullMqJobQueue);
    }

    return container.get<JobQueue>(TYPES.DatabaseJobQueue);
  });
  container.bind(TYPES.JobService).to(JobService);
  container.bind(TYPES.BillingJobWorkerService).to(BillingJobWorkerService);
  container.bind(TYPES.JobController).to(JobController);
  container.bind(TYPES.JobRouter).to(JobRouter);

  container.bind(TYPES.BillingActivityDao).to(BillingActivityDao);
  container.bind(TYPES.BillingActivityRepository).to(BillingActivityRepositoryImpl);
  container.bind(TYPES.BillingActivityBackfillRepository).to(BillingActivityBackfillRepositoryImpl);
  container.bind(TYPES.BillingActivityService).to(BillingActivityService);
  container.bind(TYPES.BillingActivityBackfillService).to(BillingActivityBackfillService);
  container.bind(TYPES.BillingActivityController).to(BillingActivityController);
  container.bind(TYPES.BillingActivityRouter).to(BillingActivityRouter);

  container.bind(TYPES.UsageDao).to(UsageDao);
  container.bind(TYPES.UsageRepository).to(UsageRepositoryImpl);
  container.bind(TYPES.UsageOptions).toDynamicValue(() => ({
    enabled: configService.getBoolean('usage.enabled'),
    defaultMeter: configService.getString('usage.defaultMeter'),
    reservationTtlSeconds: configService.getNumber('usage.reservationTtlSeconds'),
    metronomeIngestBatchSize: configService.getNumber('usage.metronome.ingestBatchSize'),
    metronomeFlushIntervalMs: configService.getNumber('usage.metronome.ingestFlushIntervalMs'),
    retryBackoffMs: configService.getNumber('jobs.queue.retryBackoffMs')
  }));
  container.bind(TYPES.UsageService).to(UsageService);
  container.bind(TYPES.UsageOutboxService).to(UsageOutboxService);
  container.bind(TYPES.NoopUsageSink).to(NoopUsageSink);
  container.bind(TYPES.MetronomeUsageSink).to(MetronomeUsageSink);
  container.bind<UsageMeteringSink>(TYPES.UsageMeteringSink).toDynamicValue(() => {
    if (configService.getString('usage.sink') === 'metronome' && configService.getBoolean('usage.metronome.enabled')) {
      return container.get<UsageMeteringSink>(TYPES.MetronomeUsageSink);
    }

    return container.get<UsageMeteringSink>(TYPES.NoopUsageSink);
  });
  container.bind(TYPES.UsageInternalController).to(UsageInternalController);
  container.bind(TYPES.UsageInternalRouter).to(UsageInternalRouter);
  container.bind(TYPES.UsageAdminController).to(UsageAdminController);
  container.bind(TYPES.UsageAdminRouter).to(UsageAdminRouter);
  container.bind(TYPES.MetronomeWebhookDao).to(MetronomeWebhookDao);
  container.bind(TYPES.MetronomeWebhookService).to(MetronomeWebhookService);
  container.bind(TYPES.MetronomeWebhookController).to(MetronomeWebhookController);
  container.bind(TYPES.MetronomeWebhookRouter).to(MetronomeWebhookRouter);

  container.bind(TYPES.AuditLogDao).to(AuditLogDao);
  container.bind(TYPES.AuditLogRepository).to(AuditLogRepositoryImpl);
  container.bind(TYPES.AuditLogService).to(AuditLogService);
  container.bind(TYPES.AuditLogController).to(AuditLogController);
  container.bind(TYPES.AuditLogRouter).to(AuditLogRouter);

  container.bind(TYPES.ProductDao).to(ProductDao);
  container.bind(TYPES.ProductRepository).to(ProductRepositoryImpl);
  container.bind(TYPES.ProductService).to(ProductService);
  container.bind(TYPES.ProductController).to(ProductController);
  container.bind(TYPES.ProductRouter).to(ProductRouter);

  container.bind(TYPES.PlanDao).to(PlanDao);
  container.bind(TYPES.PlanRepository).to(PlanRepositoryImpl);
  container.bind(TYPES.PlanService).to(PlanService);
  container.bind(TYPES.PlanController).to(PlanController);
  container.bind(TYPES.PlanRouter).to(PlanRouter);

  container.bind(TYPES.EntitlementDao).to(EntitlementDao);
  container.bind(TYPES.EntitlementRepository).to(EntitlementRepositoryImpl);
  container.bind(TYPES.EntitlementGrantDao).to(EntitlementGrantDao);
  container.bind(TYPES.EntitlementGrantRepository).to(EntitlementGrantRepositoryImpl);
  container.bind(TYPES.EntitlementService).to(EntitlementService);
  container.bind(TYPES.ResolveEntitlementsUseCase).to(ResolveEntitlementsUseCase);
  container.bind(TYPES.EntitlementController).to(EntitlementController);
  container.bind(TYPES.EntitlementRouter).to(EntitlementRouter);

  container.bind(TYPES.ProviderMappingDao).to(ProviderMappingDao);
  container.bind(TYPES.ProviderMappingRepository).to(ProviderPriceRepositoryImpl);
  container.bind(TYPES.ProviderMappingService).to(ProviderMappingService);
  container.bind(TYPES.ProviderMappingController).to(ProviderMappingController);
  container.bind(TYPES.ProviderMappingRouter).to(ProviderMappingRouter);

  container.bind(TYPES.PurchaseDao).to(PurchaseDao);
  container.bind(TYPES.PurchaseRepository).to(PurchaseRepositoryImpl);
  container.bind(TYPES.PurchaseService).to(PurchaseService);
  container.bind(TYPES.PurchaseController).to(PurchaseController);
  container.bind(TYPES.PurchaseRouter).to(PurchaseRouter);

  container.bind(TYPES.RefundDao).to(RefundDao);
  container.bind(TYPES.RefundRepository).to(RefundRepositoryImpl);
  container.bind(TYPES.RefundService).to(RefundService);
  container.bind(TYPES.RefundController).to(RefundController);
  container.bind(TYPES.RefundRouter).to(RefundRouter);

  container.bind(TYPES.DisputeDao).to(DisputeDao);
  container.bind(TYPES.DisputeRepository).to(DisputeRepositoryImpl);
  container.bind(TYPES.DisputeService).to(DisputeService);
  container.bind(TYPES.DisputeController).to(DisputeController);
  container.bind(TYPES.DisputeRouter).to(DisputeRouter);

  container.bind(TYPES.PaymentAttemptDao).to(PaymentAttemptDao);
  container.bind(TYPES.PaymentAttemptRepository).to(PaymentAttemptRepositoryImpl);
  container.bind(TYPES.PaymentAttemptService).to(PaymentAttemptService);
  container.bind(TYPES.PaymentAttemptController).to(PaymentAttemptController);
  container.bind(TYPES.PaymentAttemptRouter).to(PaymentAttemptRouter);

  container.bind(TYPES.ServiceClientDao).to(ServiceClientDao);
  container.bind(TYPES.ServiceClientRepository).to(ServiceClientRepositoryImpl);
  container.bind(TYPES.ServiceClientService).to(ServiceClientService);
  container.bind(TYPES.ServiceClientController).to(ServiceClientController);
  container.bind(TYPES.ServiceClientRouter).to(ServiceClientRouter);

  container.bind(TYPES.ServiceIdentityDao).to(ServiceIdentityDao);
  container.bind(TYPES.ServiceIdentityRepository).to(ServiceIdentityRepositoryImpl);
  container.bind(TYPES.ServiceIdentityService).to(ServiceIdentityService);
  container.bind(TYPES.ServiceIdentityController).to(ServiceIdentityController);
  container.bind(TYPES.ServiceIdentityRouter).to(ServiceIdentityRouter);

  container.bind(TYPES.AccountDao).to(AccountDao);
  container.bind(TYPES.AccountRepository).to(BillingAccountRepositoryImpl);
  container.bind(TYPES.AccountService).to(AccountService);
  container.bind(TYPES.AccountController).to(AccountController);
  container.bind(TYPES.AccountRouter).to(AccountRouter);

  container.bind<ReviewAccessOptions>(TYPES.ReviewAccessOptions).toDynamicValue(() => ({
    apple: {
      recoveryEnvironment: configService.getString('apple.recoveryEnvironment') as NonNullable<ReviewAccessOptions['apple']['recoveryEnvironment']>,
      verificationMode: configService.getString(
        'apple.verificationMode'
      ) as ReviewAccessOptions['apple']['verificationMode'],
      bundleId: configService.getString('apple.bundleId')
    },
    testPurchaseAuthorizationMode: configService.getString(
      'testPurchaseAuthorization.mode'
    ) as ReviewAccessOptions['testPurchaseAuthorizationMode']
  }));
  container.bind(TYPES.ReviewAccessDao).to(ReviewAccessDao);
  container.bind<ReviewAccessRepository>(TYPES.ReviewAccessRepository).to(ReviewAccessRepositoryImpl);
  container.bind(TYPES.EffectiveAccessService).to(EffectiveAccessService);
  container.bind(TYPES.ApplePurchaseContextService).to(ApplePurchaseContextService);
  container.bind(TYPES.TestPurchaseAuthorizationService).to(TestPurchaseAuthorizationService);
  container.bind(TYPES.ReviewAccessAdminService).to(ReviewAccessAdminService);
  container.bind(TYPES.ReviewAccessExpirationService).to(ReviewAccessExpirationService).inSingletonScope();
  container.bind(TYPES.ReviewAccessAdminController).to(ReviewAccessAdminController);
  container.bind(TYPES.ReviewAccessAdminRouter).to(ReviewAccessAdminRouter);

  container.bind(TYPES.SubscriptionDao).to(SubscriptionDao);
  container.bind(TYPES.SubscriptionRepository).to(SubscriptionRepositoryImpl);
  container.bind(TYPES.SubscriptionService).to(SubscriptionService);
  container.bind(TYPES.GetBillingStatusUseCase).to(GetBillingStatusUseCase);
  container.bind(TYPES.SubscriptionController).to(SubscriptionController);
  container.bind(TYPES.SubscriptionRouter).to(SubscriptionRouter);
  container.bind(TYPES.SubscriptionActionService).to(SubscriptionActionService);
  container.bind(TYPES.SubscriptionActionController).to(SubscriptionActionController);
  container.bind(TYPES.SubscriptionActionRouter).to(SubscriptionActionRouter);

  container.bind(TYPES.ProviderEventDao).to(ProviderEventDao);
  container.bind(TYPES.ProviderEventRepository).to(ProviderEventRepositoryImpl);
  container.bind(TYPES.ProviderEventService).to(ProviderEventService);
  container.bind(TYPES.ProviderEventController).to(ProviderEventController);
  container.bind(TYPES.ProviderEventRouter).to(ProviderEventRouter);

  container.bind(TYPES.InternalBillingDao).to(InternalBillingDao);
  container.bind(TYPES.InternalBillingRepository).to(InternalBillingRepositoryImpl);
  container.bind(TYPES.BillingApplicationService).to(BillingApplicationService);
  container.bind(TYPES.InternalController).to(InternalController);
  container.bind(TYPES.InternalRouter).to(InternalRouter);
  registerAccountDeletion(container);
  registerBillingMutations(container);
  container.bind(TYPES.AppleRecoveryRepository).to(AppleRecoveryDao);
  container.bind(TYPES.AppleTransactionService).to(AppleTransactionService);
  container.bind(TYPES.AppleReconciliationService).toDynamicValue(context => new AppleReconciliationService(
    new AppleStatusQueueDao(context.get(TYPES.Knex), configService.getString('jobs.queue.name')),
    context.get<AppleTransactionService>(TYPES.AppleTransactionService), {
      enabled: configService.getBoolean('apple.enabled') && configService.getBoolean('apple.reconciliation.enabled'),
      mode: configService.getString('apple.verificationMode'),
      batchSize: configService.getNumber('apple.reconciliation.batchSize'),
      enforceTestPurchases: configService.getString('testPurchaseAuthorization.mode') === 'enforce',
      staging: process.env.APP_ENVIRONMENT === 'staging'
    }, context.get(TYPES.LoggerService)
  ));
  container.bind(TYPES.AppleInternalController).to(AppleInternalController);
  container.bind(TYPES.AppleInternalRouter).to(AppleInternalRouter);
  container.bind(TYPES.AppleAdminController).to(AppleAdminController);
  container.bind(TYPES.AppleAdminRouter).to(AppleAdminRouter);
  container.bind<GooglePlayTokenVault>(TYPES.GooglePlayTokenVault).to(AesGcmGooglePlayTokenVault);
  container.bind<GooglePlayTokenHasher>(TYPES.GooglePlayTokenHasher).to(Sha256GooglePlayTokenHasher);
  container.bind<GooglePlayOptions>(TYPES.GooglePlayOptions).toDynamicValue(() => ({
    enabled: configService.getBoolean('googlePlay.enabled'),
    packageName: configService.getString('googlePlay.packageName'),
    reconciliation: {
      batchSize: configService.getNumber('googlePlay.reconciliation.batchSize'),
      voidedLookbackHours: configService.getNumber('googlePlay.reconciliation.voidedLookbackHours')
    }
  }));
  container.bind(TYPES.GooglePlayPurchaseTokenDao).to(GooglePlayPurchaseTokenDao);
  container
    .bind<GooglePlayPurchaseTokenRepository>(TYPES.GooglePlayPurchaseTokenRepository)
    .to(GooglePlayPurchaseTokenRepositoryImpl);
  container
    .bind<GooglePlayPublisher>(TYPES.GooglePlayPublisher)
    .toDynamicValue(() => createConfiguredGooglePlayPublisher(configService))
    .inSingletonScope();
  container.bind<GooglePlayRtdnAuthenticator>(TYPES.GooglePlayRtdnAuthenticator).to(GoogleOidcRtdnAuthenticator);
  container.bind(TYPES.GooglePlayPurchaseService).to(GooglePlayPurchaseService);
  container.bind(TYPES.GooglePlayReconciliationService).to(GooglePlayReconciliationService);
  container.bind(TYPES.GooglePlayRtdnService).to(GooglePlayRtdnService);
  container.bind(TYPES.GooglePlayInternalController).to(GooglePlayInternalController);
  container.bind(TYPES.GooglePlayInternalRouter).to(GooglePlayInternalRouter);
  container.bind(TYPES.GooglePlayRtdnController).to(GooglePlayRtdnController);
  container.bind(TYPES.GooglePlayRtdnRouter).to(GooglePlayRtdnRouter);
  container.bind(TYPES.CheckoutSessionDao).to(CheckoutSessionDao);
  container.bind(TYPES.CheckoutSessionRepository).to(CheckoutSessionRepositoryImpl);
  container.bind(TYPES.ReturnDestinations).toConstantValue(configService.get('returnDestinations'));
  container.bind(TYPES.CreateCheckoutSessionUseCase).to(CreateCheckoutSessionUseCase);
  container.bind(TYPES.FinalizeCheckoutSessionUseCase).to(FinalizeCheckoutSessionUseCase);
  container.bind(TYPES.CreatePortalSessionUseCase).to(CreatePortalSessionUseCase);
  container.bind(TYPES.BillingProviderRegistry).to(BillingProviderRegistryImpl);

  container.bind(TYPES.TimelineDao).to(TimelineDao);
  container.bind(TYPES.TimelineRepository).to(TimelineRepositoryImpl);
  container.bind(TYPES.TimelineService).to(TimelineService);
  container.bind(TYPES.TimelineController).to(TimelineController);
  container.bind(TYPES.TimelineRouter).to(TimelineRouter);

  container.bind(TYPES.ReconciliationDao).to(ReconciliationDao);
  container.bind(TYPES.ReconciliationRepository).to(ReconciliationRepositoryImpl);
  container.bind(TYPES.ReconciliationService).to(ReconciliationService);
  container.bind(TYPES.ReconciliationController).to(ReconciliationController);
  container.bind(TYPES.ReconciliationRouter).to(ReconciliationRouter);

  container.bind(TYPES.CheckoutMaintenanceService).to(CheckoutMaintenanceService);
  container.bind(TYPES.CheckoutMaintenanceController).to(CheckoutMaintenanceController);
  container.bind(TYPES.CheckoutMaintenanceRouter).to(CheckoutMaintenanceRouter);
  container.bind(TYPES.ScheduleDao).to(ScheduleDao);
  container.bind(TYPES.ScheduleRepository).to(ScheduleRepositoryImpl);
  container.bind(TYPES.ScheduleQueueName).toConstantValue(configService.getString('jobs.queue.name'));
  container.bind(TYPES.BillingSchedulerService).to(BillingSchedulerService);

  container.bind(TYPES.OAuthService).to(OAuthService);
  container.bind(TYPES.OAuthController).to(OAuthController);
  container.bind(TYPES.OAuthRouter).to(OAuthRouter);

  container.bind(TYPES.StripeWebhookService).to(StripeWebhookService);
  container.bind(TYPES.StripeWebhookController).to(StripeWebhookController);
  container.bind(TYPES.StripeWebhookRouter).to(StripeWebhookRouter);
  container.bind(TYPES.PayPalWebhookService).to(PayPalWebhookService);
  container.bind(TYPES.PayPalWebhookController).to(PayPalWebhookController);
  container.bind(TYPES.PayPalWebhookRouter).to(PayPalWebhookRouter);
  container.bind(TYPES.AppleWebhookService).to(AppleWebhookService);
  container.bind(TYPES.AppleWebhookController).to(AppleWebhookController);
  container.bind(TYPES.AppleWebhookRouter).to(AppleWebhookRouter);

  container.bind(TYPES.ProviderOperationDao).to(ProviderOperationDao).inSingletonScope();
  container.bind(TYPES.ProviderOperationRepository).to(ProviderOperationRepositoryImpl).inSingletonScope();
  container.bind(TYPES.ProviderOperationExecutionContext).to(ProviderOperationExecutionContextImpl).inSingletonScope();
  container.bind(TYPES.CheckoutCreationService).to(CheckoutCreationService).inSingletonScope();
  container.bind(TYPES.ProviderOperationEnvironments).toConstantValue({
    stripe: /^(sk|rk)_live_/.test(configService.getOptionalString('stripe.secretKey') ?? '') ? 'live' : 'test',
    paypal: configService.getString('paypal.environment')
  });
  container.bind(TYPES.ProviderOperationService).to(ProviderOperationService).inSingletonScope();
  container.bind(TYPES.RuntimeDatabaseDao).to(RuntimeDatabaseDao).inSingletonScope();
  container.bind(TYPES.RuntimeReadiness).to(RuntimeReadiness).inSingletonScope();
  container.bind(TYPES.RateLimitCleanup).toConstantValue(rateLimitRuntime);
  container.bind(TYPES.RateLimitRuntime).toConstantValue(rateLimitRuntime);
  container.bind(TYPES.RuntimeRouter).to(RuntimeRouter).inSingletonScope();

  return container;
}

export const container = createContainer();
