import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { TimelineDao } from '../../../timeline/infrastructure/persistence/TimelineDao.js';
import { BillingActivityDao } from '../../../billing-activity/infrastructure/persistence/BillingActivityDao.js';
import { BillingActivityRepositoryImpl } from '../../../billing-activity/infrastructure/persistence/BillingActivityRepositoryImpl.js';
import type { Chain, ApplePeriodFinancialEvent } from '../../domain/AppleRecoveryRepository.js';

export type AppleFinancialOutcome = 'active' | 'canceled' | 'expired' | 'competing_subscription' |
  'historical_period' | 'replacement_period' | 'unlinked';

export class AppleFinancialHistoryDao {
  constructor(private readonly db: Knex.Transaction) {}
  async record(chain: Chain, transaction: string, event: ApplePeriodFinancialEvent, account: number | null,
    outcome: AppleFinancialOutcome): Promise<void> {
    const review = outcome === 'competing_subscription';
    const dedupeKey = 'apple.financial:'+createHash('sha256').update(JSON.stringify([
      chain.productCode,chain.environment,transaction,event.state,event.signedAt,account])).digest('hex');
    const summary = review ? 'Apple refund reversed; existing subscription retained. Access restoration needs review.' :
      'Apple '+event.state+' financial event processed for '+outcome.replaceAll('_',' ')+'.';
    const shared = {productCode:chain.productCode,billingAccountId:account,provider:'apple' as const,
      eventType:review ? 'apple.refund_reversal.review_required' : 'apple.'+event.state,
      relatedResourceType:'apple_transaction',relatedResourceId:transaction,
      severity:review ? 'warning' as const : 'info' as const,
      metadata:{outcome,state:event.state,providerEnvironment:chain.environment,signedAt:event.signedAt,
        notificationId:event.eventId}};
    await new TimelineDao(this.db).append({...shared,category:'refund',summary,deduplicationKey:dedupeKey});
    await new BillingActivityRepositoryImpl(new BillingActivityDao(this.db)).record({...shared,dedupeKey,
      activityType:'refund',title:summary,summary,status:review ? 'manual_review' : 'processed'});
  }
}
