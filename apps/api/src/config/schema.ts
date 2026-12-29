import { z } from 'zod';
import { RedisConfigSchema } from './RedisConfig.js';
import { checkStorePolicy, storePolicySchema } from './StorePolicy.js';
import { isApplicationScheme, isReturnBase } from '../modules/checkout/domain/ReturnDestinationPolicy.js';

const explicitFlag = z.preprocess(value => value === 'true' ? true : value === 'false' ? false : value, z.boolean());
const productCode = z.string().regex(/^[a-z0-9_]{2,120}$/);

const ProductEventSubscriberSchema = z
  .object({
    key: z.string().regex(/^[a-zA-Z0-9_.-]{1,120}$/),
    enabled: explicitFlag.default(false),
    productCode,
    url: z.string().trim().default(''),
    authMode: z.enum(['hmac', 'entra']).default('hmac'),
    eventTypes: z.array(z.string()).default([]),
    hmacSecret: z.string().optional(),
    entraScope: z.string().optional(),
    entraAudience: z.string().optional()
  })
  .superRefine((subscriber, context) => {
    if (!subscriber.url) {
      if (subscriber.enabled) context.addIssue({ code: 'custom', path: ['url'],
        message: 'Product event subscriber URL is required when the subscriber is enabled.' });
      return;
    }
    try {
      const url = new URL(subscriber.url);
      if (url.username || url.password || url.hash ||
        !(url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
        context.addIssue({ code: 'custom', path: ['url'], message: 'Use an HTTPS endpoint or loopback HTTP.' });
      }
    } catch {
      context.addIssue({ code: 'custom', path: ['url'], message: 'Product event subscriber URL must be a valid URL.' });
    }
    if (!subscriber.enabled) return;
    if (subscriber.authMode === 'hmac' && !subscriber.hmacSecret?.trim()) {
      context.addIssue({ code: 'custom', path: ['hmacSecret'], message: 'Configure a signing secret for this subscriber.' });
    }
    if (subscriber.authMode === 'entra' && !subscriber.entraScope?.trim() && !subscriber.entraAudience?.trim()) {
      context.addIssue({ code: 'custom', path: ['entraScope'], message: 'Configure an Entra scope or audience.' });
    }
  });

const GooglePlayConfigSchema = z
  .object({
    enabled: explicitFlag.default(false),
    environment: z.enum(['staging', 'production']).optional(),
    projectId: z.string().trim().default(''),
    packageName: z.string().default(''),
    publisherBaseUrl: z.string().url().default('https://androidpublisher.googleapis.com'),
    requestTimeoutMs: z.coerce.number().int().positive().default(15000),
    pubSubAudience: z.string().default(''),
    pubSubServiceAccountEmail: z.string().default(''),
    authorityValidation: z
      .object({
        enabled: explicitFlag.default(false)
      })
      .default({ enabled: false }),
    testFaults: z
      .object({
        publisherUnavailableMarkerPath: z.string().trim().default('')
      })
      .default({ publisherUnavailableMarkerPath: '' }),
    encryption: z
      .object({
        activeKeyVersion: z.coerce.number().int().positive().default(1),
        activeKeyBase64: z.string().optional(),
        legacyKeys: z.record(z.string(), z.string()).default({})
      })
      .default({ activeKeyVersion: 1, legacyKeys: {} }),
    reconciliation: z
      .object({
        enabled: explicitFlag.default(false),
        intervalMinutes: z.coerce.number().int().positive().default(60),
        voidedPurchasesIntervalMinutes: z.coerce.number().int().positive().default(360),
        voidedLookbackHours: z.coerce.number().int().positive().default(72),
        batchSize: z.coerce.number().int().positive().max(1000).default(100)
      })
      .default({
        enabled: false,
        intervalMinutes: 60,
        voidedPurchasesIntervalMinutes: 360,
        voidedLookbackHours: 72,
        batchSize: 100
      })
  })
  .superRefine((value, context) => {
    if (!value.enabled && !value.authorityValidation.enabled) return;
    for (const [field, configured] of [
      ['environment', value.environment],
      ['packageName', value.packageName],
      ['projectId', value.projectId],
      ['pubSubAudience', value.pubSubAudience],
      ['pubSubServiceAccountEmail', value.pubSubServiceAccountEmail]
    ] as const) {
      if (!configured) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: field.split('.'),
          message: `${field} is required when Google Play is enabled or authority validation is requested.`
        });
      }
    }
    if (value.enabled && !value.encryption.activeKeyBase64) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['encryption', 'activeKeyBase64'],
        message: 'encryption.activeKeyBase64 is required when Google Play is enabled.'
      });
    }
    if (value.enabled && !value.reconciliation.enabled) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reconciliation', 'enabled'],
        message: 'Google Play reconciliation must be enabled when Google Play is enabled.'
      });
    }
    if (value.encryption.activeKeyBase64) {
      const key = Buffer.from(value.encryption.activeKeyBase64, 'base64');
      if (key.length !== 32) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['encryption', 'activeKeyBase64'],
          message: 'Google Play token encryption key must decode to 32 bytes.'
        });
      }
    }
    for (const [version, encoded] of Object.entries(value.encryption.legacyKeys)) {
      if (!/^[1-9]\d*$/.test(version) || Buffer.from(encoded, 'base64').length !== 32) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['encryption', 'legacyKeys', version],
          message: 'Every Google Play legacy key must use a positive numeric version and decode to 32 bytes.'
        });
      }
    }
  });

