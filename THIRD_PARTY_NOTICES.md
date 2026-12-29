# Third-party notices

The [MIT license](LICENSE.txt) covers original project code. Third-party software, fonts, icons and brands retain their respective terms. Use distinct branding for independent releases.

The [Google auth patch](.yarn/patches/google-auth-library-npm-11.0.0-9b8f9cf5be.patch) modifies `build/src/auth/baseexternalclient.js` in `google-auth-library` 11.0.0 to forward the configured HTTP transport to the STS client. The patch includes a modification notice in the changed file. Preserve that notice, Google's copyright and the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) text with distributions. Recheck the patch and the resulting file whenever the dependency changes.

The example catalog uses fictional products. Use your own product identities and provider credentials. The project license grants no rights to hosted branding, payment provider marks, agreements or certificates.

## Dependency references

This table covers direct declarations, tests and build inputs. The [license and notice texts](THIRD_PARTY_LICENSES.txt) include additional locked packages where available. Before distributing a binary, site or image, reconcile its exact contents with the resolved dependency graph and include all applicable terms.

| Dependency | Version or revision | Scope | Terms or source |
|---|---|---|---|
| `actions/checkout` | de0fac2e4500dabe0009e67214ff5f5447ce83dd | Verification | [Upstream license](https://raw.githubusercontent.com/actions/checkout/de0fac2e4500dabe0009e67214ff5f5447ce83dd/LICENSE) |
| `actions/setup-node` | 249970729cb0ef3589644e2896645e5dc5ba9c38 | Verification | [Upstream license](https://raw.githubusercontent.com/actions/setup-node/249970729cb0ef3589644e2896645e5dc5ba9c38/LICENSE) |
| `Yarn` | 4.12.0 | Build | See upstream distribution |
| `node` | 24-trixie | Container | See upstream distribution |
| `node` | 24-trixie-slim | Container | See upstream distribution |
| `postgres` | 18 | Container | See upstream distribution |
| `@apple/app-store-server-library` | 3.1.0 | Application | MIT |
| `@azure/identity` | 4.13.1 | Application | MIT |
| `@azure/monitor-opentelemetry` | 1.21.0 | Application | MIT |
| `@eslint/js` | 9.39.4 | Build and test | MIT |
| `@gaia-framework/config` | 0.3.1 | Application | MIT |
| `@metronome/sdk` | 3.5.0 | Application | Apache-2.0 |
| `@opentelemetry/api` | 1.9.1 | Application | Apache-2.0 |
| `@opentelemetry/auto-instrumentations-node` | 0.79.0 | Application | Apache-2.0 |
| `@opentelemetry/core` | 2.11.0 | Application | Apache-2.0 |
| `@opentelemetry/exporter-logs-otlp-http` | 0.221.0 | Application | Apache-2.0 |
| `@opentelemetry/exporter-metrics-otlp-http` | 0.221.0 | Application | Apache-2.0 |
| `@opentelemetry/exporter-trace-otlp-http` | 0.221.0 | Application | Apache-2.0 |
| `@opentelemetry/resources` | 2.11.0 | Application | Apache-2.0 |
| `@opentelemetry/sdk-logs` | 0.221.0 | Application | Apache-2.0 |
| `@opentelemetry/sdk-metrics` | 2.10.0 | Application | Apache-2.0 |
| `@opentelemetry/sdk-node` | 0.221.0 | Application | Apache-2.0 |
| `@opentelemetry/sdk-trace-base` | 2.10.0 | Application | Apache-2.0 |
| `@opentelemetry/semantic-conventions` | 1.43.0 | Application | Apache-2.0 |
| `@opentelemetry/winston-transport` | 0.31.0 | Application | Apache-2.0 |
| `@redis/client` | 6.2.1 | Application | MIT |
| `@redis/entraid` | 6.2.1 | Application | MIT |
| `@types/chai` | 5.2.3 | Build and test | MIT |
| `@types/compression` | 1.8.1 | Build and test | MIT |
| `@types/cors` | 2.8.19 | Build and test | MIT |
| `@types/express` | 5.0.6 | Build and test | MIT |
| `@types/mocha` | 10.0.10 | Build and test | MIT |
| `@types/node` | 24.12.3 | Build and test | MIT |
| `@types/proxy-addr` | 2.0.3 | Build and test | MIT |
| `@types/sinon` | 17.0.4 | Build and test | MIT |
| `@types/supertest` | 6.0.3 | Build and test | MIT |
| `@typescript-eslint/eslint-plugin` | 8.59.2 | Build and test | MIT |
| `@typescript-eslint/parser` | 8.59.2 | Build and test | MIT |
| `bcryptjs` | 3.0.3 | Application | BSD-3-Clause |
| `better-sqlite3` | 13.0.1 | Application | MIT |
| `bullmq` | 6.9.1 | Application | MIT |
| `chai` | 6.2.2 | Build and test | MIT |
| `compression` | 1.8.2 | Application | MIT |
| `cors` | 2.8.6 | Application | MIT |
| `cross-env` | 10.1.0 | Build and test | MIT |
| `dotenv` | 17.4.2 | Application | BSD-2-Clause |
| `eslint` | 9.39.4 | Build and test | MIT |
| `express` | 5.2.1 | Application | MIT |
| `express-rate-limit` | 8.6.2 | Application | MIT |
| `globals` | 17.6.0 | Build and test | MIT |
| `google-auth-library` | 11.0.0 | Application / Other locked | Apache-2.0 |
| `helmet` | 8.1.0 | Application | MIT |
| `inversify` | 7.11.0 | Application | MIT |
| `inversify` | 8.1.0 | Application | MIT |
| `ioredis` | 5.10.1 | Application | MIT |
| `jose` | 6.2.3 | Application | MIT |
| `js-yaml` | 5.4.1 | Application | MIT |
| `knex` | 3.2.10 | Application | MIT |
| `mocha` | 12.0.3 | Build and test | MIT |
| `node-mocks-http` | 1.17.2 | Build and test | MIT |
| `pg` | 8.20.0 | Application | MIT |
| `playwright` | 1.59.1 | Build and test | Apache-2.0 |
| `proxy-addr` | 2.0.8 | Application | MIT |
| `reflect-metadata` | 0.2.2 | Application | Apache-2.0 |
| `sinon` | 21.1.2 | Build and test | BSD-3-Clause |
| `stripe` | 19.3.0 | Application | MIT |
| `supertest` | 7.2.2 | Build and test | MIT |
| `tsx` | 4.23.1 | Build and test | MIT |
| `typescript` | 5.9.3 | Build and test / Other locked | Apache-2.0 |
| `typescript-eslint` | 8.59.2 | Build and test | MIT |
| `uuid` | 13.0.2 | Application | MIT |
| `winston` | 3.19.0 | Application | MIT |
| `winston-daily-rotate-file` | 5.0.0 | Application | MIT |
| `zod` | 4.6.6 | Application | MIT |
