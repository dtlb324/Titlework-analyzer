import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import vm from 'vm';
import handler from '../api/analyze.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const indexHtml = readFileSync(join(root, 'public/index.html'), 'utf8');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const script = [
  readFileSync(join(root, 'public/opinion-checks.js'), 'utf8'),
  readFileSync(join(root, 'public/synthesis-text.js'), 'utf8'),
  readFileSync(join(root, 'public/app.js'), 'utf8'),
].join('\n');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function mockReq(body, headers = {}) {
  return {
    method: 'POST',
    body,
    headers: { 'x-forwarded-for': '198.51.100.42', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
  return res;
}

function escapedHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function runClientScript(assertions) {
  const storage = new Map();
  const sandbox = {
    console: { log() {}, error() {}, warn() {}, debug() {} },
    assert,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    RegExp,
    Error,
    Promise,
    Array,
    String,
    Number,
    document: {
      addEventListener() {},
      getElementById() {
        return {
          addEventListener() {},
          style: {},
          classList: { add() {}, remove() {} },
          innerHTML: '',
          textContent: '',
          disabled: false,
          value: '',
          focus() {},
        };
      },
      createElement() {
        return {
          _text: '',
          set textContent(value) {
            this._text = String(value);
            this.innerHTML = escapedHtml(value);
          },
          get textContent() { return this._text; },
          innerHTML: '',
        };
      },
    },
    window: {},
    sessionStorage: {
      getItem() { return ''; },
      setItem() {},
      removeItem() {},
    },
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get() { return null; } },
      text: async () => JSON.stringify({ content: [{ text: 'ok' }] }),
    }),
  };
  return await vm.runInNewContext(`${script}\n(async () => {\n${assertions}\n})()`, sandbox);
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('server returns 413 for requests over the configured Cloud Run envelope', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevLimit = process.env.ANALYZE_MAX_REQUEST_BYTES;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.ANALYZE_MAX_REQUEST_BYTES = '1000';
  const req = mockReq({
    model: 'gemini-2.5-flash',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'x'.repeat(2000) }],
  });
  const res = mockRes();
  await handler(req, res);
  if (prevKey) process.env.GEMINI_API_KEY = prevKey;
  else delete process.env.GEMINI_API_KEY;
  if (prevLimit) process.env.ANALYZE_MAX_REQUEST_BYTES = prevLimit;
  else delete process.env.ANALYZE_MAX_REQUEST_BYTES;

  assert(res.statusCode === 413, `Expected 413, got ${res.statusCode}`);
  assert(String(res.body?.error).includes('configured'), 'Expected configured limit guidance');
});

test('server maps upstream aborts to 504 before Cloud Run request timeout', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevFetch = global.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  global.fetch = async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  };

  const req = mockReq({
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hello' }],
  }, { 'x-request-id': 'test-timeout' });
  const res = mockRes();
  await handler(req, res);

  global.fetch = prevFetch;
  if (prevKey) process.env.GEMINI_API_KEY = prevKey;
  else delete process.env.GEMINI_API_KEY;

  assert(res.statusCode === 504, `Expected 504, got ${res.statusCode}`);
  assert(res.headers['X-Request-Id'] === 'test-timeout', 'Expected request id header');
});

test('client keeps a safe request envelope below the Cloud Run proxy limit', async () => {
  await runClientScript(`
    assert(CLOUD_RUN_MAX_REQUEST_BYTES >= 20_000_000, 'Cloud Run request ceiling should be above the old Vercel limit');
    assert(REQUEST_ENVELOPE_SAFE_BYTES <= CLOUD_RUN_MAX_REQUEST_BYTES, 'Envelope safety budget should stay below Cloud Run max request bytes');
    assert(MAX_PAYLOAD_BYTES < REQUEST_ENVELOPE_SAFE_BYTES, 'File payload budget should reserve request overhead');
    assert(CLOUD_RUN_REQUEST_TIMEOUT_MS >= 240_000, 'Client timeout budget should reflect longer Cloud Run requests');
  `);
});

