# Contributing to Billing API and worker

Start with the [local setup](README.md). Work from the current development revision and keep the change focused. For a fix, include a regression test that fails on the previous behavior. For a UI change, include a fictional example and check keyboard access and text scaling.

## Local checks

Use Node 24 and Corepack with the pinned Yarn version. The demo uses local SQLite and fictional products. Use a dedicated disposable database for PostgreSQL integration tests.

```sh
corepack yarn install --immutable
corepack yarn lint
corepack yarn typecheck
corepack yarn build
corepack yarn demo
corepack yarn demo --apply
node --test tests/*.test.mjs
corepack yarn test
```

Check a fictional entitlement on two products. Exercise a repeated delivery, late event, renewal, period-end cancellation and expiry. Confirm a worker restart finishes pending work once and a refund leaves the other product unchanged. Check queued jobs and credit balances before and after the test. Use generated test events. Keep real provider traffic disconnected.

## Sending a change

Explain the behavior before and after the change and list which checks ran. Call out any required configuration, migration or rollback steps. Keep local settings, provider registrations, store files and real user data out of the diff. List the source and redistribution terms of new dependencies and assets. Use the [private process](SECURITY.md) for sensitive reports.
