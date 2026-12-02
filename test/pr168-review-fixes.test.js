import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createSchemaEnsurer } from '../api/_lib/schema.js';
import * as rateLimit from '../api/_lib/shared-rate-limit.js';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
const { mutateSharedRateLimit, resetSharedRateLimits } = rateLimit;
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

test('rate limit cache: a flood of pending IPs stays bounded and the evicted deltas are persisted', async () => {
  const realNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  const records = new Map();
  resetSharedRateLimits();
  globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__ = {
    read: async key => records.get(key) ?? { data: null, generation: 0 },
    write: async (key, entry, generation) => { records.set(key, { data: { ...entry }, generation: generation + 1 }); },
  };
  const storedCount = ip => records.get(`ops/rate-limits/jobs/${createHash('sha256').update(`jobs:${ip}`).digest('hex')}.json`)?.data.count ?? 0;
  try {
    const request = ip => mutateSharedRateLimit({ scope: 'jobs', ip, windowMs: 60_000, update: e => ++e.count });
    const flood = 10_300;
    for (let i = 0; i < flood; i++) {
      await request(`flood-${i}`); // flushed
      await request(`flood-${i}`); // pending delta
    }
    // The oldest pending deltas were persisted before they were dropped, so no count is lost.
    assert.equal(storedCount('flood-0'), 2);
    assert.equal(storedCount('flood-299'), 2);
    const stats = rateLimit.rateLimitCacheStats();
    assert.ok(stats.pending <= 5_000, `pending entries grew to ${stats.pending}`);
    assert.ok(stats.read + stats.pending <= 10_000, `cache grew to ${stats.read + stats.pending}`);
    // Whatever is still pending is not in the backend yet, and nothing is in both places.
    let held = 0;
    for (let i = 0; i < flood; i++) if (storedCount(`flood-${i}`) === 1) held++;
    assert.equal(held, stats.pending);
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

test('checkpoints: a legacy copy is migrated only when every entry has the shape the loader needs', async () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(200, {}) });
  try {
    const good = { localIndex: 0, filename: 'a.pdf', abstract: 'ok' };
    const cases = {
      'title-analyzer-abstraction:null': { entries: [null] },
      'title-analyzer-abstraction:number': { entries: [1] },
      'title-analyzer-abstraction:no-index': { entries: [{ abstract: 'x' }] },
      'title-analyzer-abstraction:no-abstract': { entries: [{ localIndex: 0 }] },
      'title-analyzer-abstraction:mixed': { entries: [good, null] },
      'title-analyzer-abstraction:fine': { entries: [good, { localIndex: 1, filename: 'b.pdf', abstract: 'ok 2' }] },
      'title-analyzer-abstraction:empty': { entries: [] },
    };
    const seed = {};
    for (const [key, value] of Object.entries(cases)) seed[key] = JSON.stringify({ savedAt: Date.now(), ...value });
    const local = listableStorage(seed);
    const session = listableStorage();
    app.ctx.localStorage = local;
    app.ctx.sessionStorage = session;
    app.ctx.pruneExpiredAbstractionCheckpoints();
    assert.deepEqual(session.keys().sort(), ['title-analyzer-abstraction:empty', 'title-analyzer-abstraction:fine']);
    assert.deepEqual(local.keys(), [], 'poisoned legacy copies must be deleted, not kept');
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

// ---- Item 2: session caches never drop state the user can still act on ---------------------

const OPINION_RESULT = { finalTitleOpinion: 'Opinion', warnings: [], failedDocuments: [] };

test('session caches: answered follow-ups for four jobs opened in this tab are all still shown', async () => {
  const app = loadIndex({ fetchImpl: async (url, init) => jsonResponse(200, { followup: { answer: `Answer for ${JSON.parse(init.body).question}` } }) });
  try {
    for (let i = 1; i <= 4; i++) {
      const job = { id: `job_${i}`, status: 'complete' };
      app.ctx.location.hash = `#/job/${job.id}`;
      app.ctx.renderJobResults(job, OPINION_RESULT);
      await app.ctx.submitJobFollowup(job, OPINION_RESULT, `Question ${i}?`);
    }
    for (let i = 1; i <= 4; i++) {
      app.ctx.location.hash = `#/job/job_${i}`;
      app.ctx.renderJobResults({ id: `job_${i}`, status: 'complete' }, OPINION_RESULT);
      assert.ok(app.getEl('jobFollowupHistory').innerHTML.includes(`Answer for Question ${i}?`), `job_${i} lost its answer`);
    }
  } finally {
    disposeAll();
  }
});

test('session caches: a fourth simultaneous follow-up keeps the first pending card and its Ask again button', async () => {
  const pending = new Map();
  const app = loadIndex({ fetchImpl: async url => new Promise(resolve => pending.set(url.split('/')[3], resolve)) });
  try {
    const start = id => app.run(`submitJobFollowup({id:'job_${id}'},{finalTitleOpinion:'Opinion'},'Question ${id}')`);
    const render = () => app.run(`renderJobFollowupHistory('job_1','Opinion')`);
    const first = start(1);
    const others = [start(2), start(3), start(4)];
    render();
    assert.ok(app.getEl('jobFollowupHistory').innerHTML.includes('Working on the answer'));
    pending.get('job_1')(jsonResponse(400, { error: 'Synthetic failure' }));
    await first;
    render();
    assert.ok(app.getEl('jobFollowupHistory').innerHTML.includes('Ask again'));
    for (const i of [2, 3, 4]) pending.get(`job_${i}`)(jsonResponse(200, { followup: { answer: `Answer ${i}` } }));
    await Promise.all(others);
  } finally {
    disposeAll();
  }
});

test('session caches: retained source files for a fourth job do not evict the first job\'s high-DPI recovery', async () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(200, {}) });
  try {
    const files = app.run('sessionSourceFilesByJob');
    for (let i = 1; i <= 4; i++) files.set(`job_pdf_${i}`, [new File(['%PDF-1.4'], `deed${i}.pdf`, { type: 'application/pdf' })]);
    app.ctx.renderJobActions({ id: 'job_pdf_1', status: 'failed', failedDocuments: 1, failedChunks: 1 });
    assert.ok(app.getEl('jobActions').innerHTML.includes('Re-read as high-DPI page images'));
  } finally {
    disposeAll();
  }
});

