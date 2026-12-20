// Regression tests for the critical and high findings of the 2026-12-04 audit (commit 0e894d0).
import assert from 'node:assert/strict';
import * as pdfLib from 'pdf-lib';
import { enrichVisualDeliveryForModel, processChunkAbstraction } from '../api/_lib/abstraction.js';
import { processMultiChunkAbstraction } from '../api/_lib/abstraction-batch.js';
import { runWithConcurrency } from '../api/_lib/concurrency.js';
import { clampInt, clampNumber } from '../api/_lib/config-utils.js';
import { invokeGeminiGenerateContent } from '../api/_lib/gemini-request.js';
import { createPostgresJobStore } from '../api/_lib/jobs.js';
import { invokeModel } from '../api/_lib/model-client.js';
import { retryFailedAbstractionChunks } from '../api/_lib/queue.js';
import { PARTIAL_SYNTHESIS_PROMPT, processSynthesisJob } from '../api/_lib/synthesis.js';
import jobPathHandler from '../api/jobs/[...path].js';
import { disposeAll, jsonResponse, loadIndex, makeJobServer, pngFile, tick } from './helpers/browser-index-harness.js';
import { createPgliteSql } from './helpers/pglite-sql.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const pg = createPgliteSql();
const store = createPostgresJobStore({ sql: pg.sql });

const SEGMENT = '## CHAIN ROWS\n| Date | Doc Type | Grantor | Grantee |\n| 2001 | Deed | A | B |\n\n## DEFECTS\nnone\n\n## RUNNING BALANCE\n| B | 1/2 | '
  + 'chain content filler '.repeat(12) + ' |';

async function jobWithChunks(statuses, jobStatus) {
  const job = await store.createJob({ subjectTract: 'Section 12, Block C-8', contextNotes: '', totalDocuments: statuses.length });
  const created = [];
  for (const i of statuses.keys()) {
    const fingerprint = `fp_${job.id}_${i}`;
    const doc = await store.createDocument(job.id, { originalFilename: `deed${i}.pdf`, mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint });
    const chunk = await store.createChunk(job.id, doc.id, { chunkOrder: i, originalFilename: `deed${i}.pdf`, mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint });
    created.push({ doc, chunk });
  }
  const ids = [];
  for (const [i, chunkStatus] of statuses.entries()) {
    const { doc, chunk } = created[i];
    if (chunkStatus === 'completed') {
      await pg.db.query("UPDATE document_chunks SET abstraction_status = 'processing', abstraction_worker_id = 'wkr_setup' WHERE id = $1", [chunk.id]);
      await store.saveDocumentAbstract({
        jobId: job.id, documentId: doc.id, chunkId: chunk.id,
        abstractText: `DOCUMENT #${i + 1}: Warranty deed, Grantor A to Grantee B.`,
        modelUsed: 'gemini-3.1-flash-lite', payloadBytes: 1, latencyMs: 1, inputTokens: 1, outputTokens: 1,
        status: 'completed', attemptCount: 1, workerId: 'wkr_setup',
      });
    } else {
      await pg.db.query('UPDATE document_chunks SET abstraction_status = $2 WHERE id = $1', [chunk.id, chunkStatus]);
    }
    ids.push(chunk.id);
  }
  await pg.db.query('UPDATE analysis_jobs SET status = $2 WHERE id = $1', [job.id, jobStatus]);
  return { jobId: job.id, chunkIds: ids };
}

function synthesisCallKind(request) {
  const text = JSON.stringify(request.messages);
  if (/Merge these partial chain-of-title syntheses/.test(text)) return 'recombine';
  if (request.system === PARTIAL_SYNTHESIS_PROMPT) return 'half';
  if (/Previous response was incomplete/.test(text)) return 'repair';
  return 'original';
}

async function withEnv(vars, fn) {
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withFetch(fetchImpl, fn) {
  const previous = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = previous;
  }
}

async function quietly(fn) {
  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = previousWarn;
  }
}

// ---- BUG-01 -----------------------------------------------------------------------------------

