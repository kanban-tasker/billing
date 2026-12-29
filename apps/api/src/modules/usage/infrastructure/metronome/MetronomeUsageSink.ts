import { UsageExportError } from '../../domain/UsageExportError.js';
import Metronome from '@metronome/sdk';
import type { UsageEventDto } from '@billing/types';
import { injectable } from 'inversify';
import { configService } from '../../../../config.js';
import type { UsageMeteringSink } from '../../domain/UsageMeteringSink.js';

@injectable()
export class MetronomeUsageSink implements UsageMeteringSink {
  readonly sink = 'metronome' as const;
  private readonly client: Metronome;

  constructor() {
    this.client = new Metronome({
      bearerToken:
        configService.getOptionalString('usage.metronome.bearerToken') ||
        process.env.METRONOME_API_KEY ||
        process.env.METRONOME_BEARER_TOKEN,
      baseURL: configService.getString('usage.metronome.baseUrl'),
      timeout: 20_000,
      maxRetries: 0,
      logLevel: 'off'
    });
  }

  async exportEvent(event: UsageEventDto, signal?: AbortSignal): Promise<void> {
    try {
      await this.client.v1.usage.ingest(
        {
          usage: [
            {
              transaction_id: event.id,
              customer_id: `${event.productCode}:${event.externalAccountId ?? event.billingAccountId}`,
              timestamp: event.occurredAt,
              event_type: 'ai_action',
              properties: stringifyProperties({
                ...objectMetadata(event.metadata),
                product_code: event.productCode,
                account_id: event.externalAccountId ?? String(event.billingAccountId),
                meter: event.meterCode,
                feature: event.featureKey,
                credits: event.quantity,
                model: event.model,
                input_tokens: event.inputTokens,
                cached_input_tokens: event.cachedInputTokens,
                cache_write_tokens: event.cacheWriteTokens,
                output_tokens: event.outputTokens,
                pricing_policy_version: event.pricingPolicyVersion,
                provider_request_id: event.providerRequestId
              })
            }
          ]
        },
        signal ? { signal } : undefined
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw exportError(error);
    }
  }
}

function exportError(error: unknown): UsageExportError {
  if (!(error instanceof Metronome.APIError)) return new UsageExportError(true);
  const status = error.status;
  const retryable = status === undefined || status === 429 || status >= 500;
  const value = error.headers?.get('retry-after');
  let retryAfterMs = 0;
  if (value) {
    const seconds = Number(value);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
    if (Number.isFinite(delay)) retryAfterMs = Math.max(0, Math.min(30 * 86400_000, delay));
  }
  return new UsageExportError(retryable, retryAfterMs);
}

function stringifyProperties(input: Record<string, unknown>): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    output[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return output;
}

function objectMetadata(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