test('session caches: sessionAbstractsByJob is unbounded, so a failed job keeps its high-DPI button', async () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(200, {}) });
  try {
    const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    assert.doesNotMatch(appJs, /BoundedMap|MAX_SESSION_JOB_CACHE_ENTRIES|isJobOnScreen/);
    const abstracts = app.run('sessionAbstractsByJob');
    for (let i = 1; i <= 5; i++) abstracts.set(`job_${i}`, [{ filename: `deed${i}.pdf` }]);
    assert.equal(abstracts.size, 5);
    assert.equal(app.ctx.setBoundedMap, undefined);
    assert.equal(app.ctx.getBoundedMap, undefined);
  } finally {
    disposeAll();
  }
});

// ---------------------------------------------------------------------------------------------
// Round 4: static server and rate-limit follow-ups

async function withStaticServer(run) {
  const { createServer } = await import('../server.js');
  const { once } = await import('node:events');
  const fs = await import('node:fs/promises');
  const { Agent } = await import('node:http');
  const name = `r4-fixture-${process.pid}.css`;
  const file = new URL(`../public/${name}`, import.meta.url);
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const send = (path, headers = {}, { agent = false, body } = {}) => new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port, path, headers, agent, method: body ? 'POST' : 'GET' }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', e => resolve({ status: e.code }));
    req.end(body);
  });
  try {
    await run({ send, fs, file, path: `/${name}`, Agent, port });
  } finally {
    server.close();
    await fs.unlink(file).catch(() => {});
  }
}

test('static files: the ETag changes when the bytes change, even with the same size and mtime', async () => {
  await withStaticServer(async ({ send, fs, file, path }) => {
    const t = new Date('2026-01-01T00:00:00Z');
    await fs.writeFile(file, 'a'.repeat(1600)); await fs.utimes(file, t, t);
    const first = await send(path);
    assert.equal(first.status, 200);
    await fs.writeFile(file, 'b'.repeat(1600)); await fs.utimes(file, t, t);
    const second = await send(path, { 'If-None-Match': first.headers.etag });
    assert.equal(second.status, 200);
    assert.equal(second.body, 'b'.repeat(1600));
    assert.notEqual(second.headers.etag, first.headers.etag);
    const third = await send(path, { 'If-None-Match': second.headers.etag });
    assert.equal(third.status, 304);
  });
});

