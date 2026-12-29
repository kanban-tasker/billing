import type { Knex } from 'knex';
import type { PostgresRateLimitExecutor } from './PostgresRateLimitExecutor.js';
import { RateLimitStoreUnavailable } from './RateLimitCounter.js';
import { RATE_LIMIT_BUDGETS } from './RateLimitConfiguration.js';

const COUNTERS = 'rate_limit_counters';
const CAPACITY = 'rate_limit_partitions';
const CONFIGURATION = 'runtime_shared_state';

export interface RateLimitWindow {
  totalHits: number;
  remainingMs: number;
}

export interface StoredRateLimitConfiguration {
  fingerprint: string;
  storage: string;
  namespace: string;
}

const RECOVERY_MS = 60000;
type CounterRow = { hits: string; remaining_ms: string | number; state?: string; clock_at?: Date };
type CounterUpdate = { window: RateLimitWindow } | { clock: Date } | undefined;
type PartitionHealth = { ready: boolean; reclaimed: number };
type CounterRetryBudget = { available: boolean };

export class PostgresRateLimitDao {
  constructor(
    private readonly db: Knex,
    private readonly executor: PostgresRateLimitExecutor,
    private readonly namespace: string,
    private readonly maxPartitions = 131072
  ) {}

  async register(fingerprint: string, storage: string): Promise<void> {
    await this.executor.run(async signal => {
      signal.throwIfAborted();
      await this.db(CONFIGURATION).insert({ id: 1, fingerprint, storage, namespace: this.namespace })
        .onConflict('id').ignore();

      signal.throwIfAborted();
      await this.assertConfiguration(fingerprint);
    });
  }

  configuration(): Promise<StoredRateLimitConfiguration | undefined> {
    return this.executor.run(async signal => {
      signal.throwIfAborted();
      return this.db(CONFIGURATION).where({ id: 1 }).first('fingerprint', 'storage', 'namespace');
    });
  }

  configure(expected: string, fingerprint: string, storage: string): Promise<void> {
    return this.executor.run(async signal => this.db.transaction(async transaction => {
      const current: StoredRateLimitConfiguration | undefined = await transaction(CONFIGURATION)
        .where({ id: 1 }).forUpdate().first();
      if (current?.fingerprint !== expected) throw new RateLimitStoreUnavailable();

      signal.throwIfAborted();
      const active = await transaction(COUNTERS).where({ namespace: current.namespace })
        .where('reset_at', '>', transaction.raw('clock_timestamp()')).first('digest');
      if (active) throw new RateLimitStoreUnavailable();

      signal.throwIfAborted();
      if (current.namespace !== this.namespace) await this.requireEmptyNamespace(transaction, current.namespace);
      await transaction(CONFIGURATION).where({ id: 1 }).update({ fingerprint, storage, namespace: this.namespace,
        configured_at: transaction.raw('clock_timestamp()') });
    }));
  }

  verifyCapabilities(fingerprint: string): Promise<void> {
    return this.executor.run(async signal => {
      signal.throwIfAborted();
      await this.assertConfiguration(fingerprint);
      await this.assertRuntimePermissions();

      await this.db(CAPACITY).select('namespace', 'budget', 'occupied', 'maximum', 'window_ms', 'clock_at',
        'server_started_at', 'recovery_until', 'damaged').limit(1);
      await this.db(COUNTERS).select('namespace', 'budget', 'digest', 'hits', 'reset_at', 'clock_at').limit(1);
    });
  }

  async prepare(): Promise<void> {
    for (const budget of RATE_LIMIT_BUDGETS) {
      await this.prepareBudget(budget, RECOVERY_MS);
    }
  }

  private prepareBudget(budget: string, windowMs: number, detectedClock?: Date): Promise<PartitionHealth> {
    return this.executor.run(async signal => {
      signal.throwIfAborted();
      const result = await this.db.raw<{ rows: PartitionHealth[] }>(
        `SELECT * FROM billing_rate_limit_prepare_partition(
          ?::pg_catalog.text, ?::pg_catalog.text, ?::pg_catalog.int4,
          ?::pg_catalog.int4, ?::pg_catalog.timestamptz)`,
        [this.namespace, budget, this.maxPartitions, windowMs, detectedClock ?? null]);
      return result.rows[0]!;
    });
  }

