# Google authentication transport patch

The [Google Play token provider](../../apps/api/src/modules/google-play/infrastructure/publisher/GooglePlayAccessTokenProvider.ts) uses one ten-second deadline for Azure managed identity, Google Security Token Service and IAM impersonation, including response bodies. Concurrent callers share one pending attempt. The adapter disables SDK retries and leaves subsequent retries to the purchase or worker flow.

`google-auth-library` 11.0.0 constructs its STS helper without forwarding the configured transport. The pinned Yarn patch passes `transporter: this.transporter` to that helper so it uses the same deadline as the other steps. See [upstream issue 8292](https://github.com/googleapis/google-cloud-node/issues/8292).

## Upgrading the dependency

1. Inspect the proposed release's STS helper. Keep the patch until the library propagates the parent transport.
2. Update the Yarn resolution and lockfile together. Keep this directory available to the [Docker build](../../community/Dockerfile) until the patched resolution is removed.
3. Run `corepack yarn install --immutable`, `corepack yarn build` and `corepack yarn test --grep GooglePlayAccessTokenProvider` from the checkout root. Confirm the [deadline tests](../../apps/api/test/unit/modules/google-play/infrastructure/publisher/GooglePlayAccessTokenProvider.test.ts) still run. Rebuild the runtime and demo stages.

This patch affects the Azure federation path. Test Application Default Credentials separately for other environments.
