import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigService, loadConfigObjectFromFiles, type ConfigService } from '@gaia-framework/config';
import { BillingApiConfigSchema, type BillingApiConfigYaml } from './config/schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const appRoot = resolve(__dirname, '..');
const repoRoot = resolve(appRoot, '../..');
// App-local values may override repo defaults, but never explicit process/CI settings.
const inheritedEnvironment = { ...process.env };

dotenv.config({ path: resolve(repoRoot, '.env') });
dotenv.config({ path: resolve(appRoot, '.env'), override: true });
Object.assign(process.env, inheritedEnvironment);

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

function compact(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(compact).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([key, entry]) => [key, compact(entry)] as const)
    .filter(([, entry]) => entry !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function enabledSetting(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  if (raw !== 'true' && raw !== 'false') throw new Error(key + ' must be true or false.');
  return raw === 'true';
}

function legacyEnvToConfig(env: NodeJS.ProcessEnv): DeepPartial<BillingApiConfigYaml> {
  return compact({
    nodeEnv: env.NODE_ENV,
    hosting: {
      mode: env.HOSTING_MODE
    },
    rateLimits: {
      sourceIp: env.BILLING_RATE_LIMIT_IP ? Number(env.BILLING_RATE_LIMIT_IP) : undefined,
      service: env.BILLING_RATE_LIMIT_SERVICE ? Number(env.BILLING_RATE_LIMIT_SERVICE) : undefined,
      account: env.BILLING_RATE_LIMIT_ACCOUNT ? Number(env.BILLING_RATE_LIMIT_ACCOUNT) : undefined,
      catalog: env.BILLING_RATE_LIMIT_CATALOG ? Number(env.BILLING_RATE_LIMIT_CATALOG) : undefined,
      notifications: env.BILLING_RATE_LIMIT_NOTIFICATIONS ? Number(env.BILLING_RATE_LIMIT_NOTIFICATIONS) : undefined
    },
    http: {
      port: env.PORT ? Number(env.PORT) : undefined,
      publicUrl: env.BILLING_PUBLIC_URL,
      trustProxyHops: env.TRUST_PROXY_HOPS ? Number(env.TRUST_PROXY_HOPS) : undefined,
      corsOrigins: env.CORS_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean)
    },
    database: {
      client: env.DATABASE_CLIENT,
      sqlite: { filename: env.SQLITE_FILENAME },
      postgres: {
        connectionString: env.DATABASE_URL,
        ssl: {
          enabled: env.PG_SSL_ENABLED === undefined ? undefined : env.PG_SSL_ENABLED === 'true'
        }
      }
    },
    auth: {
      providers: env.BILLING_AUTH_PROVIDERS?.split(',').map((provider) => provider.trim()),
      local: {
        issuer: env.BILLING_LOCAL_ISSUER,
        audience: env.BILLING_LOCAL_AUDIENCE,
        tokenSecret: env.BILLING_LOCAL_TOKEN_SECRET,
        tokenTtlSeconds: env.BILLING_LOCAL_TOKEN_TTL_SECONDS ? Number(env.BILLING_LOCAL_TOKEN_TTL_SECONDS) : undefined
      }
    },
    admin: {
      authMode: env.ADMIN_AUTH_MODE,
      devToken: env.ADMIN_DEV_TOKEN
    },
    entra: {
      enabled: env.ENTRA_ENABLED === undefined ? undefined : env.ENTRA_ENABLED === 'true',
      tenantId: env.ENTRA_TENANT_ID,
      audience: env.ENTRA_AUDIENCE
    },
    stripe: {
      enabled: enabledSetting(env, 'STRIPE_ENABLED'),
      secretKey: env.STRIPE_SECRET_KEY,
      webhookSecret: env.STRIPE_WEBHOOK_SECRET
    },
    paypal: {
      enabled: enabledSetting(env, 'PAYPAL_ENABLED'),
      environment: env.PAYPAL_ENVIRONMENT,
      baseUrl: env.PAYPAL_BASE_URL,
      webBaseUrl: env.PAYPAL_WEB_BASE_URL,
      clientId: env.PAYPAL_CLIENT_ID,
      clientSecret: env.PAYPAL_CLIENT_SECRET,
      webhookId: env.PAYPAL_WEBHOOK_ID
    },
    apple: {
      enabled: enabledSetting(env, 'APPLE_IAP_ENABLED'),
      recoveryEnvironment: env.APPLE_SUBSCRIPTION_RECOVERY_ENVIRONMENT,
      reconciliation: {
        enabled: enabledSetting(env, 'APPLE_RECONCILIATION_ENABLED'),
        intervalMinutes: env.APPLE_RECONCILIATION_INTERVAL_MINUTES ? Number(env.APPLE_RECONCILIATION_INTERVAL_MINUTES) : undefined,
        batchSize: env.APPLE_RECONCILIATION_BATCH_SIZE ? Number(env.APPLE_RECONCILIATION_BATCH_SIZE) : undefined
      },
      verificationMode: env.APPLE_VERIFICATION_MODE ?? env.APPLE_IAP_ENVIRONMENT,
      environment: env.APPLE_VERIFICATION_MODE ? env.APPLE_IAP_ENVIRONMENT : undefined,
      bundleId: env.APPLE_BUNDLE_ID,
      keyId: env.APPLE_IAP_KEY_ID,
      issuerId: env.APPLE_IAP_ISSUER_ID,
      privateKey: env.APPLE_IAP_PRIVATE_KEY,
      privateKeyBase64: env.APPLE_IAP_PRIVATE_KEY_BASE64,
      privateKeyPath: env.APPLE_IAP_PRIVATE_KEY_PATH,
      rootCertificatePaths: env.APPLE_IAP_ROOT_CERTIFICATE_PATHS?.split(/[;,]/).map((path) => path.trim()).filter(Boolean),
      appAppleId: env.APPLE_APP_APPLE_ID ? Number(env.APPLE_APP_APPLE_ID) : undefined,
      enableOnlineChecks: enabledSetting(env, 'APPLE_IAP_ENABLE_ONLINE_CHECKS')
    },
    testPurchaseAuthorization: {
      mode: env.TEST_PURCHASE_AUTHORIZATION_MODE
    },
    googlePlay: {
      enabled: enabledSetting(env, 'GOOGLE_PLAY_ENABLED'),
      environment: env.GOOGLE_PLAY_ENVIRONMENT,
      projectId: env.GOOGLE_PLAY_PROJECT_ID,
      packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
      publisherBaseUrl: env.GOOGLE_PLAY_PUBLISHER_BASE_URL,
      requestTimeoutMs: env.GOOGLE_PLAY_REQUEST_TIMEOUT_MS ? Number(env.GOOGLE_PLAY_REQUEST_TIMEOUT_MS) : undefined,
      pubSubAudience: env.GOOGLE_PLAY_PUBSUB_AUDIENCE,
      pubSubServiceAccountEmail: env.GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL,
      authorityValidation: {
        enabled: enabledSetting(env, 'GOOGLE_PLAY_VALIDATE_AUTHORITY_ON_STARTUP')
      },
      testFaults: {
        publisherUnavailableMarkerPath: env.GOOGLE_PLAY_TEST_PUBLISHER_OUTAGE_MARKER_PATH
      },
      encryption: {
        activeKeyVersion: env.GOOGLE_PLAY_TOKEN_KEY_VERSION ? Number(env.GOOGLE_PLAY_TOKEN_KEY_VERSION) : undefined,
        activeKeyBase64: env.GOOGLE_PLAY_TOKEN_KEY_BASE64,
        legacyKeys: parseLegacyKeyMap(env.GOOGLE_PLAY_TOKEN_LEGACY_KEYS_JSON)
      },
      reconciliation: {
        enabled: enabledSetting(env, 'GOOGLE_PLAY_RECONCILIATION_ENABLED'),
        intervalMinutes: env.GOOGLE_PLAY_RECONCILIATION_INTERVAL_MINUTES ? Number(env.GOOGLE_PLAY_RECONCILIATION_INTERVAL_MINUTES) : undefined,
        voidedPurchasesIntervalMinutes: env.GOOGLE_PLAY_VOIDED_INTERVAL_MINUTES ? Number(env.GOOGLE_PLAY_VOIDED_INTERVAL_MINUTES) : undefined,
        voidedLookbackHours: env.GOOGLE_PLAY_VOIDED_LOOKBACK_HOURS ? Number(env.GOOGLE_PLAY_VOIDED_LOOKBACK_HOURS) : undefined,
        batchSize: env.GOOGLE_PLAY_RECONCILIATION_BATCH_SIZE ? Number(env.GOOGLE_PLAY_RECONCILIATION_BATCH_SIZE) : undefined
      }
    },
    logging: {
      level: env.LOG_LEVEL
    },
    telemetry: {
      enabled: env.OTEL_ENABLED === undefined ? undefined : env.OTEL_ENABLED === 'true',
      exporter: env.OTEL_EXPORTER_MODE,
      serviceName: env.OTEL_SERVICE_NAME,
      serviceVersion: env.OTEL_SERVICE_VERSION ?? env.APP_VERSION,
      tracesUrl: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      metricsUrl: env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
      metricsIntervalMs: env.OTEL_METRICS_INTERVAL_MS ? Number(env.OTEL_METRICS_INTERVAL_MS) : undefined
    },
    productEvents: {
      enabled: enabledSetting(env, 'PRODUCT_EVENTS_ENABLED'),
      delivery: {
        batchSize: env.PRODUCT_EVENTS_DELIVERY_BATCH_SIZE ? Number(env.PRODUCT_EVENTS_DELIVERY_BATCH_SIZE) : undefined,
        maxAttempts: env.PRODUCT_EVENTS_DELIVERY_MAX_ATTEMPTS ? Number(env.PRODUCT_EVENTS_DELIVERY_MAX_ATTEMPTS) : undefined,
        retryBackoffMs: env.PRODUCT_EVENTS_DELIVERY_RETRY_BACKOFF_MS ? Number(env.PRODUCT_EVENTS_DELIVERY_RETRY_BACKOFF_MS) : undefined
      },
      subscribers: env.PRODUCT_EVENTS_SUBSCRIBER_URL || enabledSetting(env, 'PRODUCT_EVENTS_SUBSCRIBER_ENABLED')
        ? [{
            key: env.PRODUCT_EVENTS_SUBSCRIBER_KEY,
            enabled: enabledSetting(env, 'PRODUCT_EVENTS_SUBSCRIBER_ENABLED'),
            productCode: env.PRODUCT_EVENTS_SUBSCRIBER_PRODUCT_CODE,
            url: env.PRODUCT_EVENTS_SUBSCRIBER_URL,
            authMode: env.PRODUCT_EVENTS_SUBSCRIBER_AUTH_MODE,
            eventTypes: env.PRODUCT_EVENTS_SUBSCRIBER_EVENT_TYPES?.split(',').map((eventType) => eventType.trim()).filter(Boolean),
            hmacSecret: env.PRODUCT_EVENTS_SUBSCRIBER_HMAC_SECRET,
            entraScope: env.PRODUCT_EVENTS_SUBSCRIBER_ENTRA_SCOPE,
            entraAudience: env.PRODUCT_EVENTS_SUBSCRIBER_ENTRA_AUDIENCE
          }]
        : undefined
    },
    billing: {
      jobs: {
        reconciliation: {
          enabled: env.BILLING_RECONCILIATION_ENABLED === undefined ? undefined : env.BILLING_RECONCILIATION_ENABLED === 'true',
          intervalMinutes: env.BILLING_RECONCILIATION_INTERVAL_MINUTES ? Number(env.BILLING_RECONCILIATION_INTERVAL_MINUTES) : undefined
        },
        checkoutMaintenance: {
          enabled: env.BILLING_CHECKOUT_MAINTENANCE_ENABLED === undefined ? undefined : env.BILLING_CHECKOUT_MAINTENANCE_ENABLED === 'true',
          intervalMinutes: env.BILLING_CHECKOUT_MAINTENANCE_INTERVAL_MINUTES ? Number(env.BILLING_CHECKOUT_MAINTENANCE_INTERVAL_MINUTES) : undefined
        }
      }
    },
    usage: {
      enabled: env.BILLING_USAGE_ENABLED === undefined ? undefined : env.BILLING_USAGE_ENABLED === 'true',
      authority: env.BILLING_USAGE_AUTHORITY,
      sink: env.BILLING_USAGE_SINK,
      reservationTtlSeconds: env.BILLING_USAGE_RESERVATION_TTL_SECONDS ? Number(env.BILLING_USAGE_RESERVATION_TTL_SECONDS) : undefined,
      defaultMeter: env.BILLING_USAGE_DEFAULT_METER,
      metronome: {
        enabled: env.METRONOME_ENABLED === undefined ? undefined : env.METRONOME_ENABLED === 'true',
        bearerToken: env.METRONOME_API_KEY || env.METRONOME_BEARER_TOKEN,
        webhookSecret: env.METRONOME_WEBHOOK_SECRET,
        baseUrl: env.METRONOME_BASE_URL,
        ingestBatchSize: env.METRONOME_INGEST_BATCH_SIZE ? Number(env.METRONOME_INGEST_BATCH_SIZE) : undefined,
        ingestFlushIntervalMs: env.METRONOME_INGEST_FLUSH_INTERVAL_MS ? Number(env.METRONOME_INGEST_FLUSH_INTERVAL_MS) : undefined
      }
    },
    jobs: {
      queue: {
        provider: env.BILLING_JOB_QUEUE_PROVIDER,
        name: env.BILLING_JOB_QUEUE_NAME,
        redisUrl: env.BILLING_REDIS_URL,
        workerEnabled: env.BILLING_JOB_WORKER_ENABLED === undefined ? undefined : env.BILLING_JOB_WORKER_ENABLED === 'true',
        externalWorkerExpected: env.BILLING_JOB_EXTERNAL_WORKER_EXPECTED === undefined
          ? undefined
          : env.BILLING_JOB_EXTERNAL_WORKER_EXPECTED === 'true',
        pollIntervalMs: env.BILLING_JOB_POLL_INTERVAL_MS ? Number(env.BILLING_JOB_POLL_INTERVAL_MS) : undefined,
        concurrency: env.BILLING_JOB_CONCURRENCY ? Number(env.BILLING_JOB_CONCURRENCY) : undefined,
        leaseDurationMs: env.BILLING_WORK_LEASE_DURATION_MS ? Number(env.BILLING_WORK_LEASE_DURATION_MS) : undefined,
        leaseRenewalMs: env.BILLING_WORK_LEASE_RENEWAL_MS ? Number(env.BILLING_WORK_LEASE_RENEWAL_MS) : undefined,
        retryBackoffMs: env.BILLING_JOB_RETRY_BACKOFF_MS ? Number(env.BILLING_JOB_RETRY_BACKOFF_MS) : undefined
      }
    }
  }) as DeepPartial<BillingApiConfigYaml>;
}