export const BillingApiConfigSchema = z
  .object({
    nodeEnv: z.enum(['development', 'test', 'production']).default('development'),
    runtime: z
      .object({
        topology: z.enum(['single', 'multi']).default('single'),
        migrations: z.enum(['auto', 'explicit']).default('auto')
      })
      .default({ topology: 'single', migrations: 'auto' }),
    redis: RedisConfigSchema.prefault({}),
    hosting: z
      .object({
        mode: z.enum(['active', 'passive']).optional()
      })
      .default({}),
    rateLimits: z
      .object({
        storage: z.enum(['memory', 'redis', 'postgres']).default('memory'),
        postgres: z.object({
          namespace: z.string().regex(/^[a-zA-Z0-9:_-]{1,80}$/).default('billing-development'),
          poolMax: z.number().int().min(1).max(16).default(2)
        }).prefault({}),
        sourceIp: z.number().int().positive().default(6000),
        service: z.number().int().positive().default(3000),
        account: z.number().int().positive().default(300),
        catalog: z.number().int().positive().default(120),
        notifications: z.number().int().positive().default(600)
      })
      .prefault({}),
    storePolicy: storePolicySchema.optional(),
    nativeReturnSchemes: z.record(productCode, z.array(z.string().refine(isApplicationScheme))).default({}),
    returnDestinations: z.record(productCode, z.array(z.string())).default({}),
    http: z
      .object({
        port: z.coerce.number().int().positive().default(4001),
        host: z.string().trim().min(1).optional(),
        publicUrl: z.string().url().default('http://localhost:4001'),
        trustProxyHops: z.coerce.number().int().min(0).max(1).default(0),
        corsOrigins: z
          .array(z.string())
          .default([
            'http://localhost:5174',
            'http://localhost:5173',
            'http://localhost:5175',
            'http://127.0.0.1:5173',
            'http://127.0.0.1:5174',
            'http://127.0.0.1:5175'
          ])
      })
      .default({
        port: 4001,
        publicUrl: 'http://localhost:4001',
        trustProxyHops: 0,
        corsOrigins: [
          'http://localhost:5174',
          'http://localhost:5173',
          'http://localhost:5175',
          'http://127.0.0.1:5173',
          'http://127.0.0.1:5174',
          'http://127.0.0.1:5175'
        ]
      }),
    database: z
      .object({
        pool: z
          .object({
            min: z.number().int().min(0).default(2),
            max: z.number().int().min(1).max(100).default(10),
            acquireTimeoutMs: z.number().int().min(100).max(30000).default(5000)
          })
          .default({ min: 2, max: 10, acquireTimeoutMs: 5000 }),
        client: z.enum(['sqlite', 'pg']).default('sqlite'),
        sqlite: z
          .object({ filename: z.string().default('data/billing.dev.db') })
          .default({ filename: 'data/billing.dev.db' }),
        postgres: z
          .object({
            connectionString: z.string().optional(),
            ssl: z
              .object({
                enabled: z.coerce.boolean().default(false),
                rejectUnauthorized: z.coerce.boolean().default(true)
              })
              .default({ enabled: false, rejectUnauthorized: true })
          })
          .default({ ssl: { enabled: false, rejectUnauthorized: true } })
      })
      .default({
        pool: { min: 2, max: 10, acquireTimeoutMs: 5000 },
        client: 'sqlite',
        sqlite: { filename: 'data/billing.dev.db' },
        postgres: { ssl: { enabled: false, rejectUnauthorized: true } }
      }),
    auth: z
      .object({
        providers: z.array(z.enum(['local', 'entra'])).default(['local', 'entra']),
        local: z
          .object({
            issuer: z.string().default('http://localhost:4001'),
            audience: z.string().default('billing-api'),
            tokenSecret: z.string().min(16).default('dev-only-change-me'),
            tokenTtlSeconds: z.coerce.number().int().positive().default(900)
          })
          .default({
            issuer: 'http://localhost:4001',
            audience: 'billing-api',
            tokenSecret: 'dev-only-change-me',
            tokenTtlSeconds: 900
          })
      })
      .default({
        providers: ['local', 'entra'],
        local: {
          issuer: 'http://localhost:4001',
          audience: 'billing-api',
          tokenSecret: 'dev-only-change-me',
          tokenTtlSeconds: 900
        }
      }),
    admin: z
      .object({
        authMode: z.enum(['local-dev', 'entra']).default('local-dev'),
        devToken: z.string().default('dev-admin-token')
      })
      .default({ authMode: 'local-dev', devToken: 'dev-admin-token' }),
    entra: z
      .object({
        enabled: z.coerce.boolean().default(false),
        tenantId: z.string().optional(),
        audience: z.string().default('api://<billing-api-client-id>')
      })
      .default({ enabled: false, audience: 'api://<billing-api-client-id>' }),
    stripe: z
      .object({
        enabled: explicitFlag.default(false),
        secretKey: z.string().optional(),
        webhookSecret: z.string().optional()
      })
      .default({ enabled: false }),
    paypal: z
      .object({
        enabled: explicitFlag.default(false),
        environment: z.enum(['sandbox', 'live']).default('sandbox'),
        baseUrl: z.string().url().default('https://api-m.sandbox.paypal.com'),
        webBaseUrl: z.string().url().default('https://www.sandbox.paypal.com'),
        clientId: z.string().optional(),
        clientSecret: z.string().optional(),
        webhookId: z.string().optional()
      })
      .default({
        enabled: false,
        environment: 'sandbox',
        baseUrl: 'https://api-m.sandbox.paypal.com',
        webBaseUrl: 'https://www.sandbox.paypal.com'
      }),
    apple: z
      .object({
        enabled: explicitFlag.default(false),
        reconciliation: z.object({
          enabled: explicitFlag.default(true),
          intervalMinutes: z.coerce.number().int().min(1).max(1440).default(1),
          batchSize: z.coerce.number().int().min(1).max(100).default(10)
        }).default({ enabled: true, intervalMinutes: 1, batchSize: 10 }),
        recoveryEnvironment: z.enum(['disabled', 'sandbox', 'production', 'dual']).default('disabled'),
        verificationMode: z.enum(['sandbox', 'production', 'dual']).default('sandbox'),
        environment: z.enum(['sandbox', 'production']).optional(),
        bundleId: z.string().default(''),
        keyId: z.string().optional(),
        issuerId: z.string().optional(),
        privateKey: z.string().optional(),
        privateKeyBase64: z.string().optional(),
        privateKeyPath: z.string().optional(),
        rootCertificatePaths: z.array(z.string()).default([]),
        appAppleId: z.preprocess(
          (value) => (value === '' || value === null ? undefined : value),
          z.coerce.number().int().positive().optional()
        ),
        enableOnlineChecks: explicitFlag.default(true)
      })
      .superRefine((value, context) => {
        if (value.environment && value.environment !== value.verificationMode) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['environment'],
            message: 'APPLE_IAP_ENVIRONMENT conflicts with APPLE_VERIFICATION_MODE.'
          });
        }
      })
      .default({
        enabled: false,
        reconciliation: { enabled: true, intervalMinutes: 1, batchSize: 10 },
        recoveryEnvironment: 'disabled',
        verificationMode: 'sandbox',
        bundleId: '',
        rootCertificatePaths: [],
        enableOnlineChecks: true
      }),
    testPurchaseAuthorization: z
      .object({
        mode: z.enum(['disabled', 'audit', 'enforce']).default('disabled')
      })
      .default({ mode: 'disabled' }),
    googlePlay: GooglePlayConfigSchema.default({
      enabled: false,
      projectId: '',
      packageName: '',
      publisherBaseUrl: 'https://androidpublisher.googleapis.com',
      requestTimeoutMs: 15000,
      pubSubAudience: '',
      pubSubServiceAccountEmail: '',
      authorityValidation: { enabled: false },
      testFaults: { publisherUnavailableMarkerPath: '' },
      encryption: { activeKeyVersion: 1, legacyKeys: {} },
      reconciliation: {
        enabled: false,
        intervalMinutes: 60,
        voidedPurchasesIntervalMinutes: 360,
        voidedLookbackHours: 72,
        batchSize: 100
      }
    }),
    logging: z
      .object({
        level: z.enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']).default('info')
      })
      .default({ level: 'info' }),
    telemetry: z
      .object({
        enabled: z.coerce.boolean().default(false),
        exporter: z.enum(['otlp', 'azure-monitor']).default('otlp'),
        serviceName: z.string().default('billing-api'),
        serviceVersion: z.string().default('0.1.0'),
        tracesUrl: z.string().url().default('http://localhost:4318/v1/traces'),
        metricsUrl: z.string().url().default('http://localhost:4318/v1/metrics'),
        metricsIntervalMs: z.coerce.number().int().positive().default(10000)
      })
      .default({
        enabled: false,
        exporter: 'otlp',
        serviceName: 'billing-api',
        serviceVersion: '0.1.0',
        tracesUrl: 'http://localhost:4318/v1/traces',
        metricsUrl: 'http://localhost:4318/v1/metrics',
        metricsIntervalMs: 10000
      }),
    productEvents: z
      .object({
        enabled: explicitFlag.default(false),
        delivery: z
          .object({
            batchSize: z.coerce.number().int().positive().default(20),
            maxAttempts: z.coerce.number().int().positive().default(8),
            retryBackoffMs: z.coerce.number().int().positive().default(10000)
          })
          .default({ batchSize: 20, maxAttempts: 8, retryBackoffMs: 10000 }),
        subscribers: z.array(ProductEventSubscriberSchema).default([])
      })
      .default({ enabled: false, delivery: { batchSize: 20, maxAttempts: 8, retryBackoffMs: 10000 }, subscribers: [] }),
    billing: z
      .object({
        jobs: z
          .object({
            reconciliation: z
              .object({
                enabled: z.coerce.boolean().default(false),
                intervalMinutes: z.coerce.number().int().positive().default(60)
              })
              .default({ enabled: false, intervalMinutes: 60 }),
            checkoutMaintenance: z
              .object({
                enabled: z.coerce.boolean().default(false),
                intervalMinutes: z.coerce.number().int().positive().default(15)
              })
              .default({ enabled: false, intervalMinutes: 15 })
          })
          .default({
            reconciliation: { enabled: false, intervalMinutes: 60 },
            checkoutMaintenance: { enabled: false, intervalMinutes: 15 }
          })
      })
      .default({
        jobs: {
          reconciliation: { enabled: false, intervalMinutes: 60 },
          checkoutMaintenance: { enabled: false, intervalMinutes: 15 }
        }
      }),
    usage: z
      .object({
        exporter: z.object({ maxAttempts: z.number().int().min(1).max(100).default(8) }).default({ maxAttempts: 8 }),
        enabled: z.coerce.boolean().default(true),
        authority: z.literal('internal', {
          error: 'BILLING_USAGE_AUTHORITY must be internal. For Metronome export use BILLING_USAGE_SINK=metronome and METRONOME_ENABLED=true.'
        }).default('internal'),
        sink: z.enum(['none', 'metronome']).default('none'),
        reservationTtlSeconds: z.coerce.number().int().positive().default(300),
        defaultMeter: z.string().default('ai_credits'),
        metronome: z
          .object({
            enabled: z.coerce.boolean().default(false),
            bearerToken: z.string().optional(),
            webhookSecret: z.string().optional(),
            baseUrl: z.string().url().default('https://api.metronome.com'),
            ingestBatchSize: z.coerce.number().int().positive().default(500),
            ingestFlushIntervalMs: z.coerce.number().int().positive().default(5000)
          })
          .default({
            enabled: false,
            baseUrl: 'https://api.metronome.com',
            ingestBatchSize: 500,
            ingestFlushIntervalMs: 5000
          })
      })
      .default({
        exporter: { maxAttempts: 8 },
        enabled: true,
        authority: 'internal',
        sink: 'none',
        reservationTtlSeconds: 300,
        defaultMeter: 'ai_credits',
        metronome: {
          enabled: false,
          baseUrl: 'https://api.metronome.com',
          ingestBatchSize: 500,
          ingestFlushIntervalMs: 5000
        }
      }),
    jobs: z
      .object({
        queue: z
          .object({
            provider: z.enum(['database', 'bullmq']).default('database'),
            name: z.string().default('billing'),
            redisUrl: z.string().optional(),
            workerEnabled: z.coerce.boolean().default(false),
            externalWorkerExpected: z.coerce.boolean().default(false),
            pollIntervalMs: z.coerce.number().int().positive().default(5000),
            concurrency: z.coerce.number().int().positive().default(5),
            leaseDurationMs: z.coerce.number().int().min(1000).default(120_000),
            leaseRenewalMs: z.coerce.number().int().min(100).default(30_000),
            retryBackoffMs: z.coerce.number().int().positive().default(5000)
          })
          .default({
            provider: 'database',
            name: 'billing',
            workerEnabled: false,
            externalWorkerExpected: false,
            pollIntervalMs: 5000,
            concurrency: 5,
            retryBackoffMs: 5000,
            leaseDurationMs: 120_000,
            leaseRenewalMs: 30_000
          })
      })
      .default({
        queue: {
          provider: 'database',
          name: 'billing',
          workerEnabled: false,
          externalWorkerExpected: false,
          pollIntervalMs: 5000,
          concurrency: 5,
          retryBackoffMs: 5000,
          leaseDurationMs: 120_000,
          leaseRenewalMs: 30_000
        }
      })
  })
  .superRefine((value, context) => {
    checkStorePolicy(value, context);
    if (value.stripe.enabled && (!value.stripe.secretKey?.trim() || !value.stripe.webhookSecret?.trim())) {
      context.addIssue({ code: 'custom', path: ['stripe'], message: 'Configure the Stripe API and webhook secrets.' });
    }
    if (value.paypal.enabled) {
      const domain = value.paypal.environment === 'live' ? 'paypal.com' : 'sandbox.paypal.com';
      if (!value.paypal.clientId?.trim() || !value.paypal.clientSecret?.trim() || !value.paypal.webhookId?.trim()) {
        context.addIssue({ code: 'custom', path: ['paypal'], message: 'Configure the PayPal client and webhook.' });
      }
      if (value.paypal.baseUrl !== 'https://api-m.' + domain || value.paypal.webBaseUrl !== 'https://www.' + domain) {
        context.addIssue({ code: 'custom', path: ['paypal'], message: 'Both PayPal URLs must match the selected environment.' });
      }
    }
    const keys = new Set<string>();
    for (const [i, subscriber] of value.productEvents.subscribers.entries()) {
      if (keys.has(subscriber.key)) {
        context.addIssue({ code: 'custom', path: ['productEvents', 'subscribers', i, 'key'],
          message: 'A subscriber key must identify a single product and destination.' });
      }
      keys.add(subscriber.key);
    }
    if (value.productEvents.enabled && !value.productEvents.subscribers.some(s => s.enabled)) {
      context.addIssue({ code: 'custom', path: ['productEvents', 'subscribers'],
        message: 'Enable at least one subscriber when product events are enabled.' });
    }
    for (const [product, destinations] of Object.entries(value.returnDestinations)) {
      const schemes = value.nativeReturnSchemes[product] ?? [];
      for (const [i, base] of destinations.entries()) {
        if (!isReturnBase(base)) {
          context.addIssue({ code: 'custom', path: ['returnDestinations', product, i],
            message: 'Use a canonical HTTPS, loopback HTTP or approved application URL without query or fragment.' });
          continue;
        }
        const scheme = new URL(base).protocol.slice(0, -1);
        if (scheme !== 'http' && scheme !== 'https' && !schemes.includes(scheme)) {
          context.addIssue({ code: 'custom', path: ['returnDestinations', product, i],
            message: 'The application scheme is not approved for this product.' });
        }
      }
    }
    if (value.database.pool.min > value.database.pool.max) {
      context.addIssue({ code: 'custom', path: ['database', 'pool'], message: 'Pool minimum cannot exceed maximum.' });
    }
    if (value.runtime.topology === 'multi') {
      if (
        value.database.client !== 'pg' ||
        !['redis', 'postgres'].includes(value.rateLimits.storage) ||
        value.runtime.migrations !== 'explicit'
      ) {
        context.addIssue({
          code: 'custom',
          path: ['runtime'],
          message: 'Multi-instance requires PostgreSQL, shared Redis or PostgreSQL limits, and explicit migrations.'
        });
      }
      if (value.usage.sink !== 'none') {
        context.addIssue({
          code: 'custom',
          path: ['usage', 'sink'],
          message: 'Concurrent usage exporters are not yet supported.'
        });
      }
    }
    if (value.rateLimits.storage === 'postgres') {
      if (value.database.client !== 'pg') {
        context.addIssue({ code: 'custom', path: ['rateLimits', 'storage'], message: 'PostgreSQL limits require database.client=pg.' });
      }
      if (!hasRateLimitCleanupWorker(value.jobs.queue, value.hosting.mode)) {
        context.addIssue({ code: 'custom', path: ['jobs', 'queue'], message: 'PostgreSQL limits require an active in-process or declared external cleanup worker.' });
      }
    }
    if (value.rateLimits.storage === 'redis' && value.redis.authentication === 'local') {
      if (value.nodeEnv === 'production' || !value.redis.allowUnauthenticatedDevelopment) {
        context.addIssue({
          code: 'custom',
          path: ['redis'],
          message: 'Unauthenticated Redis is restricted to explicitly isolated development.'
        });
      }
    }
    if (value.jobs.queue.leaseRenewalMs * 3 > value.jobs.queue.leaseDurationMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jobs', 'queue', 'leaseRenewalMs'],
        message: 'Lease renewal must be at most one third of lease duration.'
      });
    }
    if (value.nodeEnv === 'production' && !value.hosting.mode) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hosting', 'mode'],
        message: 'HOSTING_MODE must be explicitly configured as active or passive in production.'
      });
    }
    if (value.googlePlay.enabled && !value.jobs.queue.workerEnabled && !value.jobs.queue.externalWorkerExpected) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jobs', 'queue'],
        message:
          'Google Play requires either the in-process Billing job worker or a declared external worker deployment.'
      });
    }
    if (value.googlePlay.testFaults.publisherUnavailableMarkerPath) {
      context.addIssue({ code: 'custom', path: ['googlePlay', 'testFaults', 'publisherUnavailableMarkerPath'],
        message: 'Publisher fault injection is unavailable in this build.' });
    }
  });

export type BillingApiConfigYaml = z.infer<typeof BillingApiConfigSchema>;

function hasRateLimitCleanupWorker(
  queue: { workerEnabled: boolean; externalWorkerExpected: boolean },
  mode: 'active' | 'passive' | undefined
): boolean {
  return queue.externalWorkerExpected || (queue.workerEnabled && mode !== 'passive');
}
