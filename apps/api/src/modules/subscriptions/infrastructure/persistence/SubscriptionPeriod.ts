import type { Knex } from 'knex';

// Same end-exclusive period used by Billing status and checkout. SQLite may
// contain integer epochs or ISO timestamps. Comparing text to a numeric Date
// binding directly would treat every stored text timestamp as still current.
export function periodOpen(db: Knex, column: string, now: Date, blockInvalid = false): Knex.Raw {
  if (!String(db.client.config.client).includes('sqlite')) {
    return db.raw('(?? is null or ?? > ?)', [column, column, now]);
  }
  // Ownership conflicts must fail closed on an invalid date. Access queries
  // cannot use malformed dates as proof of an active period.
  return db.raw(`(:end: is null or coalesce(
    case when typeof(:end:) in ('integer', 'real') then
      case when :end: > 10000000000 then :end: else :end: * 1000 end
    else round((julianday(:end:) - 2440587.5) * 86400000) end > :now, :blockInvalid))`,
    { end: column, now: now.getTime(), blockInvalid: Number(blockInvalid) });
}