test('BUG-01: server synthesis progress never PATCHes the job back to synthesizing', async () => {
  let lateSynthesizingPatches = 0;
  const server = makeJobServer({
    abstractionReadyAfter: 1,
    synthesisReadyAfter: 1,
    hooks: {
      'PATCH /api/jobs/job_1': async (srv, options) => {
        const started = srv.calls.includes('POST /api/jobs/job_1/synthesis/start');
        if (started && JSON.parse(options.body).status === 'synthesizing') lateSynthesizingPatches += 1;
      },
    },
  });
  const app = loadIndex({ fetchImpl: server.fetch });
  try {
    await app.ctx.handleFiles([pngFile('deed.png', 'x'.repeat(50))]);
    await app.run('analyze()');
    await tick(30);
    assert.ok(server.calls.includes('POST /api/jobs/job_1/synthesis/start'), 'server synthesis ran');
    assert.equal(lateSynthesizingPatches, 0);
  } finally {
    disposeAll();
  }
});

// ---- BUG-02 -----------------------------------------------------------------------------------

test('BUG-02: runWithConcurrency runs min(limit, items) workers at once', async () => {
  for (const [count, limit] of [[2, 4], [4, 4], [8, 8], [10, 3]]) {
    let active = 0;
    let peak = 0;
    await runWithConcurrency(Array.from({ length: count }, (_, i) => i), limit, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
    });
    assert.equal(peak, Math.min(count, limit), `items=${count} limit=${limit}`);
  }
});

// ---- BUG-03 -----------------------------------------------------------------------------------

test('BUG-03: a single-pass opinion fails closed after a billed call when the repair or recombine errors', async () => {
  const opinionInvalid = { text: 'not an opinion', stopReason: 'end_turn' };
  const scenarios = {
    // The billed opinion fails validation, then its repair call hits a retryable overload.
    repairOverloaded: kind => {
      if (kind === 'repair') throw Object.assign(new Error('overloaded'), { status: 529 });
      return opinionInvalid;
    },
    // The billed opinion timed out and split; the recombine hits a retryable rate limit.
    timeoutSplitRecombineLimited: kind => {
      if (kind === 'original') throw Object.assign(new Error('upstream timeout'), { status: 504 });
      if (kind === 'recombine') throw Object.assign(new Error('rate limit'), { status: 429 });
      return { text: SEGMENT, stopReason: 'end_turn' };
    },
  };
  const outcome = {};
  for (const [name, respond] of Object.entries(scenarios)) {
    const { jobId } = await jobWithChunks(['completed', 'completed'], 'synthesizing');
    const kinds = [];
    const modelClient = async request => {
      const kind = synthesisCallKind(request);
      kinds.push(kind);
      return { model: request.model, usage: {}, ...respond(kind) };
    };
    await quietly(() => processSynthesisJob(jobId, { store, modelClient, config: { maxAttempts: 3 }, budgetMs: 5_000 }));
    const { rows } = await pg.db.query('SELECT status FROM synthesis_segments WHERE job_id = $1', [jobId]);
    outcome[name] = { kinds, status: rows[0].status };
  }
  assert.deepEqual(outcome, {
    repairOverloaded: { kinds: ['original', 'repair'], status: 'failed' },
    timeoutSplitRecombineLimited: { kinds: ['original', 'half', 'half', 'recombine'], status: 'failed' },
  });
});

// ---- BUG-05 -----------------------------------------------------------------------------------

test('BUG-05: retrying failed chunks clears a finished merge so the next merge can start', async () => {
  const { jobId } = await jobWithChunks(['completed', 'failed'], 'partial_failed');
  await pg.db.query("UPDATE analysis_jobs SET synthesis_plan_id = 'plan_1', synthesis_merge_started = true WHERE id = $1", [jobId]);
  await store.saveJobResult(jobId, { status: 'partial_failed', finalTitleOpinion: 'Opinion with warnings' });

  const { reset } = await retryFailedAbstractionChunks(jobId, { store });
  assert.equal(reset, 1);
  assert.equal(await store.getJobResult(jobId), null);
  const { rows } = await pg.db.query('SELECT synthesis_merge_started FROM analysis_jobs WHERE id = $1', [jobId]);
  assert.equal(rows[0].synthesis_merge_started, false);
});

