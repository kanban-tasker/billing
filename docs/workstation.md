# Choose a Billing configuration

| Use case | What to run | What to keep private |
| --- | --- | --- |
| Use a client with billing disabled | No Billing service, database, catalog or payment integration | Only the host application's settings |
| Develop Billing in isolation | Use the example catalog and a new disposable database following the [setup guide](../README.md) | Local environment files and any credentials |
| Connect an independent product | Run Billing separately. Register the product, service client, trusted event receiver and return destinations, then test the entire subscription lifecycle | Operator-owned configuration, catalog, provider mappings and service secrets |
| Operate a hosted installation | Build from a reviewed revision, run migrations, then configure the service on the host | The same operator settings plus signing and deployment authority |

## Choose the right credentials

| Connection | Supported options |
| --- | --- |
| End user to a product | The product owns user sign-in. A self-hosted product can keep its existing OIDC or direct sign-in when enabling Billing. A user's sign-in token is never a Billing service credential. |
| Product backend to Billing | Register a scoped service client for local issuance, a mapped Microsoft Entra service identity or both. Match the [service token allowlist](configuration.md#authentication) on the API. An Entra-only installation rejects local `/oauth/token` requests. |
| Operator to Billing | A disposable local admin token works only in development on IPv4 loopback. For remote access, configure [Microsoft Entra and Billing roles](operations.md#configure-remote-administration). Product administrator permissions are separate. |
| Payment or store integration | Configure [Stripe, PayPal, App Store or Google Play](providers.md) for the product and channel you support. Each needs matching provider settings and catalog mappings. Metronome is an optional usage integration. None of these replaces administrator or service authentication. |

## Set up a local API once

If you only need the [in-memory demo](../README.md#quick-start), its fictional catalog needs no separate settings directory. For your own installation, keep nonsecret policy in a private directory outside this checkout and the container build context. Use a secret store for credentials.

1. Install Node 24 and Corepack. In this repository run `corepack yarn install --immutable` and `corepack yarn build`.
2. Create a separate private settings repository beside this checkout, or clone a reviewed revision from your operator. A local directory also works. For a new repository, start a `billing-settings/` directory with a copy of [config.yaml](../config.yaml). Review its defaults, leave external integrations disabled and add a `config.development.yaml` beside it for local differences. Keep credentials out of that repository too. The example below keeps the API on loopback and selects local service authentication.

   ```yaml
   http:
     host: 127.0.0.1
     port: 4103
     publicUrl: http://127.0.0.1:4103
   auth:
     providers: [local]
   ```

3. In the IDE run configuration or the ignored `apps/api/.env`, set the following values. Substitute the absolute path to your own directory. Run `git check-ignore apps/api/.env` before saving a local file.

   ```dotenv
   BILLING_CONFIG_DIR=/opt/example/billing-settings
   BILLING_ENV=development
   NODE_ENV=development
   DATABASE_CLIENT=sqlite
   SQLITE_FILENAME=:memory:
   ADMIN_AUTH_MODE=local-dev
   BILLING_JOB_WORKER_ENABLED=true
   ```

4. Supply independent random values for `ADMIN_DEV_TOKEN` and `BILLING_LOCAL_TOKEN_SECRET` through the API process environment. See [the PowerShell example](operations.md#start-a-persistent-local-api) for generating them. Its other settings use a different port and directory. Keep the local example above in a single process. The in-memory database disappears when it stops.
5. Run `corepack yarn dev:api` or start the IDE's `dev:api` script. Check `http://127.0.0.1:4103/health` and `/ready` for HTTP 200. An unauthenticated request to `/internal/plans` should return 401. A new installation has no products until you configure a [catalog](catalog.md). Restart after changing settings.

The API reads this directory directly at startup. After checking out another settings revision, restart the process. On another machine, recreate the pointer using the new absolute path. Keep each installation's settings in its own directory so local overrides cannot cross environments.

For a persistent installation, choose an isolated database and follow the [operating guide](operations.md). Give migration jobs and separate workers the same settings directory, environment and database. Only start workers for the installation you intend them to process.

## Choose an environment

A single development installation needs only the development settings. The Staging row is an example for operators who maintain a separate pre-release service. You can choose a different suffix for that installation. Keep each service’s database, credentials, allowed origins and payment test accounts separate. Never point a fork at someone else's hosted system.

For example, `BILLING_ENV=qa` reads `config.qa.yaml` when it exists. Use `NODE_ENV=production` for a deployed QA service so runtime safeguards still apply. See [the environment loading order](configuration.md#loading-order) and [deployment requirements](operations.md#choose-an-installation).

| Intended use | `BILLING_ENV` | `NODE_ENV` | What to verify |
| --- | --- | --- | --- |
| Local development | `development` | `development` | A loopback API and isolated data |
| Hosted staging | `staging` | `production` | Separate registrations, database, test providers and return destinations |
| Hosted release | `production` | `production` | Approved product policy, production identity and [remote administrator authentication](operations.md#configure-remote-administration) |

`BILLING_ENV` selects a file suffix. `NODE_ENV` selects runtime checks. A hosted process requires an explicit `HOSTING_MODE` of `active` or `passive` in production mode. Keep local administrator authentication and developer tokens out of hosted environments. A build alone does not select a deployment.

The external directory **replaces** the configuration root. The loader reads `config.yaml`, the selected environment file, `config.local.yaml` and the environment-specific local file in that order. Later values win. Named `--config` files replace this search. Missing files can be skipped, so verify the actual origin. JSON overrides, individual path overrides and direct names such as `PORT` then apply in [documented order](configuration.md#loading-order). For the same variable, the inherited process environment wins over `apps/api/.env`, which wins over the root `.env`.

## Connect a product or an operator site

For a self-hosted product with Billing disabled, leave this service out. To enable Billing, connect the product **backend** with a scoped service client and the correct product code. Keep service credentials, provider keys and administrator tokens out of end-user apps.

This checkout exposes administrator HTTP endpoints. If a managed distribution supplies a separate operator site with a `BILLING_ADMIN_SETTINGS_FILE` option, set that pointer once in the site's ignored development settings using the absolute path to its external public JSON. Follow the site's own registration and launch instructions. The API reads `BILLING_CONFIG_DIR` independently. A browser profile cannot configure products, grant operator access or enable providers.

**Before contributing, including from a fork**, check `git status --short` and `git diff --cached`. Never submit local settings, personal paths, private catalogs, operator packages, registrations, databases, credentials, receipts or request traces. Use fictional examples in issues and pull requests. Keep the tracked `config.yaml` suitable for a clean installation. Use a separate checkout without protected inputs when testing unreviewed code.

## Verify a restored machine

1. Recover the reviewed application and the matching private configuration revision. Confirm the expected YAML files exist and remove stale overrides from the development shell.
2. Use a disposable database and disabled payment integrations first. Set new development secrets through the service environment. Run the [configuration tests](tooling.md) before restoring any real integrations.
3. Check the effective origin, database selection and service authentication before starting workers. Never print the full resolved configuration. Check that administrative access is denied to regular accounts.
4. Restore the catalog and the database from the same recovery point. Never initialize a populated catalog. Check subscription periods, duplicate events and the credit ledger before switching traffic.

The [configuration reference](configuration.md) documents field names and precedence. The [catalog guide](catalog.md) describes product setup.
