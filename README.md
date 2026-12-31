# Billing

Billing is a TypeScript service for product backends. It turns verified purchases into subscriptions, feature entitlements and credit balances. A worker processes provider events, checks renewals and retries deliveries. Products can share one installation while using separate catalogs and service clients.

[Quick start](#quick-start) · [Architecture](docs/architecture.md) · [Development settings](docs/workstation.md) · [Configuration reference](docs/configuration.md) · [Operations](docs/operations.md) · [Releases](docs/releases.md)

**Using a self-hosted app with Billing turned off?** You can skip this repository. If you enable Billing later, connect the product backend to this service and keep service credentials out of browser and native apps.

**Upgrading an existing installation?** Check the [service token allowlist](docs/configuration.md#authentication) and [metering settings](docs/configuration.md#usage-and-credits) first. Entra-only now rejects local tokens. Keep credit authority set to `internal` even when exporting to Metronome.

## Quick start

Try two fictional products with the same account ID. The demo uses in-memory SQLite and requires no Docker, cloud account, payment provider or browser. A persistent installation starts with an empty product catalog.

Use Node.js 24 with Corepack and the repository’s pinned Yarn 4.12.0. Run these commands from the repository root in a clean checkout without `.env` files, local YAML overrides or deployment variables. Installation may need a native toolchain for `better-sqlite3`.

```sh
corepack yarn install --immutable
corepack yarn build
corepack yarn demo
corepack yarn demo --apply
```

`corepack yarn demo` previews the catalog without opening a database. Expect two products, three plans and two local clients. Adding `--apply` verifies the fixture, starts a temporary API on loopback, migrates the in-memory database and uses the admin API to create products, plans and scoped clients. Look for this final line.

```text
PASS - two seeds, two isolated products, repeated simulation, usage, cancellation and expiry
```

[Example Notes](examples/notes/catalog.json) starts with two exports. A simulated subscription raises the limit to eleven. The allowance stays in effect after cancellation until the period ends, then returns to two. The same account ID in Example Boards keeps its three-workspace limit throughout. The [demo runner](examples/notes/seed.mts) checks for catalog drift, repeats the seed check and inserts the same simulated subscription twice to verify uniqueness. All data disappears when it exits.

The demo exits when the checks finish. No API remains running and the in-memory data disappears. Choose one of these paths for a longer session.

| Goal | Start here | How to verify |
| --- | --- | --- |
| Develop the API with live reload | [Set up a local API](docs/workstation.md#set-up-a-local-api-once), then run `corepack yarn dev:api` | In that example, `http://127.0.0.1:4103/ready` returns 200. Data lives for one process. |
| Keep a catalog between runs | [Create a product and service client](docs/catalog.md) with the compiled API and a fresh SQLite file | A scoped request to `/internal/plans` returns three plans. The account API rejects that limited scope. |
| Attach an example product | [Connect the boards example](#connect-the-boards-example) in a separate shell | The client sees the example plan. Closing the demo discards its test catalog. |

Each example uses its own settings. Use a fresh database when switching between TypeScript and compiled migration files. [Check migration compatibility](docs/operations.md#upgrade-without-mixing-migration-formats) before changing an existing installation.

## Deploy, troubleshoot or contribute

| I want to… | Start here |
| --- | --- |
| Run a persistent API | [SQLite and PostgreSQL deployment options](docs/operations.md) |
| Start a local database, API and worker together | [PostgreSQL container rehearsal](#postgresql-container-rehearsal) |
| Try a paid catalog without charging a card | [Example Boards checkout and credits](examples/boards/README.md) |
| Configure a payment provider or signed event subscriber | [Provider guide](docs/providers.md) · [Configuration reference](docs/configuration.md) |
| Work on the implementation | [Architecture and source map](docs/architecture.md) · [Commands and test settings](docs/tooling.md) · [Contributing](CONTRIBUTING.md) |
| Upgrade or recover an installation | [Compatibility](COMPATIBILITY.md) · [Migration and recovery](docs/operations.md#upgrade-without-mixing-migration-formats) · [Troubleshooting](docs/troubleshooting.md) |

## How it fits together

```mermaid
flowchart LR
    App[Product backend] -->|Scoped requests| API[Billing API]
    Operator[Operator] -->|Admin API| API
    Providers[Payment providers] -->|Notifications| API
    API --> DB[(SQL database)]
    Worker[Billing worker] <--> DB
    Worker -->|Reconciliation| Providers
    Worker -->|Optional signed events| App
```

Keep service credentials on your backend. Your application authenticates the user, selects the account and enforces entitlements. Billing authenticates the calling service and resolves its product. Provide your own catalog, identity configuration and provider registrations. Administration uses HTTP endpoints. This repository includes no hosted operator website or commercial price mappings.

## Verify your changes

After the [quick start](#quick-start), run the local checks from the repository root.

```sh
node --test tests/*.test.mjs
corepack yarn test
corepack yarn typecheck
corepack yarn lint
```

The first command uses the compiled workspaces. The second runs the API suite. To include the PostgreSQL suite, point `INTEGRITY_DATABASE_URL` at a fresh disposable local PostgreSQL database whose name begins with `billing_integrity`. The tests create and remove private schemas. Never supply a shared or live database. The [tooling guide](docs/tooling.md) lists opt-in suites and required services.

### Local integration checks

With Docker running, you can exercise PostgreSQL and Redis without supplying a connection string. The test runner creates its own loopback databases, runs API tests against them and stops its containers on exit. No provider credentials are used.

~~~sh
docker pull postgres:18
docker pull redis:7.4-alpine
node tests/disposable-integrity.mjs
~~~

The runner looks for Docker in standard installation directories. For a custom installation, pass its trusted absolute executable path as the only argument, for example `node tests/disposable-integrity.mjs /opt/docker/bin/docker`. For the separate PostgreSQL restart test, set [`BILLING_TEST_DOCKER_CLI`](docs/tooling.md) in your test shell.

The purchase suite uses a disposable database with its own migration history. It races refunds against checkout completion and repeats fulfillment for the same purchase. The other checks cover Redis expiry and retries, two compiled APIs sharing a PostgreSQL rate limit and reservation balances across processes. The first rate-limit check takes at least a minute while the database initializes. Windows skips graceful POSIX termination. Real card and store acceptance remain separate.

For changes to checkout, credit grants, account history or backfill, follow the [activity verification guide](docs/credit-activity.md).

## Offline payment acceptance

The [Example Boards catalog](examples/boards/README.md) walks through a separate paid plan, currency and provider mappings, credit limits, signed callbacks and recovery checks.

The test suite includes an isolated Stripe webhook exercise on SQLite and, when configured, disposable PostgreSQL. The Stripe SDK generates local signatures with a per-run fixture secret. The HTTP handler, provider event processor, checkout finalizer, credit ledger and subscription transitions are real. Only the checkout capture response and plan features are fixtures. No Stripe account, provider credentials or external payment is needed. The local test does not exercise Stripe-hosted pages or external webhook delivery.

The test covers renewal, pending cancellation and resumption, terminal cancellation, delayed deliveries, a new purchase and full refunds. A canceled Stripe subscription stays canceled even if an older update arrives with a later billing date. A scheduled cancellation can still be reversed while the subscription remains active. See [Stripe's cancellation guide](https://docs.stripe.com/billing/subscriptions/cancel).

For Stripe one-time payments, a plan with `revoke_on_full_refund` revokes the matching unspent top-up when the recorded refund first reaches the purchase amount. The credit must match the product, account, provider reference and purchase ID. The transaction preserves recorded usage. A pending reservation must still have sufficient funds when committed. Partial refunds and the default `manual_review` policy do not automatically revoke credits. Existing refunds are not swept for credits on upgrade or replay. Review historical purchases and grants with incomplete attribution separately.

## Connect the boards example

Run `corepack yarn demo --apply --boards` in its own terminal. The loopback listener on port 51477 starts before the checks finish. Wait for “Local example ready” and a newly created `.local/boards.json` before connecting the API. This ignored file contains credentials for this process only. It appears atomically after the checks pass, on a filesystem that supports hard links. An existing file blocks publication. Retire the file only after the previous demo stops. Recreate a stopped demo container and reconnect the API with the new client.

In your **Kanban Tasker API** checkout use a dedicated local database and its Development profile. Configure only server-side overrides. Map the generated `clientId`, `secret` and `scope` fields to `Billing__ClientId`, `Billing__ClientSecret` and `Billing__Scope`. Keep the returned secret out of terminal logs and browser settings.

```dotenv
Installation__Profile=SelfHostedWithBilling
Billing__Enabled=true
Billing__ProductCode=example_boards
Billing__BaseUrl=http://127.0.0.1:51477
Billing__ReturnEnvironment=Development
Billing__ReturnDestinations__Development__0=http://127.0.0.1:51470/billing/checkout/return
Billing__ReturnDestinations__Development__1=http://127.0.0.1:51472/account
```

These example ports match the independent Kanban Compose setup. Use the actual local origins for your installation. This demo issues read-only credentials and provides no hosted checkout. The boards client should see a three-workspace limit. The notes plan grants no board rights. A Billing outage must never select the disconnected SelfHosted gateway. A previously confirmed entitlement can remain cached for a minute. Test cold requests separately. Keep ordinary SelfHosted installs independent of this example.

## PostgreSQL container rehearsal

Use PowerShell 7 and Docker Compose v2 in a fresh private checkout. The setup helper creates credentials once. Choose a distinct Compose project name if you have other installations.

```powershell
$env:COMPOSE_PROJECT_NAME = 'billing-local-demo'
./community/New-Sandbox.ps1
docker compose up --build -d --wait
docker compose ps -a
docker compose exec -T api node -e "fetch('http://127.0.0.1:4001/ready').then(r=>process.exit(r.ok?0:1))"
```

Look for a successful migration exit, healthy API and running worker. Compose builds one project-local image through the migrate service. The API and worker reuse it. The build and the PostgreSQL service need their upstream base images. Explicit Knex migrations complete before either long-running process starts. Local admin and API bind only inside the API container on loopback. Run diagnostics with compose exec. Remote administration requires [Microsoft Entra setup](docs/operations.md#configure-remote-administration), a private network and HTTPS. Never expose development admin authentication.

Stop with `docker compose down` to retain data. Preserve the PostgreSQL volume and ignored .local/compose credentials together. Resume with the same up command. Do not regenerate credentials over existing data. For a maintenance rehearsal stop API and worker before running `docker compose run --rm migrate`. Take a backup first. Check schema compatibility before restarting. Repeated migration runs should leave the schema unchanged.

The optional linked demo uses the separate demo build stage and an in-memory SQLite catalog. It cannot target this database. The runtime stage excludes the example seeds. CI uses disposable PostgreSQL and SQLite for integration tests.

## Forks and branding

You can fork the repository, build locally and contribute without renaming anything. If you offer a separate billing service, please use your own name and logo. You can credit this project as the source without implying an official partnership.

Use your own merchant details, domains, support contact and payment provider accounts. Make it clear to customers who bills them and handles refunds.

Keep the copyright and license notices. This guidance does not add conditions to the [MIT license](LICENSE.txt).

## Project guides

[Compatibility and upgrades](COMPATIBILITY.md) · [Contributing](CONTRIBUTING.md) · [Getting help](SUPPORT.md) · [Private reporting](SECURITY.md) · [Changes](CHANGELOG.md)

[License](LICENSE.txt) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Third-party licenses](THIRD_PARTY_LICENSES.txt)