test('client splits abstraction batches after synthetic 413 errors', async () => {
  await runClientScript(`
    let combinedAttempts = 0;
    let singleAttempts = 0;
    callBackend = async function(messages) {
      const docBlocks = messages[0].content.filter(block => block.type === 'document').length;
      if (docBlocks === 2) {
        combinedAttempts++;
        throw new Error('File too large (HTTP 413): synthetic test');
      }
      singleAttempts++;
      const prompt = messages[0].content.find(block => block.type === 'text').text;
      const docNum = Number(prompt.match(/DOCUMENT #(\\d+)/)[1]);
      return 'DOCUMENT #' + docNum + ':\\nAbstract OK';
    };
    const result = await abstractBatch([
      { name: 'a.pdf', type: 'application/pdf', size: 100, data: 'aaa' },
      { name: 'b.pdf', type: 'application/pdf', size: 100, data: 'bbb' },
    ], 0, true);
    assert(combinedAttempts === 1, 'Expected one combined failed attempt');
    assert(singleAttempts === 2, 'Expected two single-file retries');
    assert(result.includes('DOCUMENT #1') && result.includes('DOCUMENT #2'), 'Expected both documents in split result');
  `);
});

test('client splits abstraction batches after synthetic timeout errors', async () => {
  await runClientScript(`
    let combinedAttempts = 0;
    callBackend = async function(messages) {
      const docBlocks = messages[0].content.filter(block => block.type === 'document').length;
      if (docBlocks === 2) {
        combinedAttempts++;
        throw new Error('Timeout error (HTTP 504): synthetic test');
      }
      const prompt = messages[0].content.find(block => block.type === 'text').text;
      const docNum = Number(prompt.match(/DOCUMENT #(\\d+)/)[1]);
      return 'DOCUMENT #' + docNum + ':\\nAbstract OK';
    };
    const result = await abstractBatch([
      { name: 'timeout-a.pdf', type: 'application/pdf', size: 100, data: 'aaa' },
      { name: 'timeout-b.pdf', type: 'application/pdf', size: 100, data: 'bbb' },
    ], 0, true);
    assert(combinedAttempts === 1, 'Expected one timed-out combined attempt');
    assert(result.includes('DOCUMENT #1') && result.includes('DOCUMENT #2'), 'Expected timeout split result');
  `);
});

test('single PDF timeout fallback uses finer PDF chunks', async () => {
  await runClientScript(`
    let observedChunkRaw = 0;
    splitPdfIntoEntries = async function(source, slotsAvailable, maxChunkRaw) {
      observedChunkRaw = maxChunkRaw;
      return [
        { name: 'large (pp 1-2).pdf', type: 'application/pdf', size: 100, data: 'aaa', pageRange: [1, 2] },
        { name: 'large (pp 3-4).pdf', type: 'application/pdf', size: 100, data: 'bbb', pageRange: [3, 4] },
      ];
    };
    callBackend = async function(messages) {
      const prompt = messages[0].content.find(block => block.type === 'text').text;
      const docNum = Number(prompt.match(/DOCUMENT #(\\d+)/)[1]);
      return 'DOCUMENT #' + docNum + ':\\nPart abstract';
    };
    const result = await abstractSinglePdfOnTimeout({
      name: 'large.pdf',
      type: 'application/pdf',
      size: 2_000_000,
      data: 'base64',
      sourceFile: { name: 'large.pdf', type: 'application/pdf', size: 2_000_000 },
    }, 0);
    assert(observedChunkRaw === TIMEOUT_SPLIT_CHUNK_RAW, 'Expected timeout fallback chunk size');
    assert(observedChunkRaw < MAX_PDF_CHUNK_RAW_BYTES, 'Timeout fallback should split finer than normal oversize chunks');
    assert(result.includes('pp 1-2') && result.includes('pp 3-4'), 'Expected page ranges in merged timeout result');
  `);
});

