import { EventEmitter } from 'node:events';
import { AsyncResource } from 'node:async_hooks';
import type { Socket } from 'node:net';
import { expect } from 'chai';
import { Client } from 'pg';
import sinon from 'sinon';
import { RateLimitPostgresTransport, RATE_LIMIT_IO_INACTIVITY_MS } from '../../../src/db/RateLimitPostgresTransport.js';
import { PostgresRateLimitExecutor } from '../../../src/http/limiting/PostgresRateLimitExecutor.js';
import { StageTimingDiagnostics } from '../../../src/telemetry/StageTimingDiagnostics.js';
import { RateLimitStoreUnavailable } from '../../../src/http/limiting/RateLimitCounter.js';

class FakeSocket extends EventEmitter {
  readonly remoteAddress = '127.0.0.1';
  readonly remotePort = 5432;
  destroyed = false;
  writable = true;
  writes = 0;
  setTimeout = sinon.spy();
  setNoDelay = sinon.spy();
  setKeepAlive = sinon.spy();
  destroy = sinon.spy(() => { this.destroyed = true; return this; });

  constructor(readonly localPort: number | undefined) { super(); }

  connect(): this {
    queueMicrotask(() => this.emit('connect'));
    return this;
  }

  write(_data: unknown, callback?: () => void): boolean {
    this.writes++;
    callback?.();
    return true;
  }

  end(): this { return this.destroy(); }

  finishClose(): void { this.emit('close'); }
}

