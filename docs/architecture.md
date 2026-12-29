# How Billing processes a payment

A product backend asks Billing for access using the account ID it has already authorized. Billing derives the product from the **service identity**. A customer, a service client, an administrator and a store notification each enter through a different verification path. No user-facing client needs Billing credentials.

```mermaid
flowchart LR
    Backend[Product backend] -->|Service token| HTTP[Billing API]
    Provider[Payment provider] -->|Verified event| HTTP
    HTTP --> Store[(Billing database)]
    HTTP --> Jobs[Job queue]
    Jobs --> Worker[Worker]
    Worker -->|Reconcile| Provider
    Worker --> Store
    Worker -->|Product event| Backend
    Backend -->|Read current access| HTTP
```

For example, when a customer cancels at period end, record the provider response and keep access for the remaining paid period. If the notification arrives twice, compare the persisted entitlement and credit grant for that period. A second event must never create a second allowance.

## Source map

| Workspace or path | Responsibility |
| --- | --- |
| [`@billing/api`](../apps/api/package.json) | Express HTTP application, background processing and one-shot commands |
| [`@billing/types`](../packages/types/src/index.ts) | Shared request, response and provider types |
| [`@billing/core`](../packages/core/src/index.ts) | Provider contracts and shared billing logic |
| [`@billing/client`](../packages/client/src/index.ts) | TypeScript client for product backends, with local credentials, Entra or managed identity |
| [`@billing/config`](../packages/config/src/index.ts) | Separate configuration library workspace. The running API imports `@gaia-framework/config` through [its own adapter](../apps/api/src/config.ts) |
| [`apps/api/src/di`](../apps/api/src/di) | Dependency registration for application services, provider adapters and repositories |
| [`apps/api/src/modules`](../apps/api/src/modules) | Business modules. Follow HTTP routers and controllers into application services, domain contracts and persistence adapters |
| [`apps/api/src/db/migrations`](../apps/api/src/db/migrations) | Ordered Knex schema history. Add a migration to change persisted data |
| [`community`](../community) | Docker build stages and local PostgreSQL setup |
| [`examples/notes`](../examples/notes) and [`examples/boards`](../examples/boards) | Executable disposable demo and independent paid catalog |
| [`apps/api/test`](../apps/api/test) and [`tests`](../tests) | API fixtures, integrations and root checks for compiled migrations, SDK token lifetimes and demo readiness |

## Follow a request

1. [Application setup](../apps/api/src/app.ts) installs request IDs, logging, CORS, drain handling and raw-body provider routes. Route prefixes come from [router.ts](../apps/api/src/router.ts). Preserve exact request bytes for webhook verification.
2. A product backend sends a service bearer token to `/internal`. [Service authentication](../apps/api/src/modules/service-auth/infrastructure/http/serviceAuthMiddleware.ts) verifies the caller, reloads its enabled product mapping and intersects token scopes with current scopes. Supply one `X-Billing-Expected-Product` header when the backend is pinned to a product. A mismatch returns 403.
3. [BillingApplicationService](../apps/api/src/modules/internal/application/BillingApplicationService.ts) resolves plans, status, entitlements and checkout using the mapped product. Use the same external account identifier when the user returns. The same identifier can exist independently in another product.
4. [Provider adapters](../apps/api/src/modules/providers/infrastructure) communicate with external services. Only offer checkout when the selected mapped plan is available. Reuse the operation’s idempotency key after an uncertain response. A successful browser redirect alone cannot grant access.
5. [Webhook processing](../apps/api/src/modules/webhooks) and the [worker](../apps/api/src/modules/jobs/application/BillingJobWorkerService.ts) apply provider evidence. Native paths use account-bound [Apple](../apps/api/src/modules/apple) and [Google Play](../apps/api/src/modules/google-play) verification. A canceled renewal can leave the current paid period intact. Read effective entitlements instead of deriving access from a status label.
6. [Usage](../apps/api/src/modules/usage) tracks allowances, top-ups and reservations. Quote before work, reserve with a stable idempotency key and commit the actual usage or release an unused reservation. Retry an uncertain operation with the original identifiers. A quote alone does not hold credits.
7. [Product events](../apps/api/src/modules/product-events) can notify a backend. Authenticate the message and deduplicate by event ID before updating local state. A retry may carry a fresh signature. Refresh current access after receiving an event.

## Select service scopes