function parseLegacyKeyMap(value: string | undefined): Record<string, string> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('must be a JSON object');
    }
    return parsed as Record<string, string>;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'invalid JSON';
    throw new Error(`GOOGLE_PLAY_TOKEN_LEGACY_KEYS_JSON is invalid: ${reason}`);
  }
}

function mergeConfig<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = result[key];
    result[key] =
      current && value && typeof current === 'object' && typeof value === 'object' && !Array.isArray(current) && !Array.isArray(value)
        ? mergeConfig(current as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return result as T;
}

export function createBillingConfigServiceFromObject(configObject: unknown): ConfigService {
  return createConfigService(configObject, BillingApiConfigSchema);
}

export function createBillingApiConfigService(env: NodeJS.ProcessEnv = process.env): ConfigService {
  // Validate only after the legacy App Service environment has been merged.
  // Validating the YAML first makes production-only required settings such as
  // HOSTING_MODE impossible to supply through Azure application settings.
  const fileObject = loadConfigObjectFromFiles<Record<string, unknown>>({
    env,
    configDirEnvVar: 'BILLING_CONFIG_DIR',
    envNameEnvVar: 'BILLING_ENV',
    envOverrideObjectVar: 'BILLING_CONFIG',
    envOverridePrefix: 'BILLING_CONFIG_'
  });
  const legacyEnvConfig = legacyEnvToConfig(env) as Record<string, unknown> | undefined;
  const merged = mergeConfig(fileObject, legacyEnvConfig ?? {});
  // These allowlists replace the entire file policy. An empty map revokes every entry.
  if (env.BILLING_RETURN_DESTINATIONS !== undefined) {
    merged.returnDestinations = JSON.parse(env.BILLING_RETURN_DESTINATIONS);
  }
  if (env.BILLING_NATIVE_RETURN_SCHEMES !== undefined) {
    merged.nativeReturnSchemes = JSON.parse(env.BILLING_NATIVE_RETURN_SCHEMES);
  }
  // An explicit subscriber disable must also remove destinations inherited
  // from YAML. With delivery still enabled the schema requires a recipient.
  if (env.PRODUCT_EVENTS_SUBSCRIBER_ENABLED === 'false') {
    return createBillingConfigServiceFromObject(mergeConfig(merged, { productEvents: { subscribers: [] } }));
  }
  return createBillingConfigServiceFromObject(merged);
}