test('BUG-05 control: clearing a result leaves the merge flag of a merge that still holds its lease', async () => {
  const { jobId } = await jobWithChunks(['completed'], 'synthesizing');
  await pg.db.query(`UPDATE analysis_jobs SET synthesis_plan_id = 'plan_1', synthesis_merge_started = true,
    synthesis_merge_worker_id = 'wkr_merge', synthesis_merge_lease_expires_at = now() + interval '1 minute' WHERE id = $1`, [jobId]);
  await store.clearJobResult(jobId);
  const { rows } = await pg.db.query('SELECT synthesis_merge_started FROM analysis_jobs WHERE id = $1', [jobId]);
  assert.equal(rows[0].synthesis_merge_started, true);
});

// ---- BUG-06 -----------------------------------------------------------------------------------

test('BUG-06: failed chunks cannot be retried while the job is synthesizing', async () => {
  const { jobId, chunkIds } = await jobWithChunks(['completed', 'failed'], 'synthesizing');
  await assert.rejects(retryFailedAbstractionChunks(jobId, { store }), { statusCode: 409 });
  assert.equal(await store.retryFailedChunks(jobId), 0);
  assert.equal(await store.resetChunkAbstraction(jobId, chunkIds[1]), null);
  const job = await store.getJob(jobId);
  assert.equal(job.status, 'synthesizing');
  assert.equal((await store.getChunk(jobId, chunkIds[1])).abstractionStatus, 'failed');
});

// ---- BUG-07 -----------------------------------------------------------------------------------

function cleanBatchAbstract(grantor, recordingRef = 'Vol 1, Page 2') {
  return [
    'DOC TYPE: Warranty Deed',
    'DATE EXECUTED: January 1, 2020',
    'DATE RECORDED: January 2, 2020',
    `RECORDING REF: ${recordingRef}`,
    `GRANTOR: ${grantor}`,
    'GRANTEE: Mary Jones',
    'LEGAL DESC: Section 1, Block C-9',
    'MINERALS: yes - 1/2',
    'FRACTION CONVEYED: 1/2 mineral interest',
    'ISSUES: none noted',
    'CONFIDENCE: Clear batch abstract.',
  ].join('\n');
}

