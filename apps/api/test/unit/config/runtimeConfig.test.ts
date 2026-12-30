import { expect } from 'chai';
import { ConfigService } from '@gaia-framework/config';
import { Container } from 'inversify';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBillingApiConfigService } from '../../../src/config.js';
import { managed, play } from '../../fixtures/storeProfile.js';
import { createKnexConfig } from '../../../src/db/knex.js';

describe('Billing API runtime configuration', () => {
  describe('published configuration package', () => {
    let directory: string;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'billing-public-config-'));
    });

    afterEach(() => {
      rmSync(directory, { recursive: true, force: true });
    });

    function write(filename: string, content: string): void {
      writeFileSync(join(directory, filename), content);
    }

    function environment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
      return {
        NODE_ENV: 'test',
        BILLING_CONFIG_DIR: directory,
        BILLING_ENV: 'acceptance',
        ...overrides
      };
    }

    it('loads an external workstation profile and keeps explicit credentials and endpoints authoritative', () => {
      write('config.yaml', 'http:\n  publicUrl: http://localhost:4001\n  port: 4101\nauth:\n  providers: [local]\n');
      write('config.acceptance.yaml', 'http:\n  port: 4102\n');
      const fileOnly = createBillingApiConfigService(environment());
      expect(fileOnly.getNumber('http.port')).to.equal(4102);
      const configured = createBillingApiConfigService(environment({
        PORT: '4103',
        BILLING_PUBLIC_URL: 'http://localhost:4103',
        BILLING_LOCAL_TOKEN_SECRET: 'temporary-test-credential'
      }));
      expect(configured.getString('auth.local.tokenSecret')).to.equal('temporary-test-credential');
      expect(configured.getString('http.publicUrl')).to.equal('http://localhost:4103');
      expect(configured.getNumber('http.port')).to.equal(4103);
      expect(fileOnly.getNumber('http.port')).to.equal(4102);
    });

    it('registers the application-created service in the application container', () => {
      const service = createBillingApiConfigService(environment());
      const token = Symbol('BillingConfigService');
      const container = new Container();
      container.bind<ConfigService>(token).toConstantValue(service);

      expect(container.get<ConfigService>(token)).to.equal(service);
      expect(container.get<ConfigService>(token).getNumber('http.port'))
        .to.equal(service.getNumber('http.port'));
    });

    it('loads the bounded limiter pool from its canonical environment setting', () => {
      const service = createBillingApiConfigService(environment({
        BILLING_CONFIG_rateLimits_postgres_poolMax: '8'
      }));

      expect(service.getNumber('rateLimits.postgres.poolMax')).to.equal(8);
      expect(service.getNumber('database.pool.max')).to.equal(10);
      expect(() => createBillingApiConfigService(environment({
        BILLING_CONFIG_rateLimits_postgres_poolMax: '17'
      }))).to.throw();
    });

    it('keeps the credit ledger internal with or without Metronome export', () => {
      const defaults = createBillingApiConfigService(environment());
      expect(defaults.getString('usage.authority')).to.equal('internal');
      expect(defaults.getString('usage.sink')).to.equal('none');

      const exporter = createBillingApiConfigService(environment({
        BILLING_USAGE_AUTHORITY: 'internal',
        BILLING_USAGE_SINK: 'metronome',
        METRONOME_ENABLED: 'true',
        METRONOME_API_KEY: 'synthetic-export-key'
      }));
      expect(exporter.getString('usage.authority')).to.equal('internal');
      expect(exporter.getString('usage.sink')).to.equal('metronome');
      expect(exporter.getBoolean('usage.metronome.enabled')).to.equal(true);
    });

    it('rejects unsupported usage authorities from files and deployment overrides at startup', () => {
      const load = (overrides: NodeJS.ProcessEnv = {}) =>
        createBillingApiConfigService(environment(overrides));
      const message = 'BILLING_USAGE_AUTHORITY must be internal';
      expect(() => load({ BILLING_USAGE_AUTHORITY: 'metronome' })).to.throw(message);
      expect(() => load({ BILLING_CONFIG_usage_authority: 'metronome' })).to.throw(message);
      expect(() => load({ BILLING_CONFIG: '{"usage":{"authority":"other"}}' })).to.throw(message);

      write('config.yaml', 'usage:\n  authority: metronome\n');
      expect(() => load()).to.throw(message);
      expect(load({ BILLING_USAGE_AUTHORITY: 'internal' }).getString('usage.authority')).to.equal('internal');
    });

    it('preserves Billing discovery names and all four file layers', () => {
      write('config.yaml', 'http:\n  port: 4101\n  publicUrl: https://base.example.test\n');
      write('config.acceptance.yaml', 'http:\n  port: 4102\n');
      write('config.local.yaml', 'http:\n  port: 4103\n');
      write('config.acceptance.local.yaml', 'http:\n  port: 4104\n');
      write('config.ignored.yaml', 'http:\n  port: 4999\n');

      const service = createBillingApiConfigService(environment({ CONFIG_ENV: 'ignored' }));

      expect(service).to.be.instanceOf(ConfigService);
      expect(service.getNumber('http.port')).to.equal(4104);
      expect(service.getString('http.publicUrl')).to.equal('https://base.example.test');
      expect(service.getBoolean('stripe.enabled')).to.equal(false);

      rmSync(join(directory, 'config.acceptance.local.yaml'));
      expect(createBillingApiConfigService(environment()).getNumber('http.port')).to.equal(4103);

      rmSync(join(directory, 'config.local.yaml'));
      expect(createBillingApiConfigService(environment()).getNumber('http.port')).to.equal(4102);

      rmSync(join(directory, 'config.acceptance.yaml'));
      expect(createBillingApiConfigService(environment()).getNumber('http.port')).to.equal(4101);
    });

    it('uses NODE_ENV when BILLING_ENV is absent and ignores neutral override names', () => {
      write('config.yaml', 'http:\n  port: 4101\n');
      write('config.test.yaml', 'http:\n  port: 4107\n');

      const service = createBillingApiConfigService({
        NODE_ENV: 'test',
        BILLING_CONFIG_DIR: directory,
        CONFIG: '{"http":{"port":4998}}',
        CONFIG_http_port: '4999'
      });

      expect(service.getNumber('http.port')).to.equal(4107);
    });

    it('loads the repository base YAML with synthetic application settings', () => {
      const baseConfig = fileURLToPath(new URL('../../../../../config.yaml', import.meta.url));
      write('config.yaml', readFileSync(baseConfig, 'utf8'));

      const service = createBillingApiConfigService(environment({
        PORT: '4312',
        HOSTING_MODE: 'active',
        DATABASE_CLIENT: 'sqlite',
        BILLING_LOCAL_TOKEN_SECRET: 'synthetic-config-test-key',
        ADMIN_DEV_TOKEN: 'synthetic-admin-key',
        STRIPE_ENABLED: 'false',
        PAYPAL_ENABLED: 'false',
        APPLE_IAP_ENABLED: 'false',
        GOOGLE_PLAY_ENABLED: 'false',
        BILLING_JOB_WORKER_ENABLED: 'false'
      }));

      expect(service.getString('nodeEnv')).to.equal('test');
      expect(service.getNumber('http.port')).to.equal(4312);
      expect(service.getString('database.client')).to.equal('sqlite');
      expect(service.getBoolean('stripe.enabled')).to.equal(false);
      expect(service.getBoolean('googlePlay.enabled')).to.equal(false);
      expect(service.getBoolean('jobs.queue.workerEnabled')).to.equal(false);
    });

    it('restricts native checkout to approved schemes and exact base destinations', () => {
      write('config.yaml', 'returnDestinations:\n  first: ["https://example.test/old"]\n');
      const scheme = managed?.schemes.production ?? 'org.example.notebook';
      const base = scheme + '://billing/checkout';
      const settings = {
        BILLING_RETURN_DESTINATIONS: JSON.stringify({ journal: [base] }),
        ...(managed ? { APP_ENVIRONMENT: 'production' } : {
          BILLING_NATIVE_RETURN_SCHEMES: JSON.stringify({ journal: [scheme] })
        })
      };
      const create = (overrides: NodeJS.ProcessEnv) =>
        createBillingApiConfigService(environment({ ...settings, ...overrides }));
      expect(create({}).get('returnDestinations')).to.deep.equal({ journal: [base] });
      expect(create({ BILLING_RETURN_DESTINATIONS: '{}' }).get('returnDestinations')).to.deep.equal({});
      if (managed) {
        // An operator setting cannot extend the registered callback list.
        expect(() => create({
          BILLING_RETURN_DESTINATIONS: JSON.stringify({ journal: ['org.example.notebook://billing/checkout'] }),
          BILLING_NATIVE_RETURN_SCHEMES: JSON.stringify({ journal: ['org.example.notebook'] })
        })).to.throw();
        const preview = managed.schemes.staging + '://billing/checkout';
        const previewReturns = { BILLING_RETURN_DESTINATIONS: JSON.stringify({ journal: [preview] }) };
        expect(() => create(previewReturns)).to.throw();
        expect(() => create({ APP_ENVIRONMENT: 'staging' })).to.throw();
        expect(create({ ...previewReturns, APP_ENVIRONMENT: 'staging' }).get('returnDestinations'))
          .to.deep.equal({ journal: [preview] });
      } else {
        expect(() => create({ BILLING_NATIVE_RETURN_SCHEMES: '{"other":["org.example.notebook"]}' })).to.throw();
        expect(() => create({ BILLING_NATIVE_RETURN_SCHEMES: undefined })).to.throw();
        for (const scheme of ['javascript', 'data', 'file', 'https', 'sample', '*', 'org.example.*']) {
          expect(() => create({ BILLING_NATIVE_RETURN_SCHEMES: JSON.stringify({ journal: [scheme] }) })).to.throw();
        }
      }
      for (const url of ['http://other.example/test', 'file://host/test', base + '?checkout=success',
        base + '#fragment', base + '/../other', base.replace('billing', 'name@billing')]) {
        expect(() => create({ BILLING_RETURN_DESTINATIONS: JSON.stringify({ journal: [url] }) })).to.throw();
      }
    });

    it('checks the configured Play project against its separately reviewed identity', () => {
      const binding = play.production;
      write('config.yaml', '{}\n');
      if (!managed) {
        write('config.local.yaml', JSON.stringify({ storePolicy: { environment: 'production', googlePlay: binding } }));
      }
      const settings = environment({
        APP_ENVIRONMENT: 'production', GOOGLE_PLAY_ENVIRONMENT: 'production', GOOGLE_PLAY_VALIDATE_AUTHORITY_ON_STARTUP: 'true',
        GOOGLE_PLAY_PACKAGE_NAME: binding.packageName, GOOGLE_PLAY_PROJECT_ID: binding.projectId,
        GOOGLE_PLAY_PUBSUB_AUDIENCE: binding.pubSubAudience, GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL: binding.pubSubServiceAccountEmail
      });
      expect(createBillingApiConfigService(settings).getBoolean('googlePlay.enabled')).to.equal(false);
      expect(() => createBillingApiConfigService({ ...settings, GOOGLE_PLAY_PROJECT_ID: 'other-project' })).to.throw();
      expect(() => createBillingApiConfigService({ ...settings, GOOGLE_PLAY_ENABLED: 'yes' })).to.throw();
    });

    it('never infers a subscriber, product or event activation from a URL', () => {
      write('config.yaml', 'productEvents:\n  subscribers: []\n');
      const settings = environment({
        PRODUCT_EVENTS_SUBSCRIBER_KEY: 'notebook', PRODUCT_EVENTS_SUBSCRIBER_PRODUCT_CODE: 'journal',
        PRODUCT_EVENTS_SUBSCRIBER_URL: 'https://example.test/callback', PRODUCT_EVENTS_SUBSCRIBER_HMAC_SECRET: 'fixture'
      });
      expect(createBillingApiConfigService(settings).get('productEvents.subscribers')).to.deep.include.members([
        { key: 'notebook', enabled: false, productCode: 'journal', url: 'https://example.test/callback',
          authMode: 'hmac', hmacSecret: 'fixture', eventTypes: [] }
      ]);
      const enabled = { ...settings, PRODUCT_EVENTS_ENABLED: 'true', PRODUCT_EVENTS_SUBSCRIBER_ENABLED: 'true' };
      expect(createBillingApiConfigService(enabled).getBoolean('productEvents.enabled')).to.equal(true);
      expect(() => createBillingApiConfigService({ ...enabled, PRODUCT_EVENTS_SUBSCRIBER_PRODUCT_CODE: undefined })).to.throw();
      expect(() => createBillingApiConfigService({ ...enabled, PRODUCT_EVENTS_SUBSCRIBER_KEY: undefined })).to.throw();
      expect(() => createBillingApiConfigService({ ...enabled, PRODUCT_EVENTS_SUBSCRIBER_URL: undefined })).to.throw();
    });

    it('does not retain a recipient from a file when the environment disables it', () => {
      write('config.yaml', JSON.stringify({ productEvents: { enabled: true, subscribers: [{
        key: 'books', enabled: true, productCode: 'books', url: 'https://archive.example.test/events', hmacSecret: 'fixture'
      }] } }));
      const off = environment({ PRODUCT_EVENTS_SUBSCRIBER_ENABLED: 'false' });
      expect(() => createBillingApiConfigService(off)).to.throw('Enable at least one subscriber');
      const disabled = createBillingApiConfigService({ ...off, PRODUCT_EVENTS_ENABLED: 'false' });
      expect(disabled.get('productEvents.subscribers')).to.deep.equal([]);
      const replacement = createBillingApiConfigService(environment({
        PRODUCT_EVENTS_SUBSCRIBER_ENABLED: 'true', PRODUCT_EVENTS_SUBSCRIBER_KEY: 'current',
        PRODUCT_EVENTS_SUBSCRIBER_PRODUCT_CODE: 'journal', PRODUCT_EVENTS_SUBSCRIBER_HMAC_SECRET: 'fixture',
        PRODUCT_EVENTS_SUBSCRIBER_URL: 'https://journal.example.test/events'
      }));
      const subscribers = replacement.get('productEvents.subscribers');
      expect(subscribers).to.have.length(1);
      expect(subscribers).to.deep.include.members([{
        enabled: true, productCode: 'journal', key: 'current', url: 'https://journal.example.test/events',
        hmacSecret: 'fixture', authMode: 'hmac', eventTypes: []
      }]);
    });

    it('loads the private migration production profile without starting a database', () => {
      const baseConfig = fileURLToPath(new URL('../../../../../config.yaml', import.meta.url));
      write('config.yaml', readFileSync(baseConfig, 'utf8'));
      const connectionString = 'postgresql://synthetic:synthetic@127.0.0.1:1/synthetic';

      const service = createBillingApiConfigService({
        NODE_ENV: 'production',
        HOSTING_MODE: 'passive',
        BILLING_CONFIG_DIR: directory,
        DATABASE_CLIENT: 'pg',
        DATABASE_URL: connectionString,
        PG_SSL_ENABLED: 'true',
        PG_SSL_REJECT_UNAUTHORIZED: 'true',
        BILLING_CONFIG_database_pool_min: '0',
        BILLING_CONFIG_database_pool_max: '2'
      });

      expect(service.getString('hosting.mode')).to.equal('passive');
      expect(service.getString('database.client')).to.equal('pg');
      expect(service.getOptionalString('database.postgres.connectionString')).to.equal(connectionString);
      expect(service.getBoolean('database.postgres.ssl.enabled')).to.equal(true);
      expect(service.getBoolean('database.postgres.ssl.rejectUnauthorized')).to.equal(true);
      expect(service.getNumber('database.pool.min')).to.equal(0);
      expect(service.getNumber('database.pool.max')).to.equal(2);
    });

    it('replaces all bundled browser origins with the explicit operator list', () => {
      const baseConfig = fileURLToPath(new URL('../../../../../config.yaml', import.meta.url));
      write('config.yaml', readFileSync(baseConfig, 'utf8'));
      const env = environment({ BILLING_ADMIN_ORIGIN: 'https://old-admin.example.test' });
      const defaults = createBillingApiConfigService(env).getStringArray('http.corsOrigins');
      expect(defaults).to.include('https://old-admin.example.test');
      expect(defaults).to.include('http://localhost:5173');

      const operator = 'https://admin.example.test';
      const origins = (value: string) =>
        createBillingApiConfigService({ ...env, CORS_ORIGINS: value }).getStringArray('http.corsOrigins');
      expect(origins(operator)).to.deep.equal([operator]);
      expect(origins(` ${operator}, , https://support.example.test:8443 `))
        .to.deep.equal([operator, 'https://support.example.test:8443']);
      expect(origins(' , ')).to.deep.equal(defaults);
    });

    it('preserves object, path and legacy environment override precedence', () => {
      write('config.yaml', 'http:\n  port: 4101\n');
      const env = environment({
        BILLING_CONFIG: '{"http":{"port":4102,"corsOrigins":["https://client.example.test"]}}',
        BILLING_CONFIG_http_port: '4103'
      });

      const pathOverride = createBillingApiConfigService(env);
      const legacyOverride = createBillingApiConfigService({ ...env, PORT: '4104' });

      expect(pathOverride.getNumber('http.port')).to.equal(4103);
      expect(legacyOverride.getNumber('http.port')).to.equal(4104);
      expect(legacyOverride.getStringArray('http.corsOrigins')).to.deep.equal([
        'https://client.example.test'
      ]);
    });

    it('resolves relative includes and placeholders before the Billing schema', () => {
      write('config.yaml', 'http:\n  $include: ./http.yaml\nstripe:\n  enabled: ${STRIPE_ENABLED:-false}\n');
      write('http.yaml', 'port: ${VALIDATION_PORT:-4105}\npublicUrl: https://included.example.test\n');

      const service = createBillingApiConfigService(environment({ VALIDATION_PORT: '4106' }));

      expect(service.getNumber('http.port')).to.equal(4106);
      expect(service.getString('http.publicUrl')).to.equal('https://included.example.test');
      expect(service.getBoolean('stripe.enabled')).to.equal(false);

      write('http.yaml', 'port: invalid\n');
      expect(() => createBillingApiConfigService(environment())).to.throw('Invalid configuration');
    });
  });

  it('merges Azure hosting mode before validating production configuration', () => {
    const config = createBillingApiConfigService({
      NODE_ENV: 'production',
      HOSTING_MODE: 'active'
    });

    expect(config.getString('nodeEnv')).to.equal('production');
    expect(config.getString('hosting.mode')).to.equal('active');
  });

  it('still fails closed when Azure omits production hosting mode', () => {
    expect(() => createBillingApiConfigService({ NODE_ENV: 'production' }))
      .to.throw('HOSTING_MODE must be explicitly configured');
  });

  it('scopes raw migration log suppression to the private bootstrap only', () => {
    const previous = process.env.BILLING_PRIVATE_AZURE_MIGRATION;

    try {
      delete process.env.BILLING_PRIVATE_AZURE_MIGRATION;
      expect(createKnexConfig().log).to.equal(undefined);

      process.env.BILLING_PRIVATE_AZURE_MIGRATION = 'true';
      const log = createKnexConfig().log;
      expect(log?.error).to.be.a('function');
      expect(log?.warn).to.be.a('function');
      expect(log?.debug).to.be.a('function');
      expect(log?.deprecate).to.be.a('function');
    } finally {
      if (previous === undefined) delete process.env.BILLING_PRIVATE_AZURE_MIGRATION;
      else process.env.BILLING_PRIVATE_AZURE_MIGRATION = previous;
    }
  });
});
