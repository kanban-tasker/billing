import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  if (db.client.config.client !== 'pg') return;

  const result = await db.raw<{ rows: Array<{ schema: string }> }>('SELECT current_schema() AS schema');
  const schema = db.ref(result.rows[0]!.schema).toQuery();
  const partitions = `${schema}.rate_limit_partitions`;
  const counters = `${schema}.rate_limit_counters`;
  const operation = (name: string) => `${schema}.billing_rate_limit_${name}`;
  const create = async (name: string, parameters: string, returns: string, body: string) => {
    // Sequential volatile statements see commits that occurred while a row lock
    // was awaited. A single CTE's pre-lock snapshot cannot safely reconcile counts.
    await db.raw(`CREATE FUNCTION ${operation(name)}(${parameters}) RETURNS ${returns}
      LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
      AS $function$ ${body} $function$`);
    await db.raw(`REVOKE EXECUTE ON FUNCTION ${operation(name)}(${parameterTypes(parameters)}) FROM PUBLIC`);
  };

  await create('lock_partition', 'p_namespace text, p_budget text, p_maximum integer, p_window integer', partitions, `
    DECLARE partition ${partitions}%ROWTYPE;
    BEGIN
      INSERT INTO ${partitions} (namespace, budget, occupied, maximum, window_ms,
        clock_at, server_started_at, damaged, recovery_until)
      VALUES (p_namespace, p_budget, 0, p_maximum, coalesce(p_window, 60000),
        clock_timestamp(), pg_postmaster_start_time(), true, clock_timestamp() + interval '60 seconds')
      ON CONFLICT (namespace, budget) DO NOTHING;

      SELECT * INTO STRICT partition FROM ${partitions}
        WHERE namespace = p_namespace AND budget = p_budget FOR UPDATE;
      IF partition.maximum <> p_maximum OR (p_window IS NOT NULL AND partition.window_ms <> p_window) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Incompatible rate-limit partition policy.';
      END IF;

      RETURN partition;
    END;
  `);

  await create('observe_counters', 'p_namespace text, p_budget text, p_maximum integer',
    'TABLE(observed_count integer, observed_clock timestamptz, observed_reset timestamptz)', `
    BEGIN
      RETURN QUERY SELECT count(*)::integer, coalesce(max(clock_at), 'epoch'::timestamptz),
        coalesce(max(reset_at), 'epoch'::timestamptz)
      FROM (SELECT clock_at, reset_at FROM ${counters}
        WHERE namespace = p_namespace AND budget = p_budget LIMIT p_maximum + 1) AS bounded;
    END;
  `);

  await create('mark_recovery', 'p_namespace text, p_budget text, p_clock timestamptz', 'void', `
    BEGIN
      UPDATE ${partitions} SET damaged = true, clock_at = clock_timestamp(),
        server_started_at = pg_postmaster_start_time(),
        recovery_until = greatest(clock_timestamp(), clock_at, p_clock + interval '1 millisecond') + interval '60 seconds'
      WHERE namespace = p_namespace AND budget = p_budget;
    END;
  `);

  await create('prune_expired', 'p_namespace text, p_budget text, p_limit integer', 'integer', `
    DECLARE removed integer;
    BEGIN
      WITH expired AS MATERIALIZED (
        SELECT digest FROM ${counters} WHERE namespace = p_namespace AND budget = p_budget
          AND reset_at <= clock_timestamp() ORDER BY reset_at LIMIT p_limit FOR UPDATE SKIP LOCKED
      ), deleted AS (
        DELETE FROM ${counters} AS counters USING expired
        WHERE counters.namespace = p_namespace AND counters.budget = p_budget AND counters.digest = expired.digest
        RETURNING counters.digest
      ) SELECT count(*)::integer INTO removed FROM deleted;

      RETURN removed;
    END;
  `);

  await create('recover_partition',
    `p_namespace text, p_budget text, p_partition ${partitions}, p_limit integer`,
    'TABLE(ready boolean, reclaimed integer)', `
    DECLARE observed record; inspected timestamptz; removed integer := 0;
    BEGIN
      IF p_partition.recovery_until > clock_timestamp() THEN
        RETURN QUERY SELECT false, 0;
        RETURN;
      END IF;

      IF p_limit > 0 THEN
        removed := ${operation('prune_expired')}(p_namespace, p_budget, p_limit);
      END IF;
      SELECT * INTO STRICT observed FROM ${operation('observe_counters')}(p_namespace, p_budget, p_partition.maximum);
      inspected := clock_timestamp();

      IF observed.observed_clock > inspected THEN
        PERFORM ${operation('mark_recovery')}(p_namespace, p_budget, observed.observed_clock);
        RETURN QUERY SELECT false, removed;
        RETURN;
      END IF;
      IF observed.observed_count > p_partition.maximum THEN
        RETURN QUERY SELECT false, removed;
        RETURN;
      END IF;

      IF observed.observed_reset > inspected OR EXISTS (
        SELECT 1 FROM ${counters} WHERE namespace = p_namespace AND budget = p_budget AND reset_at > clock_timestamp()
      ) THEN
        UPDATE ${partitions} SET recovery_until = observed.observed_reset + interval '1 millisecond',
          clock_at = clock_timestamp() WHERE namespace = p_namespace AND budget = p_budget;
        RETURN QUERY SELECT false, removed;
        RETURN;
      END IF;

      UPDATE ${partitions} SET occupied = observed.observed_count, damaged = false, clock_at = clock_timestamp()
        WHERE namespace = p_namespace AND budget = p_budget;
      RETURN QUERY SELECT true, removed;
    END;
  `);

  await create('inspect_partition',
    `p_namespace text, p_budget text, p_partition ${partitions}, p_clock timestamptz, p_limit integer`,
    'TABLE(ready boolean, reclaimed integer)', `
    DECLARE observed record; inspected timestamptz;
    BEGIN
      inspected := clock_timestamp();
      IF p_clock IS NOT NULL OR p_partition.clock_at > inspected OR p_partition.server_started_at <> pg_postmaster_start_time() THEN
        PERFORM ${operation('mark_recovery')}(p_namespace, p_budget, coalesce(p_clock, p_partition.clock_at));
        RETURN QUERY SELECT false, 0;
        RETURN;
      END IF;

      IF p_partition.damaged THEN
        RETURN QUERY SELECT * FROM ${operation('recover_partition')}(p_namespace, p_budget, p_partition, p_limit);
        RETURN;
      END IF;

      SELECT * INTO STRICT observed FROM ${operation('observe_counters')}(p_namespace, p_budget, p_partition.maximum);
      inspected := clock_timestamp();
      IF observed.observed_count <> p_partition.occupied OR observed.observed_clock > inspected THEN
        PERFORM ${operation('mark_recovery')}(p_namespace, p_budget, observed.observed_clock);
        RETURN QUERY SELECT false, 0;
        RETURN;
      END IF;

      UPDATE ${partitions} SET clock_at = clock_timestamp() WHERE namespace = p_namespace AND budget = p_budget;
      RETURN QUERY SELECT p_partition.recovery_until <= inspected, 0;
    END;
  `);

  await create('prepare_partition',
    'p_namespace text, p_budget text, p_maximum integer, p_window integer, p_clock timestamptz',
    'TABLE(ready boolean, reclaimed integer)', `
    DECLARE partition ${partitions}%ROWTYPE;
    BEGIN
      partition := ${operation('lock_partition')}(p_namespace, p_budget, p_maximum, p_window);
      RETURN QUERY SELECT * FROM ${operation('inspect_partition')}(p_namespace, p_budget, partition, p_clock, 0);
    END;
  `);

  await create('admit_counter',
    'p_namespace text, p_budget text, p_digest text, p_maximum integer, p_window integer, p_clock timestamptz',
    'TABLE(hits bigint, remaining_ms numeric)', `
    DECLARE partition ${partitions}%ROWTYPE; health record; counter ${counters}%ROWTYPE;
      moment timestamptz; changed integer;
    BEGIN
      partition := ${operation('lock_partition')}(p_namespace, p_budget, p_maximum, p_window);
      SELECT * INTO STRICT health FROM ${operation('inspect_partition')}(p_namespace, p_budget, partition, p_clock, 0);
      IF NOT health.ready THEN RETURN; END IF;

      SELECT * INTO counter FROM ${counters} WHERE namespace = p_namespace AND budget = p_budget
        AND digest = p_digest FOR UPDATE;
      moment := clock_timestamp();
      IF FOUND THEN
        IF counter.clock_at > moment THEN
          PERFORM ${operation('mark_recovery')}(p_namespace, p_budget, counter.clock_at);
          RETURN;
        END IF;

        RETURN QUERY UPDATE ${counters} AS counters SET clock_at = moment,
          hits = CASE WHEN counter.reset_at <= moment THEN 1 ELSE counter.hits + 1 END,
          reset_at = CASE WHEN counter.reset_at <= moment THEN moment + (p_window * interval '1 millisecond') ELSE counter.reset_at END
        WHERE counters.namespace = p_namespace AND counters.budget = p_budget AND counters.digest = p_digest
        RETURNING counters.hits, greatest(0, extract(epoch FROM (counters.reset_at - clock_timestamp())) * 1000);
        RETURN;
      END IF;

      UPDATE ${partitions} SET occupied = occupied + 1
        WHERE namespace = p_namespace AND budget = p_budget AND occupied < maximum;
      GET DIAGNOSTICS changed = ROW_COUNT;
      IF changed <> 1 THEN RETURN; END IF;

      moment := clock_timestamp();
      RETURN QUERY INSERT INTO ${counters} AS counters (namespace, budget, digest, hits, reset_at, clock_at)
        VALUES (p_namespace, p_budget, p_digest, 1, moment + (p_window * interval '1 millisecond'), moment)
        RETURNING counters.hits, greatest(0, extract(epoch FROM (counters.reset_at - clock_timestamp())) * 1000);
    END;
  `);

  await create('reset_counter', 'p_namespace text, p_budget text, p_digest text, p_maximum integer', 'boolean', `
    DECLARE partition ${partitions}%ROWTYPE; health record; removed integer;
    BEGIN
      partition := ${operation('lock_partition')}(p_namespace, p_budget, p_maximum, NULL);
      SELECT * INTO STRICT health FROM ${operation('inspect_partition')}(p_namespace, p_budget, partition, NULL, 0);
      IF NOT health.ready THEN RETURN false; END IF;

      DELETE FROM ${counters} WHERE namespace = p_namespace AND budget = p_budget AND digest = p_digest;
      GET DIAGNOSTICS removed = ROW_COUNT;
      IF removed > 0 THEN
        UPDATE ${partitions} SET occupied = occupied - removed WHERE namespace = p_namespace AND budget = p_budget;
      END IF;

      RETURN true;
    END;
  `);

  await create('cleanup_partition', 'p_namespace text, p_budget text, p_maximum integer, p_limit integer', 'integer', `
    DECLARE partition ${partitions}%ROWTYPE; health record; removed integer;
    BEGIN
      partition := ${operation('lock_partition')}(p_namespace, p_budget, p_maximum, NULL);
      SELECT * INTO STRICT health FROM ${operation('inspect_partition')}(p_namespace, p_budget, partition, NULL, p_limit);
      IF NOT health.ready THEN RETURN health.reclaimed; END IF;

      removed := ${operation('prune_expired')}(p_namespace, p_budget, p_limit);
      IF removed > 0 THEN
        UPDATE ${partitions} SET occupied = occupied - removed WHERE namespace = p_namespace AND budget = p_budget;
      END IF;

      RETURN removed + health.reclaimed;
    END;
  `);
}

function parameterTypes(parameters: string): string {
  return parameters.split(', ').map(parameter => parameter.slice(parameter.indexOf(' ') + 1)).join(', ');
}

export async function down(db: Knex): Promise<void> {
  if (db.client.config.client !== 'pg') return;

  const result = await db.raw<{ rows: Array<{ schema: string }> }>('SELECT current_schema() AS schema');
  const schema = result.rows[0]!.schema;

  for (const name of ['cleanup_partition', 'reset_counter', 'admit_counter', 'prepare_partition',
    'inspect_partition', 'recover_partition', 'prune_expired', 'mark_recovery', 'observe_counters', 'lock_partition']) {
    // Each name identifies one versioned operation; never drop unrelated routines.
    await db.raw('DROP FUNCTION IF EXISTS ??.??', [schema, `billing_rate_limit_${name}`]);
  }
}
