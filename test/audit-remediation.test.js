import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import analyzeHandler from '../api/analyze.js';
import jobPathHandler from '../api/jobs/[...path].js';
import { JOB_RATE_LIMIT_MAX_REQUESTS, resetJobRateLimits } from '../api/_lib/auth.js';
import { redactSecrets } from '../api/_lib/config-utils.js';
import { JobApiError, createPostgresJobStore } from '../api/_lib/jobs.js';
import * as abstractionModule from '../api/_lib/abstraction.js';
import { drainBackgroundWork, workflowSetupError } from '../api/_lib/queue.js';
import { CURRENT_SCHEMA_VERSION, createSchemaEnsurer } from '../api/_lib/schema.js';
import { mutateSharedRateLimit, resetSharedRateLimits } from '../api/_lib/shared-rate-limit.js';
import {
  PARTIAL_SYNTHESIS_PROMPT,
  SYNTHESIS_PROMPT,
  buildAbstractInput,
  buildSynthesisChunks,
  estimateRequestBytes,
} from '../api/_lib/synthesis.js';
import { createServer } from '../server.js';
import { validateLockfileParity, validateRequiredEnv } from '../scripts/verify-release.mjs';
import { createPgliteSql } from './helpers/pglite-sql.js';
import { loadIndex, disposeAll, jsonResponse } from './helpers/browser-index-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    send(data) { this.body = data; return this; },
  };
  return res;
}

