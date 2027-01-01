import { expect } from 'chai';
import type { Knex } from 'knex';
import { Client, type ClientConfig } from 'pg';
import { createRateLimitDatabase, rateLimitApplicationName } from '../../../src/db/RateLimitDatabase.js';

type StartupConfiguration = { options?: string; statement_timeout?: string; lock_timeout?: string };
type StartupClient = { getStartupConf(): StartupConfiguration };

describe('createRateLimitDatabase', () => {
  const connectionString = 'postgresql://synthetic@127.0.0.1:9/synthetic';
  const inherited = '-c role=synthetic_role -c search_path=synthetic_schema';
  const timeouts = ' -c lock_timeout=250 -c statement_timeout=1000';
  let previousOptions: string | undefined;
  let databases: Knex[];

  beforeEach(() => {
    previousOptions = process.env.PGOPTIONS;
    process.env.PGOPTIONS = inherited;
    databases = [];
  });

  afterEach(async () => {
    if (previousOptions === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = previousOptions;

    await Promise.all(databases.map(database => database.destroy()));
  });

  function startupOptions(connection: ClientConfig): string | undefined {
    // Inspect the installed driver's actual startup payload without connecting.
    return startupConfiguration(connection).options;
  }

  function startupConfiguration(connection: ClientConfig): StartupConfiguration {
    return (new Client(connection) as unknown as StartupClient).getStartupConf();
  }

  function verifyOptions(connection: { connectionString: string; options?: string }, expected: string): Knex {
    const database = createRateLimitDatabase({ client: 'pg', connection }, 'offline-options');
    databases.push(database);

    expect(startupOptions(connection) ?? '').to.equal(expected);
    expect(startupOptions(database.client.config.connection as ClientConfig)).to.equal(expected + timeouts);
    return database;
  }

  it('inherits PGOPTIONS role and search_path while retaining the dedicated pool bounds', () => {
    const database = verifyOptions({ connectionString }, inherited);

    expect(database.client.config.pool).to.include({ min: 0, max: 2 });
    expect(database.client.config.acquireConnectionTimeout).to.equal(1000);
    const connection = database.client.config.connection as ClientConfig;
    expect(connection.connectionTimeoutMillis).to.equal(1000);
    expect(new URL(connection.connectionString!).searchParams.get('application_name'))
      .to.equal(rateLimitApplicationName('offline-options'));
  });

  it('uses an explicitly bounded pool without inheriting product pool sizes or relaxing deadlines', () => {
    const database = createRateLimitDatabase({ client: 'pg', connection: { connectionString },
      pool: { min: 4, max: 100, idleTimeoutMillis: 30000 }, acquireConnectionTimeout: 30000 }, 'offline-options', undefined, 8);
    databases.push(database);

    expect(database.client.config.pool).to.include({ min: 0, max: 8, idleTimeoutMillis: 75_000 });
    expect(database.client.config.acquireConnectionTimeout).to.equal(1000);
    expect(database.client.config.connection).to.include({ connectionTimeoutMillis: 1000,
      statement_timeout: 1000, lock_timeout: 250, query_timeout: 0 });
  });

  it('rejects invalid limiter pool sizes before constructing a database', () => {
    for (const poolMax of [0, -1, 1.5, 17, Infinity, NaN]) {
      expect(() => createRateLimitDatabase({ client: 'pg', connection: { connectionString } },
        'offline-options', undefined, poolMax)).to.throw();
    }
  });

  it('uses connection object options before PGOPTIONS when the URL has no options', () => {
    const options = '-c role=object_role -c search_path=object_schema';

    verifyOptions({ connectionString, options }, options);
  });

  it('uses nonempty URL options before connection object options and PGOPTIONS', () => {
    const options = '-c role=url_role -c search_path=url_schema';
    const url = new URL(connectionString);
    url.searchParams.set('options', options);

    verifyOptions({ connectionString: url.toString(), options: '-c role=object_role' }, options);
  });

  it('falls back from empty URL options to PGOPTIONS rather than object options', () => {
    verifyOptions({ connectionString: connectionString + '?options=', options: '-c role=object_role' }, inherited);
  });

  it('matches the driver last-value precedence for repeated URL options', () => {
    const url = new URL(connectionString);
    url.searchParams.append('options', '-c role=first_role');
    url.searchParams.append('options', '-c role=last_role');

    verifyOptions({ connectionString: url.toString() }, '-c role=last_role');
  });

  it('keeps only the limiter timeouts when no options source is configured', () => {
    delete process.env.PGOPTIONS;

    verifyOptions({ connectionString }, '');
  });

  it('preserves the explicit Knex searchPath override independently of startup options', () => {
    const database = createRateLimitDatabase({ client: 'pg', connection: { connectionString },
      searchPath: ['explicit_schema'] }, 'offline-options');
    databases.push(database);

    expect(database.client.config.searchPath).to.deep.equal(['explicit_schema']);
    expect(startupOptions(database.client.config.connection as ClientConfig)).to.equal(inherited + timeouts);
  });

  it('preserves strict SSL settings while replacing early callback-only query timeouts', () => {
    const ssl = { rejectUnauthorized: true, ca: 'synthetic-public-ca' };
    const database = createRateLimitDatabase({ client: 'pg',
      connection: { connectionString: connectionString + '?query_timeout=10', query_timeout: 5, ssl } }, 'offline-options');
    databases.push(database);

    const connection = database.client.config.connection as ClientConfig;
    expect(connection.ssl).to.deep.equal(ssl);
    expect(connection.query_timeout).to.equal(0);
    expect(new URL(connection.connectionString!).searchParams.has('query_timeout')).to.equal(false);
    expect(database.client.config.pool?.afterCreate).to.be.a('function');
    expect(connection.stream).to.be.a('function');
  });

  for (const source of ['url', 'object']) {
    it(`enforces native startup bounds over higher ${source} settings without changing the product settings`, () => {
      const url = new URL(connectionString);
      if (source === 'url') {
        url.searchParams.set('statement_timeout', '10000');
        url.searchParams.set('lock_timeout', '7000');
      }
      const connection = { connectionString: url.toString(), statement_timeout: 5000, lock_timeout: 4000 };
      const product = startupConfiguration(connection);

      const database = createRateLimitDatabase({ client: 'pg', connection }, 'offline-options');
      databases.push(database);
      const limiter = database.client.config.connection as ClientConfig;

      expect(startupConfiguration(limiter)).to.include({ statement_timeout: '1000', lock_timeout: '250' });
      expect(limiter).to.include({ statement_timeout: 1000, lock_timeout: 250 });
      expect(product).to.include(source === 'url'
        ? { statement_timeout: '10000', lock_timeout: '7000' }
        : { statement_timeout: '5000', lock_timeout: '4000' });
      expect(startupConfiguration(connection)).to.deep.equal(product);
    });
  }
});
