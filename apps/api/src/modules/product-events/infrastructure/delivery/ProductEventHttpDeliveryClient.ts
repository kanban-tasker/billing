import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { injectable } from 'inversify';
import type { ProductEventDeliveryClient } from '../../domain/ProductEventDeliveryClient.js';
import type { ProductEventDelivery, ProductEventEnvelope, ProductEventSubscriber } from '../../domain/ProductEventTypes.js';

const DELIVERY_TIMEOUT_MS = 15_000;

interface AccessTokenCredential {
  getToken(scope: string): Promise<{ token: string } | null>;
}

type AccessTokenCredentialFactory = () => Promise<AccessTokenCredential>;

export class EntraAccessTokenProvider {
  private credentialPromise: Promise<AccessTokenCredential> | null = null;

  constructor(
    private readonly credentialFactory: AccessTokenCredentialFactory = async () => {
      const { DefaultAzureCredential } = await import('@azure/identity');
      return new DefaultAzureCredential();
    }
  ) {}

  async getToken(subscriber: ProductEventSubscriber): Promise<string> {
    const scope = subscriber.entraScope ?? (subscriber.entraAudience ? `${subscriber.entraAudience}/.default` : undefined);
    if (!scope) throw new Error(`Subscriber ${subscriber.key} is missing an Entra scope or audience.`);
    this.credentialPromise ??= this.credentialFactory();
    const credential = await this.credentialPromise;
    const token = await credential.getToken(scope);
    if (!token?.token) throw new Error(`Could not acquire Entra token for subscriber ${subscriber.key}.`);
    return token.token;
  }
}

@injectable()
export class ProductEventHttpDeliveryClient implements ProductEventDeliveryClient {
  private readonly entraTokens = new EntraAccessTokenProvider();

  async deliver(
    delivery: ProductEventDelivery,
    envelope: ProductEventEnvelope,
    subscriber: ProductEventSubscriber,
    signal?: AbortSignal
  ): Promise<void> {
    const deadline = AbortSignal.timeout(30_000);
    const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    cancellation.throwIfAborted();
    const body = JSON.stringify(envelope);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'billing-api-product-events',
      'x-billing-event-id': envelope.eventId
    };

    if (delivery.authMode === 'hmac') {
      const secret = subscriber.hmacSecret;
      if (!secret) throw new Error(`Subscriber ${subscriber.key} is missing an HMAC secret.`);
      const timestamp = new Date().toISOString();
      const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
      headers['x-billing-event-timestamp'] = timestamp;
      headers['x-billing-event-signature'] = `sha256=${signature}`;
    } else {
      const token = await abortable(this.entraTokens.getToken(subscriber), cancellation);
      headers.authorization = `Bearer ${token}`;
    }

    const response = await postJson(delivery.subscriberUrl, headers, body, DELIVERY_TIMEOUT_MS, cancellation);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`Subscriber returned HTTP ${response.statusCode}.`);
    }
  }
}

function postJson(urlString: string, headers: Record<string, string>, body: string, timeoutMs: number, signal: AbortSignal): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)({
      method: 'POST',
      signal,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      headers: {
        ...headers,
        'content-length': Buffer.byteLength(body).toString()
      }
    }, (response) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 65_536) {
          const error = new Error('Subscriber response exceeds the size limit.');
          reject(error);
          request.destroy(error);
          return;
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on('error', reject);
      response.on('end', () => resolve({
        statusCode: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`Product event subscriber request timed out after ${timeoutMs} ms.`));
    });
    request.on('error', reject);
    request.write(body);
    request.end();
  });
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
