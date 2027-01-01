# Development, maintenance and test settings

Use Node.js 24, Corepack and Yarn 4.12.0 at the checkout root. Run tests in a clean environment with no personal credentials, payment keys, deployment settings or local YAML overrides. Keep optional suites off unless you have isolated fixtures. The [runtime reference](configuration.md) covers API, worker, administrator and provider settings.

## Build and test

```sh
corepack yarn install --immutable
corepack yarn build
node --test tests/*.test.mjs
corepack yarn test --grep "Independent paid catalog|Local Stripe webhook delivery|ScheduleDao"
corepack yarn test
corepack yarn typecheck
corepack yarn lint
```

`corepack yarn test` runs the `@billing/api` suite. The Node test runner covers the separate root tests. To exercise the separate configuration library, run `corepack yarn workspace @billing/config test`. The [CI workflow](../.github/workflows/ci.yml) runs the API tests with a disposable PostgreSQL 18 database in addition to SQLite. A pending test can indicate an unconfigured dependency. Inspect the suite name before claiming coverage.

The root `package.json` allows the SQLite native dependency to build with other install scripts disabled. Keep the tracked [Google auth patch](../.yarn/patches/README.md) and lockfile together. Use `NODE_OPTIONS` only for Node runtime options such as additional heap for linting. The workspace scripts set development module conditions where required.

### Select the test configuration

Leave `BILLING_TEST_STORE_PROFILE` unset for independent builds. The default suite uses fictional store identifiers and tests both native return schemes. It makes no live store purchases. For a separately assembled distribution with stricter store checks, its operator can set this **test-only** variable to an absolute path to a JSON fixture matching [the test schema](../apps/api/test/fixtures/storeProfile.ts). Use identifiers and URLs only. Never supply keys, passwords or customer data. This file describes expected results. It cannot configure the running API or authorize an integration.

The fixture must match the assembled policies. A mismatched or invalid profile should fail the test run. Keep independent and managed test outputs separate.

## Start a process

Set `BILLING_CONFIG_DIR` to the absolute directory containing the intended configuration. Use the [operator guide](operations.md) to provide independent credentials. The development commands execute TypeScript and are for development databases only.

| Process | TypeScript | Compiled, from repository root |
| --- | --- | --- |
| API | `corepack yarn dev:api` | `node apps/api/dist/index.js` |
| Standalone worker | `corepack yarn worker:billing` | `node apps/api/dist/worker.js` |
| One-time migrations and compatibility check | `corepack yarn db:migrate` | `node apps/api/dist/scripts/migrateDatabase.js` |

The workspace aliases `corepack yarn workspace @billing/api start` and `corepack yarn workspace @billing/api start:worker` also run compiled code. **Never mix TypeScript and compiled migration histories in one database.** The [runtime container](../community/Dockerfile) sets `ENTRYPOINT ["node"]` and starts in `/app/apps/api`. Supply `dist/scripts/migrateDatabase.js` or `dist/worker.js` as the command in that image. One image serves all three roles.

`corepack yarn demo` previews the approved fixture. `--apply` executes it against temporary SQLite. Adding `--boards` keeps the loopback API running and creates an ignored client file after validation. These are the only supported fixture flags. The [example runner](../examples/notes/seed.mts) removes application settings before startup, retaining process paths and OS settings only. Keep `.env` files and overrides absent.

## Maintenance commands

Use the correct database, queue and revision. Record the old settings and backup before maintenance. Keep writers, APIs and workers stopped for a policy change. These commands change operating state independently of migrations.

| Task | Compiled command | Conditions |
| --- | --- | --- |
| Persist updated schedules | `node apps/api/dist/scripts/configureSchedules.js --processing-stopped` | Reads the current schedule definitions and replaces mismatched configuration. Check flags and intervals before executing. |
| Preview PostgreSQL-backed limiter policy | `node apps/api/dist/scripts/configureRateLimits.js` | Requires an initialized PostgreSQL database. Compare current and desired fingerprints. |
| Apply the reviewed limiter policy | `node apps/api/dist/scripts/configureRateLimits.js --apply --processing-stopped --stopped-at=<ISO-8601-time> --expected-fingerprint=<current-hash>` | Replace placeholders, including angle brackets. Wait at least 60 seconds after every processor has stopped. Use the current 64-character fingerprint. Update schedules before restarting. |

TypeScript equivalents are `corepack yarn workspace @billing/api schedules:configure` and `corepack yarn rate-limits:configure` with the same flags. See [schedule configuration](../apps/api/src/scripts/configureSchedules.ts) and [limiter configuration](../apps/api/src/scripts/configureRateLimits.ts). For an isolated development queue only, `corepack yarn validate:queue` migrates, queues maintenance and executes due work. This can deliver events. Use `GET /ready` for non-mutating readiness.

## Container and platform inputs

- `COMPOSE_PROJECT_NAME` selects a Compose project, local image and volume namespace. The default in [compose.yaml](../compose.yaml) is `billing-sandbox`. Reuse the same name for restart and use a different one for restore. The setup helper creates `.local/compose/postgres` and `.local/compose/runtime.env` once. Never commit these files.
- The database container receives `POSTGRES_DB=billing` and `POSTGRES_PASSWORD_FILE=/run/secrets/postgres`. The example uses the image’s default `POSTGRES_USER`. CI generates an ephemeral `POSTGRES_PASSWORD` for a separate test database. For persistent deployments use an independent, least-privilege service login. `PGOPTIONS` can affect PostgreSQL sessions. Keep it unset unless the deployment requires reviewed session settings.
- `BILLING_PRIVATE_AZURE_MIGRATION` and `BILLING_MIGRATION_EXPIRES_AT` belong to a platform migration logging and deadline helper. Leave both unset. The independent [migration command](../apps/api/src/scripts/migrateDatabase.ts) does not require a deployment handoff.
- `BILLING_STAGING_ACCEPTANCE_RULE` and `GOOGLE_PLAY_TEST_PUBLISHER_OUTAGE_MARKER_PATH` are rejected if populated. Do not set them. `RELEASE_ID` cannot override the [built release metadata](../apps/api/src/hosting/BuildIdentity.ts).

