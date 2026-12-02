import assert from 'node:assert/strict';

import { createSchemaEnsurer } from '../api/_lib/schema.js';
import { mutateSharedRateLimit, resetSharedRateLimits } from '../api/_lib/shared-rate-limit.js';
import { createPgliteSql } from './helpers/pglite-sql.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// Records the text and values of every query that runs inside sql.transaction.
function recordTransactions(sql) {
  const recorded = [];
  const original = sql.transaction;
  sql.transaction = build => original(txn => {
    const queries = build(txn);
    recorded.push(queries.map(item => item.query));
    return queries;
  });
  return recorded;
}

const lockIds = recorded => recorded.flat()
  .filter(query => /pg_advisory_xact_lock/.test(query.text))
  .map(query => query.values[0]);

// ---- Item 3: schema upgrade race -----------------------------------------------------------

test('schema: two cold starts on one database run the DDL once', async () => {
  const { sql, db } = createPgliteSql();
  await db.exec(`
    CREATE TABLE ddl_log (tag text, object text);
    CREATE FUNCTION log_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
        INSERT INTO ddl_log VALUES (r.command_tag, r.object_identity);
      END LOOP;
    END $$;
    CREATE EVENT TRIGGER log_ddl_end ON ddl_command_end EXECUTE FUNCTION log_ddl();
  `);
  const a = createSchemaEnsurer(sql);
  const b = createSchemaEnsurer(sql);
  await Promise.all([a(), b()]);
  // CREATE TABLE IF NOT EXISTS is silent on a second run; CREATE OR REPLACE FUNCTION is not.
  const runs = (await db.query(`SELECT count(*)::int AS n FROM ddl_log WHERE tag = 'CREATE FUNCTION' AND object LIKE 'public.save_analysis_plan%'`)).rows[0].n;
  assert.equal(runs, 1);
  const version = (await db.query(`SELECT version FROM schema_meta WHERE key = 'title_analyzer'`)).rows[0].version;
  assert.ok(version >= 2);
  // A later cold start sees the current version and runs no DDL.
  const before = (await db.query(`SELECT count(*)::int AS n FROM ddl_log`)).rows[0].n;
  await createSchemaEnsurer(sql)();
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM ddl_log`)).rows[0].n, before);
});

test('rate limiter creates rate_limits under the schema migration lock', async () => {
  const schemaSide = createPgliteSql();
  const schemaTx = recordTransactions(schemaSide.sql);
  await createSchemaEnsurer(schemaSide.sql)();
  const schemaLocks = lockIds(schemaTx);

  const { sql, db } = createPgliteSql();
  const limiterTx = recordTransactions(sql);
  globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__ = sql;
  resetSharedRateLimits();
  try {
    assert.equal(await mutateSharedRateLimit({ scope: 'jobs', ip: 'cold', windowMs: 60_000, update: e => ++e.count }), 1);
  } finally {
    delete globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__;
    resetSharedRateLimits();
  }
  const limiterLocks = lockIds(limiterTx);
  assert.equal(schemaLocks.length, 1);
  assert.deepEqual(limiterLocks, schemaLocks);
  assert.equal((await db.query(`SELECT to_regclass('rate_limits')::text AS t`)).rows[0].t, 'rate_limits');
});

// ---- Item 4: rate-limit cache keeps pending deltas -----------------------------------------

test('rate limit cache: a full cache never drops an unflushed count', async () => {
  const realNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  const records = new Map();
  resetSharedRateLimits();
  globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__ = {
    read: async key => records.get(key) ?? { data: null, generation: 0 },
    write: async (key, entry, generation) => { records.set(key, { data: { ...entry }, generation: generation + 1 }); },
  };
  try {
    const request = (ip, update) => mutateSharedRateLimit({ scope: 'jobs', ip, windowMs: 60_000, update });
    const submit = () => request('operator', e => ++e.count);
    assert.equal(await submit(), 1);
    assert.equal(await submit(), 2); // held as a pending delta in the cache
    for (let i = 0; i < 10_000; i++) await request(`observer-${i}`, e => e.count); // fill the cache to its cap
    now += 1001;
    assert.equal(await submit(), 3);
    assert.deepEqual([...records.values()].map(r => r.data.count), [3]);
  } finally {
    Date.now = realNow;
    delete globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__;
    resetSharedRateLimits();
  }
});

// ---------------------------------------------------------------------------------------------

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(err);
    failed++;
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
