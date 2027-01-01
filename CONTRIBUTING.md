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
python3 -I -B -m unittest discover -s tests -p 'test_*.py'
corepack yarn test
```

The Python 3 tests use only the standard library. They check how the release inventory reads package versions and patches from the Yarn lockfile. On Windows you can use `py -3` in place of `python3`.

Check a fictional entitlement on two products. Exercise a repeated delivery, late event, renewal, period-end cancellation and expiry. Confirm a worker restart finishes pending work once and a refund leaves the other product unchanged. Check queued jobs and credit balances before and after the test. Use generated test events. Keep real provider traffic disconnected.

## Rights and attribution

Submit original work you have permission to contribute under the [MIT license](LICENSE.txt). For third-party code or artwork, identify the source, version, license and any modifications in your pull request. Preserve required notices and update [third-party notices](THIRD_PARTY_NOTICES.md) and [license texts](THIRD_PARTY_LICENSES.txt) as needed. Keep official hosted assets and private configuration out of contributions.

## Sending a change

Explain the behavior before and after the change and list which checks ran. Call out any required configuration, migration or rollback steps. Keep local settings, provider registrations, store files and real user data out of the diff. List the source and redistribution terms of new dependencies and assets. Use the [private process](SECURITY.md) for sensitive reports.
