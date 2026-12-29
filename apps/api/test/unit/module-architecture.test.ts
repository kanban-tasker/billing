import { expect } from 'chai';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const moduleRoot = path.resolve(__dirname, '../../src/modules');
const unitRoot = __dirname;

const verticalModules = [
  {
    directory: 'products',
    files: [
      'domain/ProductRepository.ts',
      'application/ProductService.ts',
      'infrastructure/http/ProductController.ts',
      'infrastructure/http/ProductRouter.ts',
      'infrastructure/http/product.schema.ts',
      'infrastructure/persistence/ProductDao.ts',
      'infrastructure/persistence/ProductRepositoryImpl.ts'
    ]
  },
  {
    directory: 'plans',
    files: [
      'domain/PlanRepository.ts',
      'application/PlanService.ts',
      'infrastructure/http/PlanController.ts',
      'infrastructure/http/PlanRouter.ts',
      'infrastructure/http/plan.schema.ts',
      'infrastructure/persistence/PlanDao.ts',
      'infrastructure/persistence/PlanRepositoryImpl.ts'
    ]
  },
  {
    directory: 'entitlements',
    files: [
      'domain/EntitlementRepository.ts',
      'application/EntitlementService.ts',
      'application/ResolveEntitlementsUseCase.ts',
      'infrastructure/http/EntitlementController.ts',
      'infrastructure/http/EntitlementRouter.ts',
      'infrastructure/persistence/EntitlementDao.ts',
      'infrastructure/persistence/EntitlementRepositoryImpl.ts'
    ]
  },
  {
    directory: 'entitlement-grants',
    files: [
      'domain/EntitlementGrantRepository.ts',
      'application/EntitlementGrantDtos.ts',
      'infrastructure/persistence/EntitlementGrantDao.ts',
      'infrastructure/persistence/EntitlementGrantRepositoryImpl.ts'
    ]
  },
  {
    directory: 'accounts',
    files: [
      'domain/BillingAccountRepository.ts',
      'application/AccountService.ts',
      'infrastructure/http/AccountController.ts',
      'infrastructure/http/AccountRouter.ts',
      'infrastructure/persistence/AccountDao.ts',
      'infrastructure/persistence/BillingAccountRepositoryImpl.ts'
    ]
  },
  {
    directory: 'subscriptions',
    files: [
      'domain/SubscriptionRepository.ts',
      'application/GetBillingStatusUseCase.ts',
      'application/SubscriptionService.ts',
      'infrastructure/http/SubscriptionController.ts',
      'infrastructure/http/SubscriptionRouter.ts',
      'infrastructure/persistence/SubscriptionDao.ts',
      'infrastructure/persistence/SubscriptionRepositoryImpl.ts'
    ]
  },
  {
    directory: 'provider-mappings',
    files: [
      'domain/ProviderPriceRepository.ts',
      'application/ProviderMappingService.ts',
      'infrastructure/http/ProviderMappingController.ts',
      'infrastructure/http/ProviderMappingRouter.ts',
      'infrastructure/persistence/ProviderMappingDao.ts',
      'infrastructure/persistence/ProviderPriceRepositoryImpl.ts'
    ]
  },
  {
    directory: 'purchases',
    files: [
      'domain/PurchaseRepository.ts',
      'application/PurchaseService.ts',
      'infrastructure/http/PurchaseController.ts',
      'infrastructure/http/PurchaseRouter.ts',
      'infrastructure/persistence/PurchaseDao.ts',
      'infrastructure/persistence/PurchaseRepositoryImpl.ts'
    ]
  },
  {
    directory: 'service-clients',
    files: [
      'domain/ServiceClientRepository.ts',
      'application/ServiceClientService.ts',
      'infrastructure/http/ServiceClientController.ts',
      'infrastructure/http/ServiceClientRouter.ts',
      'infrastructure/persistence/ServiceClientDao.ts',
      'infrastructure/persistence/ServiceClientRepositoryImpl.ts'
    ]
  },
  {
    directory: 'service-identities',
    files: [
      'domain/ServiceIdentityRepository.ts',
      'application/ServiceIdentityService.ts',
      'infrastructure/http/ServiceIdentityController.ts',
      'infrastructure/http/ServiceIdentityRouter.ts',
      'infrastructure/persistence/ServiceIdentityDao.ts',
      'infrastructure/persistence/ServiceIdentityRepositoryImpl.ts'
    ]
  },
  {
    directory: 'audit-logs',
    files: [
      'domain/AuditLogRepository.ts',
      'application/AuditLogService.ts',
      'infrastructure/http/AuditLogController.ts',
      'infrastructure/http/AuditLogRouter.ts',
      'infrastructure/persistence/AuditLogDao.ts',
      'infrastructure/persistence/AuditLogRepositoryImpl.ts'
    ]
  },
  {
    directory: 'webhooks',
    files: [
      'domain/ProviderEventRepository.ts',
      'application/ProviderEventService.ts',
      'infrastructure/http/AppleWebhookRouter.ts',
      'infrastructure/http/ProviderEventRouter.ts',
      'infrastructure/http/PayPalWebhookRouter.ts',
      'infrastructure/http/StripeWebhookRouter.ts',
      'infrastructure/persistence/ProviderEventDao.ts',
      'infrastructure/persistence/ProviderEventRepositoryImpl.ts',
      'infrastructure/apple/AppleWebhookService.ts',
      'infrastructure/paypal/PayPalWebhookService.ts',
      'infrastructure/stripe/StripeWebhookService.ts'
    ]
  },
  {
    directory: 'apple',
    files: [
      'application/AppleTransactionService.ts',
      'infrastructure/http/AppleAdminController.ts',
      'infrastructure/http/AppleAdminRouter.ts',
      'infrastructure/http/AppleInternalController.ts',
      'infrastructure/http/AppleInternalRouter.ts'
    ]
  },
  {
    directory: 'jobs',
    files: [
      'domain/JobQueue.ts',
      'application/JobService.ts',
      'application/BillingJobWorkerService.ts',
      'infrastructure/http/JobController.ts',
      'infrastructure/http/JobRouter.ts',
      'infrastructure/persistence/JobDao.ts',
      'infrastructure/DatabaseJobQueue.ts',
      'infrastructure/BullMqJobQueue.ts'
    ]
  },
  {
    directory: 'billing-activity',
    files: [
      'domain/BillingActivityRepository.ts',
      'domain/BillingActivityBackfillRepository.ts',
      'application/BillingActivityService.ts',
      'application/BillingActivityBackfillService.ts',
      'application/BillingActivityDtos.ts',
      'infrastructure/http/BillingActivityController.ts',
      'infrastructure/http/BillingActivityRouter.ts',
      'infrastructure/persistence/BillingActivityDao.ts',
      'infrastructure/persistence/BillingActivityBackfillRepositoryImpl.ts',
      'infrastructure/persistence/BillingActivityRepositoryImpl.ts'
    ]
  }
];

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = path.join(directory, entry);
    return statSync(fullPath).isDirectory() ? walk(fullPath) : [fullPath];
  });
}

