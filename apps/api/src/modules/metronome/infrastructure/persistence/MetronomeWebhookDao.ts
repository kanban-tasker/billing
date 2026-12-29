import type { Knex } from 'knex';
import { inject, injectable } from 'inversify';
import { stringifyJson } from '../../../../db/knex.js';
import { TYPES } from '../../../../di/types.js';

@injectable()
export class MetronomeWebhookDao {
  constructor(@inject(TYPES.Knex) private readonly db: Knex) {}

  find(notificationId: string): Promise<Record<string, unknown> | undefined> {
    return this.db('billing_metronome_webhook_events').where({ notification_id: notificationId }).first();
  }

  async create(input: { notificationId: string; eventType: string; payload: unknown }): Promise<void> {
    await this.db('billing_metronome_webhook_events').insert({
      notification_id: input.notificationId,
      event_type: input.eventType,
      payload_json: stringifyJson(input.payload),
      processing_status: 'processed',
      processed_at: this.db.fn.now()
    }).onConflict('notification_id').ignore();
  }
}
