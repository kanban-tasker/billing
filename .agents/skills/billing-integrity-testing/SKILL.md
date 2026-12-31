---
name: billing-integrity-testing
description: Test subscription and credit correctness, product isolation, migrations and interrupted worker recovery in a disposable Billing installation.
---

# Verify Billing integrity

Trace the change from the HTTP adapter or job into the application service and storage using the [architecture guide](../../../docs/architecture.md). Pick a regression case that fails on the prior behavior. Use a fictional [catalog](../../../docs/catalog.md) with two products and independent service identities.

## Start offline

Use Node 24 and the pinned Yarn release from the repository root. Use a clean shell with deployment credentials, provider integrations, key files and [optional test settings](../../../docs/tooling.md#optional-test-environments) unset. Some fixtures read files at collection time.

~~~sh
corepack yarn install --immutable
corepack yarn build
node --test tests/*.test.mjs
corepack yarn test
corepack yarn typecheck
corepack yarn lint
~~~

The default API suite uses in-memory SQLite. Inspect the [integration fixtures](../../../apps/api/test/integration) for skips before claiming persistence, concurrency or provider coverage.

## Choose the failure boundary

| Change | Exercise | Evidence |
| --- | --- | --- |
| Provider events | Replay one verified event, then deliver a previous period after a newer renewal. | One grant per eligible period, no regression in access or duplicate queued work. |
| Authorization | Use the wrong product identity, then retry a valid request during a provider outage. | No cross-product reads or grants. Unavailability cannot create access or erase already valid paid time. |
| Subscription lifecycle | Cancel future renewal, cross the paid-through boundary, then exercise the applicable refund policy. | Compare effective access with recorded provider status. Preserve unrelated active subscriptions. |
| Credits | Reserve, settle or release, then retry the same operation and any reversal. | Compare balances, reservations and immutable ledger entries before and after. Expect one financial effect per operation. |
| Worker recovery | Interrupt processing around persistence, restart the isolated worker and replay the same input. | Check retry ownership, final history, pending jobs and ledger together. Use [reconciliation ownership](../../../apps/api/test/integration/reconciliation-ownership.test.ts) as a starting point. |

## Check persistence when affected

Use a dedicated loopback PostgreSQL database with a name beginning with `billing_integrity` for `INTEGRITY_DATABASE_URL`. The test suite can create and drop schemas. Verify the target without printing credentials. The separate `TEST_POSTGRES_URL` fixtures use `billing_security`. Set only the input required by the selected test and repeat `corepack yarn test`. Check that the expected cases ran.

For migration changes, run the [container example](../../../README.md) against a fresh disposable database. Also exercise an upgrade from the previous schema with test rows. Stop the example API and worker before repeating `docker compose run --rm migrate` in that project. Verify the second run preserves rows and schema state. Keep TypeScript and compiled migration histories separate.

Report commands, revision, database, simulated events, assertion results and skipped checks. Keep provider sandbox calls and destructive restart exercises separate from ordinary local tests. Never include credentials, receipts or customer identifiers in a test report.