test('static files: gzip is skipped for gzip;q=0 and *;q=0 and sent for a plain gzip', async () => {
  await withStaticServer(async ({ send, fs, file, path }) => {
    await fs.writeFile(file, 'a'.repeat(1600));
    const enc = async value => (await send(path, { 'Accept-Encoding': value })).headers['content-encoding'] || 'identity';
    assert.equal(await enc('gzip'), 'gzip');
    assert.equal(await enc('gzip;q=0, identity;q=1'), 'identity');
    assert.equal(await enc('gzip;q=0.0'), 'identity');
    assert.equal(await enc('*;q=0'), 'identity');
    assert.equal(await enc('*'), 'gzip');
    assert.equal(await enc('gzip;q=0, *;q=1'), 'identity');
    assert.equal(await enc('identity'), 'identity');
    assert.equal((await send(path, { 'Accept-Encoding': 'gzip;q=0' })).headers.vary, 'Accept-Encoding');
  });
});

// Opens a request that is still being written when the server answers. Resolves with the status and
// timing, or the transport error code, and never waits longer than 3 s.
function sendUnfinished({ port, agent, headers, firstChunk }) {
  return new Promise(resolve => {
    const start = performance.now();
    let req;
    const done = result => { resolve({ ...result, ms: Math.round(performance.now() - start) }); req.destroy(); };
    req = request({ host: '127.0.0.1', port, path: '/api/jobs', method: 'POST', agent, headers: { 'content-type': 'application/json', 'x-app-password': 'fixture', ...headers } }, res => {
      res.resume();
      done({ status: res.statusCode, connection: res.headers.connection });
    });
    req.on('error', e => done({ error: e.code }));
    setTimeout(() => done({ error: 'TEST_TIMEOUT' }), 3000);
    req.write(firstChunk);
  });
}

test('node http adapter: a declared oversize Content-Length gets 413 with Connection: close before any body is read', async () => {
  await withStaticServer(async ({ send, Agent, port }) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      // 3 MB declared, 1 KB sent, request left open: only an answer that skips the body can arrive.
      const first = await sendUnfinished({ port, agent, headers: { 'content-length': 3 * 1024 * 1024 }, firstChunk: Buffer.alloc(1024, 0x20) });
      assert.equal(first.status, 413, JSON.stringify(first));
      assert.equal(first.connection, 'close');
      assert.ok(first.ms < 1000, `took ${first.ms} ms`);
      assert.equal((await send('/healthz', {}, { agent })).status, 200);
      assert.equal((await send('/healthz', {}, { agent })).status, 200);
    } finally {
      agent.destroy();
    }
  });
});

test('node http adapter: a chunked body that crosses the limit is rejected at once, with no drain', async () => {
  await withStaticServer(async ({ send, Agent, port }) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      // No Content-Length: 3 MB streamed against a 2 MB limit, request left open.
      const first = await sendUnfinished({ port, agent, headers: {}, firstChunk: Buffer.alloc(3 * 1024 * 1024, 0x20) });
      assert.ok(first.status === 413 || ['EPIPE', 'ECONNRESET'].includes(first.error), JSON.stringify(first));
      assert.ok(first.ms < 1000, `took ${first.ms} ms`);
      assert.equal((await send('/healthz', {}, { agent })).status, 200);
      assert.equal((await send('/healthz', {}, { agent })).status, 200);
    } finally {
      agent.destroy();
    }
  });
});

test('rate limit cache: concurrent admissions never push pending past the cap', async () => {
  const realNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  const records = new Map();
  resetSharedRateLimits();
  globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__ = {
    read: async key => records.get(key) ?? { data: null, generation: 0 },
    write: async (key, entry, generation) => { records.set(key, { data: { ...entry }, generation: generation + 1 }); },
  };
  try {
    const increment = ip => mutateSharedRateLimit({ scope: 'jobs', ip, windowMs: 60_000, update: e => ++e.count });
    for (let i = 0; i < 4_999; i++) { await increment(`existing-${i}`); await increment(`existing-${i}`); }
    const fresh = Array.from({ length: 20 }, (_, i) => `new-${i}`);
    for (const ip of fresh) await increment(ip);
    const results = await Promise.all(fresh.map(increment));
    assert.ok(results.every(n => n === 2), `counts ${results}`);
    const stats = rateLimit.rateLimitCacheStats();
    assert.ok(stats.pending <= 5_000, `pending grew to ${stats.pending}`);
    assert.ok(stats.read + stats.pending <= 10_000);
    // Nothing is lost: each key is either persisted at 2 or still held as a pending delta.
    const persistedAtTwo = [...records.values()].filter(r => r.data.count === 2).length;
    assert.equal(persistedAtTwo + stats.pending, 4_999 + 20);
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
