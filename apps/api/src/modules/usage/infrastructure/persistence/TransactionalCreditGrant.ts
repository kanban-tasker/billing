import type { Knex } from 'knex';
import type { UsageGrantInput } from '../../application/UsageDtos.js';
import { creditGrantActivity, creditGrantTimeline } from '../../application/CreditGrantHistory.js';
import { UsageDao } from './UsageDao.js';
import { toCreditGrant } from './UsageMappers.js';
import { BillingActivityDao } from '../../../billing-activity/infrastructure/persistence/BillingActivityDao.js';
import { BillingActivityRepositoryImpl } from '../../../billing-activity/infrastructure/persistence/BillingActivityRepositoryImpl.js';
import { TimelineDao } from '../../../timeline/infrastructure/persistence/TimelineDao.js';

export async function grantCreditsWithHistory(db: Knex.Transaction, input: UsageGrantInput) {
  const grant = toCreditGrant(await new UsageDao(db).grantCredits(input));
  await new BillingActivityRepositoryImpl(new BillingActivityDao(db)).record(creditGrantActivity(grant));
  await new TimelineDao(db).appendForResourceOnce(creditGrantTimeline(grant));
  return grant;
}
