# Troubleshooting Billing

Start with the failing operation, timestamp with time zone, HTTP method, route template, response code, release revision and redacted error code. Omit account data, transaction IDs, receipts, authentication headers, connection strings and request bodies. Never post `.env`, `.local` or the output of an unredacted configuration dump.

## Determine what is healthy

| Check | Expected result | What it tells you |
| --- | --- | --- |
| `GET /live` | 200 | The HTTP process is responding. |
| `GET /health` | 200, or 503 if degraded | Provider configuration and authority health. This does not validate every provider or the database. |
| `GET /ready` | 200, or 503 while unavailable | Provider status, database and limiter probe. An API already draining rejects ordinary requests. |
| `GET /admin/runtime` | 200 for `Billing.Admin` | Runtime role, topology and recent dependency state. A local source run can have no release ID. |
| `GET /internal/plans` without a token | 401 | The service boundary requires authentication. |
| `GET /internal/plans` with a scoped service token | 200, expected product | Authentication, service mapping and catalog read. An empty new catalog is normal. |

The API can pass readiness while a separate worker is stopped. Check the worker’s start message, queue, oldest due job, retry count and progress across two observations. For the bundled Compose setup use `docker compose ps -a` and the [in-container probe](../README.md#postgresql-container-rehearsal). The host cannot reach the container’s loopback listener.

## Startup and migration failures

| Symptom | Check first |
| --- | --- |
| Yarn reports missing patch or immutable lockfile differences | Use Node 24 and Corepack with the pinned Yarn version. Check the tracked patch and lockfile from the same revision. |
| Native SQLite binding fails to load | Reinstall on the target OS and Node version. Do not copy `node_modules` between hosts. Check native compiler prerequisites and the build allowance for `better-sqlite3`. |
| Demo rejects the catalog or finds environment files | Use a separate clean checkout with the unchanged [fixture](../examples/notes/catalog.json). Never bypass the digest guard. |
| Local demo client file already exists | Confirm the previous demo is stopped. Retire its generated credential file privately, then recreate the demo. Hard links must work in `.local`. |
| Local admin startup is refused | Confirm `BILLING_CONFIG_DIR`, `127.0.0.1`, non-production mode and two different random secrets. Use [Entra administration](operations.md#configure-remote-administration) for remote access. |
| Unexpected settings or empty data | Check the working directory, absolute database path and [override order](configuration.md#loading-order). Verify protection and persistence of configuration and volumes. |
| Migration file missing or schema incompatible | Match the compiled or source extension recorded in `knex_migrations`. Stop activation and follow the [migration guide](operations.md#upgrade-without-mixing-migration-formats). |
| Schedule configuration differs | Compare flags and intervals across processors. Stop all affected processes before using the [maintenance command](tooling.md#maintenance-commands). |
| Repeated SQLite write contention | Confirm one migration owner and a single local database. Let transactions finish. For concurrent deployments consider PostgreSQL with shared limits. |

## Access and payment issues

- **401 or 403.** Distinguish the admin role from the service scope. Verify issuer, audience, expiry, enabled identity and product. For `billing_service_product_mismatch` inspect the product binding on both sides and preserve the expected-product header. For `cors_origin_denied` compare the exact browser origin with `CORS_ORIGINS`.
- **429 or 503.** Honor `Retry-After`. Check queue backlog and dependency health. A usage summary can temporarily return `usage_summary_transition` during subscription changes. Retry the read. For a timed-out purchase, resolve the existing operation before submitting another.
- **Checkout unavailable.** Check the enabled product, public plan, billing interval, entitlements, default provider, active USD mapping, price variant, amount and return URL rules. The offline example deliberately has no purchasable mapping.
- **Renewal canceled, access still present.** Compare the verified period end and other active access sources. Disabling automatic renewal generally preserves the paid period. Check effective entitlements separately from the last provider status.
- **Sandbox tester has no access.** Compare application identity, store environment, account, SKU, test approval validity and distinct transaction count. Check the signed period and any earlier delivery before retrying. Preserve test history. See [store approval](providers.md#isolated-store-purchase-approval) and [missed Apple periods](providers.md#resolving-an-expired-apple-renewal).
- **Provider accepted a payment but the application has not updated.** Inspect signed notification handling, job state, stored delivery, subscription period and outbound subscriber attempts. Compare the backend's current entitlement read with the client cache. Do not grant replacement credits based only on a timeout.
- **Subscriber sees repeated messages.** Confirm the event ID was recorded atomically with the effect. The same event can arrive with a new signature and timestamp. Verify [callback configuration](providers.md#receive-product-events) before replay.
- **Credit balance differs after a refund.** Compare the plan policy with the original purchase, matching grants, consumed amounts and pending reservations. Partial refunds and manually reviewed plans require an operator decision. Avoid editing ledger rows directly.

If a restore is necessary, [rehearse on an isolated database](operations.md#back-up-and-rehearse-recovery) with external delivery disabled. Follow [support guidance](../SUPPORT.md) for a minimal, sanitized report.
