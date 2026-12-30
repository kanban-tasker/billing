# Choose a Billing configuration

| Use case | What to run | What to keep private |
| --- | --- | --- |
| Use a client with billing disabled | No Billing service, database, catalog or payment integration | Only the host application's settings |
| Develop Billing in isolation | Use the example catalog and a new disposable database following the [setup guide](../README.md) | Local environment files and any credentials |
| Connect an independent product | Run Billing separately. Register the product, service client, trusted event receiver and return destinations, then test the entire subscription lifecycle | Operator-owned configuration, catalog, provider mappings and service secrets |
| Operate a hosted installation | Build from a reviewed revision, run migrations, then configure the service on the host | The same operator settings plus signing and deployment authority |

## Keep configuration recoverable

A private, access-controlled configuration repository can sit beside this checkout. Put **nonsecret** policy and per-environment settings there. Keep credentials in a secret store. A client must never receive a service credential, provider key or development admin token.

Set `BILLING_CONFIG_DIR` to the absolute directory containing your own `config.yaml` in your IDE's run configuration, service environment or ignored `apps/api/.env`. That directory replaces the search root. It does not inherit the repository YAML automatically. Use `BILLING_ENV=development` to select the suffix. Set `NODE_ENV` separately for the intended runtime behavior.

```yaml
# Example config.development.yaml beside your own config.yaml
http:
  port: 4103
  publicUrl: http://localhost:4103
auth:
  providers: [local]
```

For a single explicit list of files, use the application's `--config` option instead. Review the [load order](configuration.md) before combining sources. Optional files can be absent. Supply the correct environment on every process, including workers. An inherited `PORT` or `BILLING_PUBLIC_URL` overrides the file values.

## Verify a restored machine

1. Recover the reviewed application and the matching private configuration revision. Confirm the expected YAML files exist and remove stale overrides from the development shell.
2. Use a disposable database and disabled payment integrations first. Set new development secrets through the service environment. Run the [configuration tests](tooling.md) before restoring any real integrations.
3. Check the effective origin, database selection and service authentication before starting workers. Never print the full resolved configuration. Check that administrative access is denied to regular accounts.
4. Restore the catalog and the database from the same recovery point. Never initialize a populated catalog. Check subscription periods, duplicate events and the credit ledger before switching traffic.

The [configuration reference](configuration.md) documents field names and precedence. The [catalog guide](catalog.md) describes product setup.
