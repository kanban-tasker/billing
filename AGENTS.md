# Working on Billing

Read [the architecture guide](docs/architecture.md) first. Follow its module boundaries and the existing practices in adjacent code and tests. Check [CONTRIBUTING.md](CONTRIBUTING.md) for the local workflow.

## Protect account and payment state

- Trace each change from the HTTP adapter or worker through application services to persistence. Derive product scope from the authenticated service identity. Keep administrator permissions and provider proof verification separate.
- Keep product IDs, plan names, limits and provider mappings in the [catalog](docs/catalog.md). Use fictional products in tests. Check that a change for one product leaves the other untouched.
- For event or worker fixes, replay duplicate and late events and restart pending work. Assert paid-through access, queued jobs and credit ledger entries. A retry must never grant a second allowance for the same period.
- Add new Knex migrations for schema changes. Keep compiled and TypeScript migration histories separate. Update the [configuration reference](docs/configuration.md) when settings change.

## Verify locally

Use [Billing integrity testing](.agents/skills/billing-integrity-testing/SKILL.md) for subscription, credit, product isolation, migration and worker recovery changes.

Use Node 24 and the pinned Yarn version. From the root, run `corepack yarn install --immutable`, then `corepack yarn build`. Run both `node --test tests/*.test.mjs` for root checks and `corepack yarn test` for API tests. Run `corepack yarn typecheck` and `corepack yarn lint` before handoff.

Start with a clean shell and the in-memory SQLite tests. Leave provider credentials and optional integrations unset. Read [test settings](docs/tooling.md) before opting into PostgreSQL. The suite creates and drops schemas, so point `INTEGRITY_DATABASE_URL` only at a disposable local database whose name starts with `billing_integrity`. Stop only fixtures you started. Report any pending suites and the dependencies they require.
