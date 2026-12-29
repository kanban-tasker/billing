import { createHash } from 'node:crypto';
import { parseJson } from '../knex.js';
import { toIso } from '../../modules/shared/mappers.js';
import type { Knex } from 'knex';

const tokens = 'billing_google_play_purchase_tokens';
const checkpoints = 'billing_google_play_void_sweeps';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable(tokens, table => {
    table.string('reported_state', 64).nullable();
    table.integer('reported_revision').notNullable().defaultTo(0);
  });
  await db.schema.createTable(checkpoints, table => {
    table.string('package_name', 255).primary();
    table.bigInteger('covered_through_ms').notNullable();
  });
  await seedReportedStates(db);
}

// Seed from the already reported activity and its matching ledger. Merely observing a token
// before a crash does not establish that fulfillment or reporting succeeded.
async function seedReportedStates(db: Knex): Promise<void> {
  let after = 0;
  for (;;) {
    const rows = await db(tokens + ' as t')
      .join('billing_activity_events as a', function () {
        this.on('a.provider_resource_id', 't.purchase_token_hash').andOn('a.product_code', 't.product_code')
          .andOn('a.billing_account_id', 't.billing_account_id');
      })
      .whereRaw(`a.dedupe_key = case t.product_type
        when 'one_time' then 'google_play:payment:google_play.purchase.verified:'
        when 'subscription' then 'google_play:subscription:google_play.subscription.verified:'
        end || t.purchase_token_hash`)
      .where('t.id', '>', after).where('t.fulfillment_status', 'completed').where('a.provider', 'google_play')
      .whereIn('a.event_type', ['google_play.subscription.verified', 'google_play.purchase.verified'])
      .select('t.id', 't.purchase_token_hash', 't.product_code', 't.provider_environment', 't.billing_account_id',
        'a.event_type', 'a.summary', 'a.related_resource_id', 'a.metadata_json')
      .orderBy('t.id').limit(250);
    if (!rows.length) return;
    for (const row of rows) {
      after = Number(row.id);
      const owner = { product_code: row.product_code, billing_account_id: row.billing_account_id,
        provider: 'google_play', provider_environment: row.provider_environment };
      let fields: unknown[];
      if (row.event_type === 'google_play.purchase.verified') {
        const purchase = await db('billing_purchases').where({ ...owner,
          provider_checkout_session_id: row.purchase_token_hash, status: 'completed' }).first();
        if (!purchase || String(purchase.id) !== row.related_resource_id) continue;
        fields = [purchase.plan_code, Number(purchase.id), purchase.status];
      } else {
        const sub = await db('billing_subscriptions').where({ ...owner, provider_subscription_id: row.purchase_token_hash }).first();
        if (!sub) continue;
        const ledger = parseJson<Record<string, unknown> | null>(sub.metadata_json, null);
        const activity = parseJson<Record<string, unknown> | null>(row.metadata_json, null);
        if (!ledger || !activity || activity.rawProviderStatus !== sub.raw_provider_status) continue;
        if (row.summary !== `Google Play subscription ${sub.status} for ${sub.plan_code}.` ||
            ['purchaseState', 'rawProviderStatus', 'expiryTime', 'cancelAtPeriodEnd'].some(key => ledger[key] !== activity[key]) ||
            !ledger.currentPeriodKey) continue;
        fields = [sub.plan_code, sub.status, sub.raw_provider_status, ledger.currentPeriodKey,
          sub.current_period_end == null ? null : toIso(sub.current_period_end), Boolean(sub.cancel_at_period_end)];
      }
      const state = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
      await db(tokens).where({ id: row.id }).update({ reported_state: state, reported_revision: 1 });
    }
  }
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable(checkpoints);
  await db.schema.alterTable(tokens, table => {
    table.dropColumns('reported_state', 'reported_revision');
  });
}
