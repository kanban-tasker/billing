import { once } from 'node:events';
import knex from 'knex';
import { ProviderEventDao } from '../../../src/modules/webhooks/infrastructure/persistence/ProviderEventDao.js';
import { ProviderEventExecutionContextImpl } from '../../../src/modules/webhooks/infrastructure/ProviderEventExecutionContextImpl.js';
import { UsageDao } from '../../../src/modules/usage/infrastructure/persistence/UsageDao.js';
const url = process.env.INTEGRITY_DATABASE_URL;
if (!url || !new URL(url).pathname.startsWith('/billing_integrity')) throw new Error('Disposable database required.');
const db = knex({ client: 'pg', connection: url, searchPath: [process.env.INTEGRITY_SCHEMA!] });
if (!process.send) throw new Error('IPC required for process recovery fixture.');
process.once('disconnect', () => process.exit(1));
await db.raw('SELECT 1');
const command = once(process, 'message');
process.send('ready');
if ((await command)[0] !== 'claim') throw new Error('Unexpected recovery fixture command.');
const claim = await new ProviderEventDao(db).claim(Number(process.env.INTEGRITY_EVENT_ID), 'webhook', false);
if (!claim) throw new Error('Event claim unavailable.');
await new ProviderEventExecutionContextImpl().run(claim, () => new UsageDao(db).grantCredits({
  productCode: 'test', billingAccountId: Number(process.env.INTEGRITY_ACCOUNT_ID), meterCode: 'credits',
  grantType: 'purchased_topup', amount: 100, sourceType: 'purchase', sourceId: 'killed-after-commit'
}));
process.send('committed');
// Remain alive until the harness kills this attempt, before event completion.
setInterval(() => {}, 1000);
