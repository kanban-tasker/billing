import { ProviderEventProcessor } from '../../application/ProviderEventProcessor.js';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../../di/types.js';
import { parseJson } from '../../../../db/knex.js';
import { badRequest } from '../../../../http/errors.js';
import type { MetricsService } from '../../../../metrics/MetricsService.js';
import { AppleTransactionService } from '../../../apple/application/AppleTransactionService.js';
import type { BillingProviderRegistry } from '../../../providers/domain/BillingProviderRegistry.js';
import type { ProviderEventRepository } from '../../domain/ProviderEventRepository.js';

type StoredAppleEvent = {
  notification?: Record<string, unknown>;
  providerEnvironment?: 'production' | 'sandbox';
};

@injectable()
export class AppleWebhookService {
  constructor(
    @inject(TYPES.ProviderEventRepository) private readonly events: ProviderEventRepository,
    @inject(TYPES.BillingProviderRegistry) private readonly providers: BillingProviderRegistry,
    @inject(TYPES.AppleTransactionService) private readonly appleTransactions: AppleTransactionService,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService,
    @inject(TYPES.ProviderEventProcessor) private readonly processor: ProviderEventProcessor
  ) {}

  async handle(payload: Buffer): Promise<{ received: true; duplicate?: true }> {
    const provider = this.providers.getProvider('apple');
    const event = await provider.verifyWebhook(payload, 'apple');
    const existing = await this.events.find('apple', event.providerEventId, event.providerEnvironment ?? undefined);
    if (existing) {
      if (String(existing.processing_status ?? existing.processingStatus) !== 'processed') {
        await this.processStoredEvent(Number(existing.id), 'webhook.retry');
        return { received: true };
      }
      this.metrics.recordWebhookEvent({ provider: 'apple', eventType: event.eventType, status: 'duplicate' });
      return { received: true, duplicate: true };
    }
    const eventRowId = await this.events.create({ provider: 'apple', providerEnvironment: event.providerEnvironment, providerEventId: event.providerEventId, eventType: event.eventType, payload: event.payload });
    await this.processStoredEvent(eventRowId, 'webhook');
    return { received: true };
  }

  async reprocess(providerEventRowId: number, triggeredBy = 'admin'): Promise<void> {
    await this.processStoredEvent(providerEventRowId, triggeredBy);
  }

  async reprocessFailed(): Promise<number> {
    const failed = await this.events.listFailed();
    let processed = 0;
    for (const row of failed) {
      if (row.provider !== 'apple') continue;
      await this.processStoredEvent(Number(row.id), 'admin.bulk');
      processed += 1;
    }
    return processed;
  }

  private async processStoredEvent(id: number, triggeredBy: string): Promise<void> {
    await this.processor.process(id, 'apple', triggeredBy, async row => {
      const event = parseJson<StoredAppleEvent>(row.payload_json, row.payload_json as StoredAppleEvent);
      if (!event.notification) badRequest('Stored Apple event is missing decoded notification.');
      const outcome = await this.appleTransactions.processNotification(event.notification as never);
      this.metrics.recordWebhookEvent({ provider: 'apple', eventType: String(event.notification.notificationType ?? 'UNKNOWN'), status: 'processed' });
      return outcome;
    });
  }
}
