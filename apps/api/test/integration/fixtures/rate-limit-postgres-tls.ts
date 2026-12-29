import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ownedLoopbackPostgresUrl } from './rate-limit-postgres-proxy.js';

const command = promisify(execFile);
const sslRequest = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

// A private ephemeral CA/key lives outside Git. No global CA or insecure TLS is
// installed; OpenSSL is an explicit opt-in acceptance prerequisite, not a dependency.
async function certificates() {
  const temporaryRoot = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'billing-limiter-tls-'));
  const target = resolve(directory);
  if (!target.startsWith(resolve(temporaryRoot) + sep)) throw new Error('Owned TLS directory invalid.');
  const cleanup = () => rm(target, { recursive: true, force: true });
  const file = (name: string) => join(directory, name);
  const openssl = (...arguments_: string[]) => command(process.env.BILLING_TEST_OPENSSL_EXECUTABLE || 'openssl',
    arguments_, { timeout: 10000 });
  try {
    for (const name of ['trusted', 'wrong']) {
      await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
        '-subj', '/CN=Billing owned ' + name + ' CA', '-addext', 'basicConstraints=critical,CA:TRUE',
        '-keyout', file(name + '.key'), '-out', file(name + '.crt'));
    }
    await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', '/CN=localhost',
      '-keyout', file('server.key'), '-out', file('server.csr'));
    await writeFile(file('server.cnf'), 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n');
    await openssl('x509', '-req', '-in', file('server.csr'), '-CA', file('trusted.crt'),
      '-CAkey', file('trusted.key'), '-CAcreateserial', '-days', '1', '-sha256',
      '-extfile', file('server.cnf'), '-out', file('server.crt'));

    return { ca: await readFile(file('trusted.crt')), wrongCa: await readFile(file('wrong.crt')),
      context: createSecureContext({ cert: await readFile(file('server.crt')), key: await readFile(file('server.key')) }),
      cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export class RateLimitPostgresTlsProxy {
  private readonly server: Server;
  private readonly clients = new Set<Socket>();
  private readonly upstreams = new Set<Socket>();
  private readonly destination: URL;
  private withheld = false;
  private dropped = 0;
  url = '';

  private constructor(url: string, private readonly context: SecureContext,
    readonly ca: Buffer, readonly wrongCa: Buffer, private readonly removeCertificates: () => Promise<void>) {
    this.destination = new URL(url);
    this.server = createServer(client => this.accept(client));
  }

  static async start(url: string): Promise<RateLimitPostgresTlsProxy> {
    // Reject before certificate filesystem/command work or listener creation.
    ownedLoopbackPostgresUrl(url);
    const material = await certificates();
    const proxy = new RateLimitPostgresTlsProxy(url, material.context, material.ca, material.wrongCa, material.cleanup);
    try {
      await proxy.listen();
      return proxy;
    } catch (error) {
      await proxy.cleanup();
      throw error;
    }
  }

  withhold(): void { this.withheld = true; }

  async waitForIdle(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (this.clients.size === 0 && this.upstreams.size === 0) return;
      await delay(5);
    }
    throw new Error('Owned TLS PostgreSQL connections did not close.');
  }

  droppedReplies(): number { return this.dropped; }

  async cleanup(): Promise<void> {
    this.clients.forEach(client => client.destroy());
    this.upstreams.forEach(upstream => upstream.destroy());
    try {
      if (this.server.listening) {
        await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      await this.removeCertificates();
    }
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.removeListener('error', reject); resolve(); });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Owned TLS PostgreSQL port invalid.');
    const connection = new URL(this.destination);
    connection.hostname = '127.0.0.1';
    connection.port = String(address.port);
    // The fixture explicitly supplies its own strict SSL object below; URL SSL
    // parameters otherwise override that object inside the actual pg driver.
    for (const key of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert']) connection.searchParams.delete(key);
    this.url = connection.toString();
  }

  private accept(client: Socket): void {
    this.clients.add(client);
    client.once('close', () => this.clients.delete(client));
    client.on('error', () => client.destroy());
    const header = Buffer.alloc(8);
    let used = 0;
    const request = (data: Buffer) => {
      if (used + data.length > 8) { client.destroy(); return; }
      data.copy(header, used);
      used += data.length;
      if (used < 8) return;

      client.removeListener('data', request);
      if (!header.equals(sslRequest)) { client.destroy(); return; }
      client.write('S');
      this.upgrade(client);
    };
    client.on('data', request);
  }

  private upgrade(client: Socket): void {
    const secured = new TLSSocket(client, { isServer: true, secureContext: this.context });
    const upstream = createConnection({ host: this.destination.hostname, port: Number(this.destination.port || 5432) });
    this.upstreams.add(upstream);
    secured.pipe(upstream);
    upstream.on('data', data => {
      if (this.withheld) { this.dropped++; return; }
      if (!secured.write(data)) upstream.pause();
    });
    secured.on('drain', () => upstream.resume());
    secured.on('error', () => { client.destroy(); upstream.destroy(); });
    upstream.on('error', () => { secured.destroy(); client.destroy(); });
    client.once('close', () => { secured.destroy(); upstream.destroy(); });
    upstream.once('close', () => { this.upstreams.delete(upstream); secured.destroy(); client.destroy(); });
  }
}