async function textPdf(line) {
  const doc = await pdfLib.PDFDocument.create();
  const font = await doc.embedFont(pdfLib.StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText(line, { x: 36, y: 740, size: 10, font });
  page.drawText('Executed January 1, 2020 and recorded January 2, 2020 in Vol 1, Page 2, Section 1, Block C-9. Minerals 1/2 conveyed.', { x: 36, y: 720, size: 10, font });
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

test('BUG-07: an error after the paid batch call never re-fires the Sonnet escalation', async () => {
  const pdfs = new Map([
    ['chk_0', await textPdf('WARRANTY DEED: Grantor Alice One conveys to Grantee Mary Jones.')],
    ['chk_1', await textPdf('WARRANTY DEED: Grantor Bob Two conveys to Grantee Mary Jones.')],
  ]);
  const chunks = [...pdfs].map(([id, bytes], i) => ({
    id, jobId: 'job_b7', documentId: `doc_${i}`, mediaType: 'application/pdf', originalFilename: `${id}.pdf`,
    sizeBytes: bytes.byteLength, chunkOrder: i, uploadStatus: 'uploaded', abstractionStatus: 'processing',
    abstractionWorkerId: 'wkr_b7', abstractionAttempts: 1, abstractionReclaims: 0,
  }));
  const rows = new Map(chunks.map(chunk => [chunk.id, { ...chunk }]));
  let failChk1Save = true;
  let failClaim = false;
  const batchStore = {
    async claimChunkForAbstraction(_jobId, chunkId) {
      if (failClaim) { failClaim = false; throw new Error('Neon: connection terminated unexpectedly'); }
      const row = rows.get(chunkId);
      return row.abstractionStatus === 'processing' ? row : null;
    },
    async getChunk(_jobId, chunkId) { return rows.get(chunkId); },
    async getDocumentAbstractByChunkId() { return null; },
    async saveDocumentAbstract(record) {
      if (record.chunkId === 'chk_1' && failChk1Save) { failChk1Save = false; throw new Error('Neon: write failed'); }
      const row = rows.get(record.chunkId);
      if (row.abstractionStatus !== 'processing') return null;
      rows.set(record.chunkId, { ...row, abstractionStatus: 'completed' });
      return record;
    },
    async markChunkAbstractionFailed(_jobId, chunkId) { rows.set(chunkId, { ...rows.get(chunkId), abstractionStatus: 'failed' }); return rows.get(chunkId); },
    async markChunkAbstractionRetryWait(_jobId, chunkId) { rows.set(chunkId, { ...rows.get(chunkId), abstractionStatus: 'retry_wait' }); return rows.get(chunkId); },
  };
  let escalations = 0;
  const flagged = cleanBatchAbstract('Bob Two', 'ILLEGIBLE - VERIFY MANUALLY');
  const modelClient = async request => {
    if (request.escalation) {
      escalations += 1;
      return { text: cleanBatchAbstract('Bob Two'), model: 'claude-sonnet-5-5', usage: {} };
    }
    if (request.responseSchema?.type === 'array') {
      failClaim = true; // the next claim, in the post-batch fallback, hits a transient database error
      return {
        text: JSON.stringify([{ docIndex: 1, abstract: cleanBatchAbstract('Alice One') }, { docIndex: 2, abstract: flagged }]),
        model: 'gemini-3.1-flash-lite', usage: {},
      };
    }
    return { text: flagged, model: 'gemini-3.1-flash-lite', usage: {} };
  };
  await quietly(async () => {
    try {
      await processMultiChunkAbstraction(chunks, {
        store: batchStore, workerId: 'wkr_b7', leaseMs: 60_000, maxAttempts: 3,
        blobLoader: async chunk => ({ bytes: pdfs.get(chunk.id), mediaType: 'application/pdf' }),
        modelClient,
      });
    } catch {
      // The transient claim error may surface; what matters is that nothing paid ran twice.
    }
  });
  assert.equal(rows.get('chk_0').abstractionStatus, 'completed');
  assert.equal(escalations, 1);
});

// ---- BUG-08 -----------------------------------------------------------------------------------

test('BUG-08: a 200 response whose JSON body fails to read is an error, not empty text', async () => {
  const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const brokenOk = async () => ({ ok: true, status: 200, json: async () => { throw timeoutError(); } });
  await withEnv({ GEMINI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key' }, () => withFetch(brokenOk, async () => {
    await assert.rejects(
      invokeGeminiGenerateContent({ model: 'gemini-3.1-flash-lite', maxTokens: 100, system: 's', messages: [{ role: 'user', content: 'q' }] }, { timeoutMs: 5_000 }),
      /timeout/i,
    );
    await assert.rejects(
      invokeModel({ model: 'claude-sonnet-5-5', maxTokens: 100, system: 's', messages: [{ role: 'user', content: 'q' }] }, { timeoutMs: 5_000 }),
      /timeout/i,
    );
  }));
});

// ---- BUG-09 -----------------------------------------------------------------------------------

test('BUG-09: an aborted Files API upload is not turned into an inline model call', async () => {
  // Above the Files API threshold, small enough to fit inline: the case where the abort used to be swallowed.
  const controller = new AbortController();
  const chunk = { id: 'chk_img', jobId: 'job_img', mediaType: 'image/png', originalFilename: 'plat.png' };
  const abortingFetch = async () => {
    controller.abort();
    throw new DOMException('This operation was aborted', 'AbortError');
  };
  await withEnv({ GEMINI_API_KEY: 'test-key' }, () => withFetch(abortingFetch, () => quietly(async () => {
    await assert.rejects(
      enrichVisualDeliveryForModel({ mode: 'visual' }, chunk, Buffer.alloc(2_000_000), 'gemini-3.1-flash-lite', { signal: controller.signal }),
      /abort/i,
    );
  })));
});

test('BUG-09: a shutdown abort does not split a healthy PDF', async () => {
  const doc = await pdfLib.PDFDocument.create();
  doc.addPage([200, 200]);
  doc.addPage([200, 200]);
  const bytes = Buffer.from(await doc.save());
  const controller = new AbortController();
  controller.abort();
  const parent = {
    id: 'chk_pdf', jobId: 'job_pdf', documentId: 'doc_pdf', chunkOrder: 0, originalFilename: 'deed.pdf',
    mediaType: 'application/pdf', uploadStatus: 'uploaded', abstractionStatus: 'processing', abstractionWorkerId: 'wkr_pdf',
    abstractionAttempts: 1, pageStart: 1, pageEnd: 2, sizeBytes: bytes.length, fingerprint: 'fp_pdf',
  };
  const writes = [];
  const pdfStore = {
    async claimChunkForAbstraction() { return parent; },
    async commitSplitPdfChunks() { writes.push('split'); return null; },
    async markChunkAbstractionRetryWait() { writes.push('retry_wait'); return { ...parent, abstractionStatus: 'retry_wait' }; },
    async markChunkAbstractionFailed() { writes.push('failed'); return { ...parent, abstractionStatus: 'failed' }; },
  };
  await quietly(() => processChunkAbstraction(parent, {
    store: pdfStore, workerId: 'wkr_pdf', maxAttempts: 3, signal: controller.signal,
    blobLoader: async () => ({ bytes, mediaType: 'application/pdf' }),
    blobWriter: async (_chunk, name) => { writes.push(`upload:${name}`); return { blobKey: name, blobUrl: null }; },
    modelClient: async () => { throw new DOMException('This operation was aborted', 'AbortError'); },
  }));
  assert.deepEqual(writes, ['retry_wait']);
});

// ---- BUG-10 -----------------------------------------------------------------------------------

test('BUG-10: blank or whitespace numeric settings fall back to the default instead of the minimum', () => {
  for (const raw of ['', '   ', null]) {
    assert.equal(clampInt(raw, 300_000, 5_000, 600_000), 300_000, JSON.stringify(raw));
    assert.equal(clampNumber(raw, 0.88, 0.5, 1), 0.88, JSON.stringify(raw));
  }
  assert.equal(clampInt('0', 300_000, 5_000, 600_000), 5_000);
  assert.equal(clampInt(' 42000 ', 300_000, 5_000, 600_000), 42_000);
});

// ---- BUG-11 -----------------------------------------------------------------------------------

function routeRequest(method, url, body) {
  return {
    method, url, body, headers: {}, socket: { remoteAddress: '203.0.113.7' },
    query: { path: url.replace(/^\/api\/jobs\//, '').split('/').filter(Boolean) },
  };
}

async function callRoute(method, url, body) {
  const res = {
    statusCode: 200, headers: {}, body: null,
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  try {
    await jobPathHandler(routeRequest(method, url, body), res);
  } finally {
    delete globalThis.__TITLE_ANALYZER_JOB_STORE__;
  }
  return res;
}

test('BUG-11: chunk metadata and continuation imports are closed once uploads are finalized', async () => {
  const source = await jobWithChunks(['completed'], 'complete');
  for (const status of ['ready', 'abstracting', 'synthesizing']) {
    const { jobId, chunkIds } = await jobWithChunks(['pending'], status);
    const patch = await callRoute('PATCH', `/api/jobs/${jobId}/chunks/${chunkIds[0]}`, { checksumSha256: 'a'.repeat(64) });
    assert.equal(patch.statusCode, 409, `chunk PATCH on ${status}`);
    await assert.rejects(store.importContinuationAbstracts(jobId, source.jobId), { statusCode: 409 }, `import on ${status}`);
  }
});

// ---- BUG-12 -----------------------------------------------------------------------------------

test('BUG-12: a next-document header with a filename ends the previous abstract', () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(404, {}) });
  try {
    app.ctx.__args = {
      result: 'DOCUMENT #1 (deed1.pdf):\nGRANTOR: Alice\n\nDOCUMENT #2 (deed2.pdf):\nGRANTOR: Bob',
      files: [{ name: 'deed1.pdf' }, { name: 'deed2.pdf' }],
    };
    const parsed = app.run('parseBatchResult(__args.result, __args.files, 0)');
    assert.deepEqual(parsed.map(p => p.abstract), ['(deed1.pdf):\nGRANTOR: Alice', '(deed2.pdf):\nGRANTOR: Bob']);
  } finally {
    disposeAll();
  }
});

// ---- BUG-13, BUG-14, BUG-15, BUG-16 (job view and follow-ups) --------------------------------

function jobViewServer(jobs) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    const path = String(url).replace('https://harness.invalid', '');
    calls.push(`${method} ${path}`);
    const match = path.match(/^\/api\/jobs\/(job_[A-Za-z0-9]+)$/);
    if (match && method === 'GET' && jobs[match[1]]) return jsonResponse(200, { job: jobs[match[1]] });
    if (/\/retry-failed$/.test(path)) return jsonResponse(200, { job: jobs.job_A });
    return jsonResponse(404, { error: 'not found' });
  };
  return { calls, fetchImpl };
}

