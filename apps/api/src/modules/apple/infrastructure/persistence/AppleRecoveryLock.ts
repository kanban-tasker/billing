import type { Knex } from 'knex';
import type { Chain } from '../../domain/AppleRecoveryRepository.js';

// Serialize ordinary fulfillment, recovery and financial notifications before
// reading or changing subscription ownership, period benefits or refund markers.
export async function lockAppleRecoveryChain(db: Knex.Transaction, chain: Chain): Promise<void> {
  if (db.client.config.client === 'pg')
    await db.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))',
      [JSON.stringify(['apple-recovery', chain.productCode, chain.environment, chain.chainId])]);
}
