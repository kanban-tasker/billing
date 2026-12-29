import 'reflect-metadata';
import knex from 'knex';
import { UsageDao } from '../../../dist/modules/usage/infrastructure/persistence/UsageDao.js';
import { UsageRepositoryImpl } from '../../../dist/modules/usage/infrastructure/persistence/UsageRepositoryImpl.js';
import { UsageOutboxService } from '../../../dist/modules/usage/application/UsageOutboxService.js';
import { MetronomeUsageSink } from '../../../dist/modules/usage/infrastructure/metronome/MetronomeUsageSink.js';

const url = process.env.INTEGRITY_DATABASE_URL;
const schema = process.env.METRONOME_ACCEPTANCE_SCHEMA;
if (!url || !new URL(url).pathname.startsWith('/billing_integrity') || !/^metronome_[a-f0-9]+$/.test(schema ?? '')) {
  throw new Error('Disposable Metronome acceptance database required.');
}
const db = knex({ client: 'pg', connection: url, searchPath: [schema], pool: { min: 0, max: 2 } });
const provider = new MetronomeUsageSink();
const sink = {
  sink: 'metronome',
  async exportEvent(event, signal) {
    await provider.exportEvent(event, signal);
    if (process.env.METRONOME_ACCEPTANCE_LOSE_RESPONSE === 'true') {
      process.send?.({ kind: 'provider-accepted', eventId: event.id });
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
  }
};
const service = new UsageOutboxService(new UsageRepositoryImpl(new UsageDao(db)), sink, {
  enabled: true, defaultMeter: 'ai_credits', reservationTtlSeconds: 300,
  metronomeIngestBatchSize: 10, metronomeFlushIntervalMs: 5000, retryBackoffMs: 50
}, { info() {}, warn() {}, error() {}, debug() {} }, { durationMs: 3000, renewalMs: 500 });
try {
  const result = await service.exportDue();
  process.send?.({ kind: 'completed', ...result });
} finally {
  await db.destroy();
  process.disconnect?.();
}
