# Verify grant activity and account history

A paid invoice, an allowance and a webhook delivery are separate events. For one eligible allowance expect one row in the credit ledger, one `credit_grant` activity and one account timeline entry in the `entitlement` category. Payment records still describe actual charges. A later refund, revocation or next period is a different event.

## How to display amounts

| Activity type | Example fields | Display |
| --- | --- | --- |
| `credit_grant` or `usage` | `amount=250`, `currency=render_units` | 250 render units |
| Monetary payment or refund | `amount=599`, `currency=usd` | USD 5.99 under the existing two-decimal convention |

Use the activity type to distinguish units, even if a meter resembles a currency. The field called `currency` carries the meter code on usage and grant events. Preserve raw unit quantities, including zero. A missing unit does not imply USD.

## Fresh installs and upgrades

Use the [database instructions](../README.md#postgresql-container-rehearsal) with a new disposable database. The PostgreSQL migration [billing_activity_meter_units](../apps/api/src/db/migrations/20261231000100_billing_activity_meter_units.ts) widens the nullable activity column from 12 to 120 characters, matching meter codes. SQLite already accepts the full text. No grants or payments are rewritten. Apply migrations before starting upgraded writers. Keep a verified backup and allow for the PostgreSQL table lock. The schema downgrade refuses to shorten existing long codes.

### Recover after the migration

Stop both API and worker writers before applying this migration. A lock timeout should leave the previous schema intact. Check the migration list, the migration lock and the column width before retrying. During maintenance leave writers stopped. A process that started before the upgrade can still answer probes even though the same binary fails a cold start.

Both the API and the worker check the **exact** set of recorded migrations. After widening, restarting either previous binary fails. Adding the migration to an older build can restore startup while bringing back duplicate account history on retries. Never remove migration records or truncate meter codes to get an old binary running.

Keep a backup from before the change. If recovery is needed after writes resume, preserve all subsequent writes and test a current backup on an isolated database. Compare subscription, purchase, ledger, activity and timeline records under a read-only identity. Verify the wider schema and migration list. Start a compatible, reviewed build on the copy first and confirm that retrying the same grant leaves one allowance, its remaining balance and its history intact. Resume writes only with the verified build. A pre-upgrade backup alone omits newer payments and grants.

### Rehearse on disposable PostgreSQL

The [upgrade exercise](../tests/postgres-activity-upgrade.mjs) covers the migration in the initial source release. It runs code from both paths supplied to it. Use trusted clean builds, a local Docker engine, Node 24 and no local settings or payment credentials. Select a local socket or Docker Desktop named pipe with the Docker context and leave `DOCKER_HOST` unset. The test looks for the CLI in standard Docker Desktop, Homebrew and system installation directories. From a full clone with tags, prepare two new worktrees using the last revision before the migration and the first tagged release containing it.

```sh
change=$(git log -1 --diff-filter=A --format=%H v0.1.0 -- apps/api/src/db/migrations/20261231000100_billing_activity_meter_units.ts)
test -n "$change" || exit 1
git worktree add --detach ../billing-before "$change^" || exit 1
git worktree add --detach ../billing-wider v0.1.0 || exit 1
for dir in ../billing-before ../billing-wider; do
  (cd "$dir" && corepack yarn install --immutable && corepack yarn build) || exit 1
done
docker pull postgres:18
node tests/postgres-activity-upgrade.mjs ../billing-before ../billing-wider
```

The test creates its own loopback PostgreSQL container and two databases, with simulated activity only. It reproduces a grant whose original activity insert failed, holds a reader open during migration, verifies a clean retry, and checks both previous processes refuse the new migration list. It then restores a dump into the second database, checks read-only access, restarts compatible processes and verifies the balance after duplicate delivery. The historical build is a test fixture only. Do not deploy it.

## Run the regression checks

After the [root build](../README.md#quick-start), run `corepack yarn test`. Set `INTEGRITY_DATABASE_URL` only for an isolated, disposable PostgreSQL database as described in [test settings](tooling.md). Run `node tests/disposable-integrity.mjs` separately for compiled processes, Redis and concurrent purchase tests. These checks use local fixtures.

1. [Grant history](../apps/api/test/integration/credit-grant-activity.test.ts) uses the real service container and persistence. Check simultaneous delivery, a second period, equal quantities in different accounts, custom meters, reversals, recovery after rollback and repeated backfill.
2. [Stripe lifecycle](../apps/api/test/integration/stripe-local-lifecycle.test.ts) delivers synthetic webhooks, restarts the service, repeats deliveries and checks subscription and pack history.
3. [Purchase fulfillment](../apps/api/test/unit/modules/purchases/infrastructure/persistence/PurchaseFulfillmentDao.test.ts) checks transactional rollback. One completed pack purchase yields one purchase event and one grant entry. A retry after spending cannot replenish the balance, reset the grant timestamp or overwrite the original activity snapshot.
4. On an isolated copy, compare the activity feed and ledger by product, billing account, grant ID and event kind. Check both the full list and the payment filter. Compare balances and the original occurrence time before and after repair.

## Existing activity

The list excludes a legacy payment mirror only when its original projection key, resource, account, provider, event and related grant activity agree. A real amount, conflicting identity or missing counterpart keeps it visible. No history is deleted. A direct table query can therefore return more rows than the feed.

Backfill reads the grant ledger for missing grant activities belonging to current accounts. It skips grant copies in the timeline and does not replay payment fulfillment. Existing canonical entries win if a live writer races the repair. Other activity sources have their own upsert behavior. Backfill is a write operation. An installation with complete grant history needs no repair. Never delete ledger rows or change credit balances to correct a display discrepancy.