test('large PDF ingest keeps durable uploads whole with page range metadata', async () => {
  await runClientScript(`
    let splitCalled = false;
    splitPdfIntoEntries = async function() {
      splitCalled = true;
      return [
        { name: 'large (pp 1-2).pdf', type: 'application/pdf', size: 100, data: 'aaa', pageRange: [1, 2] },
        { name: 'large (pp 3-4).pdf', type: 'application/pdf', size: 100, data: 'bbb', pageRange: [3, 4] },
      ];
    };
    readFileAsBase64 = async function() { return 'base64'; };
    PDFLib = {
      PDFDocument: {
        load: async function() {
          return { getPageCount: function() { return 7; } };
        },
      },
    };
    window.PDFLib = PDFLib;
    const file = {
      name: 'large.pdf',
      type: 'application/pdf',
      size: 2_000_000,
      arrayBuffer: async function() { return new ArrayBuffer(8); },
    };
    const entries = await prepareFileEntries(file, 400);
    assert(splitCalled === false, 'Expected large PDF ingest not to call page splitting');
    assert(entries.length === 1, 'Expected one whole-PDF entry');
    assert(entries[0].name === 'large.pdf', 'Expected original PDF filename preserved');
    assert(entries[0].pageRange[0] === 1 && entries[0].pageRange[1] === 7, 'Expected whole-PDF page range metadata');
    assert(entries[0].splitFrom === null || entries[0].splitFrom === undefined, 'Whole PDF should not be marked as split');
  `);
});

test('browser abstraction keeps medium-large single PDFs whole before split fallback', async () => {
  await runClientScript(`
    let splitCalled = false;
    splitPdfIntoEntries = async function() {
      splitCalled = true;
      return [];
    };
    callBackend = async function(messages) {
      const docBlocks = messages[0].content.filter(block => block.type === 'document');
      assert(docBlocks.length === 1, 'Expected one whole PDF document block');
      return 'DOCUMENT #1:\\nWhole PDF abstract';
    };
    const result = await abstractBatch([{
      name: 'medium-large.pdf',
      type: 'application/pdf',
      size: 9_000_000,
      data: 'x'.repeat(13_000_000),
      sourceFile: { name: 'medium-large.pdf', type: 'application/pdf', size: 9_000_000 },
    }], 0, true);
    assert(splitCalled === false, 'Expected medium-large single PDF to stay whole before split fallback');
    assert(result.includes('Whole PDF abstract'), 'Expected whole-PDF abstraction result');
  `);
});

test('browser fallback splits a single PDF that exceeds the request envelope', async () => {
  await runClientScript(`
    let splitCalled = false;
    splitPdfIntoEntries = async function(source, slotsAvailable, maxChunkRaw) {
      splitCalled = true;
      return [
        { name: 'huge (pp 1-2).pdf', type: 'application/pdf', size: 100, data: 'aaa', pageRange: [1, 2] },
        { name: 'huge (pp 3-4).pdf', type: 'application/pdf', size: 100, data: 'bbb', pageRange: [3, 4] },
      ];
    };
    callBackend = async function(messages) {
      const prompt = messages[0].content.find(block => block.type === 'text').text;
      const docNum = Number(prompt.match(/DOCUMENT #(\\d+)/)[1]);
      return 'DOCUMENT #' + docNum + ':\\nPart abstract';
    };
    const result = await abstractBatch([{
      name: 'huge.pdf',
      type: 'application/pdf',
      size: 9_000_000,
      data: 'x'.repeat(19_000_000),
      sourceFile: { name: 'huge.pdf', type: 'application/pdf', size: 9_000_000 },
    }], 0, true);
    assert(splitCalled, 'Expected oversized single PDF to use page-split fallback');
    assert(result.includes('pp 1-2') && result.includes('pp 3-4'), 'Expected split page ranges in fallback result');
  `);
});

test('synthesis recursively splits oversized request envelopes', async () => {
  await runClientScript(`
    let synthesisCalls = 0;
    callBackend = async function(messages) {
      synthesisCalls++;
      return 'summary ' + synthesisCalls;
    };
    const abstracts = Array.from({ length: 6 }, (_, i) => ({
      filename: 'doc-' + (i + 1) + '.pdf',
      abstract: 'x'.repeat(3_000_000),
    }));
    const result = await synthesizeAbstracts(
      abstracts,
      '',
      '',
      'Oversized synthesis regression test.',
      SYNTHESIS_PROMPT
    );
    assert(synthesisCalls > 1, 'Expected oversized synthesis to split into multiple calls');
    assert(result.includes('summary'), 'Expected merged synthesis output');
  `);
});

test('timeout classifier catches platform and Anthropic timeout shapes', async () => {
  await runClientScript(`
    assert(isTimeoutError(new Error('Cloud Run request timeout')), 'Expected Cloud Run timeout match');
    assert(isTimeoutError(new Error('Timeout error (HTTP 504)')), 'Expected HTTP 504 match');
    assert(isTimeoutError(new Error('The operation was aborted after upstream timeout')), 'Expected abort timeout match');
  `);
});