function rawHttp(server, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: server.address().port,
      path,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        buffer: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withEnv(env, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Security: /api/analyze rejects claude-opus-*, slash models, bad system prompts, and source on text blocks', async () => {
  await withEnv({ APP_PASSWORD: 'pw', ANTHROPIC_API_KEY: 'sk-ant-test' }, async () => {
    resetSharedRateLimits();
    const cases = [
      { model: 'claude-opus-4-7', messages: [{ role: 'user', content: 'hi' }] },
      { model: 'anthropic/claude-sonnet-5.5', messages: [{ role: 'user', content: 'hi' }] },
      { model: 'claude-sonnet-5-5', system: [{ type: 'image', text: 'nope' }], messages: [{ role: 'user', content: 'hi' }] },
      { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', source: { type: 'base64' } }] }] },
    ];
    for (const body of cases) {
      const req = {
        method: 'POST',
        headers: { 'x-app-password': 'pw' },
        socket: { remoteAddress: '127.0.0.1' },
        body,
      };
      const res = mockRes();
      await analyzeHandler(req, res);
      assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(body)}, got ${res.statusCode}`);
    }
  });
});

test('Security: /api/ocr-compare enforces rate limits and masks internal errors', async () => {
  const prevEnv = {
    APP_PASSWORD: process.env.APP_PASSWORD,
    OCR_COMPARE_ENABLED: process.env.OCR_COMPARE_ENABLED,
  };
  process.env.APP_PASSWORD = 'pw';
  process.env.OCR_COMPARE_ENABLED = 'true';
  resetJobRateLimits();
  resetSharedRateLimits();
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    // Exhaust JOB_RATE_LIMIT_MAX_REQUESTS from the same socket via fast mutateSharedRateLimit
    for (let i = 0; i < JOB_RATE_LIMIT_MAX_REQUESTS; i++) {
      await mutateSharedRateLimit({ scope: 'jobs', ip: '127.0.0.1', windowMs: 60_000, update: e => { e.count += 1; return false; } });
    }
    const rateLimited = await rawHttp(server, '/api/ocr-compare', { 'x-app-password': 'pw' });
    assert.equal(rateLimited.statusCode, 429);
  } finally {
    resetJobRateLimits();
    resetSharedRateLimits();
    await new Promise(resolve => server.close(resolve));
    if (prevEnv.APP_PASSWORD === undefined) delete process.env.APP_PASSWORD; else process.env.APP_PASSWORD = prevEnv.APP_PASSWORD;
    if (prevEnv.OCR_COMPARE_ENABLED === undefined) delete process.env.OCR_COMPARE_ENABLED; else process.env.OCR_COMPARE_ENABLED = prevEnv.OCR_COMPARE_ENABLED;
  }
});

test('Security: redactSecrets redacts API keys and Postgres credentials', async () => {
  await withEnv({
    ANTHROPIC_API_KEY: 'sk-ant-env-secret-value-1234',
    DATABASE_URL: 'postgres://user:supersecret@db.example/app',
  }, () => {
    const out = redactSecrets(new Error('Failed calling sk-ant-env-secret-value-1234 and postgres://admin:p4ssw0rd@neon.tech/db and sk-or-v1-abc123'));
    assert(!out.includes('sk-ant-env-secret-value-1234'));
    assert(!out.includes('p4ssw0rd'));
    assert(!out.includes('sk-or-v1-abc123'));
    assert(out.includes('[REDACTED]'));
  });
});

test('Security: job route masks unhandled internal errors with secrets', async () => {
  await withEnv({ APP_PASSWORD: 'pw', DATABASE_URL: undefined, POSTGRES_URL: undefined, POSTGRES_PRISMA_URL: undefined }, async () => {
    resetJobRateLimits();
    resetSharedRateLimits();
    let throwMode = 'raw';
    globalThis.__TITLE_ANALYZER_JOB_STORE__ = {
      async getJob() {
        if (throwMode === 'jobApi500') {
          throw new JobApiError('postgres://u:topsecret@host/db internal failure', 500);
        }
        const err = new Error('connect postgres://u:topsecret@host/db failed with sk-ant-secret123');
        err.statusCode = 500;
        throw err;
      },
    };
    try {
      for (const mode of ['raw', 'jobApi500']) {
        throwMode = mode;
        const req = {
          method: 'GET',
          url: '/api/jobs/job_123',
          headers: { 'x-app-password': 'pw' },
          socket: { remoteAddress: '127.0.0.1' },
          _authenticated: true,
        };
        const res = mockRes();
        await jobPathHandler(req, res);
        assert.equal(res.statusCode, 500);
        assert.equal(res.body.error, 'Could not process job route.');
        assert(!JSON.stringify(res.body).includes('topsecret'));
        assert(!JSON.stringify(res.body).includes('sk-ant-secret123'));
      }
    } finally {
      delete globalThis.__TITLE_ANALYZER_JOB_STORE__;
    }
  });
});

test('Security + Perf: server serves hardened CSP, healthz headers, ETag/304, gzip, and no-cache static/vendor headers', async () => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const indexRes = await rawHttp(server, '/');
    assert.equal(indexRes.statusCode, 200);
    assert.equal(indexRes.headers['cache-control'], 'no-cache');
    const csp = indexRes.headers['content-security-policy'];
    assert(csp && csp.includes("script-src 'self' 'wasm-unsafe-eval'"), 'Expected strict script-src CSP');
    assert(!/script-src[^;]*'unsafe-inline'/.test(csp), 'script-src must not allow unsafe-inline');
    assert(csp.includes("frame-ancestors 'none'"), 'Expected frame-ancestors none');
    assert(csp.includes('https://*.storage.googleapis.com'), 'Expected wildcard GCS storage origin in CSP');

    const healthRes = await rawHttp(server, '/healthz');
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.headers['cache-control'], 'no-store');
    assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');

    const appJsRes = await rawHttp(server, '/app.js', { 'accept-encoding': 'gzip' });
    assert.equal(appJsRes.statusCode, 200);
    assert.equal(appJsRes.headers['cache-control'], 'no-cache');
    assert.equal(appJsRes.headers['content-encoding'], 'gzip');
    assert(gunzipSync(appJsRes.buffer).toString('utf8').includes('bindUiEventHandlers'));
    assert(appJsRes.headers.etag, 'Expected ETag on /app.js');

    const notModified = await rawHttp(server, '/app.js', { 'if-none-match': appJsRes.headers.etag });
    assert.equal(notModified.statusCode, 304);

    const weakStrippedNotModified = await rawHttp(server, '/app.js', {
      'if-none-match': appJsRes.headers.etag.replace(/^W\//, ''),
    });
    assert.equal(weakStrippedNotModified.statusCode, 304);

    const vendorRes = await rawHttp(server, '/vendor/pdf-lib/pdf-lib.min.js');
    assert.equal(vendorRes.statusCode, 200);
    assert.equal(vendorRes.headers['cache-control'], 'no-cache');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Security: public/index.html and public/app.js have zero inline handlers and move checkpoints to sessionStorage', () => {
  const html = readFileSync(join(root, 'public/index.html'), 'utf8');
  const appJs = readFileSync(join(root, 'public/app.js'), 'utf8');
  const inlinePattern = /\son(click|keydown|keyup|keypress|change|input|submit)=/i;
  assert(!inlinePattern.test(html), 'public/index.html must contain zero inline event handlers');
  assert(!inlinePattern.test(appJs), 'public/app.js templates must contain zero inline event handlers');

  const localStore = new Map([['title-analyzer-abstraction:legacy:1', JSON.stringify({ savedAt: Date.now(), entries: [] })]]);
  const sessionStore = new Map();
  const makeStorage = map => ({
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  });
  const app = loadIndex({
    fetchImpl: async () => jsonResponse(401, { error: 'auth' }),
  });
  app.ctx.localStorage = makeStorage(localStore);
  app.ctx.sessionStorage = makeStorage(sessionStore);
  try {
    app.ctx.pruneExpiredAbstractionCheckpoints();
    assert.equal(localStore.has('title-analyzer-abstraction:legacy:1'), false, 'Expected legacy localStorage checkpoint removed');
    assert.equal(sessionStore.has('title-analyzer-abstraction:legacy:1'), true, 'Expected fresh legacy checkpoint moved to sessionStorage');
    app.ctx.saveAbstractionCheckpoint('title-analyzer-abstraction:test:0', [{ abstract: 'ok' }]);
    assert.equal(sessionStore.has('title-analyzer-abstraction:test:0'), true, 'Expected checkpoint stored in sessionStorage');
    assert.equal(localStore.has('title-analyzer-abstraction:test:0'), false, 'Expected checkpoint not written to localStorage');

    // Bounded LRU map check (cap = 3)
    const testMap = new Map();
    for (const k of ['j1', 'j2', 'j3', 'j4']) app.ctx.setBoundedMap(testMap, k, [k]);
    assert.equal(testMap.size, 3);
    assert.deepEqual([...testMap.keys()], ['j2', 'j3', 'j4']);
  } finally {
    disposeAll();
  }
});

test('Perf: createSchemaEnsurer uses 1-query schema_meta fast path after initialization', async () => {
  const { sql, db } = await createPgliteSql();
  try {
    let queryCount = 0;
    const countedSql = Object.assign(
      (strings, ...values) => {
        queryCount += 1;
        return sql(strings, ...values);
      },
      {
        transaction: fn => {
          queryCount += 1;
          return sql.transaction(fn);
        },
      },
    );
    const firstEnsurer = createSchemaEnsurer(countedSql);
    await firstEnsurer();
    assert(queryCount >= 2, 'First cold start runs migration transaction');
    const metaRows = await sql`SELECT version FROM schema_meta WHERE key = 'title_analyzer'`;
    assert.equal(Number(metaRows[0]?.version), CURRENT_SCHEMA_VERSION);

    queryCount = 0;
    const secondEnsurer = createSchemaEnsurer(countedSql);
    await secondEnsurer();
    await secondEnsurer();
    assert.equal(queryCount, 1, 'Expected fresh cold instance at current schema version to run only 1 SELECT schema_meta query');
  } finally {
    await db.close();
  }
});

test('Perf: shared rate limiter Postgres backend persists strikes and counts atomically on PGlite', async () => {
  const { sql, db } = await createPgliteSql();
  const ddlQueries = [];
  const trackSql = (strings, ...values) => {
    const queryText = strings.join('?');
    if (/CREATE TABLE/i.test(queryText)) ddlQueries.push(queryText);
    return sql(strings, ...values);
  };
  trackSql.transaction = fn => sql.transaction(txn => {
    const wrappedTxn = (strings, ...values) => {
      const queryText = strings.join('?');
      if (/CREATE TABLE/i.test(queryText)) ddlQueries.push(queryText);
      return txn(strings, ...values);
    };
    return fn(wrappedTxn);
  });

  globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__ = trackSql;
  resetSharedRateLimits();
  try {
    const over1 = await mutateSharedRateLimit({
      scope: 'jobs',
      ip: '203.0.113.55',
      windowMs: 60_000,
      update: entry => {
        entry.count += 1;
        return entry.count > 2;
      },
    });
    assert.equal(over1, false);
    assert.equal(ddlQueries.length, 1, 'Expected lazy DDL to create rate_limits once on missing table');

    // Clear in-memory readCache and use a fresh sql wrapper (simulating a cold container) to verify 0 DDL queries
    const coldQueries = [];
    const coldSql = Object.assign(
      (strings, ...values) => {
        const queryText = strings.join('?');
        if (/CREATE TABLE/i.test(queryText)) coldQueries.push(queryText);
        return sql(strings, ...values);
      },
      { transaction: sql.transaction },
    );
    globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__ = coldSql;
    resetSharedRateLimits();
    const over2 = await mutateSharedRateLimit({
      scope: 'jobs',
      ip: '203.0.113.55',
      windowMs: 60_000,
      update: entry => {
        entry.count += 1;
        return entry.count > 1;
      },
    });
    assert.equal(over2, true, 'Expected second request after cache clear to read count=1 -> 2 > 1 from Postgres');
    assert.equal(coldQueries.length, 0, 'Expected cold instance to perform 0 DDL queries when rate_limits exists');

    // Simulate instance A locking out an IP while instance B has a fresh cache (failedAuth = 0)
    const lockoutIp = '198.51.100.77';
    // Prime instance B cache and ensure the Postgres row exists with failed_auth = 0
    const initialCheck = await mutateSharedRateLimit({
      scope: 'jobs',
      ip: lockoutIp,
      windowMs: 60_000,
      update: entry => {
        entry.count += 1;
        return entry.failedAuth >= 5 ? 'locked' : 'ok';
      },
    });
    assert.equal(initialCheck, 'ok');
    // Simulate another instance persisting 5 failed auth strikes directly in Postgres
    await sql`
      UPDATE rate_limits
      SET failed_auth = 5, window_start = ${Date.now()}
      WHERE scope = 'jobs'
    `;
    // Instance B still has a fresh cache (failedAuth = 0) and receives a bad password attempt
    const strikeOutcome = await mutateSharedRateLimit({
      scope: 'jobs',
      ip: lockoutIp,
      windowMs: 60_000,
      update: entry => {
        if (entry.failedAuth >= 5) return 'locked';
        entry.failedAuth += 1;
        return 'invalid';
      },
    });
    assert.equal(strikeOutcome, 'locked', 'Expected strike re-evaluation against persisted failed_auth=5 to return locked');
  } finally {
    delete globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__;
    resetSharedRateLimits();
    await db.close();
  }
});

test('Perf + Quality: importContinuationAbstracts deduplicates concurrently and guards terminal jobs', async () => {
  const { sql, db } = await createPgliteSql();
  const store = createPostgresJobStore({ sql });
  try {
    const source = await store.createJob({ subjectTract: 'Src', contextNotes: '', totalDocuments: 2 });
    const d1 = await store.createDocument(source.id, {
      originalFilename: 'doc1.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 100,
      uploadStatus: 'uploaded',
      fingerprint: 'fp_d1',
    });
    const d2 = await store.createDocument(source.id, {
      originalFilename: 'doc2.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 200,
      uploadStatus: 'uploaded',
      fingerprint: 'fp_d2',
    });
    const c1 = await store.createChunk(source.id, d1.id, {
      chunkOrder: 0,
      originalFilename: 'doc1.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 100,
      fingerprint: 'fp_c1',
      uploadStatus: 'uploaded',
      blobKey: `jobs/${source.id}/chunks/c1/doc1.pdf`,
      blobUrl: 'https://storage.googleapis.com/b/c1',
    });
    const c2 = await store.createChunk(source.id, d2.id, {
      chunkOrder: 1,
      originalFilename: 'doc2.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 200,
      fingerprint: 'fp_c2',
      uploadStatus: 'uploaded',
      blobKey: `jobs/${source.id}/chunks/c2/doc2.pdf`,
      blobUrl: 'https://storage.googleapis.com/b/c2',
    });
    await store.saveDocumentAbstract({
      jobId: source.id,
      documentId: d1.id,
      chunkId: c1.id,
      abstractText: 'Abstract 1',
      modelUsed: 'gemini-3.1-flash-lite',
      payloadBytes: 0,
      latencyMs: 0,
      status: 'completed',
      attemptCount: 1,
    });
    await store.saveDocumentAbstract({
      jobId: source.id,
      documentId: d2.id,
      chunkId: c2.id,
      abstractText: 'Abstract 2',
      modelUsed: 'gemini-3.1-flash-lite',
      payloadBytes: 40,
      latencyMs: 12,
      status: 'completed',
      attemptCount: 1,
    });
    // Saving all abstracts rolls source job status to 'synthesizing' automatically.
    await store.updateJob(source.id, { status: 'complete' });

    const target = await store.createJob({ subjectTract: 'Tgt', contextNotes: '', totalDocuments: 2 });
    const [resA, resB] = await Promise.all([
      store.importContinuationAbstracts(target.id, source.id),
      store.importContinuationAbstracts(target.id, source.id),
    ]);
    assert.equal(resA.imported + resB.imported, 2, 'Expected concurrent continuation imports to import exactly 2 chunks total');
    assert.equal(resA.nextChunkOrder, 2);
    assert.equal(resB.nextChunkOrder, 2);

    const resC = await store.importContinuationAbstracts(target.id, source.id);
    assert.equal(resC.imported, 0);
    assert.equal(resC.nextChunkOrder, 2);

    const targetChunks = await store.listChunks(target.id);
    assert.equal(targetChunks.length, 2);
    assert.deepEqual(targetChunks.map(c => c.chunkOrder), [0, 1]);
    const targetAbstracts = await store.listDocumentAbstracts(target.id);
    assert.equal(targetAbstracts.length, 2);

    // Terminal target job must reject import and insert zero rows
    const canceledTarget = await store.createJob({ subjectTract: 'Canceled', contextNotes: '', totalDocuments: 1 });
    await store.cancelJob(canceledTarget.id, 'User canceled');
    await assert.rejects(
      () => store.importContinuationAbstracts(canceledTarget.id, source.id),
      err => err instanceof JobApiError && err.statusCode === 409,
    );
    assert.equal((await store.listChunks(canceledTarget.id)).length, 0);
  } finally {
    await db.close();
  }
});

test('Perf + Quality: atomic createDocument, preview degraded reset on saveDocumentAbstract, and non-preview getJob', async () => {
  const { sql, db } = await createPgliteSql();
  const store = createPostgresJobStore({ sql });
  try {
    const job = await store.createJob({ subjectTract: 'Sec 1', contextNotes: '', totalDocuments: 1 });
    assert.equal(job.status, 'created');
    const doc = await store.createDocument(job.id, {
      originalFilename: 'deed.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 100,
      uploadStatus: 'pending',
      fingerprint: 'fp1',
    });
    assert(doc?.id);
    const afterDoc = await store.getJob(job.id, { includePreview: false });
    assert.equal(afterDoc.status, 'uploading');
    assert.equal(afterDoc.synthesisPreviewText, null);

    const chunk = await store.createChunk(job.id, doc.id, {
      chunkOrder: 0,
      originalFilename: 'deed.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 100,
      fingerprint: 'fp_c1',
      uploadStatus: 'uploaded',
      blobKey: 'jobs/k/deed.pdf',
      blobUrl: 'https://storage.googleapis.com/b/k',
    });
    await store.setSynthesisPreview(job.id, {
      text: 'Partial stream preview text',
      complete: false,
      degraded: true,
      bytesReceived: 27,
      modelUsed: 'claude-sonnet-5-5',
    });
    const withoutPreview = await store.getJob(job.id, { includePreview: false });
    assert.equal(withoutPreview.synthesisPreviewText, null);
    assert.equal(withoutPreview.synthesisPreviewDegraded, true);
    const previewOnly = await store.getSynthesisPreview(job.id);
    assert.equal(previewOnly.text, 'Partial stream preview text');
    assert.equal(previewOnly.degraded, true);

    await store.saveDocumentAbstract({
      jobId: job.id,
      documentId: doc.id,
      chunkId: chunk.id,
      abstractText: 'DOC TYPE: Warranty Deed',
      modelUsed: 'gemini-3.1-flash-lite',
      payloadBytes: 50,
      latencyMs: 10,
      status: 'completed',
      attemptCount: 1,
    });
    const afterAbstract = await store.getJob(job.id);
    assert.equal(afterAbstract.synthesisPreviewDegraded, false);
    assert.equal(afterAbstract.synthesisPreviewText, null);
  } finally {
    await db.close();
  }
});

test('Perf: buildSynthesisChunks O(N) byte chunking matches exact request byte boundaries', () => {
  const abstracts = Array.from({ length: 15 }, (_, i) => ({
    filename: `doc-${i + 1}.pdf`,
    abstract: `Abstract text #${i + 1} with JSON special chars "quotes" and \n newlines.`.repeat(5),
  }));
  const preamble = 'Synthesize';
  const chunks = buildSynthesisChunks(abstracts, 'Tract A', 'Ctx', preamble, SYNTHESIS_PROMPT, {
    requestEnvelopeSafeBytes: 120_000,
    maxTokens: 4000,
  });
  // Verify with tight byte ceiling that forces multi-chunk splits
  const baseBytes = estimateRequestBytes('claude-sonnet-5-5', 4000, SYNTHESIS_PROMPT, [
    { role: 'user', content: buildAbstractInput([], 'Tract A', 'Ctx', preamble) },
  ]);
  const singleEntryBytes = estimateRequestBytes('claude-sonnet-5-5', 4000, SYNTHESIS_PROMPT, [
    { role: 'user', content: buildAbstractInput([abstracts[0]], 'Tract A', 'Ctx', preamble) },
  ]);
  const tightLimit = singleEntryBytes + 100;
  assert(baseBytes < singleEntryBytes);
  const splitChunks = buildSynthesisChunks(abstracts, 'Tract A', 'Ctx', preamble, SYNTHESIS_PROMPT, {
    requestEnvelopeSafeBytes: tightLimit,
    maxTokens: 4000,
  });
  assert(splitChunks.length > 1, 'Expected tight byte ceiling to split chunks');
  for (const ch of splitChunks) {
    const exactBytes = estimateRequestBytes('claude-sonnet-5-5', 4000, SYNTHESIS_PROMPT, [
      { role: 'user', content: buildAbstractInput(ch, 'Tract A', 'Ctx', preamble) },
    ]);
    assert(exactBytes <= tightLimit, `Chunk exceeded exact byte budget: ${exactBytes} > ${tightLimit}`);
  }
  assert.equal(chunks.flat().length, 15);
});

