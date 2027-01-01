# Independent provider setup

A fresh installation needs no provider account. The demo uses two fictional products and an in-memory ledger. Running it never creates real prices, callbacks or store registrations. Enable only the providers you have configured. Supply identical policies to the API and worker and keep credentials in external operator settings.

## Connect one provider at a time

1. Start with the [local catalog](catalog.md) and separate sandbox accounts. Isolate the database, keys, test users and callback endpoints from any live installation.
2. Enable the chosen adapter using the [configuration reference](configuration.md). Run a worker when processing payments. Confirm the API and worker use the same catalog, credentials, queue and policies.
3. Register the provider’s HTTPS endpoint below. Use the provider’s verification protocol and keep the original body and headers intact at the proxy. A successful redirect, receipt upload or webhook acknowledgment does not by itself establish paid access.
4. Add product and plan mappings as a provider manager. Check pricing, currency and the exact product using a service token. Verify an initial purchase, duplicate delivery, renewal, cancellation, expiry and refund with isolated test accounts. Check the ledger and effective entitlements after each operation.

| Incoming event | HTTP route | Operator input |
| --- | --- | --- |
| Stripe | `POST /stripe/webhook` | Secret for this endpoint and account mode |
| PayPal | `POST /paypal/webhook` | Matching API credentials, environment and webhook ID |
| App Store | `POST /apple/webhook` | Signed notifications and the matching Apple policy and trust roots |
| Google Play | `POST /google-play/rtdn` | Authenticated Pub/Sub push, exact audience and authorized push identity |
| Metronome | `POST /metronome/webhook` | Separate metering credentials and signing secret |