describe('API module architecture', () => {
  for (const module of verticalModules) {
    it(`${module.directory} keeps vertical domain/application/infrastructure files`, () => {
      for (const file of module.files) {
        const expected = path.join(moduleRoot, module.directory, file);
        expect(existsSync(expected), expected).to.equal(true);
      }
    });
  }

  it('uses injectable router classes instead of router factory functions', () => {
    const routerFiles = walk(moduleRoot).filter((file) => file.endsWith('Router.ts'));
    expect(routerFiles.length).to.be.greaterThan(0);

    for (const file of routerFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).to.match(/@injectable\(\)[\s\S]*export class \w+Router/);
      expect(text, file).not.to.match(/export function create\w+Router/);
    }
  });

  it('keeps domain and application layers free of framework/provider infrastructure imports', () => {
    const files = walk(moduleRoot).filter((file) => file.includes(`${path.sep}domain${path.sep}`) || file.includes(`${path.sep}application${path.sep}`));
    const forbidden = [
      /from 'express'/,
      /from 'knex'/,
      /from 'stripe'/,
      /from ['"].*\/config\.js['"]/
    ];

    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(text, file).not.to.match(pattern);
      }
    }
  });

  it('keeps class unit tests in source-mirroring module folders', () => {
    const allowedRootFiles = new Set([
      'entitlement-resolution.test.ts',
      'mappers.test.ts',
      'module-architecture.test.ts'
    ]);
    const forbiddenMixedFiles = new Set([
      'checkout.usecase.test.ts',
      'operations-hardening.test.ts',
      'portal.usecase.test.ts',
      'product.controller.test.ts',
      'product.repository.test.ts',
      'product.service.test.ts',
      'providers-and-jobs.test.ts'
    ]);

    const testFiles = walk(unitRoot).filter((file) => file.endsWith('.test.ts'));
    for (const file of testFiles) {
      const relativeFile = path.relative(unitRoot, file).split(path.sep).join('/');
      const topLevel = !relativeFile.includes('/');

      if (topLevel) {
        expect(allowedRootFiles.has(relativeFile), `${relativeFile} should live under modules/ unless it is a shared architecture/helper test`).to.equal(true);
      }
      expect(forbiddenMixedFiles.has(path.basename(relativeFile)), `${relativeFile} is a retired mixed unit-test file name`).to.equal(false);
    }
  });
});
