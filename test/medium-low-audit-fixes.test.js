// Regression tests for the medium/low findings in the 0e894d0 bug audit (BUG-17 to BUG-48).
import assert from 'node:assert/strict';
import { classifyAbstractionError, extractRetryAfterMs } from '../api/_lib/abstraction.js';
import { uploadGeminiFile } from '../api/_lib/gemini-files.js';
import { resolveGeminiThinkingConfig } from '../api/_lib/gemini-request.js';
import { createPostgresJobStore, resetJobRateLimits } from '../api/_lib/jobs.js';
import { enqueueAbstractionJob } from '../api/_lib/queue.js';
import blobUploadHandler from '../api/blob/upload.js';
import { invokeModel } from '../api/_lib/model-client.js';
import { buildOpenRouterRequestBody } from '../api/_lib/openrouter-request.js';
import { validateObjectRef } from '../api/_lib/storage.js';
import { answerFollowupQuestion } from '../api/_lib/synthesis.js';
import { normalizeMediaType, validateCreateChunkInput, validatePatchJobInput } from '../api/_lib/validators.js';
import jobPathHandler from '../api/jobs/[...path].js';
import { scoreField } from '../scripts/compare-ocr-models.mjs';
import { createPgliteSql } from './helpers/pglite-sql.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

test('BUG-17: a follow-up cut off by the context window is reported as truncated', async () => {
  const store = {
    getJob: async () => ({ id: 'job_x', status: 'completed' }),
    getJobResult: async () => ({ finalTitleOpinion: '# Title Opinion\nB owns 100% of the minerals.', generatedAt: new Date().toISOString() }),
  };
  await assert.rejects(
    answerFollowupQuestion('job_x', 'Who owns the minerals?', {
      store,
      modelClient: async () => ({ text: 'B owns', stopReason: 'model_context_window_exceeded', usage: {} }),
    }),
    err => err.code === 'output_truncated' && /model_context_window_exceeded/.test(err.message),
  );
});

