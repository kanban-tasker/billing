import type { Knex } from 'knex';
import { parseJson } from '../../../../db/knex.js';
import { conflict, HttpError } from '../../../../http/errors.js';
import { classifySubscriptionCreditGrant, subscriptionCreditSourceId } from '../../../usage/domain/SubscriptionCreditSourceIdentity.js';
import type { Chain } from '../../domain/AppleRecoveryRepository.js';

// Read-only lookup; mutation callers hold the chain/account transaction.
export class ApplePeriodCreditDao {
  constructor(private readonly db: Knex | Knex.Transaction) {}

  async sourceId(chain: Chain, account: number, start: number): Promise<string | undefined> {
    const grant=await this.find(chain,account,start);
    return grant ? String(grant.source_id) : undefined;
  }

  async find(chain: Chain, account: number, start: number): Promise<Record<string,unknown> | undefined> {
    return (await this.findMany(chain,[start],account)).get(start);
  }

  async available(chain: Chain, account: number, starts: readonly number[]): Promise<boolean> {
    try {
      const grants=await this.findMany(chain,starts);
      return [...grants.values()].every(row=>Number(row.billing_account_id)===account && ['active','expired'].includes(String(row.status)));
    } catch (error) {
      if (error instanceof HttpError && error.code==='apple_recovery_review_required') return false;
      throw error;
    }
  }

  async findMany(chain: Chain, starts: readonly number[], account?: number): Promise<Map<number,Record<string,unknown>>> {
    const found=new Map<number,Record<string,unknown>>();
    for (let offset=0;offset<starts.length;offset+=200) {
      const aliases=this.aliases(chain,starts.slice(offset,offset+200));
      for (const row of await this.read(chain,aliases,account)) {
        if (!this.matches(chain,row)) continue;
        const start=aliases.get(String(row.source_id))!;
        if (found.has(start)) conflict('Apple period has conflicting credit identities.','apple_recovery_review_required');
        found.set(start,row);
      }
    }
    return found;
  }

  private aliases(chain: Chain, starts: readonly number[]): Map<string,number> {
    const identity={provider:'apple',providerEnvironment:chain.environment,providerSubscriptionId:chain.chainId};
    return new Map(starts.flatMap(start=>{
      const periodKey=new Date(start).toISOString();
      return [[subscriptionCreditSourceId({...identity,periodKey}),start],['apple:'+chain.chainId+':'+periodKey,start]] as [string,number][];
    }));
  }

  private async read(chain: Chain, aliases: Map<string,number>, account?: number): Promise<Record<string,unknown>[]> {
    const query=this.db('billing_credit_grants').where({product_code:chain.productCode,
      source_provider:'apple',source_type:'subscription',grant_type:'monthly_subscription'}).whereIn('source_id',[...aliases.keys()]);
    if (account!==undefined) query.where({billing_account_id:account});
    return query;
  }

  private matches(chain: Chain, row: Record<string,unknown>): boolean {
    const metadata=parseJson<Record<string,unknown>>(row.metadata_json,{});
    const classification=classifySubscriptionCreditGrant({provider:'apple',providerEnvironment:chain.environment,
      providerSubscriptionId:chain.chainId,sourceProvider:'apple',sourceId:String(row.source_id),metadata});
    if (classification === 'canonical' || classification === 'legacy') return true;
    if (classification === 'ambiguous_legacy' && !['sandbox','production'].includes(String(metadata.providerEnvironment)))
      conflict('Legacy Apple credit environment requires review.','apple_recovery_review_required');
    return false;
  }
}
