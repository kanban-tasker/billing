# Billing API and worker compatibility

## Evaluation target

Use Node 24 and the pinned Yarn 4.12.0 through Corepack. The evaluation targets are SQLite for single-machine use and PostgreSQL 18 with the Linux container example. Use a dedicated disposable database for integration tests. The [operator guide](docs/operations.md) lists configuration, migration and recovery steps.

| Usage | Database | Startup |
| --- | --- | --- |
| Disposable example | In-memory SQLite | Two fictional products, temporary local clients |
| Local evaluation | Persistent SQLite or PostgreSQL | Single active migration owner, compiled or TypeScript history per database |
| Container example | PostgreSQL 18 | One explicit migration job, then API and worker |
| Multiple instances | PostgreSQL with shared Redis or PostgreSQL rate limits | Explicit migrations, shared worker configuration and cleanup for PostgreSQL limits. Configuration checks alone do not qualify scale-out |

Test against the API and client revisions selected for the same installation. Record the revision of each component and the migration state before an upgrade. Test new versions first with a disposable copy of the installation. This candidate has no long-term support schedule.

## Upgrade checks

Back up the database and record worker versions and queue settings before changing versions. Drain old workers before switching incompatible queue formats. Rehearse restoring subscriptions, balances and outstanding jobs with external delivery disabled.

Check a fictional entitlement on two products. Exercise a repeated delivery, late event, renewal, period-end cancellation and expiry. Confirm a worker restart finishes pending work once and a refund leaves the other product unchanged. Check queued jobs and credit balances before and after the test. Use generated test events. Keep real provider traffic disconnected.