test('follow-up context uses latest title opinion and excludes analysis payloads', async () => {
  await runClientScript(`
    conversationHistory = [
      { role: 'user', content: 'old raw synthesis input', displayText: 'Analyzed 2 document(s)', kind: 'analysis-input' },
      { role: 'assistant', content: 'OLD TITLE OPINION', kind: 'title-opinion' },
      { role: 'user', content: 'new raw synthesis input that should be excluded', displayText: 'Added 1 more document', kind: 'analysis-input' },
      { role: 'assistant', content: 'NEW TITLE OPINION', kind: 'title-opinion' },
      { role: 'user', content: 'prior follow-up', kind: 'followup' },
      { role: 'assistant', content: 'prior answer', kind: 'followup' },
      { role: 'user', content: 'current question', kind: 'followup' },
    ];
    const messages = buildFollowupMessages('current question');
    const body = messages[0].content;
    assert(body.includes('NEW TITLE OPINION'), 'Expected latest title opinion');
    assert(!body.includes('OLD TITLE OPINION'), 'Should not use stale title opinion');
    assert(!body.includes('new raw synthesis input'), 'Should exclude bulky analysis payloads');
  `);
});

test('follow-up fallback trims until the request is inside the safe envelope', async () => {
  await runClientScript(`
    conversationHistory = [
      { role: 'user', content: 'raw synthesis input', displayText: 'Analyzed 1 document', kind: 'analysis-input' },
      { role: 'assistant', content: 'x'.repeat(5_000_000), kind: 'title-opinion' },
      { role: 'user', content: 'current question', kind: 'followup' },
    ];
    const messages = buildFollowupMessages('current question');
    const bytes = estimateRequestBytes(SYNTHESIS_MODEL, SYNTHESIS_MAX_TOKENS, SYNTHESIS_PROMPT, messages);
    assert(bytes <= REQUEST_ENVELOPE_SAFE_BYTES, 'Expected trimmed follow-up to fit safe envelope');
  `);
});

test('checkpoint signatures include content fingerprints', async () => {
  await runClientScript(`
    const first = getFileSignature([{ name: 'same.pdf', type: 'application/pdf', size: 100, data: 'aaa' }], 0, 'initial');
    const second = getFileSignature([{ name: 'same.pdf', type: 'application/pdf', size: 100, data: 'bbb' }], 0, 'initial');
    assert(first !== second, 'Expected same-name and same-size files with different data to get different checkpoint keys');
  `);
});

test('README bulk-processing constants match code', async () => {
  await runClientScript(`
    assert(MAX_DOCS_PER_BATCH === 24, 'Expected browser fallback max docs per batch to be 24');
    assert(maxDocsForPayload(700_000) === 24, 'Expected mid-sized fallback payloads to batch under Cloud Run limits');
    assert(maxDocsForPayload(900_000) === 1, 'Expected larger fallback payloads to stay isolated');
    const fallbackBatches = buildAdaptiveBatches(Array.from({ length: 10 }, (_, i) => ({
      name: 'small-' + i + '.pdf',
      type: 'application/pdf',
      size: 100_000,
      data: 'x'.repeat(100_000),
    })));
    assert(fallbackBatches.length === 1, 'Expected 10 small fallback docs to fit into one batch');
    assert(fallbackBatches[0].files.length === 10, 'Expected single fallback batch to carry all 10 small docs');
    assert(MAX_PAYLOAD_BYTES > 10_000_000, 'Expected payload cap to reflect Cloud Run envelope budget');
  `);
  assert(readme.includes('up to 24 small documents per call'), 'README should document current fallback batch size');
  assert(!readme.includes('up to 2 documents per call'), 'README should not advertise stale 2-document fallback batching');
});

