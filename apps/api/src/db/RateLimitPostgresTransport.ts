import { Socket } from 'node:net';
import type { Client } from 'pg';
import { RateLimitStoreUnavailable } from '../http/limiting/RateLimitCounter.js';
import { stageTimingDiagnostics, type StageTimingDiagnostics, type FinishTransportRetirement,
  type TransportRetirementReason } from '../telemetry/StageTimingDiagnostics.js';

export const RATE_LIMIT_IO_INACTIVITY_MS = 1250;

type ConnectionPool = {
  on(event: 'acquireSuccess', listener: (eventId: number, client: Client) => void): void;
  on(event: 'release', listener: (client: Client) => void): void;
};

type OwnedStream = {
  socket: Socket;
  initialized: boolean;
  leased: boolean;
  retiring: boolean;
  initializedOrClosed: Promise<void>;
  initialize: () => void;
  closed: Promise<void>;
  close: () => void;
  finishRetirement: FinishTransportRetirement | undefined;
};

export class RateLimitPostgresTransport {
  private readonly streams = new Set<OwnedStream>();
  private stopped = false;

  constructor(private readonly socketFactory: () => Socket = () => new Socket(),
    private readonly diagnostics: StageTimingDiagnostics = stageTimingDiagnostics) {}

  createStream = (): Socket => {
    if (this.stopped) throw new RateLimitStoreUnavailable();

    const socket = this.socketFactory();
    const stream = ownedStream(socket);
    stream.finishRetirement = this.diagnostics.captureTransportRetirement('initializing');
    this.streams.add(stream);

    // TLS wraps this native socket. Node refreshes the parent's inactivity timer
    // for TLS I/O; retirement therefore covers startup and encrypted replies too.
    socket.setTimeout(RATE_LIMIT_IO_INACTIVITY_MS);
    socket.on('timeout', () => {
      if (!stream.initialized || stream.leased) this.retire(stream, 'io-inactivity');
    });
    socket.on('error', () => this.retire(stream, 'socket-error'));
    socket.once('end', () => this.retire(stream, 'remote-end'));
    socket.once('close', () => this.closed(stream));
    return socket;
  };

  bindPool(pool: ConnectionPool): void {
    pool.on('acquireSuccess', (_eventId, client) => this.setLease(client, true));
    pool.on('release', client => this.setLease(client, false));
  }

  afterCreate = (client: Client, done: (error: Error | null, client: Client) => void): void => {
    const stream = this.findStream(client);
    if (!stream || stream.socket.destroyed) {
      client.connection.stream.destroy();
      done(new RateLimitStoreUnavailable(), client);
      return;
    }

    client.on('error', () => this.retire(stream, 'socket-error'));
    // SQL ErrorResponse can reject a query before ReadyForQuery without a
    // client error event. Retire that lease rather than freeing protocol debt.
    client.connection.on('errorMessage', () => this.retire(stream, 'server-error'));
    stream.initialized = true;
    stream.finishRetirement = undefined;
    stream.socket.setTimeout(0);
    stream.initialize();
    done(null, client);
  };

  async settle(includeInitialization: boolean): Promise<void> {
    await Promise.all([...this.streams].map(stream => this.settleStream(stream, includeInitialization)));
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    const streams = [...this.streams];
    streams.forEach(stream => this.retire(stream));
    await Promise.all(streams.map(stream => stream.closed));
  }

  private findStream(client: Client): OwnedStream | undefined {
    const socket = client.connection.stream as Socket;
    const direct = [...this.streams].find(stream => stream.socket === socket);
    if (direct) return direct;

    if (socket.localPort === undefined) return undefined;

    // TLS's public socket endpoints identify the same owned native connection;
    // no private pg/Knex driver replacement or TLS certificate override is used.
    return [...this.streams].find(stream => stream.socket.localPort === socket.localPort &&
      stream.socket.remoteAddress === socket.remoteAddress && stream.socket.remotePort === socket.remotePort);
  }

  private setLease(client: Client, leased: boolean): void {
    const stream = this.findStream(client);
    if (!stream || stream.retiring) return;

    // Free pooled sockets need no command watchdog. Retaining them avoids
    // forcing healthy idle callers through another bounded TLS/auth startup.
    // Acquired transactions retain the safeguard through their final release.
    stream.leased = leased;
    stream.socket.setTimeout(leased ? RATE_LIMIT_IO_INACTIVITY_MS : 0);
    // Pool/socket events can retain the creator's async context across reuse.
    // Capture the current request at every lease, never at the later fault event.
    stream.finishRetirement = leased ? this.diagnostics.captureTransportRetirement('leased') : undefined;
  }

  private async settleStream(stream: OwnedStream, includeInitialization: boolean): Promise<void> {
    if (includeInitialization && !stream.initialized) await stream.initializedOrClosed;
    if (stream.retiring) await stream.closed;
  }

  private retire(stream: OwnedStream, reason?: TransportRetirementReason): void {
    if (stream.retiring) return;
    stream.retiring = true;

    // An injected socket error can reject pg's callback before close. Close the
    // actual transport first; pg then rejects its pending command on end.
    stream.socket.destroy();
    const finish = stream.finishRetirement;
    stream.finishRetirement = undefined;
    if (reason) finish?.(reason);
  }

  private closed(stream: OwnedStream): void {
    stream.retiring = true;
    stream.finishRetirement = undefined;
    // pg rejects pending callbacks on nextTick after the native close event.
    // Let those callbacks and Knex's promise cleanup settle before releasing debt.
    setImmediate(() => {
      stream.initialize();
      stream.close();
      this.streams.delete(stream);
    });
  }
}

function ownedStream(socket: Socket): OwnedStream {
  let initialize!: () => void;
  let close!: () => void;
  const initializedOrClosed = new Promise<void>(resolve => { initialize = resolve; });
  const closed = new Promise<void>(resolve => { close = resolve; });
  return { socket, initialized: false, leased: false, retiring: false, initializedOrClosed, initialize, closed, close,
    finishRetirement: undefined };
}
