import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { SANDBOX_RECHECK_WINDOW_MS } from '../../domain/AppleSubscriptionObservation.js';
import type { AppleStatusQueue, AppleStatusTarget } from '../../domain/AppleStatusQueue.js';
import type { BillingJob } from '../../../jobs/domain/JobQueue.js';
import { WorkLeaseDao } from '../../../jobs/infrastructure/persistence/WorkLeaseDao.js';
import { JobDao } from '../../../jobs/infrastructure/persistence/JobDao.js';

const JOB = 'apple.subscription-status';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
type Environment = AppleStatusTarget['environment'];

export class AppleStatusQueueDao implements AppleStatusQueue {
  private readonly prefix: string;

  constructor(private readonly db: Knex, private readonly queue: string) {
    this.prefix = 'apple-status:' + createHash('sha256').update(queue).digest('hex') + ':';
  }

  private candidates(db: Knex, environments: Environment[], now: Date) {
    const end = new WorkLeaseDao(db).timestampExpression('s.current_period_end');
    return db('billing_subscriptions as s')
      .join('billing_accounts as a', 'a.id', 's.billing_account_id')
      .whereRaw('?? = ??', ['a.product_code', 's.product_code'])
      .whereNull('a.deleted_at').whereNull('a.deletion_requested_at').whereNull('a.deletion_operation_id')
      .where('s.provider', 'apple').whereIn('s.provider_environment', environments)
      .whereNotNull('s.provider_subscription_id').whereNot('s.provider_subscription_id', '')
      .where(sub => {
        sub.whereIn('s.status', ['active', 'trialing', 'past_due']);
        // Continue looking for a late renewal or billing recovery after expiration.
        sub.orWhere(recent => {
          recent.where('s.status', 'canceled').where(scope => {
            scope.where(s => { s.where('s.provider_environment', 'sandbox').where(end, '>=', new Date(+now - SANDBOX_RECHECK_WINDOW_MS)); });
            scope.orWhere(s => { s.where('s.provider_environment', 'production').where(end, '>=', new Date(+now - 60 * 24 * HOUR)); });
          });
        });
      });
  }

  private due(clock: WorkLeaseDao, now: Date) {
    const last = clock.timestampExpression('j.updated_at');
    const end = clock.timestampExpression('s.current_period_end');
    return (q: Knex.QueryBuilder) => {
      q.whereNull('j.id');
      q.orWhere(f => { f.where('j.status', 'failed')
        .where(last, '<=', new Date(+now - 15 * MINUTE)).where('j.run_after', '<=', now); });
      q.orWhere(done => {
        done.where('j.status', 'completed').where(due => {
          // Recheck on the first sweep after the current period ends even when
          // a scheduled check ran just before that boundary.
          due.where(b => { b.where(end, '<=', now).where(last, '<', end); });
          // Keep checking unresolved history without the accelerated Sandbox cadence.
          due.orWhere(s => {
            s.where('s.provider_environment', 'sandbox').where(last, '<=', new Date(+now - 5 * MINUTE))
              .where(period => { period.whereNull('s.current_period_end').orWhere(end, '>=', new Date(+now - SANDBOX_RECHECK_WINDOW_MS)); });
          });
          due.orWhere(last, '<=', new Date(+now - 6 * HOUR));
          due.orWhere(r => { r.where(end, '<=', now).where(end, '>=', new Date(+now - HOUR))
            .whereNot('s.status', 'canceled').where(last, '<=', new Date(+now - 2 * MINUTE)); });
        });
      });
    };
  }

  // One durable, recurring queue slot per subscription. A scanner never replaces
  // a queued, leased or retrying job. Managed rollbacks need no new schema.
  async schedule(environments: Environment[], limit: number): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid Apple reconciliation batch size.');
    if (!environments.length) return 0;
    return this.db.transaction(async tx => {
      const clock = new WorkLeaseDao(tx);
      await clock.assertExecutionAuthority();
      const now = await clock.now();
      const slots = await this.candidates(tx, environments, now)
        .leftJoin('billing_jobs as j', 'j.job_id', tx.raw('(? || cast(?? as text))', [this.prefix, 's.id']))
        .where(this.due(clock, now))
        // A completed slot ages even if another subscription continually fails.
        .orderByRaw('case when ?? is null then 0 else 1 end', ['j.id'])
        .orderBy('j.updated_at').orderBy('s.id').limit(limit)
        .select('s.id', 'j.status as prior');
      const jobs = new JobDao(tx);
      for (const slot of slots) {
        const id = Number(slot.id);
        if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid subscription record.');
        const jobId = this.prefix + id;
        if (slot.prior == null) {
          await jobs.enqueue(this.queue, { jobId, jobType: JOB, payload: { subscriptionId: id }, maxAttempts: 3 });
        } else {
          const rearm = tx('billing_jobs as j')
            .where({ job_id: jobId, queue_name: this.queue, job_type: JOB, status: slot.prior })
            .whereExists(tx('billing_subscriptions as s').select('s.id').where('s.id', id)
              .where(this.due(clock, now)));
          await rearm
            .update({ status: 'queued', attempts: 0, completed_at: null, last_error: null, run_after: now, updated_at: now });
        }
      }
      return slots.length;
    });
  }

  async target(job: BillingJob, environments: Environment[]): Promise<AppleStatusTarget | null> {
    const id = (job.payload as {subscriptionId?: unknown} | null)?.subscriptionId;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || job.jobType !== JOB ||
        job.jobId !== this.prefix + id || job.queueName !== this.queue) throw new Error('Invalid Apple status job.');
    // Load the chain server-side after claim. Jobs contain no Apple identifiers or signed receipts.
    const now = await new WorkLeaseDao(this.db).now();
    const row = await this.candidates(this.db, environments, now).where('s.id', id)
      .first('s.product_code', 's.billing_account_id', 's.provider_subscription_id', 's.provider_environment');
    if (!row) return null;
    return { productCode: row.product_code, billingAccountId: Number(row.billing_account_id),
      chainId: row.provider_subscription_id, environment: row.provider_environment };
  }
}
