// One provider-status table. A second copy is how synthesis kept retrying a
// permanent 400 after abstraction stopped (commit 5b60484).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyAbstractionError, computeRetryBackoff } from '../api/_lib/abstraction.js';
import { classifySynthesisError, processSynthesisSegment } from '../api/_lib/synthesis.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function storeFor(segment) {
  return {
    async claimSynthesisSegment() {
      segment.attemptCount = (segment.attemptCount || 0) + 1;
      segment.status = 'processing';
      segment.workerId = 'wkr_test';
      return { ...segment };
    },
    async renewSynthesisSegmentLease() {
      return { ...segment };
    },
    async markSynthesisSegmentFailed(_jobId, _segmentId, failure) {
      segment.status = 'failed';
      segment.errorType = failure.errorType;
      return { ...segment };
    },
    async markSynthesisSegmentRetryWait(_jobId, _segmentId, failure) {
      segment.status = 'retry_wait';
      segment.errorType = failure.errorType;
      return { ...segment };
    },
    async completeSynthesisSegment() {
      segment.status = 'complete';
      return { ...segment };
    },
  };
}

const abstracts = [
  { documentId: 'doc_a', filename: 'a.pdf', abstract: 'Grantor A conveyed to B.' },
  { documentId: 'doc_b', filename: 'b.pdf', abstract: 'Grantor B conveyed to C.' },
];

async function synthesize(message, status) {
  const segment = {
    id: 'seg_1',
    jobId: 'job_1',
    status: 'pending',
    attemptCount: 0,
    documentIds: ['doc_a', 'doc_b'],
    startSequenceIndex: 0,
    endSequenceIndex: 1,
  };
  let calls = 0;
  const result = await processSynthesisSegment('job_1', segment, abstracts, {
    store: storeFor(segment),
    workerId: 'wkr_test',
    config: { maxAttempts: 3 },
    modelClient: async () => {
      calls += 1;
      throw httpError(status, message);
    },
  });
  return { calls, status: result.status, errorType: result.failure?.errorType };
}

function jsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}

test('a permanent 400 fails after one call instead of being retried or split', async () => {
  const plain = await synthesize('bad request', 400);
  assert.equal(plain.status, 'failed');
  assert.equal(plain.errorType, 'invalid_request');
  assert.equal(plain.calls, 1);

  const payload = await synthesize('Invalid payload: unknown field', 400);
  assert.equal(payload.status, 'failed');
  assert.equal(payload.errorType, 'invalid_request');
  assert.equal(payload.calls, 1, 'a 400 that mentions payload is not a size split');
});

test('a 503 is still retried once and then left for the next pass', async () => {
  const result = await synthesize('upstream unavailable', 503);
  assert.equal(result.status, 'retry_wait');
  assert.equal(result.errorType, 'provider_error');
  assert.equal(result.calls, 1);
});

test('abstraction and synthesis share the provider status table', () => {
  const cases = [
    [httpError(400, 'bad request'), 'invalid_request'],
    [httpError(404, 'not found'), 'invalid_request'],
    [httpError(422, 'unprocessable'), 'invalid_request'],
    [httpError(400, 'prompt is too long: 250000 tokens'), 'payload_too_large'],
    [new Error('The input token count exceeds the maximum number of tokens allowed'), 'payload_too_large'],
    [httpError(429, 'rate limit'), 'rate_limit'],
    [httpError(401, 'no'), 'auth_error'],
    [Object.assign(new Error('cut off'), { code: 'output_truncated' }), 'output_truncated'],
    [httpError(503, 'later'), 'provider_error'],
  ];
  for (const [err, expected] of cases) {
    assert.equal(classifyAbstractionError(err), expected, err.message);
    assert.equal(classifySynthesisError(err), expected, err.message);
  }
  assert.equal(classifyAbstractionError(new Error('blob fetch failed')), 'storage_error');
  assert.equal(classifySynthesisError(new Error('blob fetch failed')), 'provider_error');
  assert.equal(classifySynthesisError(Object.assign(new Error('lost'), { code: 'lease_lost' })), 'lease_lost');
  assert.equal(classifySynthesisError(Object.assign(new Error('paid'), { code: 'paid_split_failed' })), 'paid_split_failed');
  assert.equal(classifySynthesisError(Object.assign(new Error('retry'), { code: 'recombine_retry_failed' })), 'recombine_retry_failed');
});

test('the permanent status list and the retry backoff live in one place', () => {
  const statusHits = jsFiles('api').filter(path => readFileSync(path, 'utf8').includes('[400, 404, 422]'));
  assert.deepEqual(statusHits, ['api/_lib/provider-error.js'], 'Classify 400, 404, and 422 only in classifyProviderError (api/_lib/provider-error.js). A second copy is how synthesis kept retrying permanent request failures.');

  const synthesis = readFileSync('api/_lib/synthesis.js', 'utf8');
  assert.match(synthesis, /classifyProviderError/);
  assert.doesNotMatch(synthesis, /function classifyError\b/);
  assert.doesNotMatch(synthesis, /function computeRetryBackoff\b/, 'Use computeRetryBackoff from api/_lib/abstraction.js so both paths floor Retry-After.');
  assert.equal(computeRetryBackoff(1, 1500.9), 1500);
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(err);
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