test('BUG-13: reopening a job with the rename editor open renders its header', async () => {
  const server = jobViewServer({ job_A: { id: 'job_A', status: 'complete', subjectTract: 'Tract Alpha' } });
  const app = loadIndex({ fetchImpl: server.fetchImpl });
  try {
    app.run("location.hash = '#/job/job_A'; jobNameEditor = { jobId: 'job_A' };");
    await app.run("loadJobView('job_A')");
    await tick(10);
    const header = app.getEl('jobHeader').innerHTML;
    assert.doesNotMatch(header, /Loading job/);
    assert.match(header, /Tract Alpha/);
  } finally {
    disposeAll();
  }
});

test('BUG-14: a job action that finishes after navigation leaves the other job view alone', async () => {
  const server = jobViewServer({ job_A: { id: 'job_A', status: 'partial_failed' } });
  const app = loadIndex({ fetchImpl: server.fetchImpl });
  try {
    app.run("location.hash = '#/job/job_B';");
    app.getEl('jobHeader').innerHTML = 'JOB B HEADER';
    await app.run("runJobAction({ id: 'job_A', status: 'partial_failed' }, '/retry-failed')");
    await tick(10);
    assert.equal(app.getEl('jobHeader').innerHTML, 'JOB B HEADER');
    assert.equal(server.calls.includes('GET /api/jobs/job_A'), false);
  } finally {
    disposeAll();
  }
});