test('BUG-24: a Gemini file that never becomes ACTIVE is a timeout, and a failed status check keeps its HTTP status', async () => {
  const filesApi = pollResponse => async (url, init = {}) => {
    if (init.method === 'POST') return new Response(JSON.stringify({ file: { name: 'files/abc123', uri: 'https://files/abc123', mimeType: 'image/png' } }), { status: 200 });
    if (init.method === 'DELETE') return new Response('{}', { status: 200 });
    return pollResponse();
  };
  const previousFetch = globalThis.fetch;
  try {
    await withEnv({ GEMINI_API_KEY: 'test-key', GEMINI_FILE_API_POLL_MS: '100', GEMINI_FILE_API_POLL_MAX_MS: '1000' }, async () => {
      globalThis.fetch = filesApi(() => new Response(JSON.stringify({ name: 'files/abc123', state: 'PROCESSING' }), { status: 200 }));
      await assert.rejects(
        uploadGeminiFile(Buffer.alloc(2_000_000), 'image/png', 'plat.png'),
        err => classifyAbstractionError(err) === 'upstream_timeout',
      );
      globalThis.fetch = filesApi(() => new Response(JSON.stringify({ error: { message: 'Backend unavailable' } }), { status: 503, headers: { 'retry-after': '3' } }));
      await assert.rejects(
        uploadGeminiFile(Buffer.alloc(2_000_000), 'image/png', 'plat.png'),
        err => err.status === 503 && extractRetryAfterMs(err) === 3_000,
      );
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('BUG-25: provider errors carry Retry-After so the backoff can honor it', async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '7' },
  });
  try {
    await withEnv({ ANTHROPIC_API_KEY: 'test-key', MODEL_PROVIDER: undefined }, async () => {
      const err = await invokeModel({ model: 'claude-sonnet-5-5', maxTokens: 100, system: 's', messages: [{ role: 'user', content: 'q' }] })
        .then(() => null, e => e);
      assert.ok(err, 'expected the 429 to throw');
      assert.equal(err.status, 429);
      assert.equal(err.retryAfter, '7');
      assert.equal(extractRetryAfterMs(err), 7_000);
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('BUG-26: thinking budgets are sent only to models that accept them', () => {
  withEnv({ GEMINI_THINKING_BUDGET: undefined, GEMINI_THINKING_LEVEL: undefined }, () => {
    assert.equal(resolveGeminiThinkingConfig('gemini-2.0-flash'), null);
    assert.equal(resolveGeminiThinkingConfig('gemini-2.5-pro'), null);
    assert.deepEqual(resolveGeminiThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 0 });
    assert.deepEqual(resolveGeminiThinkingConfig('gemini-2.5-pro', { thinkingBudget: 512 }), { thinkingBudget: 512 });
  });
  withEnv({ GEMINI_THINKING_BUDGET: '   ' }, () => {
    assert.equal(resolveGeminiThinkingConfig('gemini-2.5-pro'), null, 'a blank env value is unset, not 0');
  });
});

test('BUG-27: bad requests fail fast and only real size errors route to payload_too_large', () => {
  assert.equal(classifyAbstractionError(Object.assign(new Error('Invalid payload: unknown field'), { status: 400 })), 'invalid_request');
  assert.equal(classifyAbstractionError(Object.assign(new Error('Requested entity was not found.'), { status: 404 })), 'invalid_request');
  assert.equal(classifyAbstractionError(Object.assign(new Error('prompt is too long: 250000 tokens'), { status: 400 })), 'payload_too_large');
  assert.equal(classifyAbstractionError(new Error('The input token count exceeds the maximum number of tokens allowed')), 'payload_too_large');
});

test('BUG-28: object keys with empty or dot segments are refused at upload time', () => {
  const config = { bucket: 'title-bucket' };
  const objectRef = key => ({ jobId: 'job_a', chunkId: 'chk_b', objectKey: key, objectUrl: `https://storage.googleapis.com/title-bucket/${key}` });
  assert.equal(validateObjectRef(objectRef('jobs/job_a/chunks/chk_b/deed.pdf'), config).valid, true);
  assert.equal(validateObjectRef(objectRef('jobs/job_a/chunks/chk_b//deed.pdf'), config).valid, false);
  assert.equal(validateObjectRef(objectRef('jobs/job_a/chunks/chk_b/./deed.pdf'), config).valid, false);
});

test('BUG-29: an unaccepted reported media type falls back to the file extension', () => {
  assert.equal(normalizeMediaType('application/x-pdf', 'deed.pdf'), 'application/pdf');
  assert.equal(normalizeMediaType('application/vnd.ms-excel', 'runsheet.csv'), 'text/csv');
  assert.equal(normalizeMediaType('image/jpg', 'scan.jpg'), 'image/jpeg');
  assert.equal(normalizeMediaType('image/png', 'scan.pdf'), 'image/png');
});

test('BUG-38: an OpenRouter request carries the structured response schema', () => {
  const schema = { type: 'object', properties: { abstracts: { type: 'array' } } };
  const body = buildOpenRouterRequestBody({ model: 'gemini-3.1-flash-lite', maxTokens: 10, system: 's', messages: [], responseSchema: schema });
  assert.deepEqual(body.response_format, { type: 'json_schema', json_schema: { name: 'response', schema } });
  assert.equal('response_format' in buildOpenRouterRequestBody({ model: 'gemini-3.1-flash-lite', maxTokens: 10, messages: [] }), false);
});

test('BUG-42: an empty file is rejected when its chunk is created', () => {
  const input = { chunkOrder: 0, originalFilename: 'deed.pdf', mediaType: 'application/pdf', sizeBytes: 0, fingerprint: 'fp_1' };
  const result = validateCreateChunkInput(input);
  assert.equal(result.valid, false);
  assert.match(result.reason, /empty files cannot be uploaded/);
  assert.equal(validateCreateChunkInput({ ...input, sizeBytes: 1 }).valid, true);
});

test('BUG-43: a patch that does not touch counts is not blocked by existing counts', () => {
  const existing = { status: 'synthesizing', totalDocuments: 1, completedDocuments: 1, failedDocuments: 1 };
  assert.equal(validatePatchJobInput({ currentPhase: 'Synthesizing' }, existing).valid, true);
  assert.equal(validatePatchJobInput({ completedDocuments: 1, failedDocuments: 1 }, existing).valid, false);
});

test('BUG-19: synthesis/process refuses a job that is not in a synthesis state', async () => {
  const pg = createPgliteSql();
  const store = createPostgresJobStore({ sql: pg.sql });
  const job = await store.createJob({ subjectTract: 'Section 12, Block C-8', contextNotes: '', totalDocuments: 1 });
  const res = {
    statusCode: 200, headers: {}, body: null,
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
  const url = `/api/jobs/${job.id}/synthesis/process`;
  await withEnv({ APP_PASSWORD: 'test-password', GEMINI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key', MODEL_PROVIDER: undefined }, async () => {
    globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
    try {
      await jobPathHandler({
        method: 'POST', url, body: {},
        headers: { 'x-app-password': 'test-password' },
        socket: { remoteAddress: '203.0.113.8' },
        query: { path: url.replace(/^\/api\/jobs\//, '').split('/').filter(Boolean) },
      }, res);
    } finally {
      delete globalThis.__TITLE_ANALYZER_JOB_STORE__;
    }
  });
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.match(res.body.error, /Synthesis cannot run while the job is/);
});

test('BUG-36: blank ground truth is excluded for every model, whatever the model answered', () => {
  assert.equal(scoreField('', '.', false, 'GRANTOR'), 'no_gt');
  assert.equal(scoreField('ILLEGIBLE', ';', false, 'GRANTOR'), 'no_gt');
  assert.equal(scoreField('John Doe', '.', false, 'GRANTOR'), 'no_gt');
  assert.equal(scoreField('', 'John Doe', false, 'GRANTOR'), 'missed');
});

test('Review D5: starting abstraction on a finished partial_failed job with nothing to run leaves it alone', async () => {
  const pg = createPgliteSql();
  const store = createPostgresJobStore({ sql: pg.sql });
  const job = await store.createJob({ subjectTract: 'Section 12, Block C-8', contextNotes: '', totalDocuments: 1 });
  const doc = await store.createDocument(job.id, { originalFilename: 'deed.pdf', mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint: 'fp_d5' });
  const chunk = await store.createChunk(job.id, doc.id, { chunkOrder: 0, originalFilename: 'deed.pdf', mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint: 'fp_d5' });
  await pg.db.query("UPDATE document_chunks SET abstraction_status = 'completed' WHERE id = $1", [chunk.id]);
  await pg.db.query("UPDATE analysis_jobs SET status = 'partial_failed', current_phase = 'complete with synthesis warnings', completed_at = '2026-01-01T00:00:00Z' WHERE id = $1", [job.id]);

  await enqueueAbstractionJob(job.id, { store });
  const { rows: [row] } = await pg.db.query('SELECT status, current_phase, completed_at FROM analysis_jobs WHERE id = $1', [job.id]);
  assert.equal(row.status, 'partial_failed');
  assert.equal(row.current_phase, 'complete with synthesis warnings');
  assert.equal(new Date(row.completed_at).toISOString(), '2026-01-01T00:00:00.000Z');
});

test('Review D8: the upload route normalizes the media type with the chunk filename, as chunk creation does', async () => {
  const prevBackend = globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__;
  globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__ = { async read() { return { data: null, generation: 0 }; }, async write() {} };
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = {
    async getJob(id) { return { id, status: 'complete' }; },
    async getChunk(jobId, chunkId) {
      return { id: chunkId, jobId, originalFilename: 'deed.pdf', mediaType: 'application/pdf', blobKey: `jobs/${jobId}/chunks/${chunkId}/deed.pdf`, sizeBytes: 100 };
    },
  };
  const call = async mediaType => {
    const res = {
      statusCode: 200, headers: {}, body: null,
      setHeader(key, value) { this.headers[key] = value; },
      status(code) { this.statusCode = code; return this; },
      json(data) { this.body = data; return this; },
    };
    await blobUploadHandler({
      method: 'POST', url: '/api/blob/upload', headers: {}, socket: { remoteAddress: '203.0.113.9' },
      body: { jobId: 'job_d8', chunkId: 'chk_d8', ...(mediaType ? { mediaType } : {}) },
    }, res);
    return res;
  };
  try {
    await withEnv({ APP_PASSWORD: '', GCS_BUCKET: 'test-bucket', NODE_ENV: undefined, K_SERVICE: undefined }, async () => {
      resetJobRateLimits();
      // application/x-pdf for deed.pdf was stored as application/pdf, so it gets past the type checks to the job check.
      const aliased = await call('application/x-pdf');
      assert.equal(aliased.statusCode, 409, JSON.stringify(aliased.body));
      const missing = await call(null);
      assert.equal(missing.statusCode, 400, JSON.stringify(missing.body));
    });
  } finally {
    delete globalThis.__TITLE_ANALYZER_JOB_STORE__;
    if (prevBackend === undefined) delete globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__;
    else globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__ = prevBackend;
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