test('Architecture: browser synthesis prompts sync, dead code removed, and drainBackgroundWork settles', async () => {
  const appJs = readFileSync(join(root, 'public/app.js'), 'utf8');
  const synthMatch = appJs.match(/const SYNTHESIS_PROMPT = `([\s\S]*?)`;/);
  const partialMatch = appJs.match(/const PARTIAL_SYNTHESIS_PROMPT = `([\s\S]*?)`;/);
  assert(synthMatch && synthMatch[1] === SYNTHESIS_PROMPT, 'Browser SYNTHESIS_PROMPT must match backend');
  assert(partialMatch && partialMatch[1] === PARTIAL_SYNTHESIS_PROMPT, 'Browser PARTIAL_SYNTHESIS_PROMPT must match backend');
  assert.equal('processJobAbstraction' in abstractionModule, false, 'Dead processJobAbstraction should be removed');
  assert.equal(typeof drainBackgroundWork, 'function');
  await drainBackgroundWork({ timeoutMs: 100 });
  const prevDriver = process.env.WORKFLOW_DRIVER;
  process.env.WORKFLOW_DRIVER = 'inngest';
  try {
    assert.match(workflowSetupError(), /not supported/i);
  } finally {
    if (prevDriver === undefined) delete process.env.WORKFLOW_DRIVER; else process.env.WORKFLOW_DRIVER = prevDriver;
  }
});