test('retry-failed clears the stale saved result before requeueing chunks', async () => {
  const { retryFailedAbstractionChunks } = await import('../api/_lib/queue.js');
  const chunks = [
    { id: 'chk_1', jobId: 'job_1', abstractionStatus: 'failed' },
    { id: 'chk_2', jobId: 'job_1', abstractionStatus: 'completed' },
  ];
  let savedResult = { planId: 'plan_old', finalTitleOpinion: 'stale opinion', status: 'partial_failed' };
  const calls = [];
  const store = {
    async getJob() { return { id: 'job_1', status: 'partial_failed', totalDocuments: 2, completedDocuments: 1, failedDocuments: 1 }; },
    async retryFailedChunks(jobId) {
      calls.push('retryFailedChunks');
      let reset = 0;
      for (const chunk of chunks) {
        if (chunk.abstractionStatus === 'failed' || chunk.abstractionStatus === 'retry_wait') {
          chunk.abstractionStatus = 'pending';
          reset += 1;
        }
      }
      return reset;
    },
    async clearJobResult(jobId) { calls.push('clearJobResult'); savedResult = null; return true; },
    async updateJob(jobId, patch) { calls.push(`updateJob:${patch.status}`); return { id: jobId, ...patch }; },
    async getAbstractionStatus() {
      return { total: 2, pending: 1, processing: 0, completed: 1, failed: 0, retry_wait: 0, failedChunks: [] };
    },
  };
  const result = await retryFailedAbstractionChunks('job_1', { store });
  assert(result.reset === 1, `Expected 1 chunk reset, got ${result.reset}`);
  assert(calls.includes('clearJobResult'), `Expected clearJobResult call after requeueing chunks; calls were: ${calls.join(',')}`);
  assert(savedResult === null, 'Expected stale saved result to be cleared');
});

test('cancel leaves a complete job and its opinion alone', async () => {
  const { cancelAbstractionJob } = await import('../api/_lib/queue.js');
  let cancelCalls = 0;
  const completeStore = {
    async getJob() { return { id: 'job_1', status: 'complete' }; },
    async cancelJob() { cancelCalls += 1; return { id: 'job_1', status: 'canceled' }; },
  };
  let rejected = null;
  try { await cancelAbstractionJob('job_1', { store: completeStore }); } catch (err) { rejected = err; }
  assert(rejected?.statusCode === 409, `Expected 409 for a complete job, got ${rejected?.statusCode}`);
  assert(cancelCalls === 0, 'Complete job must not be canceled');

  let reads = 0;
  const racingStore = {
    async getJob() { reads += 1; return { id: 'job_1', status: reads === 1 ? 'synthesizing' : 'complete' }; },
    async cancelJob() { return null; },
  };
  rejected = null;
  try { await cancelAbstractionJob('job_1', { store: racingStore }); } catch (err) { rejected = err; }
  assert(rejected?.statusCode === 409, `Expected 409 when the job completed mid-cancel, got ${rejected?.statusCode}`);

  const source = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  const start = source.indexOf('async cancelJob(');
  const body = source.slice(start, source.indexOf('\n    async ', start + 1));
  assert(body.includes("AND status <> 'complete'"), 'cancelJob SQL must not overwrite a complete job');
});

test('retry resets give exhausted chunks a fresh attempt budget', () => {
  const source = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  for (const method of ['async retryFailedChunks(', 'async resetChunkAbstraction(']) {
    const start = source.indexOf(method);
    assert(start >= 0, `Expected ${method} in jobs.js`);
    const body = source.slice(start, source.indexOf('\n    async ', start + method.length));
    assert(body.includes('resetChunksForRetry(jobId'), `${method} must use resetChunksForRetry`);
  }
  const start = source.indexOf('async function resetChunksForRetry(');
  const body = source.slice(start, source.indexOf('\n  return {', start));
  assert(body.includes('abstraction_attempts = 0'), 'resetChunksForRetry must reset abstraction_attempts');
  assert(body.includes('abstraction_reclaims = 0'), 'resetChunksForRetry must reset abstraction_reclaims');
});

function postgresMethod(name, bindings = {}) {
  const source = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  const start = source.indexOf(`    async ${name}(`);
  const end = source.indexOf('\n    },', start) + 6;
  return vm.runInNewContext(`({ ${source.slice(start, end)} })`, bindings)[name];
}

async function pgliteJobWithPendingChunk(pg, store, status) {
  const job = await store.createJob({ subjectTract: 'Section 12', contextNotes: '', totalDocuments: 1 });
  const fingerprint = `fp_${status}_${job.id}`;
  const doc = await store.createDocument(job.id, { originalFilename: 'deed.pdf', mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint });
  await store.createChunk(job.id, doc.id, { chunkOrder: 0, originalFilename: 'deed.pdf', mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint });
  await pg.db.query("UPDATE analysis_jobs SET status = $2, uploads_finalized_at = CASE WHEN $2 IN ('created', 'uploading') THEN NULL ELSE now() END WHERE id = $1", [job.id, status]);
  return job.id;
}

