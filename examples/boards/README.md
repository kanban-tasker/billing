# Example Boards paid catalog

[The example catalog](catalog.json) describes one fictional product. The [independent catalog test](../../apps/api/test/integration/independent-catalog.test.ts) creates it in a disposable database, sends signed local Stripe events and validates the resulting access, credit balance and signed callback. No provider account, hosted price, operator credentials or externally reachable callback is included.

For a local API that stays up after setup, follow the [PowerShell catalog lab](../../docs/catalog.md). The command below instead runs an isolated integration test. Run from the repository root after the [workspace build](../../README.md#quick-start).

```sh
corepack yarn test --grep "Independent paid catalog"
```

SQLite runs in memory. PostgreSQL also runs when `INTEGRITY_DATABASE_URL` points to a disposable local database whose name begins with `billing_integrity`. The PostgreSQL test creates and drops its own random schema. Do not supply a shared database. The existing quick-start demo remains independent and uses its own free boards fixture.

Expect one passing SQLite case. An unconfigured PostgreSQL case is pending. A failed first subscriber attempt is part of the retry scenario. The test exercises a receipt, redelivery, renewal, usage, refund and termination with local fixtures.

## Apply the contract in your installation

1. Authenticate as a catalog operator. Send the top-level `productCode` and `name` to `POST /admin/products`. The default hosted provider is Stripe. Create each plan at `POST /admin/products/{productCode}/plans`, excluding its nested `entitlements`. Send that complete map as `{"entitlements": {...}}` to `PUT /admin/products/{productCode}/plans/{planCode}/entitlements`. This replaces the plan's entitlements. Review the existing map before writing.
2. Preserve the `free` fallback. In this example, `studio_monthly` allows workspace access, AI, Microsoft To Do integration, attachments up to 536,870,912 bytes of storage and 17 monthly credits. The five explicit null limits have meaning to the consuming app. `studio_pack` adds six credits once and revokes unspent matching credits on a full refund. A different client may have different keys or policies. Configure the consuming app with the matching product, plan codes and limits.
3. Follow [provider setup](../../docs/providers.md) for enabled services, credentials and exact approved return URLs. With the provider manager role, create separate mappings via `POST /admin/provider-mappings` using your own product, plan, provider and provider price identifiers. Specify the amount in minor currency units. Use the `default` variant and `usd` for the hosted price displayed by the catalog. When Stripe and PayPal both qualify, the product default determines the displayed hosted price. Native-only pricing does not enable hosted checkout. Verify prices and currency against the provider before enabling sales.
4. Issue a product-bound service client with only the scopes it needs. Use the client credentials flow at `POST /oauth/token`. Check `GET /internal/plans`, `GET /internal/billing-status/{accountId}`, `GET /internal/entitlements/{accountId}` and `GET /internal/usage/summary/{accountId}`. Creating a checkout alone grants no access. Verify credit limits and balances with `POST /internal/usage/quote` before reserving a charge.
5. To consume events, enable a subscriber for this product as documented in [provider setup](../../docs/providers.md). For HMAC, verify the signature over the exact UTF-8 timestamp, a period and the raw HTTP body. Validate the timestamp, product, account and schema version. Match the event ID header to the envelope, persist the receipt and process each event ID once. A retry can carry a new timestamp and signature. Refresh authoritative access after changes.
6. Test with synthetic accounts in your own provider sandbox before accepting real money. Check expiry, renewal, cancellation and late messages, full refunds, failed deliveries and duplicate callbacks. Follow the [backup and restore guide](../../docs/operations.md) before replacing a running release.

## Example provider mapping

The [catalog JSON](catalog.json) contains product, plan and entitlement data only. This separate **illustrative** request body shows the shape for `POST /admin/provider-mappings`. The fictional price ID cannot purchase anything. Replace it with your own test price and verify its amount before activation.

```json
{
  "productCode": "example_boards",
  "planCode": "studio_monthly",
  "provider": "stripe",
  "providerPriceId": "example_monthly_price",
  "priceVariantCode": "default",
  "currency": "usd",
  "unitAmount": 750,
  "active": false
}
```

Here `750` represents USD 7.50. Keep the mapping inactive until the adapter, webhook, return rules and product policies have been verified. Inspect [provider mapping fields](../../apps/api/src/modules/provider-mappings/infrastructure/http/providerMapping.schema.ts) and the [service scope table](../../docs/architecture.md#select-service-scopes) before introducing write access. The ledger uses [specific credit entitlement keys](../../docs/configuration.md#usage-and-credits).