  async probe(fingerprint: string): Promise<void> {
    await this.verifyCapabilities(fingerprint);

    const states = await this.partitionStates();
    if (states.length !== RATE_LIMIT_BUDGETS.length) await this.prepare();

    for (const state of states) {
      if (state.recover) {
        await this.prepareBudget(state.budget, RECOVERY_MS, state.clock ?? undefined);
      }
    }

    const checked = await this.partitionStates();
    if (checked.length !== RATE_LIMIT_BUDGETS.length || checked.some(state => !state.ready)) {
      throw new RateLimitStoreUnavailable();
    }
  }

  private partitionStates(): Promise<Array<{ budget: string; ready: boolean; recover: boolean; clock: Date | null }>> {
    return this.executor.run(async () => {
      const result = await this.db.raw<{ rows: Array<{ budget: string; ready: boolean; recover: boolean; clock: Date | null }> }>(
        `WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now)
         SELECT budget, NOT damaged AND recovery_until <= moment.now
           AND clock_at <= moment.now AND server_started_at = pg_postmaster_start_time()
           AND maximum = ? AND window_ms = ? AS ready,
         (damaged AND recovery_until <= moment.now) OR clock_at > moment.now
           OR server_started_at <> pg_postmaster_start_time() AS recover,
         CASE WHEN clock_at > moment.now THEN clock_at ELSE NULL END AS clock
         FROM ${CAPACITY} CROSS JOIN moment WHERE namespace = ?`, [this.maxPartitions, RECOVERY_MS, this.namespace]);
      return result.rows;
    });
  }

  increment(budget: string, digest: string, windowMs: number): Promise<RateLimitWindow> {
    return this.executor.run(async signal => {
      const retry = { available: this.db.isTransaction !== true };
      const existing = await this.counterStatement(() => this.update(this.db, budget, digest, windowMs), signal, retry);
      if (existing && 'window' in existing) return existing.window;

      signal.throwIfAborted();
      const result = await this.counterStatement(() => this.db.raw<{ rows: CounterRow[] }>(
        `SELECT * FROM billing_rate_limit_admit_counter(
          ?::pg_catalog.text, ?::pg_catalog.text, ?::pg_catalog.text,
          ?::pg_catalog.int4, ?::pg_catalog.int4, ?::pg_catalog.timestamptz)`,
        [this.namespace, budget, digest, this.maxPartitions, windowMs,
          existing && 'clock' in existing ? existing.clock : null]), signal, retry);
      // Persist a loss/restart/clock marker before surfacing unavailable.
      if (!result.rows[0]) throw new RateLimitStoreUnavailable();
      return window(result.rows[0]);
    });
  }

  private async counterStatement<T>(statement: () => PromiseLike<T>, signal: AbortSignal,
    retry: CounterRetryBudget): Promise<T> {
    signal.throwIfAborted();
    try {
      return await statement();
    } catch (error) {
      if (!retry.available || !directLockTimeout(error)) throw error;
      retry.available = false;
      // A direct server 55P03 confirms statement rollback, but its retired
      // transport may still hold protocol debt after Knex unwinds the rejection.
      await this.executor.settleFailedStatement();
      signal.throwIfAborted();
      return statement();
    }
  }

  decrement(budget: string, digest: string): Promise<void> {
    return this.executor.run(async signal => {
      signal.throwIfAborted();
      await this.db.raw(
        `WITH locked AS MATERIALIZED (
           SELECT namespace, budget, digest, hits, reset_at FROM ${COUNTERS}
           WHERE namespace = ? AND budget = ? AND digest = ? FOR UPDATE
         ), moment AS MATERIALIZED (SELECT locked.*, clock_timestamp() AS now FROM locked)
         UPDATE ${COUNTERS} AS counters SET hits = greatest(moment.hits - 1, 0)
         FROM moment WHERE counters.namespace = moment.namespace AND counters.budget = moment.budget
           AND counters.digest = moment.digest AND moment.reset_at > moment.now`,
        [this.namespace, budget, digest]
      );
    });
  }

