import assert from 'node:assert/strict';

import { createSchemaEnsurer } from '../api/_lib/schema.js';
import { mutateSharedRateLimit, resetSharedRateLimits } from '../api/_lib/shared-rate-limit.js';
import { createPgliteSql } from './helpers/pglite-sql.js';
import { loadIndex, disposeAll, jsonResponse } from './helpers/browser-index-harness.js';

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

// ---- Item 1: saved abstraction progress survives the upgrade -------------------------------

function listableStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    keys: () => [...map.keys()],
  };
}

test('checkpoints: startup moves fresh legacy localStorage checkpoints to sessionStorage and deletes only expired ones', async () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(200, {}) });
  try {
    const files = [{ name: 'deed.csv', size: 15, type: 'text/csv', lastModified: 100, csvText: 'deed,fictional' }];
    const key = app.ctx.getFileSignature(files, 0, 'initial');
    const fresh = JSON.stringify({ savedAt: Date.now() - 60_000, entries: [{ localIndex: 0, filename: 'deed.csv', abstract: 'Saved abstract' }] });
    const expired = JSON.stringify({ savedAt: Date.now() - 25 * 60 * 60 * 1000, entries: [{ localIndex: 0, abstract: 'old' }] });
    const local = listableStorage({ [key]: fresh, 'title-analyzer-abstraction:old': expired, 'title-analyzer-abstraction:junk': 'not json', 'unrelated-key': 'kept' });
    const session = listableStorage();
    app.ctx.localStorage = local;
    app.ctx.sessionStorage = session;
    app.ctx.pruneExpiredAbstractionCheckpoints();
    assert.deepEqual(local.keys().sort(), ['unrelated-key']);
    assert.deepEqual(session.keys(), [key]);
    const restored = app.ctx.loadAbstractionCheckpoint(files, 0, 'initial');
    assert.equal(restored.entries.length, 1);
    assert.equal(restored.entries[0].abstract, 'Saved abstract');
  } finally {
    disposeAll();
  }
});

test('checkpoints: a legacy copy never overwrites a newer session checkpoint, and stays put if sessionStorage rejects the write', async () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(200, {}) });
  try {
    const legacyKey = 'title-analyzer-abstraction:legacy';
    const legacy = JSON.stringify({ savedAt: Date.now(), entries: [{ localIndex: 0, abstract: 'legacy' }] });
    const newer = JSON.stringify({ savedAt: Date.now(), entries: [{ localIndex: 0, abstract: 'newer' }] });
    const local = listableStorage({ [legacyKey]: legacy });
    const session = listableStorage({ [legacyKey]: newer });
    app.ctx.localStorage = local;
    app.ctx.sessionStorage = session;
    app.ctx.pruneExpiredAbstractionCheckpoints();
    assert.equal(session.getItem(legacyKey), newer);
    assert.deepEqual(local.keys(), []);

    const full = listableStorage();
    full.setItem = () => { throw new Error('QuotaExceededError'); };
    const keep = listableStorage({ [legacyKey]: legacy });
    app.ctx.localStorage = keep;
    app.ctx.sessionStorage = full;
    app.ctx.pruneExpiredAbstractionCheckpoints();
    assert.deepEqual(keep.keys(), [legacyKey], 'a checkpoint that could not be moved must not be deleted');
  } finally {
    disposeAll();
  }
});

test('checkpoints: the retry message says saved progress is kept for this tab', async () => {
  const requests = [];
  const app = loadIndex({ fetchImpl: async (url, init = {}) => { requests.push(url); return jsonResponse(500, { error: 'down' }); } });
  try {
    const files = [
      { name: 'a.csv', size: 15, type: 'text/csv', lastModified: 100, csvText: 'a,fictional' },
      { name: 'b.csv', size: 15, type: 'text/csv', lastModified: 100, csvText: 'b,fictional' },
    ];
    const { key } = app.ctx.loadAbstractionCheckpoint(files, 0, 'initial');
    app.ctx.saveAbstractionCheckpoint(key, [{ localIndex: 0, filename: 'a.csv', abstract: 'Saved abstract' }]);
    let message = '';
    try {
      await app.ctx.runDocumentAbstraction(files, 0, [], true, 'initial');
    } catch (err) {
      message = err.message;
    }
    assert.match(message, /saved in this tab/i);
    assert.doesNotMatch(message, /saved locally/i);
    assert.match(message, /retry this same upload/);
  } finally {
    disposeAll();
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