## Optional test environments

Leave every opt-in unset for the default local pass. A flag with value `true` can start subprocesses, contact external services, generate load or interrupt a database. Use disposable infrastructure and sandbox identities exclusively. Read the corresponding [integration fixture](../apps/api/test/integration) first.

The disposable integrity runner and PostgreSQL restart test use the same local Docker engine through cleanup. Select a context backed by a local Unix socket or Windows named pipe, or set `DOCKER_HOST` to that socket or pipe with `DOCKER_CONTEXT` unset. Both runners reject network endpoints because they connect to the published ports on this machine.

| Variables | Scope |
| --- | --- |
| `INTEGRITY_DATABASE_URL` | Local, disposable PostgreSQL database named with the `billing_integrity` prefix. Tests create and remove schemas. |
| `TEST_POSTGRES_URL` | Separate opt-in for purchase and Play persistence unit tests. Use the dedicated loopback database `billing_security`. |
| `INTEGRITY_REDIS_URL`, `INTEGRITY_REDIS_MODE`, `INTEGRITY_REDIS_AUTH` | Dedicated Redis fixtures. Mode defaults to `standalone` and authentication to isolated `local` where applicable. Keep independent from the job queue. |
| `INTEGRITY_RATE_LIMIT_STORAGE` | Process suite chooses memory or Redis based on its fixture, or use an explicit backend. Shared-state load uses `postgres` or `redis`. |
| `BILLING_RUN_PROCESS_ACCEPTANCE` | Starts the process-level acceptance suite. Requires isolated PostgreSQL. Optional provider fixtures can create external sandbox state. |
| `BILLING_PROCESS_STARTUP_DIAGNOSTICS`, `BILLING_PROCESS_STARTUP_PHASE_DIAGNOSTICS` | Capture startup timing for the process suite. |
| `BILLING_RUN_DEFAULT_LEASE_ACCEPTANCE` | Additional lease interruption checks on supported non-Windows hosts. |
| `BILLING_RUN_POSTGRES_RESTART_ACCEPTANCE`, `BILLING_RUN_POSTGRES_TLS_ACCEPTANCE` | Dedicated PostgreSQL restart or TLS exercises. Never use a shared server. |
| `BILLING_TEST_DOCKER_CLI` | Optional for the [disposable runner](../tests/disposable-integrity.mjs) and PostgreSQL restart test. Set it in a trusted shell to the absolute path of your installed Docker executable, for example `/opt/docker/bin/docker`. Keep the executable outside the checkout. The runner accepts no command-line arguments. |
| `BILLING_RUN_LOAD_ACCEPTANCE`, `BILLING_LOAD_PROFILE`, `BILLING_LOAD_LOCK_SAMPLER` | Shared-state load campaign. Profile `full` or `pressure-reproduction`. Optional lock sampling. |
| `BILLING_RUN_COLD_READ_ACCEPTANCE` | Separate cold-read workload. See [fixture limits](../apps/api/test/integration/fixtures/cold-read-evidence.ts). |
| `BILLING_COLD_ACCOUNTS`, `BILLING_COLD_REQUESTS_PER_SECOND`, `BILLING_COLD_RETAINED_KEYS` | Defaults 300, 50 and 0. Accounts 3–6000, rate 1–200, retained keys 0, 30000 or 90000. Twice accounts divided by rate must fit 45 seconds. |
| `INTEGRITY_STRIPE_KEY_FILE` | Path to an isolated Stripe test key for the process fixture. Even test collection can read the file. Omit for offline testing. |
| `BILLING_RUN_STRIPE_STATEMENT_LABEL_ACCEPTANCE`, `STRIPE_STATEMENT_LABEL_TEST_KEY` | Dedicated Stripe test-mode statement label check. |
| `BILLING_STRIPE_FIXTURE_RUN`, `BILLING_STRIPE_MANUAL_CHECKOUT`, `BILLING_STRIPE_CARD_DIAGNOSTIC` | Owned test checkout run identifier and optional manual or browser diagnostic branches. Keep off outside the dedicated fixture. |
| `BILLING_RUN_METRONOME_ACCEPTANCE`, `METRONOME_CONFIRMED_SANDBOX`, `INTEGRITY_METRONOME_KEY_FILE` | Metronome sandbox acceptance requires explicit sandbox confirmation and a protected key file. |

### Inputs owned by fixtures

The harness supplies `INTEGRITY_SCHEMA`, `INTEGRITY_ACCOUNT_ID`, `INTEGRITY_EVENT_ID`, `METRONOME_ACCEPTANCE_SCHEMA` and `METRONOME_ACCEPTANCE_LOSE_RESPONSE` to its own subprocesses. Tests may change `TZ`. `BILLING_TEST_OPENSSL_EXECUTABLE` is a negative test input and cannot select an executable.

Tests isolate SDK behavior with `APPLICATIONINSIGHTS_STATSBEAT_DISABLED`, `OTEL_NODE_RESOURCE_DETECTORS`, `AZURE_TOKEN_CREDENTIALS`, `AZURE_TENANT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PATH` and `AZURE_FEDERATED_TOKEN_FILE`. `VALIDATION_PORT` and `WEBSITES_ENABLE_APP_SERVICE_STORAGE` appear in fixtures. None are required for local startup. Third-party SDKs may also read their own environment. Use a clean shell and avoid inheriting cloud credentials.
