import Metronome from '@metronome/sdk';
import { inject, injectable } from 'inversify';
import { configService } from '../../../../config.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { MetronomeWebhookDao } from '../persistence/MetronomeWebhookDao.js';

@injectable()
export class MetronomeWebhookService {
  private readonly client: Metronome | null;

  constructor(@inject(TYPES.MetronomeWebhookDao) private readonly webhooks: MetronomeWebhookDao) {
    const bearerToken = configService.getOptionalString('usage.metronome.bearerToken') || process.env.METRONOME_API_KEY || process.env.METRONOME_BEARER_TOKEN;
    this.client = bearerToken
      ? new Metronome({
        bearerToken,
        webhookSecret: configService.getOptionalString('usage.metronome.webhookSecret') || process.env.METRONOME_WEBHOOK_SECRET,
        baseURL: configService.getString('usage.metronome.baseUrl'),
        timeout: 20_000,
        maxRetries: 0,
        logLevel: 'warn'
      })
      : null;
  }

  async handle(payload: Buffer, headers: Record<string, string | string[] | undefined>): Promise<{ received: true; duplicate?: true }> {
    const webhookSecret = configService.getOptionalString('usage.metronome.webhookSecret') || process.env.METRONOME_WEBHOOK_SECRET;
    if (!webhookSecret) badRequest('Metronome webhook secret is not configured.');
    if (!this.client) badRequest('Metronome API token is not configured.');

    let event: Record<string, unknown>;
    try {
      event = this.client.webhooks.unwrap(payload.toString('utf8'), headers, webhookSecret) as Record<string, unknown>;
    } catch (error) {
      badRequest(error instanceof Error ? error.message : 'Invalid Metronome webhook signature.');
    }

    const notificationId = eventId(event);
    const existing = await this.webhooks.find(notificationId);
    if (existing) return { received: true, duplicate: true };

    await this.webhooks.create({
      notificationId,
      eventType: eventType(event),
      payload: event
    });
    return { received: true };
  }
}

function eventId(event: Record<string, unknown>): string {
  const id = event.id ?? event.notification_id ?? event.event_id;
  if (typeof id === 'string' && id.length > 0) return id;
  return `metronome:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

function eventType(event: Record<string, unknown>): string {
  const type = event.type ?? event.event_type ?? event.name;
  return typeof type === 'string' && type.length > 0 ? type : 'metronome.webhook';
}