describe('RateLimitPostgresTransport', () => {
  let sockets: FakeSocket[];
  let transport: RateLimitPostgresTransport;
  let pool: EventEmitter;

  beforeEach(() => {
    sockets = [];
    transport = new RateLimitPostgresTransport(() => {
      const socket = new FakeSocket(10000 + sockets.length);
      sockets.push(socket);
      return socket as unknown as Socket;
    });
    pool = new EventEmitter();
    transport.bindPool(pool);
  });

  afterEach(async () => {
    sockets.forEach(socket => socket.finishClose());
    await transport.shutdown();
  });

  async function connectedClient(): Promise<{ client: Client; socket: FakeSocket }> {
    const client = new Client({ connectionString: 'postgresql://synthetic@127.0.0.1:9/synthetic?sslmode=disable',
      connectionTimeoutMillis: 500, stream: transport.createStream });
    const socket = sockets[0]!;
    const connecting = client.connect();
    await Promise.resolve();
    // Trust-authentication and ReadyForQuery only; no live connection or SQL.
    socket.emit('data', Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73]));
    await connecting;
    transport.afterCreate(client, error => { if (error) throw error; });
    pool.emit('acquireSuccess', 1, client);
    return { client, socket };
  }

  function observeTransport(enabled = true) {
    const events: Record<string, unknown>[] = [];
    const diagnostics = new StageTimingDiagnostics(enabled);
    diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info(_message, metadata) {
      events.push(metadata ?? {});
    } });
    transport = new RateLimitPostgresTransport(() => {
      const socket = new FakeSocket(10000 + sockets.length);
      sockets.push(socket);
      return socket as unknown as Socket;
    }, diagnostics);
    transport.bindPool(pool);
    return { diagnostics, events };
  }

  it('disarms only healthy idle sockets and rearms each acquired lease', async () => {
    const { client, socket } = await connectedClient();
    expect(socket.setTimeout.lastCall.args).to.deep.equal([RATE_LIMIT_IO_INACTIVITY_MS]);

    pool.emit('release', client);
    expect(socket.setTimeout.lastCall.args).to.deep.equal([0]);
    // A timeout event already queued before release must not retire idle state.
    socket.emit('timeout');
    expect(socket.destroy.called).to.equal(false);

    pool.emit('acquireSuccess', 2, client);
    expect(socket.setTimeout.lastCall.args).to.deep.equal([RATE_LIMIT_IO_INACTIVITY_MS]);
    socket.emit('timeout');
    expect(socket.destroy.calledOnce).to.equal(true);
    socket.finishClose();
    await client.end();
  });

  it('does not disarm retiring transport debt when its pool lease is released', async () => {
    const { client, socket } = await connectedClient();
    socket.emit('timeout');
    const timerCalls = socket.setTimeout.callCount;
    pool.emit('release', client);
    expect(socket.setTimeout.callCount).to.equal(timerCalls);

    let settled = false;
    const pending = transport.settle(false).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).to.equal(false);
    socket.finishClose();
    await pending;
    await client.end();
  });

  it('retires a SQL ErrorResponse before a released lease can hide withheld ReadyForQuery debt', async () => {
    const { client, socket } = await connectedClient();
    const executor = new PostgresRateLimitExecutor(1, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    let sqlState: string | undefined;
    const pending = Promise.allSettled([executor.run(() => client.query('SELECT synthetic_error')
      .catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && typeof error.code === 'string') sqlState = error.code;
        throw error;
      })
      .finally(() => { pool.emit('release', client); }))]);
    await Promise.resolve();

    // The installed pg parser receives ErrorResponse without ReadyForQuery.
    const fields = Buffer.from('SERROR\0C42601\0Msynthetic syntax error\0\0');
    const header = Buffer.alloc(5);
    header[0] = 69;
    header.writeInt32BE(fields.length + 4, 1);
    socket.emit('data', Buffer.concat([header, fields]));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sqlState).to.equal('42601');
    expect(socket.destroy.calledOnce).to.equal(true);
    expect(socket.setTimeout.lastCall.args).to.deep.equal([RATE_LIMIT_IO_INACTIVITY_MS]);

    let settled = false;
    const settling = transport.settle(true).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).to.equal(false);
    expect((await Promise.allSettled([executor.run(async () => 2)]))[0]?.status).to.equal('rejected');

    socket.finishClose();
    expect((await pending)[0]?.status).to.equal('rejected');
    await settling;
    await executor.shutdown();
    await client.end();
  });

  it('rejects the real driver withheld reply only after its owned socket closes', async () => {
    const { client, socket } = await connectedClient();
    const order: string[] = [];
    socket.once('close', () => { order.push('socket-close'); });
    const pending = client.query('SELECT 1').then(() => 'unexpected', () => {
      order.push('driver-rejected');
      return 'rejected';
    });
    await Promise.resolve();

    socket.emit('timeout');
    let settled = false;
    const retiring = transport.settle(true).then(() => { settled = true; order.push('cleanup-settled'); });
    await Promise.resolve();

    expect(socket.setTimeout.firstCall.args).to.deep.equal([RATE_LIMIT_IO_INACTIVITY_MS]);
    expect(socket.destroy.firstCall.args).to.deep.equal([]);
    expect(order).to.deep.equal([]);
    expect(settled).to.equal(false);
    socket.finishClose();
    expect(await pending).to.equal('rejected');
    await retiring;
    expect(order).to.deep.equal(['socket-close', 'driver-rejected', 'cleanup-settled']);
    expect(socket.writes).to.equal(2);
    await client.end();
  });

  it('reports the current leased watchdog retirement even when the actual driver loses its cause', async () => {
    const events: Record<string, unknown>[] = [];
    const diagnostics = new StageTimingDiagnostics(true);
    diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info(_message, metadata) {
      events.push(metadata ?? {});
    } });
    // Reflect permits the same behavioral regression to run against the old constructor.
    transport = Reflect.construct(RateLimitPostgresTransport, [() => {
      const socket = new FakeSocket(10000 + sockets.length);
      sockets.push(socket);
      return socket as unknown as Socket;
    }, diagnostics]) as RateLimitPostgresTransport;
    transport.bindPool(pool);
    const { client, socket } = await connectedClient();
    pool.emit('release', client);
    const executor = new PostgresRateLimitExecutor(1, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let driverCode: unknown = 'not observed';
    diagnostics.runRequest('other', '1111111111111111', finish => {
      pool.emit('acquireSuccess', 2, client);
      const queryFinish = diagnostics.start('query-execution', 'limiter');
      pending = Promise.allSettled([executor.run(() => client.query('SELECT synthetic_private_canary')
        .catch((error: unknown) => {
          driverCode = error instanceof Error && 'code' in error ? error.code : undefined;
          queryFinish?.('failed', undefined, 'unknown');
          throw error;
        }))]);
      void pending.then(() => finish('failed', 503));
    });
    await Promise.resolve();
    socket.emit('timeout');
    expect(socket.destroy.firstCall.args).to.deep.equal([]);
    socket.finishClose();
    const result = (await pending!)[0];
    expect(result?.status).to.equal('rejected');
    if (result?.status === 'rejected') {
      expect(result.reason).to.be.instanceOf(RateLimitStoreUnavailable);
    }
    expect(driverCode).to.equal(undefined);
    expect(events.find(event => event.stage === 'query-execution')?.failureFamily).to.equal('unknown');
    await executor.shutdown();
    await client.end();
    const retirements = events.filter(event => event.stage === 'transport-retirement');
    expect(retirements).to.have.length(1);
    expect(retirements[0]).to.include({ requestId: '1111111111111111', pool: 'limiter',
      outcome: 'failed', transportReason: 'io-inactivity', transportPhase: 'leased' });
    expect(JSON.stringify(events)).not.to.contain('synthetic_private_canary');
  });

  it('attributes a reused socket to its second lease rather than the first request async resource', async () => {
    const { diagnostics, events } = observeTransport();
    let connected!: ReturnType<typeof connectedClient>;
    let firstResource!: AsyncResource;
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      firstResource = new AsyncResource('first-socket-request');
      connected = connectedClient().then(value => { pool.emit('release', value.client); finish('success', 200); return value; });
    });
    const { client, socket } = await connected;
    expect(events.filter(event => event.stage === 'transport-retirement')).to.have.length(0);
    let finishSecond!: () => void;
    diagnostics.runRequest('entitlements', '2'.repeat(32), finish => {
      pool.emit('acquireSuccess', 2, client);
      finishSecond = () => finish('failed', 503);
    });
    firstResource.runInAsyncScope(() => { socket.emit('timeout'); socket.emit('error', new Error('private credential')); });
    socket.finishClose();
    finishSecond();
    await transport.settle(true);
    await client.end();
    firstResource.emitDestroy();
    expect(socket.destroy.calledOnce).to.equal(true);
    expect(events.filter(event => event.stage === 'transport-retirement')).to.have.length(1);
    expect(events.find(event => event.stage === 'transport-retirement')).to.include({
      requestId: '2'.repeat(32), operation: 'entitlements', transportReason: 'io-inactivity', transportPhase: 'leased'
    });
    expect(JSON.stringify(events)).not.to.contain('private credential');
  });

  it('reports startup retirement without mislabeling it as a leased command', async () => {
    const { diagnostics, events } = observeTransport();
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      transport.createStream();
      sockets[0]!.emit('timeout');
      sockets[0]!.finishClose();
      finish('failed', 503);
    });
    await transport.settle(true);
    expect(events.find(event => event.stage === 'transport-retirement')).to.include({
      transportPhase: 'initializing', transportReason: 'io-inactivity'
    });
  });

  it('does not emit healthy release or shutdown as a failure and isolates a throwing logger', async () => {
    const { diagnostics, events } = observeTransport();
    const { client, socket } = await connectedClient();
    diagnostics.runRequest('status', '1'.repeat(32), finish => {
      pool.emit('acquireSuccess', 2, client);
      pool.emit('release', client);
      socket.emit('timeout');
      finish('success', 200);
    });
    expect(socket.destroy.called).to.equal(false);
    expect(events).to.have.length(1);
    diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info() { throw new Error('private exporter'); } });
    diagnostics.runRequest('status', '2'.repeat(32), finish => {
      pool.emit('acquireSuccess', 3, client);
      expect(() => socket.emit('timeout')).not.to.throw();
      finish('failed', 503);
    });
    expect(socket.destroy.calledOnce).to.equal(true);
    socket.finishClose();
    await transport.settle(true);
    await client.end();
  });

  it('holds admission through a driver error callback until native close cleanup settles', async () => {
    const { client, socket } = await connectedClient();
    const executor = new PostgresRateLimitExecutor(1, 1500, undefined,
      includeInitialization => transport.settle(includeInitialization));
    const result = Promise.allSettled([executor.run(() => client.query('SELECT 1'))]);
    await Promise.resolve();

    socket.emit('error', new Error('synthetic wire error'));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(socket.destroy.called).to.equal(true);
    expect((await Promise.allSettled([executor.run(async () => 2)]))[0]?.status).to.equal('rejected');
    let stopped = false;
    const stopping = executor.shutdown().then(() => { stopped = true; });
    expect(stopped).to.equal(false);
    socket.finishClose();
    expect((await result)[0]?.status).to.equal('rejected');
    await stopping;
    expect(stopped).to.equal(true);
    await client.end();
  });

  it('waits for a cold initialization to close instead of treating acquire timeout as completion', async () => {
    transport.createStream();
    let settled = false;
    const pending = transport.settle(true).then(() => { settled = true; });

    await Promise.resolve();
    expect(settled).to.equal(false);
    sockets[0]!.emit('timeout');
    await Promise.resolve();
    expect(settled).to.equal(false);
    sockets[0]!.finishClose();
    await pending;
    expect(settled).to.equal(true);
  });

  it('does not make successful work wait for unrelated healthy cold initialization', async () => {
    transport.createStream();

    await transport.settle(false);

    expect(sockets[0]!.destroy.called).to.equal(false);
  });

  it('identifies a TLS child by public endpoints and retires only its owned parent', async () => {
    transport.createStream();
    const parent = sockets[0]!;
    const tlsChild = new FakeSocket(parent.localPort);
    const client = new EventEmitter() as EventEmitter & { connection: { stream: Socket } };
    client.connection = Object.assign(new EventEmitter(), { stream: tlsChild as unknown as Socket });
    const prepared = sinon.spy();

    transport.afterCreate(client as unknown as Client, prepared);
    await transport.settle(true);
    expect(parent.setTimeout.lastCall.args).to.deep.equal([0]);

    pool.emit('acquireSuccess', 1, client);
    expect(parent.setTimeout.lastCall.args).to.deep.equal([RATE_LIMIT_IO_INACTIVITY_MS]);
    pool.emit('release', client);
    expect(parent.setTimeout.lastCall.args).to.deep.equal([0]);
    pool.emit('acquireSuccess', 2, client);
    expect(parent.setTimeout.lastCall.args).to.deep.equal([RATE_LIMIT_IO_INACTIVITY_MS]);
    expect(tlsChild.setTimeout.called).to.equal(false);
    client.emit('error', new Error('synthetic TLS error'));

    expect(prepared.firstCall.args[0]).to.equal(null);
    expect(parent.destroy.calledOnce).to.equal(true);
    expect(tlsChild.destroy.called).to.equal(false);
    let settled = false;
    const closing = transport.settle(false).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).to.equal(false);
    parent.finishClose();
    await closing;
  });

  it('recognizes the same owned Unix socket without TCP endpoints', async () => {
    const socket = new FakeSocket(undefined);
    transport = new RateLimitPostgresTransport(() => socket as unknown as Socket);
    sockets.push(socket);
    transport.createStream();
    const client = new EventEmitter() as EventEmitter & { connection: { stream: Socket } };
    client.connection = Object.assign(new EventEmitter(), { stream: socket as unknown as Socket });
    const prepared = sinon.spy();

    transport.afterCreate(client as unknown as Client, prepared);
    await transport.settle(true);

    expect(prepared.firstCall.args[0]).to.equal(null);
    expect(socket.destroy.called).to.equal(false);
  });

  it('closes both ready and initializing owned streams before completing shutdown', async () => {
    transport.createStream();
    transport.createStream();
    let stopped = false;

    const pending = transport.shutdown().then(() => { stopped = true; });

    expect(sockets.every(socket => socket.destroy.calledOnce)).to.equal(true);
    expect(stopped).to.equal(false);
    expect(() => transport.createStream()).to.throw('The shared rate-limit store is unavailable.');
    sockets[0]!.finishClose();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stopped).to.equal(false);
    sockets[1]!.finishClose();
    await pending;
    expect(stopped).to.equal(true);
  });
});