These paths are mounted in [app.ts](../apps/api/src/app.ts) and [router.ts](../apps/api/src/router.ts). The outbound product subscriber is a separate endpoint on **your product backend**. For Metronome, configure the [metering sink and secrets](configuration.md#usage-and-credits) separately from the checkout adapter. Confirm the product-specific customer mapping and `ai_action` event contract with a sandbox first.

## Stripe reconciliation

Configure your Stripe webhook for the events handled by [StripeEventPolicy](../apps/api/src/modules/providers/infrastructure/stripe/StripeEventPolicy.ts). These include subscription changes (`customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`), completed and expired checkouts, invoice payments and failures, refunds and disputes.

Stripe's event list also includes customer profile changes (`customer.created` and `customer.updated`). Billing has no handler for these two events. You can leave them off the endpoint. When an event carries Billing metadata and has no local record, reconciliation counts these two types in `metadata.notIngestedProviderEvents` alongside redundant charge and payment intent signals. They do not require replay. Missing subscription or payment events handled by Billing still produce discrepancies, as do unrecognized event types with Billing metadata. Earlier reconciliation runs retain their original findings.

## Store identities

Use a separate configuration directory per deployment. Start with the distributed `config.yaml` and put the reviewed bindings in an ignored `config.local.yaml` next to it. Keep write access to this file and the configuration environment restricted to trusted operators. `BILLING_CONFIG_DIR` selects the directory. Only include the stores you use.

```yaml
storePolicy:
  environment: staging
  googlePlay:
    projectId: fieldnotes-stage
    packageName: org.example.fieldnotes.preview
    pubSubAudience: https://preview.example.test/google-play/rtdn
    pubSubServiceAccountEmail: receiver@fieldnotes-stage.iam.gserviceaccount.com
  apple:
    bundleId: org.example.fieldnotes
    issuerId: your-app-store-issuer
    verificationMode: sandbox
```

Replace every example with the registrations you control. A policy never enables a provider. The running settings must independently match the reviewed values. A deployment supports one identity per native store. For different publishers or separate app identities, use separate deployments. Product-level catalog mappings remain separate.

### Isolated store purchase approval

For an isolated test installation select `TEST_PURCHASE_AUTHORIZATION_MODE=enforce`. For staging, also set `APP_ENVIRONMENT=staging`. A store tester account is separate from the application user. An administrator can inspect the application's existing permissions through `GET /admin/products/{productCode}/test-purchase-authorizations`, filtered by the internal `billingAccountId`. Use `POST` on that collection to issue a reviewed test permission.

Use the [request schema](../apps/api/src/modules/review-access/infrastructure/http/reviewAccess.schema.ts). Supply the exact external account ID, account type, provider, provider environment, provider product ID, purchase kind, ISO start and end timestamps, maximum distinct transactions, batch ID, reason and idempotency key. Use `apple` with `sandbox` or `google_play` with `test`. Use `subscription` or `consumable` to match the mapping. Limit a single test to one distinct transaction, allow time for the store sheet, renewal and verification, and keep the permission separate from any missed-period claim. Do not issue another permission simply because a response timed out.

On the staging-only Apple Sandbox verification and recovery path, [purchase preflight](../apps/api/src/modules/review-access/application/ApplePurchaseContextService.ts) lists ordinary eligible subscription products with more than a minute of permission left. It excludes consumed, revoked and missed-period permissions. Billing verifies the signed transaction again. A test authorization can end before the store's accelerated subscription does. Check both cutoffs before diagnosing an unexpected return to Free. Revoke unused permissions with `POST /admin/products/{productCode}/test-purchase-authorizations/{id}/revoke` using the current `expectedVersion` and `reasonCode`. Store auto-renewal is controlled separately.

### Google Play

Set `GOOGLE_PLAY_ENVIRONMENT`, `GOOGLE_PLAY_PROJECT_ID`, `GOOGLE_PLAY_PACKAGE_NAME`, `GOOGLE_PLAY_PUBSUB_AUDIENCE` and `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL` to those exact values. The push identity must belong to the configured project. The audience must be the complete HTTPS notifications URL ending in `/google-play/rtdn`. Only the Android Publisher service endpoint is allowed.

1. Configure the operator's application default credentials and Publisher permissions. For an optional authority-only check, use `GOOGLE_PLAY_VALIDATE_AUTHORITY_ON_STARTUP=true` with purchases disabled. This contacts Google.
2. To accept purchases, set `GOOGLE_PLAY_ENABLED=true`, `GOOGLE_PLAY_RECONCILIATION_ENABLED=true` and a protected `GOOGLE_PLAY_TOKEN_KEY_BASE64` containing 32 random bytes encoded as Base64. Preserve the encryption version and prior keys when restoring existing data.
3. Enable the in-process worker or deploy a separate worker and declare `BILLING_JOB_EXTERNAL_WORKER_EXPECTED=true`. Test notifications, reconciliation and purchase ownership using your own test configuration.

### Apple

Set `APPLE_IAP_ENABLED=true`, `APPLE_BUNDLE_ID`, `APPLE_IAP_ISSUER_ID` and `APPLE_VERIFICATION_MODE` to match the approved setup. Provide `APPLE_IAP_KEY_ID`, one signing key source (`APPLE_IAP_PRIVATE_KEY_PATH`, `APPLE_IAP_PRIVATE_KEY_BASE64` or `APPLE_IAP_PRIVATE_KEY`) and local Apple root certificate files in `APPLE_IAP_ROOT_CERTIFICATE_PATHS`. Separate paths with a comma or semicolon. Startup checks required settings. Verify certificate contents, signing, provider permissions and test transactions separately.

Staging accepts sandbox verification. For production select a production policy with `verificationMode: production` or `dual`. Pin the numeric `appAppleId` in that policy and supply the same value as `APPLE_APP_APPLE_ID`. Do not combine the legacy environment setting with a conflicting mode. Subscription recovery is off by default and must stay within the verification environments.

#### Scheduled Apple subscription checks

Run the scheduler and job worker alongside server notifications. When Apple is enabled, the scheduler uses the existing durable database queue to check subscriptions through [Get All Subscription Statuses](https://developer.apple.com/documentation/appstoreserverapi/get-all-subscription-statuses). No additional database migration or public callback is required.

| Setting | Default | Purpose |
| --- | --- | --- |
| `APPLE_RECONCILIATION_ENABLED` | true | Set to false to pause scheduled checks. Already running work can finish. |
| `APPLE_RECONCILIATION_INTERVAL_MINUTES` | 1 | Sweep interval, 1 to 1,440 minutes. Use the [schedule configuration command](tooling.md#maintenance-commands) with processing stopped when changing a saved interval. |
| `APPLE_RECONCILIATION_BATCH_SIZE` | 10 | Maximum chains placed on the queue per sweep, 1 to 100. |

The `apple.reconcile` sweep reuses a single `apple.subscription-status` job per subscription and queue. A newly tracked chain is eligible immediately. Subsequent checks run after six hours in production or five minutes in Sandbox, and on the first eligible sweep after a period ends. Recently lapsed active records are checked again after two minutes. A canceled record remains eligible for late recovery for 60 days in production or one hour in Sandbox. After an hour past expiry, completed checks for unresolved Sandbox history slow to once every six hours. A valid Sandbox response with no matching chain at that point requires review and never changes access. Current periods, outages and failed signature verification keep their normal retries. Backlogs and provider delays can add time. Check worker availability and queue age before increasing the batch size.

The worker verifies the signed transaction and renewal information, matches the app, environment, chain, account and product, then checks the stored period again under lock. Turning off automatic renewal keeps the existing paid period. A confirmed expiration closes that period. A verified current renewal uses the same delivery and credit records as Restore. Polling never spends a new test permission. Sandbox requires enforced test authorization and a matching finalized claim. Staging never polls production.

Timeouts and verification failures leave the last verified record intact. The normal end time still applies. Jobs retry up to three attempts before a cooldown of at least 15 minutes. Ambiguous ownership, a changed product, overlapping periods and unseen periods that have already ended require review. Billing retry and grace observations do not themselves extend access or issue credits. Review these cases before granting replacement access. A subscription's last provider status can remain active while its access period has ended. Other current subscriptions and separate grants are evaluated independently.

#### Resolving an expired Apple renewal

StoreKit can return an earlier unfinished period when the customer tries to subscribe. Ask the customer to check purchase status on the original account first. A lookup is read-only. When the app offers an earlier purchase, the customer must review the destination and confirm the claim. The app checks for the exact delivery receipt again before finishing that transaction. It never starts a second purchase as part of recovery.

Billing can offer a completely missed renewal on a continuous signed history when the same owner previously received service. This requires a matching subscription interval, a delivery receipt and corroborating activation or credit records, a verified account token, and an expired subscription with no revocation or ownership dispute. Billing checks for previous grants and manual compensation. The transaction locks the chain and account and rechecks eligibility. Only the submitted period can receive replacement time and included credits. This uses the existing missed-period ledger and refund process. A duplicate confirmation cannot create another grant. Leave ambiguous cases open for review, including legacy records, incomplete history or a conflicting credit identity. Never edit receipts to clear a warning.

For a dedicated Sandbox deployment, enable Sandbox verification and recovery with enforced test authorization. Verify the signed renewal start, test account, subscription and previous access in an isolated environment. A Billing administrator must explicitly authorize the missed test period. Create a single-use Apple Sandbox subscription test permission for that account and SKU. Set the reason to `apple_missed_<start>` with the exact signed purchase time in Unix milliseconds. Set the start after creation and the end far enough ahead to cover the replacement period. Wait for the permission to become active. This permission cannot authorize a new purchase. App Review and dual verification never use it. Revoke any unused permissions before rolling back to a version that predates this convention. Use a separate ordinary permission for subsequent purchases. Leave real subscriptions and tester history unchanged.

#### Reading Apple verification timings

Look for the single `billing.apple-verification` event per verification. All durations use milliseconds. An absent phase was not measured. Zero can mean less than half a millisecond. Compare phases in one event, without joining on purchase or account identifiers. The outcome indicates whether the handler returned successfully. It does not grant or describe access.

- `appleAdmissionMs` and `appleReceiptMs` cover the mutation receipt before and after verification. Direct verification has no receipt.
- `appleProofMs` covers proof verification or provider lookup. Mapping, account upsert, ownership binding, test authorization and preparation follow. Recovery or settlement can include additional provider work.
- For subscriptions, `appleTransactionOpenMs` includes acquiring a connection and beginning the transaction. `appleChainLockMs` measures the whole advisory lock call including network time. A long value alone does not prove contention. Compare to other requests and database wait metrics.
- The remaining subscription phases separate lifecycle writes, allowance handling, finalization and commit. `appleEnqueueMs` measures queue submission, excluding subscriber delivery. One-time purchases use `applePurchaseMs` instead of the subscription phases.

A slow response does not establish a failed purchase. Reconcile the existing mutation before any retry.

### Stripe and PayPal

For PayPal one-time orders, supply a positive `unitAmount` in minor currency units on the payment mapping. Without it the order cannot be created and the plan will have no hosted checkout. Stripe payments and PayPal subscriptions use provider price or plan identifiers. Supply amounts for those mappings as well if a client requires a displayed price.

`GET /internal/plans` describes checkout without an explicit provider. Set the enabled product’s default provider to Stripe or PayPal and add an active `default` USD mapping for each purchasable plan on that provider. A paid plan with configured entitlements and an enabled matching provider reports `checkoutAvailable: true` and `checkoutProvider` as `stripe` or `paypal`. Free and usage-only plans have no hosted checkout. A native price may still display when hosted checkout is unavailable. Check availability and provider before offering a hosted payment. A mapping on a different hosted provider never becomes the default.

Stripe needs `STRIPE_ENABLED=true`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. PayPal needs `PAYPAL_ENABLED=true`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` and `PAYPAL_WEBHOOK_ID`. PayPal defaults to the sandbox. To switch to live, set `PAYPAL_ENVIRONMENT=live`, `PAYPAL_BASE_URL=https://api-m.paypal.com` and `PAYPAL_WEB_BASE_URL=https://www.paypal.com` together. Use matching credentials, webhook registrations and price mappings for each environment.

## Products, returns and callbacks

Each service client belongs to one catalog product. Configure exact checkout and portal return URLs by product. A native return requires a second explicit allowlist for the same product. Use a lowercase reverse-domain scheme owned by the app, with at least three components.

```yaml
returnDestinations:
  journal:
    - https://account.example.test/thanks
    - org.example.fieldnotes://billing/checkout
  planner:
    - http://127.0.0.1:5173/settings
nativeReturnSchemes:
  journal:
    - org.example.fieldnotes
```

Use HTTPS or loopback HTTP for web returns. Configure only the canonical base URL, including the exact path. The caller may append the supported checkout parameters checked by [ReturnDestinationPolicy](../apps/api/src/modules/checkout/domain/ReturnDestinationPolicy.ts). Wildcards, user information, path traversal, arbitrary custom protocols, duplicate or unexpected parameters are rejected. The optional JSON object variables `BILLING_RETURN_DESTINATIONS` and `BILLING_NATIVE_RETURN_SCHEMES` each replace their entire corresponding map. An empty return map disables all returns.

A return request may use `checkout` or `result` with `success` or `cancel`, `provider` with `stripe` or `paypal`, `kind` with `subscription` or `topup`, `billing_portal=return` and `return_to` with `settings` or `ai_assistant`. The `billingAttempt` value must have 32 lowercase hexadecimal characters. `session_id` accepts the checkout placeholder or a 1–255 character identifier containing letters, digits, underscores and hyphens. Do not repeat parameters.

### Receive product events

The [version 1 event contract](../apps/api/src/modules/product-events/domain/ProductEventTypes.ts) defines `subscription.activated`, `subscription.cancel_scheduled`, `plan_access.changed` and `ai_credits.granted`. Use these names when narrowing the event filter.

For HMAC delivery, check `x-billing-event-id` against the body, validate the ISO timestamp in `x-billing-event-timestamp`, then verify `x-billing-event-signature`. The [sender](../apps/api/src/modules/product-events/infrastructure/delivery/ProductEventHttpDeliveryClient.ts) prefixes the hexadecimal HMAC-SHA256 digest with `sha256=`. The signed bytes are the exact UTF-8 timestamp, a literal period and the original request body. Verify before parsing or performing a protected action. Enforce the expected product, account and schema version. Persist the event ID together with its effect. A retry may have a different timestamp and signature.

Product events require `PRODUCT_EVENTS_ENABLED=true` plus at least one enabled subscriber. For one destination set `PRODUCT_EVENTS_SUBSCRIBER_ENABLED=true`, `PRODUCT_EVENTS_SUBSCRIBER_KEY`, `PRODUCT_EVENTS_SUBSCRIBER_PRODUCT_CODE`, `PRODUCT_EVENTS_SUBSCRIBER_URL` and a protected `PRODUCT_EVENTS_SUBSCRIBER_HMAC_SECRET`. The Entra option uses `PRODUCT_EVENTS_SUBSCRIBER_AUTH_MODE=entra` and a scope or audience. Configure multiple entries through `productEvents.subscribers` in the operator file instead. Give each a unique key and never reassign it to another product. Drain existing deliveries before changing identities or destinations.

Set `PRODUCT_EVENTS_SUBSCRIBER_ENABLED=false` to clear the configured recipient list, including entries inherited from a file. Turn off `PRODUCT_EVENTS_ENABLED` as well when no active subscribers remain. This pauses the sweep and preserves existing queued rows without consuming attempts. New publications during that pause do not queue deliveries. Check the queue before and after resuming.

With events enabled, the worker rechecks the product, event filter, subscriber key, URL and authentication method before each attempt. A disabled, removed or changed destination receives no request. Attempts still count against the stored limit, with exponential backoff capped at ten minutes. Restore the same approved recipient before the limit to resume delivery. The worker uses its current credentials, so rotating an HMAC secret is safe when the receiver also accepts it. Exhausted rows remain failed for operator review and do not restart automatically. Never repoint or replay old rows to a different recipient.

### Administer usage

An authenticated administrator must specify exactly one `?productCode=journal` on usage grant creation, account summaries and grant or event lists. Product codes use 2–120 lowercase letters, digits or underscores. Account IDs may overlap across products. Keep the provider manager role requirement for issuing grants. Deployment administrators can access more than one product. Use separate installations for separate administrative trust boundaries.
