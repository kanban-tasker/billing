import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { managed, play, playPolicy } from '../../fixtures/storeProfile.js';
import { BillingApiConfigSchema } from '../../../src/config/schema.js';

describe('BillingApiConfigSchema', () => {
  it('bounds the independent PostgreSQL limiter pool without changing its default', () => {
    expect(BillingApiConfigSchema.parse({}).rateLimits.postgres.poolMax).to.equal(2);
    for (const poolMax of [1, 2, 8, 16]) {
      expect(BillingApiConfigSchema.parse({ rateLimits: { postgres: { poolMax } } })
        .rateLimits.postgres.poolMax).to.equal(poolMax);
    }
    for (const poolMax of [0, -1, 1.5, 17, Infinity, '8']) {
      expect(BillingApiConfigSchema.safeParse({ rateLimits: { postgres: { poolMax } } }).success).to.equal(false);
    }
  });

  describe('multiple instances', () => {
    const shared = {
      runtime: { topology: 'multi', migrations: 'explicit' },
      database: { client: 'pg' },
      rateLimits: { storage: 'redis' },
      redis: { allowUnauthenticatedDevelopment: true }
    };

    it('requires explicit configuration and accepts PostgreSQL with shared Redis limits', () => {
      expect(BillingApiConfigSchema.safeParse({ runtime: { topology: 'multi' } }).success).to.equal(false);
      expect(BillingApiConfigSchema.safeParse(shared).success).to.equal(true);
    });

    for (const [name, change] of [
      ['SQLite with shared Redis limits', { database: { client: 'sqlite' } }],
      ['memory-only rate limits with PostgreSQL', { rateLimits: { storage: 'memory' } }],
      ['automatic migrations with shared Redis limits', { runtime: { ...shared.runtime, migrations: 'auto' } }]
    ] as const) {
      it(`rejects ${name}`, () => {
        const result = BillingApiConfigSchema.safeParse({ ...shared, ...change });
        expect(result.error?.issues.map((issue) => issue.path)).to.deep.equal([['runtime']]);
      });
    }

    it('rejects concurrent usage exporters', () => {
      const result = BillingApiConfigSchema.safeParse({ ...shared, usage: { sink: 'metronome' } });
      expect(result.error?.issues.map((issue) => issue.path)).to.deep.equal([['usage', 'sink']]);
    });
  });

  it('supports PostgreSQL shared limits only with PostgreSQL and a cleanup worker', () => {
    const limits = { storage: 'postgres' };
    expect(BillingApiConfigSchema.safeParse({ rateLimits: limits }).success).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({ database: { client: 'pg' }, rateLimits: limits }).success).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({
      database: { client: 'pg' }, rateLimits: limits, jobs: { queue: { workerEnabled: true } },
      runtime: { topology: 'multi', migrations: 'explicit' }
    }).success).to.equal(true);
    expect(BillingApiConfigSchema.safeParse({
      database: { client: 'pg' }, rateLimits: limits, jobs: { queue: { externalWorkerExpected: true } },
      runtime: { topology: 'multi', migrations: 'auto' }
    }).success).to.equal(false);
  });

  it('requires a declared external cleanup worker when PostgreSQL hosting is passive', () => {
    const input = { database: { client: 'pg' }, rateLimits: { storage: 'postgres' }, hosting: { mode: 'passive' } };
    expect(BillingApiConfigSchema.safeParse({ ...input, jobs: { queue: { workerEnabled: true } } }).success).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({ ...input,
      jobs: { queue: { workerEnabled: true, externalWorkerExpected: true } } }).success).to.equal(true);
  });

  it('rejects unauthenticated production Redis and ambiguous authentication', () => {
    expect(
      BillingApiConfigSchema.safeParse({
        nodeEnv: 'production',
        hosting: { mode: 'active' },
        rateLimits: { storage: 'redis' },
        redis: { allowUnauthenticatedDevelopment: true }
      }).success
    ).to.equal(false);
    for (const redis of [
      { authentication: 'entra', url: 'redis://localhost:6379' },
      { authentication: 'local', password: 'hidden' },
      { authentication: 'password' },
      { url: 'redis://user:secret@localhost:6379' },
      { mode: 'cluster', url: 'redis://localhost:6379/2' }
    ]) {
      expect(BillingApiConfigSchema.safeParse({ redis }).success).to.equal(false);
    }
  });

  it('accepts lease renewal at one third of the ownership duration', () => {
    const result = BillingApiConfigSchema.safeParse({
      jobs: { queue: { leaseDurationMs: 120_000, leaseRenewalMs: 40_000 } }
    });
    expect(result.success).to.equal(true);
  });

  it('rejects lease renewal above one third of the ownership duration', () => {
    const result = BillingApiConfigSchema.safeParse({
      jobs: { queue: { leaseDurationMs: 120_000, leaseRenewalMs: 40_001 } }
    });
    expect(result.success).to.equal(false);
    expect(result.error?.issues.some((issue) => issue.path.join('.') === 'jobs.queue.leaseRenewalMs')).to.equal(true);
  });

  it('does not recreate the legacy Apple environment in the default YAML', () => {
    const configPath = fileURLToPath(new URL('../../../../../config.yaml', import.meta.url));
    const configYaml = readFileSync(configPath, 'utf8');

    expect(configYaml).not.to.contain('APPLE_IAP_ENVIRONMENT');
  });

  const apple = {
    ...(managed?.apple ?? { bundleId: 'org.example.fieldnotes', appAppleId: 123456789 }),
    verificationMode: 'dual', issuerId: 'test-issuer'
  };
  const appleRuntime = {
    ...apple, enabled: true, keyId: 'test-key', privateKeyPath: 'local.key', rootCertificatePaths: ['local.cer']
  };

  const applePolicy = managed ? { appEnvironment: 'production' } : { storePolicy: { environment: 'production', apple } };

  it('accepts dual Apple verification with a reviewed production identity', () => {
    const settings = BillingApiConfigSchema.parse({
      ...applePolicy, apple: appleRuntime, testPurchaseAuthorization: { mode: 'enforce' }
    });
    expect(settings.apple.verificationMode).to.equal('dual');
    expect(settings.googlePlay.enabled).to.equal(false);
    expect(settings.googlePlay.packageName).to.equal(managed?.play.production.packageName ?? '');
  });

  it('rejects absent or crossed Apple app identities, verification modes and credentials', () => {
    const wrongEnvironment = managed ? { appEnvironment: 'staging' } : { storePolicy: { environment: 'staging', apple } };
    expect(BillingApiConfigSchema.safeParse({ ...wrongEnvironment, apple: appleRuntime }).success).to.equal(false);
    if (!managed) {
      expect(BillingApiConfigSchema.safeParse({ apple: appleRuntime }).success).to.equal(false);
    }
    for (const change of [
      { bundleId: managed ? '' : undefined }, { bundleId: 'org.example.books' }, { appAppleId: 222 },
      { appAppleId: undefined }, { issuerId: managed ? '' : 'other' }, { verificationMode: 'sandbox' },
      { rootCertificatePaths: [] }, { privateKeyPath: '' }, { privateKey: 'ambiguous' }
    ]) {
      expect(BillingApiConfigSchema.safeParse({
        ...applePolicy, apple: { ...appleRuntime, ...change }
      }).success).to.equal(false);
    }
    const sandbox = { ...apple, appAppleId: undefined, verificationMode: 'sandbox' };
    const policy = managed ? { appEnvironment: 'staging' } : { storePolicy: { environment: 'staging', apple: sandbox } };
    const setup = { ...policy, apple: { ...appleRuntime, ...sandbox } };
    expect(BillingApiConfigSchema.safeParse(setup).success).to.equal(true);
    expect(BillingApiConfigSchema.safeParse({ ...setup, apple: { ...setup.apple, recoveryEnvironment: 'production' } }).success)
      .to.equal(false);
  });

  it('rejects a legacy Apple environment that conflicts with dual verification', () => {
    const result = BillingApiConfigSchema.safeParse({
      apple: {
        verificationMode: 'dual',
        environment: 'sandbox'
      }
    });

    expect(result.success).to.equal(false);
    expect(JSON.stringify(result.error?.issues)).to.contain(
      'APPLE_IAP_ENVIRONMENT conflicts with APPLE_VERIFICATION_MODE'
    );
  });

  it('allows disabled product-event subscribers without a configured URL', () => {
    const config = BillingApiConfigSchema.parse({
      productEvents: {
        subscribers: [
          {
            enabled: false,
            key: 'example', productCode: 'example_notes',
            url: ''
          }
        ]
      }
    });

    expect(config.productEvents.subscribers).to.have.length(1);
    expect(config.productEvents.subscribers[0]).to.include({
      enabled: false,
      productCode: 'example_notes',
      url: ''
    });
  });

  it('requires a URL when a product-event subscriber is enabled', () => {
    const result = BillingApiConfigSchema.safeParse({
      productEvents: {
        subscribers: [
          {
            enabled: true,
            key: 'example', productCode: 'example_notes',
            url: ''
          }
        ]
      }
    });

    expect(result.success).to.equal(false);
    expect(JSON.stringify(result.error?.issues)).to.contain('Product event subscriber URL is required');
  });

  it('rejects invalid product-event subscriber URLs when configured', () => {
    const result = BillingApiConfigSchema.safeParse({
      productEvents: {
        subscribers: [
          {
            enabled: true,
            key: 'example', productCode: 'example_notes',
            url: 'not-a-url'
          }
        ]
      }
    });

    expect(result.success).to.equal(false);
    expect(JSON.stringify(result.error?.issues)).to.contain('Product event subscriber URL must be a valid URL');
  });

  it('requires complete Google Play RTDN and encryption configuration when enabled', () => {
    const result = BillingApiConfigSchema.safeParse({ googlePlay: { enabled: true } });

    expect(result.success).to.equal(false);
    expect(JSON.stringify(result.error?.issues)).to.contain('pubSubAudience is required');
    expect(JSON.stringify(result.error?.issues)).to.contain('pubSubServiceAccountEmail is required');
    expect(JSON.stringify(result.error?.issues)).to.contain('encryption.activeKeyBase64 is required');
    expect(JSON.stringify(result.error?.issues)).to.contain('Google Play reconciliation must be enabled');
    expect(JSON.stringify(result.error?.issues)).to.contain(
      'Google Play requires either the in-process Billing job worker'
    );
  });

  it('rejects malformed Google Play legacy encryption keys', () => {
    const result = BillingApiConfigSchema.safeParse({
      googlePlay: {
        enabled: true,
        pubSubAudience: 'https://billing.example/google-play/rtdn',
        pubSubServiceAccountEmail: 'pubsub@example.iam.gserviceaccount.com',
        encryption: {
          activeKeyVersion: 2,
          activeKeyBase64: Buffer.alloc(32, 1).toString('base64'),
          legacyKeys: { invalid: 'not-a-key' }
        }
      }
    });

    expect(result.success).to.equal(false);
    expect(JSON.stringify(result.error?.issues)).to.contain('Every Google Play legacy key');
  });

  const { staging: stagingPlay, production: productionPlay } = play;
  const playRuntime = {
    ...stagingPlay, enabled: true, environment: 'staging',
    encryption: { activeKeyBase64: Buffer.alloc(32, 1).toString('base64') },
    reconciliation: { enabled: true }
  };
  const playConfig = {
    ...playPolicy('staging'),
    googlePlay: playRuntime,
    jobs: { queue: { workerEnabled: true } }
  };

  it('enables the reviewed Play registration while keeping Apple disabled', () => {
    const config = BillingApiConfigSchema.parse(playConfig);
    expect(config.apple.enabled).to.equal(false);
    expect(config.apple.bundleId).to.equal(managed?.apple.bundleId ?? '');
    expect(config.googlePlay.packageName).to.equal(stagingPlay.packageName);
    expect(config.productEvents.subscribers).to.deep.equal([]);
  });

  it('rejects absent and crossed Play policies and settings', () => {
    const invalid = managed ? { appEnvironment: 'production' } : { storePolicy: undefined };
    expect(BillingApiConfigSchema.safeParse({ ...playConfig, ...invalid }).success).to.equal(false);
    for (const changed of [
      { environment: 'production' },
      { packageName: productionPlay.packageName },
      { projectId: productionPlay.projectId },
      { pubSubAudience: productionPlay.pubSubAudience },
      { pubSubServiceAccountEmail: productionPlay.pubSubServiceAccountEmail },
      { publisherBaseUrl: 'https://preview.example.test' },
      { packageName: '' },
      { projectId: '' }
    ]) {
      expect(BillingApiConfigSchema.safeParse({ ...playConfig, googlePlay: { ...playRuntime, ...changed } }).success).to.equal(false);
    }
  });

  it('rejects malformed references even when the operator copies them into both settings', () => {
    for (const changed of [
      { pubSubAudience: 'http://payments.example.test/google-play/rtdn' },
      { pubSubAudience: 'https://payments.example.test/google-play/rtdn?redirect=1' },
      { pubSubAudience: 'https://payments.example.test/another-hook' },
      { pubSubServiceAccountEmail: productionPlay.pubSubServiceAccountEmail },
      { packageName: '../bad' }
    ]) {
      const googlePlay = { ...stagingPlay, ...changed };
      expect(BillingApiConfigSchema.safeParse({
        ...playConfig, storePolicy: { environment: 'staging', googlePlay },
        googlePlay: { ...playRuntime, ...googlePlay }
      }).success).to.equal(false);
    }
  });

  it('rejects the Publisher outage marker even on an approved test profile', () => {
    const baseline = { ...playConfig, nodeEnv: 'development' };
    expect(BillingApiConfigSchema.safeParse(baseline).success).to.equal(true);
    const result = BillingApiConfigSchema.safeParse({
      ...baseline,
      googlePlay: { ...playRuntime, testFaults: { publisherUnavailableMarkerPath: 'temporary' } }
    });
    expect(result.error?.issues.map(issue => issue.path))
      .to.deep.equal([['googlePlay', 'testFaults', 'publisherUnavailableMarkerPath']]);
  });

  if (managed) {
    const localAudience = managed.localAudience;
    it('allows the Publisher fault marker only for the designated local development identity', () => {
      const input = {
        nodeEnv: 'development',
        googlePlay: {
          ...playRuntime, pubSubAudience: localAudience,
          testFaults: { publisherUnavailableMarkerPath: 'temporary' }
        },
        jobs: playConfig.jobs
      };
      expect(BillingApiConfigSchema.safeParse(input).success).to.equal(true);
      for (const change of [{ nodeEnv: 'test' }, { appEnvironment: 'staging' }, { appEnvironment: 'production' }]) {
        expect(BillingApiConfigSchema.safeParse({ ...input, ...change }).success).to.equal(false);
      }
    });
  }

  it('checks the exact audience for authority-only startup without turning on purchases', () => {
    const probe = {
      nodeEnv: 'production', hosting: { mode: 'passive' },
      ...playPolicy('production'),
      googlePlay: { ...productionPlay, environment: 'production', authorityValidation: { enabled: true } }
    };
    expect(BillingApiConfigSchema.parse(probe).googlePlay.enabled).to.equal(false);
    for (const changed of [{ pubSubAudience: stagingPlay.pubSubAudience }, { environment: 'staging' }]) {
      expect(BillingApiConfigSchema.safeParse({ ...probe, googlePlay: { ...probe.googlePlay, ...changed } }).success)
        .to.equal(false);
    }
    const invalid = managed ? { appEnvironment: 'staging' } : { storePolicy: undefined };
    expect(BillingApiConfigSchema.safeParse({ ...probe, ...invalid }).success).to.equal(false);
  });

  it('requires a signed, explicitly enabled subscriber with a unique key and product', () => {
    const subscriber = {
      key: 'sample', enabled: true, productCode: 'sample_notes', hmacSecret: 'synthetic-credential',
      url: 'https://example.test/events'
    };
    const parse = (subscribers: unknown[]) => BillingApiConfigSchema.safeParse({ productEvents: { enabled: true, subscribers } });
    expect(parse([subscriber]).success).to.equal(true);
    expect(parse([{ ...subscriber, hmacSecret: '', authMode: 'entra', entraScope: 'api://example/.default' }]).success)
      .to.equal(true);
    expect(parse([]).success).to.equal(false);
    expect(parse([subscriber, { ...subscriber, productCode: 'other' }]).success).to.equal(false);
    for (const changed of [
      { key: undefined }, { productCode: '' }, { productCode: 'one,two' },
      { enabled: undefined }, { enabled: 'false' }, { enabled: 'yes' },
      { url: 'http://other.example.test' }, { url: 'https://user@example.test' },
      { hmacSecret: ' ' }, { authMode: 'entra' }
    ]) {
      expect(parse([{ ...subscriber, ...changed }]).success).to.equal(false);
    }
  });

  it('enables Stripe or PayPal independently only with complete settings', () => {
    const stripe = { enabled: true, secretKey: 'fixture-key', webhookSecret: 'fixture-signature' };
    const paypal = { enabled: true, clientId: 'local', clientSecret: 'fixture-key', webhookId: 'local-hook' };
    expect(BillingApiConfigSchema.parse({ stripe }).paypal.enabled).to.equal(false);
    expect(BillingApiConfigSchema.parse({ paypal }).stripe.enabled).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({ stripe: { ...stripe, webhookSecret: '' } }).success).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({ paypal: { ...paypal, webhookId: '' } }).success).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({ paypal: { ...paypal, environment: 'live' } }).success).to.equal(false);
    expect(BillingApiConfigSchema.safeParse({ paypal: { ...paypal, environment: 'live',
      baseUrl: 'https://api-m.paypal.com', webBaseUrl: 'https://www.paypal.com' } }).success).to.equal(true);
  });

  it('does not let a provider flag string silently enable payments', () => {
    for (const provider of ['apple', 'googlePlay', 'stripe', 'paypal', 'productEvents'] as const) {
      expect(BillingApiConfigSchema.parse({ [provider]: { enabled: 'false' } })[provider].enabled).to.equal(false);
      expect(BillingApiConfigSchema.safeParse({ [provider]: { enabled: 'sometimes' } }).success).to.equal(false);
    }
  });

  it('requires an explicit hosting mode in production', () => {
    const result = BillingApiConfigSchema.safeParse({ nodeEnv: 'production' });

    expect(result.success).to.equal(false);
    expect(JSON.stringify(result.error?.issues)).to.contain('HOSTING_MODE must be explicitly configured');
  });

  it('accepts both active and passive production hosting modes', () => {
    for (const mode of ['active', 'passive'] as const) {
      const result = BillingApiConfigSchema.safeParse({
        nodeEnv: 'production',
        hosting: { mode }
      });

      expect(result.success).to.equal(true, `${mode}: ${JSON.stringify(result.error?.issues)}`);
    }
  });
});
