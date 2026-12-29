import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

type ProxyMode = 'forward' | 'withhold' | 'after-startup';

export function ownedLoopbackPostgresUrl(url: string): URL {
  const destination = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(destination.hostname) ||
    !destination.pathname.startsWith('/billing_integrity')) {
    throw new Error('Owned PostgreSQL proxies require a loopback disposable database.');
  }
  return destination;
}

// Only message type/length headers are retained; authentication and SQL payloads
// are forwarded or discarded without logging, inspection or replay buffering.
class ReplyBoundary {
  private readonly header = Buffer.alloc(5);
  private used = 0;
  private remaining = 0;
  private pendingReady = false;
  ready = false;

  observe(data: Buffer): void {
    let offset = 0;
    while (offset < data.length) {
      if (this.remaining > 0) {
        const skipped = Math.min(this.remaining, data.length - offset);
        offset += skipped;
        this.remaining -= skipped;
        if (this.remaining === 0) this.finishFrame();
        continue;
      }

      const copied = Math.min(5 - this.used, data.length - offset);
      data.copy(this.header, this.used, offset, offset + copied);
      this.used += copied;
      offset += copied;
      if (this.used < 5) continue;

      const length = this.header.readInt32BE(1);
      if (length < 4 || length > 1024 * 1024) throw new Error('Owned PostgreSQL reply header invalid.');
      this.pendingReady = this.header[0] === 90;
      this.remaining = length - 4;
      this.used = 0;
      if (this.remaining === 0) this.finishFrame();
    }
  }

  private finishFrame(): void {
    if (this.pendingReady) this.ready = true;
  }
}

export class RateLimitPostgresProxy {
  private readonly server: Server;
  private readonly clients = new Set<Socket>();
  private readonly upstreams = new Set<Socket>();
  private mode: ProxyMode = 'forward';
  private dropped = 0;
  private maximum = 0;
  private startupDelayMilliseconds = 0;
  private readonly startupTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly destination: URL;
  url = '';

  constructor(url: string) {
    this.destination = ownedLoopbackPostgresUrl(url);
    this.server = createServer(client => this.accept(client));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Owned PostgreSQL proxy port invalid.');

    const connection = new URL(this.destination);
    connection.hostname = '127.0.0.1';
    connection.port = String(address.port);
    // This local wire boundary fixture uses plaintext only. Production SSL and
    // certificate settings are preserved and covered independently by controls.
    connection.searchParams.set('sslmode', 'disable');
    this.url = connection.toString();
  }

  withhold(afterStartup = false): void {
    this.mode = afterStartup ? 'after-startup' : 'withhold';
    this.dropped = 0;
  }

  forward(): void { this.mode = 'forward'; }

  delayNextStartup(milliseconds: number): void {
    if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 2000 || this.clients.size !== 0) {
      throw new Error('Owned startup delay requires an idle proxy and a bounded delay.');
    }
    this.startupDelayMilliseconds = milliseconds;
  }

  snapshot(): { clients: number; maximum: number; dropped: number } {
    return { clients: this.clients.size, maximum: this.maximum, dropped: this.dropped };
  }

  async waitForDroppedReply(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (this.dropped > 0) return;
      await delay(5);
    }
    throw new Error('Owned PostgreSQL proxy did not withhold a reply.');
  }

  async waitForIdle(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (this.clients.size === 0 && this.upstreams.size === 0) return;
      await delay(5);
    }
    throw new Error('Owned PostgreSQL proxy connection did not close.');
  }

  async cleanup(): Promise<void> {
    this.startupTimers.forEach(timer => clearTimeout(timer));
    this.startupTimers.clear();
    this.clients.forEach(client => client.destroy());
    this.upstreams.forEach(upstream => upstream.destroy());
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }

  private accept(client: Socket): void {
    const upstream = createConnection({ host: this.destination.hostname, port: Number(this.destination.port || 5432) });
    const boundary = new ReplyBoundary();
    this.clients.add(client);
    this.upstreams.add(upstream);
    this.maximum = Math.max(this.maximum, this.clients.size);

    client.on('data', data => { if (!upstream.write(data)) client.pause(); });
    upstream.on('drain', () => client.resume());
    upstream.on('data', data => this.reply(client, upstream, boundary, data));
    client.on('drain', () => upstream.resume());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.once('close', () => { this.clients.delete(client); upstream.destroy(); });
    upstream.once('close', () => { this.upstreams.delete(upstream); client.destroy(); });
    if (this.startupDelayMilliseconds > 0) {
      // Native stream backpressure delays startup without retaining or inspecting
      // authentication/SQL payloads in the fixture. Never delay later connections.
      upstream.pause();
      const timer = setTimeout(() => {
        this.startupTimers.delete(timer);
        if (!upstream.destroyed) upstream.resume();
      }, this.startupDelayMilliseconds);
      this.startupDelayMilliseconds = 0;
      this.startupTimers.add(timer);
      upstream.once('close', () => { clearTimeout(timer); this.startupTimers.delete(timer); });
    }
  }

  private reply(client: Socket, upstream: Socket, boundary: ReplyBoundary, data: Buffer): void {
    if (this.mode === 'withhold' || (this.mode === 'after-startup' && boundary.ready)) {
      this.dropped++;
      return;
    }

    try {
      boundary.observe(data);
      if (!client.write(data)) upstream.pause();
    } catch {
      client.destroy();
      upstream.destroy();
    }
  }
}