test('BUG-15: a stalled finalized job in ready status is kicked like an abstracting one', async () => {
  const server = makeJobServer({});
  const app = loadIndex({ fetchImpl: server.fetch });
  try {
    app.run("var __state = { jobId: 'job_1', scope: 'run', cancelled: false }; activeJobPollState = __state;");
    for (let i = 0; i <= app.run('WORKFLOW_STALL_THRESHOLD'); i += 1) {
      await app.run("maybeKickStalledJobWorkflow(__state, { id: 'job_1', status: 'ready' })");
    }
    assert.ok(server.calls.includes('POST /api/jobs/job_1/abstraction/process'));
  } finally {
    disposeAll();
  }
});

test('BUG-16: a follow-up after a browser-synthesized update does not query the superseded server opinion', async () => {
  const calls = [];
  const app = loadIndex({
    fetchImpl: async (url, options = {}) => {
      calls.push(`${options.method || 'GET'} ${String(url).replace('https://harness.invalid', '')}`);
      if (String(url).endsWith('/api/analyze')) return jsonResponse(200, { content: [{ type: 'text', text: 'Browser answer' }] });
      return jsonResponse(200, { followup: { answer: 'Stale server answer' } });
    },
  });
  try {
    app.run(`conversationHistory = [
      { role: 'user', content: 'run 1', kind: 'analysis-input' },
      { role: 'assistant', content: 'OPINION V1', kind: 'title-opinion', sourceJobId: 'job_old' },
      { role: 'user', content: 'run 2', kind: 'analysis-input' },
      { role: 'assistant', content: 'OPINION V2', kind: 'title-opinion', sourceJobId: null },
    ];`);
    await app.run("runFollowupTurn('Who owns the minerals?', conversationHistory)");
    await tick(10);
    assert.equal(calls.some(call => call.includes('/api/jobs/job_old/followup')), false);
  } finally {
    disposeAll();
  }
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`not ok - ${name}`);
    console.error(err);
    failed += 1;
  }
}
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
