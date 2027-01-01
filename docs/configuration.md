# Billing configuration reference

Use the same billing database, product policy and protected inputs for the API, migration job and worker. Process roles can differ. The [local setup](operations.md#start-a-persistent-local-api) runs without a provider account. Read [provider setup](providers.md) before accepting notifications or issuing purchases.

[Loading order](#loading-order) · [Runtime](#runtime-and-http) · [Storage](#database) · [Access](#authentication) · [Limits](#rate-limits-and-redis) · [Jobs](#workers-and-schedules) · [Events](#product-events) · [Usage](#usage-and-credits) · [Providers](#hosted-checkout) · [Store policy](#native-store-policy) · [Apple](#apple) · [Google Play](#google-play) · [Diagnostics](#logging-and-telemetry) · [Test and tool settings](tooling.md)

## Loading order

The API uses [config.ts](../apps/api/src/config.ts) with `@gaia-framework/config` and the [validated schema](../apps/api/src/config/schema.ts). The root [config.yaml](../config.yaml) supplies development defaults. The tables show values with that file loaded. A dash means use the generic path mechanism, which works for every schema field.

1. The repository `.env` loads first, then `apps/api/.env`. Values inherited by the process take precedence over both. Keep secrets in protected process settings or read-only mounted configuration outside source control. A general `_FILE` suffix is unsupported.
2. `BILLING_CONFIG_DIR` selects the configuration directory. Otherwise the loader uses the current working directory. Set it to the absolute checkout root for Yarn workspace commands, which can change directories. In the runtime image the directory is `/app`. `BILLING_ENV` selects the file suffix, falling back to `NODE_ENV` and then `development`. The suffix alone does not select production runtime checks.
3. From lowest to highest priority, the loader reads `config.yaml`, `config.<env>.yaml`, `config.local.yaml`, then `config.<env>.local.yaml`. Missing files are skipped. Passing one or more `--config <path>` arguments replaces this search with the named files in order. Confirm the files exist. Keep the base file in the list if you rely on its defaults.
4. `BILLING_CONFIG` merges a JSON object. Then `BILLING_CONFIG_<path>` sets individual fields using the exact case below. A single underscore separates path components, two encode a literal underscore and three encode a hyphen. Values parse as JSON when possible. Set arrays as complete arrays. Use JSON booleans in files and lowercase `true` or `false` in the shell.
5. Direct names in the tables are applied last by Billing, except the YAML substitutions specifically called out below. Avoid setting both forms. The two return allowlists replace whole maps when supplied by their direct names. `PRODUCT_EVENTS_SUBSCRIBER_ENABLED=false` clears all subscriber entries.

For example, use either this JSON in `BILLING_CONFIG` or the equivalent two path settings. Both select one explicit migration owner.

```json
{"runtime":{"topology":"single","migrations":"explicit"}}
```

```dotenv
BILLING_CONFIG_runtime_topology=single
BILLING_CONFIG_runtime_migrations=explicit
```

The configuration loader accepts environment placeholders in YAML. For instance, `${PORT:-4001}` uses the process value or the fallback if missing or empty. Keep trusted files separate from source. The schema can ignore unknown fields. A successful start cannot confirm the spelling of an override. Verify the behavior in a disposable installation. Never log the whole configuration.

## Runtime and HTTP

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `nodeEnv` | `NODE_ENV` | `development`, `test` or `production`. Use `production` for served installations. |
| `hosting.mode` | `HOSTING_MODE` | `active` by default outside production. Production requires explicit `active` or `passive`. Passive skips startup migrations and background processing. Isolate passive HTTP traffic separately. |
| `runtime.topology` | — | `single` or `multi`. Multi requires PostgreSQL, shared limits, explicit migrations and no usage export. |
| `runtime.migrations` | — | `auto` on active processes, or `explicit` after one matching migration job. |
| `http.host` | `BILLING_BIND_HOST` | `127.0.0.1` via the supplied YAML. A custom config without this key can leave the host unspecified. Local admin requires exactly `127.0.0.1`. |
| `http.port` | `PORT` | `4001`. TCP listener port. |
| `http.publicUrl` | `BILLING_PUBLIC_URL` | `http://localhost:4001`. Set the external API origin when behind a proxy. |
| `http.trustProxyHops` | `TRUST_PROXY_HOPS` | `0` or `1`. [Production trusts one adjacent proxy](../apps/api/src/http/trustedProxy.ts) on loopback, link-local or private space regardless of this setting. Restrict ingress accordingly. |
| `http.corsOrigins` | `CORS_ORIGINS`, `BILLING_ADMIN_ORIGIN` | Defaults to HTTP on localhost and 127.0.0.1 ports 5173–5175. The first variable replaces the list with non-empty comma-separated origins. The second substitutes only the first YAML entry. |

## Database

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `database.client` | `DATABASE_CLIENT` | `sqlite` or `pg`. Keep each Billing installation separate from product databases. |
| `database.sqlite.filename` | `SQLITE_FILENAME` | `data/billing.dev.db` relative to the repository root. Prefer an absolute path for persistent use. `:memory:` is local to a connection. |
| `database.postgres.connectionString` | `DATABASE_URL` | Required for `pg`. Protect the full connection string. Keep TLS options consistent with the settings below. |
| `database.postgres.ssl.enabled` | `PG_SSL_ENABLED` | `false`. Use TLS for remote PostgreSQL. |
| `database.postgres.ssl.rejectUnauthorized` | `PG_SSL_REJECT_UNAUTHORIZED` | `true` via YAML. Trust the server's CA and keep verification enabled. |
| `database.pool.min` | — | `2`. Nonnegative PostgreSQL connection minimum, no higher than the maximum. |
| `database.pool.max` | — | `10`. PostgreSQL connections per pool, 1–100. |
| `database.pool.acquireTimeoutMs` | — | `5000` ms. PostgreSQL acquisition timeout, 100–30000. |

## Authentication

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `admin.authMode` | `ADMIN_AUTH_MODE` | `local-dev` for loopback development or `entra` for remote operators. |
| `admin.devToken` | `ADMIN_DEV_TOKEN` | Required for local admin. The placeholder fails startup. Use a random value with at least 24 nonblank characters in `X-Billing-Admin`. |
| `auth.providers` | `BILLING_AUTH_PROVIDERS` | Defaults to `local,entra`. Allowlist for service tokens. Use `local`, `entra` or both. See the upgrade steps below. |
| `auth.local.issuer` | `BILLING_LOCAL_ISSUER` | `http://localhost:4001`. Stable issuer for local service tokens. |
| `auth.local.audience` | `BILLING_LOCAL_AUDIENCE` | `billing-api`. Service-token audience. |
| `auth.local.tokenSecret` | `BILLING_LOCAL_TOKEN_SECRET` | Required at API startup even with Entra. Replace the placeholder with an independent high-entropy secret. Schema minimum 16 characters. |
| `auth.local.tokenTtlSeconds` | `BILLING_LOCAL_TOKEN_TTL_SECONDS` | `900` seconds. Positive integer returned as `expires_in`. |
| `entra.enabled` | `ENTRA_ENABLED` | `false`. Enable validation for Entra operator or service access. |
| `entra.tenantId` | `ENTRA_TENANT_ID` | Required directory ID for Entra validation. |
| `entra.audience` | `ENTRA_AUDIENCE` | Replace the template with the exact audience in access tokens for the Billing API. |

**Changing providers.** The [OAuth service](../apps/api/src/modules/service-auth/application/OAuthService.ts) issues credentials only when `local` is selected. The [service middleware](../apps/api/src/modules/service-auth/infrastructure/http/serviceAuthMiddleware.ts) checks the same list on every request. With both providers it tries local verification first. With `local` alone it never falls back to Entra. With `entra` alone, local issuance and local bearer tokens return HTTP 401, including tokens issued before the change. [Operator roles](operations.md#configure-remote-administration) remain separate.

**Before upgrading** an installation set to `entra`, inventory any caller that still posts to `/oauth/token`. Earlier versions continued to accept local clients under that setting. Keep `local,entra` during a planned transition if both are required. Configure `ENTRA_ENABLED=true`, the tenant, audience, application roles and product mapping. Verify a scoped Entra call before removing `local` and restart all replicas. Without working Entra validation, an Entra-only service will deny all service calls. Verify that an older local token and a new local token request both fail. Removing a provider does not delete accounts or revoke tokens permanently. If you enable it again, unexpired tokens can work again for enabled clients with the same signing key. Disable retired clients.

## Rate limits and Redis

Budgets apply per 60-second window. OAuth and admin use fixed budgets of 30 and 600 respectively. The [policy](../apps/api/src/http/limiting/RateLimitConfiguration.ts) includes storage, namespace and proxy settings. The Redis settings here belong to rate limiting. BullMQ uses its own URL.

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `rateLimits.storage` | — | `memory`, `redis` or `postgres`. Multi-instance deployments require shared storage. |
| `rateLimits.sourceIp` | `BILLING_RATE_LIMIT_IP` | `6000` per source IP for internal requests. |
| `rateLimits.service` | `BILLING_RATE_LIMIT_SERVICE` | `3000` per authenticated service. |
| `rateLimits.account` | `BILLING_RATE_LIMIT_ACCOUNT` | `300` per account budget. |
| `rateLimits.catalog` | `BILLING_RATE_LIMIT_CATALOG` | `120` for catalog reads. |
| `rateLimits.notifications` | `BILLING_RATE_LIMIT_NOTIFICATIONS` | `600` per provider notification budget. |
| `rateLimits.postgres.namespace` | — | `billing-development`. Choose a distinct installation namespace of 1–80 letters, digits, colons, underscores or hyphens. |
| `rateLimits.postgres.poolMax` | — | `2`. Separate limiter pool, 1–16. Requires PostgreSQL and a cleanup worker when selected. Healthy idle connections are eligible for removal after 75 seconds so the worker can reuse a connection across one-minute sweeps. The pool minimum stays zero and acquisition still times out after one second. |
| `redis.url` | — | `redis://127.0.0.1:6379`. Use `rediss://` for TLS. No credentials, query or fragment. |
| `redis.mode` | — | `standalone` or `cluster`. Cluster uses database zero. |
| `redis.namespace` | — | `billing-development`. Use distinct namespaces with the same character rules as PostgreSQL. |
| `redis.authentication` | — | `local`, `password` or `entra`. Entra requires TLS. |
| `redis.allowUnauthenticatedDevelopment` | — | `false`. Unauthenticated Redis requires an isolated non-production installation and this explicit opt-in. |
| `redis.username` | — | Optional with password authentication only. |
| `redis.password` | — | Required for password authentication only. Supply privately. |
| `redis.tlsServerName` | — | Optional TLS hostname for `rediss://`. |
| `redis.connectTimeoutMs` | — | `5000` ms, 100–30000. |
| `redis.commandTimeoutMs` | — | `1000` ms, 100–10000. |
| `redis.maxReconnectAttempts` | — | `10` attempts, 0–100. |

## Workers and schedules

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `jobs.queue.provider` | `BILLING_JOB_QUEUE_PROVIDER` | `database` or `bullmq`. SQL remains the authoritative job record. |
| `jobs.queue.name` | `BILLING_JOB_QUEUE_NAME` | `billing`. Use the same queue on producers and consumers for one installation. |
| `jobs.queue.redisUrl` | `BILLING_REDIS_URL` | BullMQ connection URL. Falls back to loopback port 6379. Treat as a secret. Independent of `redis.url`. |
| `jobs.queue.workerEnabled` | `BILLING_JOB_WORKER_ENABLED` | `false`. Set true to process jobs in the active API. An active standalone worker always consumes jobs. |
| `jobs.queue.externalWorkerExpected` | `BILLING_JOB_EXTERNAL_WORKER_EXPECTED` | `false`. Declares a separate consumer. You must actually run it. |
| `jobs.queue.pollIntervalMs` | `BILLING_JOB_POLL_INTERVAL_MS` | `5000` ms. Positive polling interval. |
| `jobs.queue.concurrency` | `BILLING_JOB_CONCURRENCY` | `5` concurrent jobs per consumer. |
| `jobs.queue.retryBackoffMs` | `BILLING_JOB_RETRY_BACKOFF_MS` | `5000` ms. Base retry delay. |
| `jobs.queue.leaseDurationMs` | `BILLING_WORK_LEASE_DURATION_MS` | `120000` ms. Minimum 1000. |
| `jobs.queue.leaseRenewalMs` | `BILLING_WORK_LEASE_RENEWAL_MS` | `30000` ms. Minimum 100 and at most one third of lease duration. |
| `billing.jobs.reconciliation.enabled` | `BILLING_RECONCILIATION_ENABLED` | `false`. General reconciliation schedule. Apple and Play have separate settings. |
| `billing.jobs.reconciliation.intervalMinutes` | `BILLING_RECONCILIATION_INTERVAL_MINUTES` | `60` minutes. |
| `billing.jobs.checkoutMaintenance.enabled` | `BILLING_CHECKOUT_MAINTENANCE_ENABLED` | `false`. Checkout maintenance schedule. |
| `billing.jobs.checkoutMaintenance.intervalMinutes` | `BILLING_CHECKOUT_MAINTENANCE_INTERVAL_MINUTES` | `15` minutes. |

Check [maintenance commands](tooling.md#maintenance-commands) when changing stored schedules or rate limits. Avoid automatically changing either during deployment.

## Product events

Configure `productEvents.subscribers` as a list in YAML or JSON. The single-subscriber environment variables below supply one entry when its URL or enabled flag is set. Set `PRODUCT_EVENTS_SUBSCRIBER_ENABLED=false` to clear the list and disable delivery separately. See [signed callback behavior](providers.md#products-returns-and-callbacks).

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `productEvents.enabled` | `PRODUCT_EVENTS_ENABLED` | `false`. Enabling requires an enabled subscriber. |
| `productEvents.delivery.batchSize` | `PRODUCT_EVENTS_DELIVERY_BATCH_SIZE` | `20` deliveries per batch. |
| `productEvents.delivery.maxAttempts` | `PRODUCT_EVENTS_DELIVERY_MAX_ATTEMPTS` | `8` attempts. |
| `productEvents.delivery.retryBackoffMs` | `PRODUCT_EVENTS_DELIVERY_RETRY_BACKOFF_MS` | `30000` ms in the supplied YAML, `10000` from the schema alone. |
| `productEvents.subscribers[].key` | `PRODUCT_EVENTS_SUBSCRIBER_KEY` | Required unique key of 1–120 letters, digits, periods, underscores or hyphens. |
| `productEvents.subscribers[].enabled` | `PRODUCT_EVENTS_SUBSCRIBER_ENABLED` | `false` per entry. In the direct environment form, false also removes inherited entries. |
| `productEvents.subscribers[].productCode` | `PRODUCT_EVENTS_SUBSCRIBER_PRODUCT_CODE` | Required product identifier of 2–120 lowercase letters, digits or underscores. |
| `productEvents.subscribers[].url` | `PRODUCT_EVENTS_SUBSCRIBER_URL` | Required for enabled entries. HTTPS or loopback HTTP, no user info or fragment. |
| `productEvents.subscribers[].authMode` | `PRODUCT_EVENTS_SUBSCRIBER_AUTH_MODE` | `hmac` or `entra`. |
| `productEvents.subscribers[].eventTypes` | `PRODUCT_EVENTS_SUBSCRIBER_EVENT_TYPES` | Empty list for all supported events. Comma-separated event names for a single subscriber. |
| `productEvents.subscribers[].hmacSecret` | `PRODUCT_EVENTS_SUBSCRIBER_HMAC_SECRET` | Required secret for enabled HMAC delivery. |
| `productEvents.subscribers[].entraScope` | `PRODUCT_EVENTS_SUBSCRIBER_ENTRA_SCOPE` | Resource scope. Entra delivery requires a scope or audience. |
| `productEvents.subscribers[].entraAudience` | `PRODUCT_EVENTS_SUBSCRIBER_ENTRA_AUDIENCE` | Resource audience for Entra delivery. |

## Usage and credits

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `usage.enabled` | `BILLING_USAGE_ENABLED` | `true`. Disabling issues zero-quantity reservations. Keep enabled where credits govern access. |
| `usage.authority` | `BILLING_USAGE_AUTHORITY` | `internal` only. Any other value fails startup for the API and worker. |
| `usage.sink` | `BILLING_USAGE_SINK` | `none` or `metronome`. Multi-instance requires `none`. |
| `usage.reservationTtlSeconds` | `BILLING_USAGE_RESERVATION_TTL_SECONDS` | `300` seconds. Use a positive whole number. |
| `usage.defaultMeter` | `BILLING_USAGE_DEFAULT_METER` | `ai_credits`. Default for quotes, reservations, summaries and grants. |
| `usage.exporter.maxAttempts` | — | `8` attempts, 1–100. |
| `usage.metronome.enabled` | `METRONOME_ENABLED` | `false`. Also select the Metronome sink to export usage. |
| `usage.metronome.bearerToken` | `METRONOME_API_KEY`, `METRONOME_BEARER_TOKEN` | Protected API key. The first name takes precedence. |
| `usage.metronome.webhookSecret` | `METRONOME_WEBHOOK_SECRET` | Protected signing secret for Metronome callbacks. |
| `usage.metronome.baseUrl` | `METRONOME_BASE_URL` | `https://api.metronome.com`. Use the endpoint appropriate to your account. |
| `usage.metronome.ingestBatchSize` | `METRONOME_INGEST_BATCH_SIZE` | `500` events. |
| `usage.metronome.ingestFlushIntervalMs` | `METRONOME_INGEST_FLUSH_INTERVAL_MS` | `5000` ms. |

**Upgrading metering settings.** Older versions accepted `metronome` as an authority while still using the internal ledger. Before upgrading, set `BILLING_USAGE_AUTHORITY=internal` on every process or remove the override in every configuration layer. This change requires no credit migration. For export on a single instance, configure `BILLING_USAGE_SINK=metronome` and `METRONOME_ENABLED=true` with the required provider settings. [UsageService](../apps/api/src/modules/usage/application/UsageService.ts) checks and reserves credits against the internal ledger. [Metronome export](../apps/api/src/modules/usage/infrastructure/metronome/MetronomeUsageSink.ts) sends `ai_action` events. Changing the default meter does not rename the `usage.ai_credits.monthly`, `usage.ai_credits.topup` and `usage.ai_credits.rollover` entitlement keys or the `ai_credits.granted` event. A different decision authority or credit vocabulary would require separate changes to reservation, settlement, refund, export and subscriber contracts. Rehearse duplicate and late payment events before changing those contracts.

## Hosted checkout

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `returnDestinations` | `BILLING_RETURN_DESTINATIONS` | Empty product-to-URL-list map. A direct JSON object replaces the complete map. |
| `nativeReturnSchemes` | `BILLING_NATIVE_RETURN_SCHEMES` | Empty product-to-scheme-list map. A direct JSON object replaces the complete map. |
| `stripe.enabled` | `STRIPE_ENABLED` | `false`. Enable only with both secrets. |
| `stripe.secretKey` | `STRIPE_SECRET_KEY` | Provider API key. Use a dedicated test account for validation. |
| `stripe.webhookSecret` | `STRIPE_WEBHOOK_SECRET` | Endpoint-specific signing secret. |
| `paypal.enabled` | `PAYPAL_ENABLED` | `false`. Enable only with credentials and a registered webhook. |
| `paypal.environment` | `PAYPAL_ENVIRONMENT` | `sandbox` or `live`. Change both URLs at the same time. |
| `paypal.baseUrl` | `PAYPAL_BASE_URL` | `https://api-m.sandbox.paypal.com` or `https://api-m.paypal.com`. |
| `paypal.webBaseUrl` | `PAYPAL_WEB_BASE_URL` | `https://www.sandbox.paypal.com` or `https://www.paypal.com`. |
| `paypal.clientId` | `PAYPAL_CLIENT_ID` | Provider client identifier. |
| `paypal.clientSecret` | `PAYPAL_CLIENT_SECRET` | Protected provider client secret. |
| `paypal.webhookId` | `PAYPAL_WEBHOOK_ID` | Registered webhook identifier. |

## Native store policy

Keep `storePolicy` in reviewed configuration. These pins are independent of provider settings. Each configured store must match the running identity. See [store identities](providers.md#store-identities) for an example. Omit unused store objects.

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `storePolicy.environment` | — | Required for a policy. `staging` or `production`. |
| `storePolicy.apple.bundleId` | — | Exact Apple bundle identifier. |
| `storePolicy.apple.issuerId` | — | App Store issuer ID. |
| `storePolicy.apple.appAppleId` | — | Positive numeric App Store ID required for production and dual. |
| `storePolicy.apple.verificationMode` | — | `sandbox` on staging, `production` or `dual` on production. |
| `storePolicy.googlePlay.packageName` | — | Android application ID. |
| `storePolicy.googlePlay.projectId` | — | Google Cloud project ID. |
| `storePolicy.googlePlay.pubSubAudience` | — | Exact HTTPS audience at `/google-play/rtdn`. |
| `storePolicy.googlePlay.pubSubServiceAccountEmail` | — | Push identity from that same project. |
| `testPurchaseAuthorization.mode` | `TEST_PURCHASE_AUTHORIZATION_MODE` | `disabled`, `audit` or `enforce`. This flag governs permission checks, not provider availability. Only `enforce` rejects a missing permission in the test authorization service. Scheduled Apple Sandbox checks require it. |

Set `APP_ENVIRONMENT` to `staging` on isolated staging API and worker processes. This separate process setting restricts Apple reconciliation to Sandbox and gates staging-only purchase checks. It does not select a policy, enable providers or replace `NODE_ENV`.

## Apple

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `apple.enabled` | `APPLE_IAP_ENABLED` | `false`. Requires matching policy, trust roots and signing key. |
| `apple.verificationMode` | `APPLE_VERIFICATION_MODE` | `sandbox`, `production` or `dual`. |
| `apple.environment` | `APPLE_IAP_ENVIRONMENT` | Optional legacy `sandbox` or `production` alias. Use the verification mode instead. Conflicting settings fail. |
| `apple.recoveryEnvironment` | `APPLE_SUBSCRIPTION_RECOVERY_ENVIRONMENT` | `disabled` by default. `sandbox`, `production` or `dual` requires enabled verification covering that environment. |
| `apple.bundleId` | `APPLE_BUNDLE_ID` | Exact approved bundle ID. |
| `apple.appAppleId` | `APPLE_APP_APPLE_ID` | Positive numeric app ID matching the policy. |
| `apple.issuerId` | `APPLE_IAP_ISSUER_ID` | Matching issuer. |
| `apple.keyId` | `APPLE_IAP_KEY_ID` | Signing key identifier. |
| `apple.privateKey` | `APPLE_IAP_PRIVATE_KEY` | Protected key text. Choose exactly one key source. |
| `apple.privateKeyBase64` | `APPLE_IAP_PRIVATE_KEY_BASE64` | Alternative encoded key. Protect it like raw key material. |
| `apple.privateKeyPath` | `APPLE_IAP_PRIVATE_KEY_PATH` | Alternative mounted key file. Prefer an absolute path. |
| `apple.rootCertificatePaths` | `APPLE_IAP_ROOT_CERTIFICATE_PATHS` | List of trusted Apple root certificate paths. Separate direct values with commas or semicolons. |
| `apple.enableOnlineChecks` | `APPLE_IAP_ENABLE_ONLINE_CHECKS` | `true`. Permit the verifier's online checks. |
| `apple.reconciliation.enabled` | `APPLE_RECONCILIATION_ENABLED` | `true` when Apple is enabled. Schedule separate from general reconciliation. |
| `apple.reconciliation.intervalMinutes` | `APPLE_RECONCILIATION_INTERVAL_MINUTES` | `1` minute, 1–1440. |
| `apple.reconciliation.batchSize` | `APPLE_RECONCILIATION_BATCH_SIZE` | `10` chains per sweep, 1–100. |

## Google Play

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `googlePlay.enabled` | `GOOGLE_PLAY_ENABLED` | `false`. Requires matching policy, encryption, reconciliation and a worker. |
| `googlePlay.environment` | `GOOGLE_PLAY_ENVIRONMENT` | `staging` or `production`, matching policy. |
| `googlePlay.projectId` | `GOOGLE_PLAY_PROJECT_ID` | Approved project ID. |
| `googlePlay.packageName` | `GOOGLE_PLAY_PACKAGE_NAME` | Approved package name. |
| `googlePlay.publisherBaseUrl` | `GOOGLE_PLAY_PUBLISHER_BASE_URL` | `https://androidpublisher.googleapis.com`. Other endpoints are rejected when enabled or validating authority. |
| `googlePlay.requestTimeoutMs` | `GOOGLE_PLAY_REQUEST_TIMEOUT_MS` | `15000` ms. |
| `googlePlay.pubSubAudience` | `GOOGLE_PLAY_PUBSUB_AUDIENCE` | Exact registered audience, including the notification path. |
| `googlePlay.pubSubServiceAccountEmail` | `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL` | Approved Pub/Sub push identity. |
| `googlePlay.authorityValidation.enabled` | `GOOGLE_PLAY_VALIDATE_AUTHORITY_ON_STARTUP` | `false`. Checks permissions online even when purchases are off. Requires matching store policy. |
| `googlePlay.testFaults.publisherUnavailableMarkerPath` | `GOOGLE_PLAY_TEST_PUBLISHER_OUTAGE_MARKER_PATH` | Leave empty. This build rejects fault injection. |
| `googlePlay.encryption.activeKeyVersion` | `GOOGLE_PLAY_TOKEN_KEY_VERSION` | `1`. Positive key version. |
| `googlePlay.encryption.activeKeyBase64` | `GOOGLE_PLAY_TOKEN_KEY_BASE64` | Protected Base64 value decoding to exactly 32 bytes. |
| `googlePlay.encryption.legacyKeys` | `GOOGLE_PLAY_TOKEN_LEGACY_KEYS_JSON` | Protected JSON object mapping positive version numbers to earlier 32-byte keys encoded in Base64. Retain keys needed for existing records and backups. |
| `googlePlay.reconciliation.enabled` | `GOOGLE_PLAY_RECONCILIATION_ENABLED` | `false`. Must match the provider's enabled flag. |
| `googlePlay.reconciliation.intervalMinutes` | `GOOGLE_PLAY_RECONCILIATION_INTERVAL_MINUTES` | `60` minutes. |
| `googlePlay.reconciliation.voidedPurchasesIntervalMinutes` | `GOOGLE_PLAY_VOIDED_INTERVAL_MINUTES` | `360` minutes. |
| `googlePlay.reconciliation.voidedLookbackHours` | `GOOGLE_PLAY_VOIDED_LOOKBACK_HOURS` | `72` hours. |
| `googlePlay.reconciliation.batchSize` | `GOOGLE_PLAY_RECONCILIATION_BATCH_SIZE` | `100` items, 1–1000. |

The [Play token provider](../apps/api/src/modules/google-play/infrastructure/publisher/GooglePlayAccessTokenProvider.ts) uses Google Application Default Credentials when both platform identity inputs are absent. If needed, point `GOOGLE_APPLICATION_CREDENTIALS` to your protected configuration. An Azure App Service identity supplies both `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`. That path also requires `GOOGLE_EXTERNAL_ACCOUNT_CONFIG_JSON` for workload identity federation. The external account JSON includes `audience`, `subject_token_type`, `token_url`, `service_account_impersonation_url` and `credential_source.url` containing the Azure resource parameter. Use the platform-generated configuration with the Google STS and IAM Credentials endpoints. Never inject or log the platform identity header yourself.

## Logging and telemetry

| Configuration path | Environment variable | Default and behavior |
| --- | --- | --- |
| `logging.level` | `LOG_LEVEL` | `info`. Also `error`, `warn`, `http`, `verbose`, `debug` or `silly`. |
| `telemetry.enabled` | `OTEL_ENABLED` | `false`. Keep disabled until a destination is configured. |
| `telemetry.exporter` | `OTEL_EXPORTER_MODE` | `otlp` or `azure-monitor`. |
| `telemetry.serviceName` | `OTEL_SERVICE_NAME` | `billing-api`. Give a separate worker a recognizable service name. |
| `telemetry.serviceVersion` | `OTEL_SERVICE_VERSION`, `APP_VERSION` | `0.1.0`. Explicit telemetry version takes precedence over the application version. |
| `telemetry.tracesUrl` | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `http://localhost:4318/v1/traces`. |
| `telemetry.metricsUrl` | `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | `http://localhost:4318/v1/metrics`. |
| `telemetry.metricsIntervalMs` | `OTEL_METRICS_INTERVAL_MS` | `10000` ms. |

The Azure Monitor exporter uses `APPLICATIONINSIGHTS_CONNECTION_STRING`. Set `BILLING_RATE_LIMIT_DIAGNOSTICS` and `BILLING_STAGE_TIMING_DIAGNOSTICS` to `true` to enable additional diagnostics. Limit collection to the incident and review access to logs. The [tooling reference](tooling.md) lists other process, test and container settings.
