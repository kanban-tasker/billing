# Running Billing independently

[Configuration reference](configuration.md) · [Catalog lab](catalog.md) · [Worker and migration commands](tooling.md) · [Troubleshooting](troubleshooting.md)

## Choose an installation

The disposable demo runs in memory and has no external payment traffic. Use it to learn the catalog and API. A persistent installation starts with an empty catalog. Schema migrations never import the example products. Run the service only on a private network until you have configured operator authentication, service clients, transport security, return destinations and provider policies.

| Use | Start here | Persistence |
| --- | --- | --- |
| Inspect the example | `corepack yarn demo`, then `corepack yarn demo --apply` | None |
| Connect the example to a boards server | [Boards demo](../README.md#connect-the-boards-example) | A one-run client file. No persistent database |
| One local process | Compiled API below | SQLite file |
| API, worker and PostgreSQL | [Container rehearsal](../README.md#postgresql-container-rehearsal) | PostgreSQL volume and separate local settings |

Build with Node 24 and the pinned Yarn using `corepack yarn install --immutable` and `corepack yarn build`. Use a clean build directory for each revision. The container example uses the default runtime stage of `community/Dockerfile`. The separate `demo` stage contains development dependencies and fictional products. Keep it confined to local evaluation.

## Network boundary

Run the production API behind **one** trusted reverse proxy. Keep the API port private and allow only that proxy to reach it. Terminate HTTPS at the proxy, validate the host and replace incoming forwarded headers with the connection's client IP and protocol. A direct route to the API from another client on a trusted network would undermine those assumptions.

In production the server trusts the immediately adjacent hop on loopback, link-local or private addresses, even if `TRUST_PROXY_HOPS=0`. In development and tests the setting defaults to zero. Use `1` only behind a controlled proxy. A chain of two independent forwarding hops is outside this deployment profile. Point the public URL and provider callbacks at the HTTPS origin and set `CORS_ORIGINS` to the exact permitted browser origins. Check the observed client IP, HTTPS redirects and rate limits before admitting users.

## Scope operator actions to one product

Send exactly one `productCode` query parameter with account usage summaries and credit grants. For example, an administrator can read `GET /admin/accounts/shared/usage-summary?productCode=journal&meterCode=tokens` or submit an authorized grant to `POST /admin/accounts/shared/usage/grants?productCode=journal`. Keep the product out of the request body. Check both the product and the external account ID before submitting. Independent grant and usage event lists also require a product. Missing, repeated, blank or malformed selectors return HTTP 400.

## Start a persistent local API

Run this PowerShell 7 example at the checkout root in an isolated shell without project overrides. It creates a **new disposable installation**. Keep the shell open to retain the generated settings. For a lasting deployment, supply the same independent random values from your own protected configuration store on every restart. Preserve them separately from the database.

```powershell
$env:BILLING_CONFIG_DIR = (Get-Location).Path
$env:NODE_ENV = 'development'
$env:BILLING_BIND_HOST = '127.0.0.1'
$env:PORT = '4001'
$env:BILLING_PUBLIC_URL = 'http://127.0.0.1:4001'
$env:ADMIN_AUTH_MODE = 'local-dev'
$env:ADMIN_DEV_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:BILLING_LOCAL_TOKEN_SECRET = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:BILLING_JOB_WORKER_ENABLED = 'true'
$env:DATABASE_CLIENT = 'sqlite'
$env:SQLITE_FILENAME = Join-Path $env:BILLING_CONFIG_DIR 'data/independent.sqlite'
if (Test-Path -LiteralPath $env:SQLITE_FILENAME) { throw 'Choose a new file for this example.' }
node apps/api/dist/index.js
```

Run the checks below from a second shell. Expect 200, 200 and 401 respectively. An empty catalog is normal. Leave optional payment integrations and outbound delivery disabled.

```powershell
foreach ($path in 'health','ready','internal/plans') {
  (Invoke-WebRequest "http://127.0.0.1:4001/$path" -NoProxy -SkipHttpErrorCheck).StatusCode
}
```

Stop the process with Ctrl+C. Restart with the **same settings** and `node apps/api/dist/index.js`. Repeating the initialization block would replace the process secrets. An active API performs pending migrations at startup unless explicit mode is selected. Do not race automatic migrations between two processes.

This example enables one in-process worker. To change to a separate worker, stop the API, set `BILLING_JOB_WORKER_ENABLED=false` and `BILLING_JOB_EXTERNAL_WORKER_EXPECTED=true` on the API, and use explicit migrations. For the standalone process, run `node apps/api/dist/worker.js` with the same database, queue, service configuration and protected settings after the schema is ready. Keep `BILLING_JOB_WORKER_ENABLED=false` on the API when using the separate worker. The standalone worker starts independently of that flag. Check job progress after restarting. A passive process cannot replace an active worker.

**Run `corepack yarn validate:queue` only against an isolated, disposable development database and queue.** It applies migrations, enqueues maintenance, runs the next due job and can send pending subscriber deliveries. Use `GET /health` and `GET /ready` for routine checks.

## Configuration and ownership

The repository root supplies `config.yaml`. Both the root and `apps/api` can supply ignored `.env` files. Inherited process variables take precedence over those files. Use one owner for each setting and keep the same configuration directory across the API, explicit job and worker. Keep local files, keys, backups and generated client material out of source control, image build contexts, frontend bundles and logs.

- SQLite uses `DATABASE_CLIENT=sqlite` and `SQLITE_FILENAME`. Relative paths resolve from the repository root. Use an absolute path for operator-managed files. Reserve SQLite for a single machine.
- PostgreSQL uses `DATABASE_CLIENT=pg` and an independently provisioned `DATABASE_URL`. Use private connectivity and validate TLS certificates for remote databases. The Compose example uses a dedicated local database and generated credentials. Keep `.local/compose` with the installation. Never regenerate it over an existing volume.
- Use local development admin authentication only on loopback. A remote deployment needs its own supported operator identity, narrowly scoped service clients and exact origin and checkout-return settings. Configure and validate these before admitting users. Do not grant administration through ordinary product membership.
- Each product owns its plans, limits, client scopes, checkout policies and provider mappings. Verify isolation using two fictional products before enabling a provider. Follow the [independent provider setup](providers.md) for Play and Apple identity pins, payment settings, return URL policy, usage administration and subscribers.
- A product backend can send a single `X-Billing-Expected-Product: example_boards` header on each authenticated `/internal` call. Billing compares the exact, case-sensitive value with the product mapped to the local or Entra service identity. Missing headers preserve existing behavior. Empty, repeated or mismatched values return HTTP 403 (`billing_service_product_mismatch`) before reads or writes to product data. Check the service mapping and backend configuration on this error. Never retry without the header. Upgrade Billing first and ensure proxies preserve the header, since older versions ignore it.
- A multi-instance setup requires PostgreSQL, explicit migrations and shared limits. A PostgreSQL limit store also needs a cleanup worker. Keep queue storage and rate limiting distinct. The included Compose topology is a single-host example.

### Configure remote administration

The bundled Compose project is a local rehearsal. Production administration requires Microsoft Entra. This applies to the operator API even if your product backend uses local client credentials. There is no bundled admin website.

1. Register the Billing API in your own tenant and define the application roles below on that registration. Assign each operator only the roles needed. Use a separate admin client authorized to obtain access tokens for the Billing API.
2. Set the following on the API, replacing the fictional tenant and audience. Use the tenant's directory ID and the exact audience in an access token issued for this API. Supply an independent random `BILLING_LOCAL_TOKEN_SECRET` from protected settings even when using Entra for administration. Do not deploy an `ADMIN_DEV_TOKEN`.

   ```dotenv
   NODE_ENV=production
   HOSTING_MODE=active
   ADMIN_AUTH_MODE=entra
   ENTRA_ENABLED=true
   ENTRA_TENANT_ID=00000000-0000-0000-0000-000000000001
   ENTRA_AUDIENCE=api://00000000-0000-0000-0000-000000000002
   BILLING_PUBLIC_URL=https://billing.example.org
   CORS_ORIGINS=https://admin.example.org
   ```

3. Keep the API on loopback behind a same-host HTTPS reverse proxy or configure `BILLING_BIND_HOST` on a protected private network. Set the database, worker, migration and provider settings separately. Restart and verify `GET /ready` before admitting traffic.
4. Use the admin client's access token in the `Authorization: Bearer` header. Check `GET /admin/products` over HTTPS. Expect 401 without a token, 403 for an authenticated identity without the required role and 200 for a catalog manager. A fresh database should have an empty product list. Check the audience and the token's `roles` array if authorization fails. Never log the bearer token.

| Role | Example responsibilities |
| --- | --- |
| `Billing.CatalogManager` | Manage products, plans and entitlements. |
| `Billing.ProviderManager` | Manage provider mappings and issue usage grants. |
| `Billing.Admin` | All admin operations, including service client creation and secret rotation. |

### Connect a product backend

After creating the product and plans in the [catalog example](../examples/boards/README.md), a Billing administrator can send this JSON to `POST /admin/service-clients` to grant a backend read-only plan access.

```json
{
  "clientId": "boards_server",
  "productCode": "example_boards",
  "allowedScopes": ["billing.plans.read"]
}
```

Store the returned `clientSecret` only on the backend. Send a form-encoded `POST /oauth/token` with `grant_type=client_credentials`, `client_id=boards_server`, the protected `client_secret` and `scope=billing.plans.read`. Use the returned bearer token on `GET /internal/plans` with `X-Billing-Expected-Product: example_boards`. Verify the response names that product. Add scopes only as needed.

`BILLING_LOCAL_TOKEN_TTL_SECONDS` sets the local token lifetime in whole positive seconds, defaulting to 900. The token response reports this value in `expires_in`. Renew before expiry. The TypeScript client renews local tokens 10% early, allowing at least one second and at most one minute. A one-second token is never cached for reuse. Upgrade the API before relying on custom lifetimes with older clients.

### Connect an Entra service identity

Use a dedicated confidential app or managed identity for each product backend. The operator's `Billing.Admin` role and the backend's application roles are separate. Assign only the [service scopes](architecture.md#select-service-scopes) required, such as `billing.plans.read`. Enable Entra validation as above and include `entra` in `BILLING_AUTH_PROVIDERS`. Configure the caller to request the API’s `.default` scope for application permissions.

An administrator can create this mapping using `POST /admin/service-identities`. Replace the example client ID with the actual application ID and create the product first.

```json
{
  "externalClientId": "00000000-0000-0000-0000-000000000003",
  "displayName": "Example Boards reader",
  "productCode": "example_boards",
  "allowedScopes": ["billing.plans.read"],
  "enabled": true
}
```

Billing matches the token’s `appid`, `azp` or `client_id` to the enabled service identity and intersects its token scopes and roles with `allowedScopes`. The optional `externalSubject` field is not used for this lookup. Verify a plans read succeeds and an ungranted operation fails. Test revocation with an existing service token after disabling the mapping. Existing admin tokens carry their own signed roles, so account for token lifetime when changing operator roles.

For local clients the corresponding endpoint is `PATCH /admin/service-clients/{id}` with `{"enabled":false}`. Rotating a client secret changes future token issuance. Disable the client if existing tokens also need to stop working. Avoid reassigning a live identity to a different product. See [local authentication limits](configuration.md#authentication).

### PostgreSQL deployment choices

Create an isolated database and login. Supply `DATABASE_CLIENT=pg` and a protected `DATABASE_URL` to every process. Apply the same approved configuration directory and validate TLS to a remote database. Use the compiled commands below.

| Setup | Settings and process order |
| --- | --- |
| One API with worker | `BILLING_CONFIG_runtime_topology=single`, `BILLING_CONFIG_runtime_migrations=auto`, `BILLING_JOB_WORKER_ENABLED=true`. Launch only one active API. |
| API and separate worker | Use `explicit` migrations. Run one migration job first. Set `BILLING_JOB_EXTERNAL_WORKER_EXPECTED=true` on the API and keep its own worker off. Start a consumer on the same queue. |
| Multiple API instances | Also set `BILLING_CONFIG_runtime_topology=multi`, `BILLING_CONFIG_rateLimits_storage=postgres` or `redis` and `BILLING_USAGE_SINK=none`. PostgreSQL limits require an active cleanup worker. Check the [shared policy](configuration.md#rate-limits-and-redis) before starting replicas. |

The [Compose rehearsal](../README.md#postgresql-container-rehearsal) uses one API, one worker and one explicit database job. Its API listens on container loopback. For an independent HTTPS deployment, supply an appropriately protected listener, Entra administration, a reviewed reverse proxy and private database connectivity.

### Allow only the intended browser origins

For a hosted installation, set `CORS_ORIGINS` on the API process to the **complete**, non-empty list of browser origins that need to call it. For example, a deployment with a single admin site can use the following environment setting.

```dotenv
CORS_ORIGINS=https://admin.example.org
```

Separate additional origins with commas. Use exact origins including scheme and any non-default port, without a path or trailing slash. Restart the API after changing the setting. Check an OPTIONS request from the intended site returns its origin in `Access-Control-Allow-Origin`. An origin outside the list should receive HTTP 403 without that header.

The non-empty list replaces `http.corsOrigins` from the configuration files. Setting only `BILLING_ADMIN_ORIGIN` replaces one entry in the supplied YAML and leaves the other loopback entries in place. A blank or comma-only `CORS_ORIGINS` falls back to the file settings. Configure operator authorization and allowed checkout return URLs separately.

## Upgrade without mixing migration formats

Knex records the full migration filename. A database created by TypeScript development tools has `.ts` entries. A compiled installation has `.js` entries. Check `SELECT name FROM knex_migrations ORDER BY id` on an existing installation before choosing a job. A missing catalog is expected only for a new database.

| Existing history | Explicit command at the root | Matching processes |
| --- | --- | --- |
| Compiled JavaScript | `node apps/api/dist/scripts/migrateDatabase.js` | `node apps/api/dist/index.js` and `node apps/api/dist/worker.js` |
| Container | `docker compose run --rm migrate` | The same runtime image for API and worker |
| TypeScript development only | `corepack yarn db:migrate` | `corepack yarn dev:api` and `corepack yarn worker:billing` |

If Knex reports missing files after switching tools, stop. Confirm the revision, migration filenames and selected database. Revert to the matching tooling or restore a known-good snapshot in isolation. Do not edit migration history, disable validation or run a down migration against user data.

1. Record the current revision, immutable image, database engine, catalog and queue state. Keep the earlier compatible image. Confirm the backup restores independently before scheduling the change. For Compose, keep the same project name, volume and protected settings. From the new checkout run `docker compose build migrate` before stopping the service. This updates the shared local image tag for all three processes. Stop the upgrade if the build fails.
2. Stop writes and incoming delivery. Record undelivered events for later reconciliation. Drain workers and stop schedulers before taking the final backup. For the bundled stack run `docker compose stop api worker` and verify both processes have exited. Drain incompatible BullMQ jobs before switching versions.
3. On compiled hosts set `BILLING_CONFIG` to `{"runtime":{"migrations":"explicit"}}` in a clean example, or merge that setting into the existing configuration. Apply the setting to the API and worker too. Compose already does this. Run one matching job and wait for exit 0. Keep the service offline after a failure and inspect the cause. Never automatically retry a partially applied change.
4. Confirm compatibility and the migration count. In a rehearsal run the same job a second time and check that schema and ledger values are unchanged. Start the API and worker. For Compose, only after checking that the database is healthy and the explicit job passed, run `docker compose up -d --wait --no-deps --force-recreate api worker`. This replaces both processes with the newly built image without starting a second migration job. Confirm readiness, denied anonymous access and one queue consumer for the intended workload.
5. Reopen traffic only after checking existing subscriptions, period-end cancellation, account scopes, credit balances and outstanding jobs. Reconcile delayed events once with provider-side identifiers.

## Back up and rehearse recovery

Keep backups encrypted and separate from the live host. Keep the matching protected settings and queue state recoverable. Disable real provider calls, webhooks, email and event delivery throughout a restore drill.

**SQLite.** After every writer stops, take a consistent SQLite backup using the SQLite backup command or an equivalent supported tool. If copying a closed database directly, ensure it is fully checkpointed and no pending journal or WAL state is omitted. Restore to a different filename. Run `PRAGMA integrity_check` and `PRAGMA foreign_key_check`. Expect `ok` and no rows. Point the earlier compatible application at the restored file. Compare the exact accounts, products, subscriptions, balances and queued jobs before reopening writes.

**PostgreSQL.** The following example is for the disposable Compose service only. Stop writers first. Use a new operator-only backup directory outside the checkout and a unique filename. The database container has the matching PostgreSQL tools. Transfer the dump to protected storage before removing the test container.

```sh
docker compose exec -T db pg_dump -U postgres -Fc -f /tmp/rehearsal.dump billing
docker compose cp db:/tmp/rehearsal.dump /protected/backups/rehearsal.dump
```

Use a separate Compose project with a fresh database volume for recovery. **Set a distinct `COMPOSE_PROJECT_NAME` first**, for example `billing-recovery-lab`, since the default name in `compose.yaml` is shared across directories. Run its setup helper once in a new working directory and start only `db`. The example restores into the empty database created by that project. Confirm the volume and project name before continuing.

```sh
docker compose up -d --wait db
docker compose cp /protected/backups/rehearsal.dump db:/tmp/rehearsal.dump
docker compose exec -T db pg_restore -U postgres -d billing --exit-on-error --no-owner --no-acl /tmp/rehearsal.dump
docker compose exec -T db psql -U postgres -d billing -c "SELECT count(*) FROM knex_migrations"
```

The example uses one local database role. Recreate independent operator roles, grants and ownership explicitly when restoring an installation with different permissions. Restore the application’s protected keys through its normal configuration mechanism. Verify the ledger and worker queue against the paused source before starting the matching API. Confirm the same records after restart.

**Rollback.** Both processes require a matching migration history. After a migration commits, a previous build missing that migration cannot restart against the upgraded database. Use a verified compatible build for [forward recovery](credit-activity.md#recover-after-the-migration) or restore a matched application and database together. Leave the failed installation untouched for diagnosis. Run the previous compatible application against the isolated restored snapshot and verify readiness, permissions, entitlements and jobs. If new writes or purchases were accepted after the backup, reconcile them before any switch. A database restore alone cannot recover those later changes. Keep provider delivery paused until only one verified installation owns the queue.