  resetKey(budget: string, digest: string): Promise<void> {
    return this.executor.run(async signal => {
      signal.throwIfAborted();
      const result = await this.db.raw<{ rows: Array<{ reset: boolean }> }>(
        `SELECT billing_rate_limit_reset_counter(
          ?::pg_catalog.text, ?::pg_catalog.text, ?::pg_catalog.text, ?::pg_catalog.int4) AS reset`,
        [this.namespace, budget, digest, this.maxPartitions]);
      if (!result.rows[0]?.reset) throw new RateLimitStoreUnavailable();
    });
  }

  cleanup(budget: string, limit = 500): Promise<number> {
    return this.executor.run(async signal => {
      signal.throwIfAborted();
      const result = await this.db.raw<{ rows: Array<{ removed: number }> }>(
        `SELECT billing_rate_limit_cleanup_partition(
          ?::pg_catalog.text, ?::pg_catalog.text, ?::pg_catalog.int4, ?::pg_catalog.int4) AS removed`,
        [this.namespace, budget, this.maxPartitions, limit]);
      return result.rows[0]!.removed;
    });
  }

  async cleanupNext(limit = 500): Promise<number> {
    const budget = await this.executor.run(async signal => {
      signal.throwIfAborted();
      const row: { budget: string } | undefined = await this.db(COUNTERS).where({ namespace: this.namespace })
        .where('reset_at', '<=', this.db.raw('clock_timestamp()')).orderBy('reset_at').first('budget');
      return row?.budget;
    });
    return budget ? this.cleanup(budget, limit) : 0;
  }

  private async assertConfiguration(fingerprint: string): Promise<void> {
    const row: { fingerprint: string } | undefined = await this.db(CONFIGURATION).where({ id: 1 }).first('fingerprint');
    if (row?.fingerprint !== fingerprint) throw new RateLimitStoreUnavailable();
  }

  private async assertRuntimePermissions(): Promise<void> {
    // A comma-separated PostgreSQL privilege string accepts any privilege, not
    // all of them. Check each required privilege without writing probe counters.
    const result = await this.db.raw<{ rows: Array<{ allowed: boolean }> }>(
      `SELECT bool_and(has_schema_privilege(current_user, relation.relnamespace, 'USAGE')
         AND has_table_privilege(current_user, required.relation, permission.name)) AS allowed
       FROM (VALUES
         (?::regclass, ARRAY['SELECT', 'INSERT']::text[]),
         (?::regclass, ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[]),
         (?::regclass, ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']::text[])
       ) AS required(relation, permissions)
       JOIN pg_class AS relation ON relation.oid = required.relation
       CROSS JOIN LATERAL unnest(required.permissions) AS permission(name)`,
      [CONFIGURATION, CAPACITY, COUNTERS]
    );
    if (result.rows[0]?.allowed !== true) throw new RateLimitStoreUnavailable();

    await this.assertRoutineCapabilities();
  }