export const configService = createBillingApiConfigService();

/**
 * Compatibility projection for older call sites. New API code should prefer
 * configService so runtime reads go through the shared config abstraction.
 */
export const config = {
  nodeEnv: configService.getString('nodeEnv'),
  hosting: {
    mode: configService.getOptionalString('hosting.mode') ?? 'active'
  },
  port: configService.getNumber('http.port'),
  publicUrl: configService.getString('http.publicUrl'),
  corsOrigins: configService.getStringArray('http.corsOrigins'),
  database: {
    client: configService.getString('database.client') as BillingApiConfigYaml['database']['client'],
    sqliteFilename: configService.getString('database.sqlite.filename'),
    databaseUrl: configService.getOptionalString('database.postgres.connectionString'),
    pgSslEnabled: configService.getBoolean('database.postgres.ssl.enabled'),
    pgSslRejectUnauthorized: configService.getBoolean('database.postgres.ssl.rejectUnauthorized')
  },
  auth: {
    providers: configService.getStringArray('auth.providers') as BillingApiConfigYaml['auth']['providers'],
    localIssuer: configService.getString('auth.local.issuer'),
    localAudience: configService.getString('auth.local.audience'),
    localTokenSecret: configService.getString('auth.local.tokenSecret'),
    localTokenTtlSeconds: configService.getNumber('auth.local.tokenTtlSeconds')
  },
  admin: {
    authMode: configService.getString('admin.authMode') as BillingApiConfigYaml['admin']['authMode'],
    devToken: configService.getString('admin.devToken')
  },
  entra: {
    enabled: configService.getBoolean('entra.enabled'),
    tenantId: configService.getOptionalString('entra.tenantId'),
    audience: configService.getString('entra.audience')
  },
  stripe: {
    enabled: configService.getBoolean('stripe.enabled'),
    secretKey: configService.getOptionalString('stripe.secretKey'),
    webhookSecret: configService.getOptionalString('stripe.webhookSecret')
  },
  paypal: {
    enabled: configService.getBoolean('paypal.enabled'),
    environment: configService.getString('paypal.environment'),
    baseUrl: configService.getString('paypal.baseUrl'),
    webBaseUrl: configService.getString('paypal.webBaseUrl'),
    clientId: configService.getOptionalString('paypal.clientId'),
    clientSecret: configService.getOptionalString('paypal.clientSecret'),
    webhookId: configService.getOptionalString('paypal.webhookId')
  },
  apple: {
    enabled: configService.getBoolean('apple.enabled'),
    recoveryEnvironment: configService.getString('apple.recoveryEnvironment') as BillingApiConfigYaml['apple']['recoveryEnvironment'],
    verificationMode: configService.getString('apple.verificationMode') as BillingApiConfigYaml['apple']['verificationMode'],
    environment: (configService.getOptionalString('apple.environment') ??
      (configService.getString('apple.verificationMode') === 'dual' ? 'production' : configService.getString('apple.verificationMode'))) as 'sandbox' | 'production',
    bundleId: configService.getString('apple.bundleId'),
    keyId: configService.getOptionalString('apple.keyId'),
    issuerId: configService.getOptionalString('apple.issuerId'),
    privateKey: configService.getOptionalString('apple.privateKey'),
    privateKeyBase64: configService.getOptionalString('apple.privateKeyBase64'),
    privateKeyPath: configService.getOptionalString('apple.privateKeyPath'),
    rootCertificatePaths: configService.getStringArray('apple.rootCertificatePaths'),
    appAppleId: configService.getOptionalNumber('apple.appAppleId'),
    enableOnlineChecks: configService.getBoolean('apple.enableOnlineChecks')
  },
  testPurchaseAuthorization: {
    mode: configService.getString('testPurchaseAuthorization.mode') as BillingApiConfigYaml['testPurchaseAuthorization']['mode']
  },
  googlePlay: {
    enabled: configService.getBoolean('googlePlay.enabled'),
    packageName: configService.getString('googlePlay.packageName'),
    publisherBaseUrl: configService.getString('googlePlay.publisherBaseUrl'),
    requestTimeoutMs: configService.getNumber('googlePlay.requestTimeoutMs'),
    pubSubAudience: configService.getString('googlePlay.pubSubAudience'),
    pubSubServiceAccountEmail: configService.getString('googlePlay.pubSubServiceAccountEmail'),
    authorityValidation: {
      enabled: configService.getBoolean('googlePlay.authorityValidation.enabled')
    },
    reconciliation: {
      enabled: configService.getBoolean('googlePlay.reconciliation.enabled'),
      intervalMinutes: configService.getNumber('googlePlay.reconciliation.intervalMinutes'),
      voidedPurchasesIntervalMinutes: configService.getNumber('googlePlay.reconciliation.voidedPurchasesIntervalMinutes'),
      voidedLookbackHours: configService.getNumber('googlePlay.reconciliation.voidedLookbackHours'),
      batchSize: configService.getNumber('googlePlay.reconciliation.batchSize')
    }
  },
  logging: {
    level: configService.getString('logging.level') as BillingApiConfigYaml['logging']['level']
  },
  telemetry: {
    enabled: configService.getBoolean('telemetry.enabled'),
    exporter: configService.getString('telemetry.exporter') as BillingApiConfigYaml['telemetry']['exporter'],
    serviceName: configService.getString('telemetry.serviceName'),
    serviceVersion: configService.getString('telemetry.serviceVersion'),
    tracesUrl: configService.getString('telemetry.tracesUrl'),
    metricsUrl: configService.getString('telemetry.metricsUrl'),
    metricsIntervalMs: configService.getNumber('telemetry.metricsIntervalMs')
  },
  productEvents: {
    enabled: configService.getBoolean('productEvents.enabled'),
    delivery: {
      batchSize: configService.getNumber('productEvents.delivery.batchSize'),
      maxAttempts: configService.getNumber('productEvents.delivery.maxAttempts'),
      retryBackoffMs: configService.getNumber('productEvents.delivery.retryBackoffMs')
    },
    subscribers: configService.get('productEvents.subscribers') as BillingApiConfigYaml['productEvents']['subscribers']
  },
  billing: {
    jobs: {
      reconciliation: {
        enabled: configService.getBoolean('billing.jobs.reconciliation.enabled'),
        intervalMinutes: configService.getNumber('billing.jobs.reconciliation.intervalMinutes')
      },
      checkoutMaintenance: {
        enabled: configService.getBoolean('billing.jobs.checkoutMaintenance.enabled'),
        intervalMinutes: configService.getNumber('billing.jobs.checkoutMaintenance.intervalMinutes')
      }
    }
  },
  jobs: {
    queue: {
      provider: configService.getString('jobs.queue.provider'),
      name: configService.getString('jobs.queue.name'),
      redisUrl: configService.getOptionalString('jobs.queue.redisUrl'),
      workerEnabled: configService.getBoolean('jobs.queue.workerEnabled'),
      externalWorkerExpected: configService.getBoolean('jobs.queue.externalWorkerExpected'),
      pollIntervalMs: configService.getNumber('jobs.queue.pollIntervalMs'),
      concurrency: configService.getNumber('jobs.queue.concurrency'),
      retryBackoffMs: configService.getNumber('jobs.queue.retryBackoffMs')
    }
  }
} as const;

export type BillingConfig = typeof config;