test('worker job discovery lists only jobs that are ready for abstraction', async () => {
  const { createPostgresJobStore } = await import('../api/_lib/jobs.js');
  const { createPgliteSql } = await import('./helpers/pglite-sql.js');
  const pg = createPgliteSql();
  const store = createPostgresJobStore({ sql: pg.sql });
  const statuses = ['created', 'uploading', 'ready', 'abstracting', 'synthesizing', 'complete', 'partial_failed', 'failed', 'canceled'];
  const ids = {};
  for (const status of statuses) ids[status] = await pgliteJobWithPendingChunk(pg, store, status);
  const listed = new Set(await store.listRunnableAbstractionJobIds(100));
  const listedStatuses = statuses.filter(status => listed.has(ids[status]));
  assert(
    JSON.stringify(listedStatuses) === JSON.stringify(['ready', 'abstracting']),
    `Expected only ready and abstracting jobs listed, got ${JSON.stringify(listedStatuses)}`,
  );
});

test('saveJobResult does not overwrite a concurrently completed or canceled job', async () => {
  const { createPostgresJobStore } = await import('../api/_lib/jobs.js');
  const { createPgliteSql } = await import('./helpers/pglite-sql.js');
  const pg = createPgliteSql();
  const store = createPostgresJobStore({ sql: pg.sql });
  for (const concurrentStatus of ['complete', 'canceled']) {
    const job = await store.createJob({ subjectTract: 'Section 12', contextNotes: '', totalDocuments: 1 });
    await pg.db.query("UPDATE analysis_jobs SET status = 'synthesizing', synthesis_plan_id = 'plan_test' WHERE id = $1", [job.id]);
    assert(await store.claimSynthesisMerge(job.id, 'plan_test', { workerId: 'worker_old' }), 'Expected the merge claim');
    const staleSnapshot = await store.getJob(job.id);
    await pg.db.query('UPDATE analysis_jobs SET status = $2 WHERE id = $1', [job.id, concurrentStatus]);
    const saved = await store.saveJobResult.call(
      { ...store, getJob: async () => staleSnapshot },
      job.id,
      { status: 'partial_failed', finalTitleOpinion: 'late opinion', mergeWorkerId: 'worker_old', planId: 'plan_test' },
    );
    const { rows } = await pg.db.query(
      'SELECT j.status, j.synthesis_merge_worker_id, r.id AS result_id FROM analysis_jobs j LEFT JOIN job_results r ON r.job_id = j.id WHERE j.id = $1',
      [job.id],
    );
    assert(saved === null, `Expected the late save to be refused on a ${concurrentStatus} job`);
    assert(rows[0].status === concurrentStatus, `Expected concurrent ${concurrentStatus} to survive, got ${rows[0].status}`);
    assert(rows[0].result_id === null, `Expected no result row on a ${concurrentStatus} job`);
    assert(rows[0].synthesis_merge_worker_id === null, 'Expected the merge lease to be released after a lost status race');
  }
});

test('enqueue abstraction propagates non-transition update failures', async () => {
  const { enqueueAbstractionJob } = await import('../api/_lib/queue.js');
  const { JobApiError, assertValidStatusTransition } = await import('../api/_lib/jobs.js');
  const errors = [new Error('database offline'), new JobApiError('A different conflict.', 409)];
  for (const error of errors) {
    let caught;
    try {
      await enqueueAbstractionJob('job_test', { store: {
        getJob: async () => ({ status: 'ready' }), updateJob: async () => { throw error; },
      } });
    } catch (err) { caught = err; }
    assert(caught === error, `Expected enqueue to propagate ${error.message}`);
  }
  let conflict;
  try { assertValidStatusTransition('complete', 'abstracting'); } catch (err) { conflict = err; }
  const snapshot = await enqueueAbstractionJob('job_test', { store: {
    getJob: async () => ({ status: 'ready' }), updateJob: async () => { throw conflict; },
  } });
  assert(snapshot.job.status === 'ready', 'Expected invalid-transition conflicts alone to be tolerated');
});