  private async assertRoutineCapabilities(): Promise<void> {
    const functions = await this.db.raw<{ rows: Array<{ allowed: boolean }> }>(
      `WITH expected(name, arguments, result_type, returns_set, output_names, output_types) AS (VALUES
         ('lock_partition', 'pg_catalog.text,pg_catalog.text,pg_catalog.int4,pg_catalog.int4', '@partition', false, ARRAY[]::text[], ARRAY[]::text[]),
         ('observe_counters', 'pg_catalog.text,pg_catalog.text,pg_catalog.int4', 'pg_catalog.record', true,
           ARRAY['observed_count','observed_clock','observed_reset'], ARRAY['pg_catalog.int4','pg_catalog.timestamptz','pg_catalog.timestamptz']),
         ('mark_recovery', 'pg_catalog.text,pg_catalog.text,pg_catalog.timestamptz', 'pg_catalog.void', false, ARRAY[]::text[], ARRAY[]::text[]),
         ('prune_expired', 'pg_catalog.text,pg_catalog.text,pg_catalog.int4', 'pg_catalog.int4', false, ARRAY[]::text[], ARRAY[]::text[]),
         ('recover_partition', 'pg_catalog.text,pg_catalog.text,@partition,pg_catalog.int4', 'pg_catalog.record', true,
           ARRAY['ready','reclaimed'], ARRAY['pg_catalog.bool','pg_catalog.int4']),
         ('inspect_partition', 'pg_catalog.text,pg_catalog.text,@partition,pg_catalog.timestamptz,pg_catalog.int4', 'pg_catalog.record', true,
           ARRAY['ready','reclaimed'], ARRAY['pg_catalog.bool','pg_catalog.int4']),
         ('prepare_partition', 'pg_catalog.text,pg_catalog.text,pg_catalog.int4,pg_catalog.int4,pg_catalog.timestamptz', 'pg_catalog.record', true,
           ARRAY['ready','reclaimed'], ARRAY['pg_catalog.bool','pg_catalog.int4']),
         ('admit_counter', 'pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.int4,pg_catalog.int4,pg_catalog.timestamptz', 'pg_catalog.record', true,
           ARRAY['hits','remaining_ms'], ARRAY['pg_catalog.int8','pg_catalog.numeric']),
         ('reset_counter', 'pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.int4', 'pg_catalog.bool', false, ARRAY[]::text[], ARRAY[]::text[]),
         ('cleanup_partition', 'pg_catalog.text,pg_catalog.text,pg_catalog.int4,pg_catalog.int4', 'pg_catalog.int4', false, ARRAY[]::text[], ARRAY[]::text[])
       ), resolved AS (
         SELECT expected.*, to_regprocedure(format('%I.%I(%s)', current_schema(), 'billing_rate_limit_' || name,
             replace(arguments, '@partition', format('%I.%I', current_schema(), 'rate_limit_partitions')))) AS routine_id,
           to_regtype(replace(result_type, '@partition', format('%I.%I', current_schema(), 'rate_limit_partitions'))) AS result_id
         FROM expected
       )
       SELECT bool_and(coalesce(routine.oid IS NOT NULL AND routine.prokind = 'f'
         AND NOT routine.prosecdef AND routine.provolatile = 'v'
         AND NOT routine.proisstrict AND routine.proparallel = 'u'
         AND routine.proconfig = ARRAY['search_path=pg_catalog']::text[]
         AND routine.provariadic = 0 AND routine.pronargdefaults = 0
         AND NOT EXISTS (SELECT 1 FROM pg_proc AS overload
           WHERE overload.pronamespace = routine.pronamespace AND overload.proname = routine.proname
             AND overload.oid <> routine.oid)
         AND has_function_privilege(current_user, routine.oid, 'EXECUTE')
         AND routine.prorettype = resolved.result_id AND routine.proretset = resolved.returns_set
         AND ARRAY(SELECT argument.name FROM unnest(routine.proargnames, routine.proargmodes)
           WITH ORDINALITY AS argument(name, mode, position) WHERE argument.mode <> 'i' ORDER BY position) = resolved.output_names
         AND ARRAY(SELECT argument.type FROM unnest(routine.proallargtypes, routine.proargmodes)
           WITH ORDINALITY AS argument(type, mode, position) WHERE argument.mode <> 'i' ORDER BY position)
           = ARRAY(SELECT to_regtype(type)::oid FROM unnest(resolved.output_types) WITH ORDINALITY AS expected_type(type, position) ORDER BY position)
         AND ARRAY(SELECT argument.mode FROM unnest(routine.proargmodes) WITH ORDINALITY AS argument(mode, position)
           WHERE argument.mode <> 'i' ORDER BY position)
           = array_fill('t'::"char", ARRAY[cardinality(resolved.output_types)]), false)) AS allowed
       FROM resolved LEFT JOIN pg_proc AS routine ON routine.oid = resolved.routine_id`);
    if (functions.rows[0]?.allowed !== true) throw new RateLimitStoreUnavailable();
  }