Paths below are relative to `/internal`. Use the smallest set that matches the calling backend. For a working read-only client see the [catalog lab](catalog.md).

| Scope | Examples |
| --- | --- |
| `billing.plans.read` | `GET /plans` |
| `billing.status.read` | `GET /billing-status/{accountId}` |
| `billing.entitlements.read` | `GET /entitlements/{accountId}` |
| `billing.checkout.create` | `POST /checkout-session`, `POST /checkout-session/finalize`, `PATCH /accounts/{accountId}/contact` |
| `billing.checkout.create` | `POST /apple/purchase-context`, `POST /apple/transactions/verify`, `POST /apple/transactions/resolve` |
| `billing.checkout.create` | `GET /google-play/catalog`, `POST /google-play/purchase-context`, `POST /google-play/purchases/verify` |
| `billing.portal.create` | `POST /portal-session` |
| `billing.usage.read` | `POST /usage/quote` and `GET /usage/summary/{accountId}` |
| `billing.usage.write` | `POST /usage/reserve`, `POST /usage/commit` and `POST /usage/release` |
| `billing.accounts.delete` | Account deletion operations. Keep this scope off read-only and checkout clients |

See [checkout payloads](../apps/api/src/modules/internal/infrastructure/http/internal.schema.ts), [usage payloads](../apps/api/src/modules/usage/infrastructure/http/usage.schema.ts) and [admin role mapping](operations.md#configure-remote-administration). Product events use their own authentication. Keep all three credentials separate.

### TypeScript backend example

Use this from a workspace that depends on `@billing/client` and its matching `@billing/types`. The example expects an existing service client from the [catalog lab](catalog.md). Supply the returned secret through your backend’s private settings.

```ts
import { BillingClient } from '@billing/client'

export async function readPlans(baseUrl: string, clientSecret: string) {
  const client = new BillingClient({
    baseUrl,
    auth: {
      provider: 'local',
      tokenUrl: new URL('/oauth/token', baseUrl).href,
      clientId: 'boards_reader',
      clientSecret,
      scope: 'billing.plans.read',
    },
  })
  const catalog = await client.listPlans()
  if (catalog.productCode !== 'example_boards') throw new Error('Unexpected product')
  return catalog.plans
}
```

Use a trusted `baseUrl`. The example creates a client for one call. Reuse a client instance across requests with the same identity to benefit from token caching. The [client options](../packages/client/src/index.ts) accept these three `auth` forms.

| `auth.provider` | Fields |
| --- | --- |
| `local` | `tokenUrl`, `clientId`, `clientSecret`, `scope`. Use a space-delimited scope string. |
| `entra` | `tenantId`, `clientId`, `clientSecret`, `scope` for the Billing resource. |
| `managed_identity` | `scope` and optional `clientId` for a user-assigned identity. |

The SDK accepts a custom `fetchImpl` and does not add `X-Billing-Expected-Product` automatically. For write paths that need this assertion, add it to requests to the trusted Billing origin under `/internal/` only. Never forward service headers to token providers or redirect destinations. Redact response bodies before reporting client exceptions.

## Scheduling and delivery

The [active API](../apps/api/src/startApplication.ts) and [active worker](../apps/api/src/worker.ts) both poll durable schedules. The API consumes jobs only when enabled. With a standalone worker, start it against the same database and queue after a single explicit migration. Changes to persisted schedules require a [stopped maintenance step](tooling.md#maintenance-commands).

The [scheduler](../apps/api/src/modules/scheduler/infrastructure/persistence/ScheduleDao.ts) claims due work transactionally. An SQLite occurrence that loses a write race rechecks once in a fresh transaction after rollback. Persistent contention is reported. PostgreSQL uses row locking. Keep SQLite on one machine and use PostgreSQL for multiple instances.

SQL holds the authoritative job ID and ownership claim. [BullMQ](../apps/api/src/modules/jobs/infrastructure/BullMqJobQueue.ts) encodes numeric IDs, IDs containing colons and IDs starting with `encoded-` in Redis. Messages retain the original ID for database lookup. Drain existing queues before switching between releases that use different key formats. Queue storage and rate-limit storage are independent.

## Test a change

Start with the [developer commands](tooling.md). For catalog or billing changes, include two products with the same external account ID. Replay the same provider event, submit a delayed event, cancel at period end and exercise a worker restart. Compare entitlements, subscription periods, provider references and balances before and after. A successful HTTP response alone does not prove that fulfillment happened exactly once.