test('synthesis enqueue and abstraction retry propagate update failures in every branch', async () => {
  const { isInvalidJobStatusTransition } = await import('../api/_lib/jobs.js');
  const source = readFileSync(join(root, 'api/_lib/queue.js'), 'utf8');
  for (const [name, statuses] of [['enqueueSynthesisJob', ['abstracting', 'failed', 'partial_failed']], ['retryFailedAbstractionChunks', ['partial_failed']]]) {
    const start = source.indexOf(`export async function ${name}(`);
    const end = source.indexOf('\n}', start) + 2;
    const fn = vm.runInNewContext(`${source.slice(start, end).replace('export ', '')}; ${name}`, {
      getJobOrThrow: store => store.getJob(), isJobCanceled: job => job.status === 'canceled',
      planJobSynthesis: async () => ({ plan: { planId: 'plan_test' } }),
      uploadsStillOpen: () => false, getAbstractionSnapshot: async () => ({}), publicSynthesisStatus: status => status,
      isInvalidJobStatusTransition, DEFAULT_STALE_LEASE_MS: 1000, nowIso: () => 'test-time',
      markExpiredFailedChunks: async () => [],
      ORIGINAL_FILE_EXPIRED_TYPE: 'original_file_expired',
      ORIGINAL_FILE_EXPIRED_MESSAGE: 'The original file expired and is no longer available.',
    });
    for (const status of statuses) {
      const failure = new Error(`database offline while ${name}/${status}`);
      let caught;
      try {
        await fn('job_test', { store: {
          getJob: async () => ({ status }), updateJob: async () => { throw failure; },
          getJobResult: async () => null, getSynthesisStatus: async () => ({}), retryFailedChunks: async () => 1,
        } });
      } catch (error) { caught = error; }
      assert(caught === failure, `Expected ${name}/${status} to propagate its update failure`);
    }
  }
});

test('saveJobResult propagates storage failures and releases its merge lease', async () => {
  const { isValidStatusTransition } = await import('../api/_lib/jobs.js');
  for (const stage of ['read', 'write']) {
    const failure = new Error(`database offline during ${stage}`);
    let released = false;
    const sql = async strings => {
      const query = strings.join('?');
      if (query.includes('SET synthesis_merge_worker_id = NULL')) { released = true; return []; }
      if (stage === 'write' && query.includes('INSERT INTO job_results')) throw failure;
      return [{ id: 'res_test' }];
    };
    const save = postgresMethod('saveJobResult', {
      ensureSchema: async () => {}, sql, randomUUID: () => 'test',
      BLANK_CHARACTERS: '\t\n\v\f\r ',
      JOB_RESULT_STATUSES: new Set(['complete', 'partial_failed', 'failed']),
      isValidStatusTransition, rowToJobResult: row => row,
    });
    let caught;
    try {
      await save.call({
        getJob: async () => { if (stage === 'read') throw failure; return { status: 'synthesizing' }; },
      }, 'job_test', { status: 'complete', mergeWorkerId: 'worker_test', planId: 'plan_test' });
    } catch (error) { caught = error; }
    assert(caught === failure, `Expected ${stage} failure to propagate`);
    assert(released, `Expected merge lease release after ${stage} failure`);
  }
});

test('throwing waitUntil hooks are logged without rejecting scheduled work', async () => {
  const { scheduleBackgroundProcessing, scheduleBackgroundSynthesis } = await import('../api/_lib/queue.js');
  const events = [];
  const originalError = console.error;
  console.error = text => events.push(JSON.parse(text));
  try {
    for (const [index, schedule] of [scheduleBackgroundProcessing, scheduleBackgroundSynthesis].entries()) {
      const jobId = `job_hook_${index}`;
      const promise = schedule(jobId, {
        budgetMs: 1, store: { getJob: async () => ({ status: 'canceled' }) },
        waitUntil: () => { throw new Error('hook registration failed'); },
      });
      await promise;
      assert(events.some(event => event.event === 'workflow_wait_until_error' && event.jobId === jobId && event.reason === 'hook registration failed'),
        'Expected a structured hook-registration error for each scheduler');
    }
  } finally { console.error = originalError; }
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
    console.error(`  ${err.message}`);
    failed++;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