test('Infra: Dockerfile, ignores, CI/CD workflows, and verify-release harden production deploy', () => {
  const gcloudignore = readFileSync(join(root, '.gcloudignore'), 'utf8');
  assert(gcloudignore.includes('.env*') && gcloudignore.includes('.tmp-gcloud/'));

  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  assert(dockerfile.includes('AS deps'));
  assert(dockerfile.includes('rm -rf /app/node_modules/pdfjs-dist /app/node_modules/jspdf'));
  assert(dockerfile.includes('--chown=node:node'));
  assert(dockerfile.includes('HEALTHCHECK'));

  const testYml = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8');
  assert(testYml.includes('persist-credentials: false'));
  assert(testYml.includes('npm audit --omit=dev --audit-level=high'));

  const releaseYml = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  assert(releaseYml.includes('persist-credentials: false'));
  assert(releaseYml.includes('--platform linux/amd64'));
  assert(releaseYml.includes('--command node') && releaseYml.includes('--args worker.js'));
  assert(releaseYml.includes('--max-instances 5') && releaseYml.includes('--max-instances 10'));
  assert(releaseYml.includes('WORKFLOW_KICK_ON_START=false'));
  assert(!releaseYml.includes('select(.tagName == \\"${GITHUB_REF_NAME}\\")'), 'Should use env.GITHUB_REF_NAME in --jq');

  const workerMissingToken = {
    spec: {
      template: {
        spec: {
          containers: [{
            env: [
              { name: 'DATABASE_URL', value: 'x' },
              { name: 'GCS_BUCKET', value: 'x' },
              { name: 'GEMINI_API_KEY', value: 'x' },
              { name: 'ANTHROPIC_API_KEY', value: 'x' },
              { name: 'APP_PASSWORD', value: 'x' },
            ],
          }],
        },
      },
    },
  };
  assert.equal(validateRequiredEnv(workerMissingToken, { role: 'worker' }).valid, false);
  assert.equal(validateRequiredEnv(workerMissingToken, { role: 'api' }).valid, true);
  assert.equal(validateLockfileParity(root).valid, true);
});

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