  private async requireEmptyNamespace(transaction: Knex.Transaction, namespace: string): Promise<void> {
    const remaining = await transaction(COUNTERS).where({ namespace }).first('digest');
    if (remaining) throw new RateLimitStoreUnavailable();

    const occupied = await transaction(CAPACITY).where({ namespace }).whereNot('occupied', 0).first('budget');
    if (occupied) throw new RateLimitStoreUnavailable();

    await transaction(CAPACITY).where({ namespace, occupied: 0 }).delete();
  }

  private async update(database: Knex | Knex.Transaction, budget: string, digest: string, windowMs: number): Promise<CounterUpdate> {
    const result = await database.raw<{ rows: CounterRow[] }>(
      `WITH locked AS MATERIALIZED (
         SELECT namespace, budget, digest, hits, reset_at, clock_at FROM ${COUNTERS}
         WHERE namespace = ? AND budget = ? AND digest = ? FOR UPDATE
       ), moment AS MATERIALIZED (SELECT locked.*, clock_timestamp() AS now FROM locked),
       eligible AS MATERIALIZED (
         SELECT moment.* FROM moment JOIN ${CAPACITY} AS capacity
           ON capacity.namespace = moment.namespace AND capacity.budget = moment.budget
         WHERE NOT capacity.damaged AND capacity.recovery_until <= moment.now
           AND capacity.clock_at <= moment.now AND moment.clock_at <= moment.now
           AND capacity.server_started_at = pg_postmaster_start_time()
           AND capacity.maximum = ? AND capacity.window_ms = ?
       ), changed AS (
       UPDATE ${COUNTERS} AS counters SET clock_at = moment.now,
         hits = CASE WHEN moment.reset_at <= moment.now THEN 1 ELSE moment.hits + 1 END,
         reset_at = CASE WHEN moment.reset_at <= moment.now
           THEN moment.now + (? * interval '1 millisecond') ELSE moment.reset_at END
       FROM eligible AS moment WHERE counters.namespace = moment.namespace AND counters.budget = moment.budget
         AND counters.digest = moment.digest
       RETURNING counters.hits,
         greatest(0, extract(epoch FROM (counters.reset_at - clock_timestamp())) * 1000) AS remaining_ms)
       SELECT hits, remaining_ms, 'updated' AS state, NULL::timestamptz AS clock_at FROM changed
       UNION ALL SELECT NULL, NULL, 'clock', greatest(moment.clock_at, capacity.clock_at) FROM moment
         LEFT JOIN ${CAPACITY} AS capacity ON capacity.namespace = moment.namespace AND capacity.budget = moment.budget
         WHERE greatest(moment.clock_at, capacity.clock_at) > moment.now AND NOT EXISTS (SELECT 1 FROM changed)`,
      [this.namespace, budget, digest, this.maxPartitions, windowMs, windowMs]
    );
    const row = result.rows[0];
    if (row?.state === 'clock') return { clock: row.clock_at! };
    return row ? { window: window(row) } : undefined;
  }
}

function window(row: CounterRow | undefined): RateLimitWindow {
  const totalHits = Number(row?.hits);
  const remainingMs = Number(row?.remaining_ms);
  if (!Number.isSafeInteger(totalHits) || totalHits < 1 || !Number.isFinite(remainingMs) || remainingMs < 0) {
    throw new RateLimitStoreUnavailable();
  }
  return { totalHits, remainingMs };
}

function directLockTimeout(error: unknown): boolean {
  try {
    return error instanceof Error && !('cause' in error) &&
      Object.getOwnPropertyDescriptor(error, 'code')?.value === '55P03';
  } catch {
    return false;
  }
}
