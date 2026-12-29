import { createClient, createCluster, type RedisClientOptions } from '@redis/client';
import { EntraIdCredentialsProviderFactory } from '@redis/entraid';
import { DefaultAzureCredential } from '@azure/identity';
import type { RedisConfig } from '../../config/RedisConfig.js';
import type { RateLimitCounter } from './RateLimitCounter.js';
import { RateLimitStoreUnavailable } from './RateLimitCounter.js';

type LimiterClient = ReturnType<typeof createClient> | ReturnType<typeof createCluster>;

export class RedisRateLimitConnection implements RateLimitCounter {
  private readonly client: LimiterClient;

  constructor(private readonly options: RedisConfig) {
    const defaults = this.clientOptions();
    this.client =
      options.mode === 'cluster'
        ? createCluster({ rootNodes: [{ url: options.url }], defaults, maxCommandRedirections: 5 })
        : createClient({ ...defaults, url: options.url });
    // Transport errors must never expose credentials or tokens in HTTP/log output.
    this.client.on('error', () => undefined);
  }

  get ready(): boolean {
    return this.client.isReady;
  }

  async connect(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new RateLimitStoreUnavailable()), this.options.connectTimeoutMs * 2);
    });
    const connecting = this.client.connect();
    // Credential acquisition may still be pending when the startup deadline expires.
    // Destroy a late connection so it cannot become an untracked background client.
    let timedOut = false;
    void connecting.then(
      () => {
        if (timedOut) this.destroy();
      },
      () => undefined
    );
    try {
      await Promise.race([connecting, deadline]);
    } catch {
      timedOut = true;
      this.destroy();
      throw new RateLimitStoreUnavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  async evaluate(script: string, key: string, arguments_: string[]): Promise<unknown> {
    if (!this.ready) throw new RateLimitStoreUnavailable();
    const cancellation = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        cancellation.abort();
        reject(new RateLimitStoreUnavailable());
      }, this.options.commandTimeoutMs);
    });
    try {
      const command = this.client
        .withCommandOptions({ abortSignal: cancellation.signal })
        .eval(script, { keys: [key], arguments: arguments_ });
      // Redis may already have accepted the command. Bound the caller independently
      // of transport cancellation; never resubmit an uncertain counter increment.
      return await Promise.race([command, deadline]);
    } catch {
      throw new RateLimitStoreUnavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  destroy(): void {
    if (this.client.isOpen) this.client.destroy();
  }

  private clientOptions(): RedisClientOptions {
    const socket = {
      connectTimeout: this.options.connectTimeoutMs,
      reconnectStrategy: (attempt: number) =>
        attempt >= this.options.maxReconnectAttempts ? (false as const) : Math.min(100 * 2 ** attempt, 2000)
    };
    const authentication = this.authenticationOptions();
    return {
      ...authentication,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 1000,
      socket: this.options.url.startsWith('rediss:')
        ? {
            ...socket,
            tls: true,
            rejectUnauthorized: true,
            servername: this.options.tlsServerName ?? new URL(this.options.url).hostname
          }
        : socket
    };
  }

  private authenticationOptions(): Pick<RedisClientOptions, 'username' | 'password' | 'credentialsProvider'> {
    if (this.options.authentication === 'entra') {
      return {
        credentialsProvider: EntraIdCredentialsProviderFactory.createForDefaultAzureCredential({
          credential: new DefaultAzureCredential(),
          scopes: ['https://redis.azure.com/.default'],
          tokenManagerConfig: { expirationRefreshRatio: 0.75 }
        })
      };
    }
    if (this.options.authentication === 'password') {
      return {
        ...(this.options.username ? { username: this.options.username } : {}),
        password: this.options.password!
      };
    }
    return {};
  }
}
