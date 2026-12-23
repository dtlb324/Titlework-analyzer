import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createPgliteSql } from './helpers/pglite-sql.js';
import { disposeAll, jsonResponse, loadIndex, makeJobServer } from './helpers/browser-index-harness.js';
import { createPostgresJobStore } from '../api/_lib/jobs.js';
import { processSynthesisJob, PARTIAL_SYNTHESIS_PROMPT } from '../api/_lib/synthesis.js';
import { validateCreateJobInput, validatePatchJobInput } from '../api/_lib/validators.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const { sql, db } = createPgliteSql();
const store = createPostgresJobStore({ sql });
const offline = async () => { throw new Error('offline'); };

const opinionCiting = (...numbers) => `## CHAIN OF TITLE
| # | Recording Ref |
|---|---|
${numbers.map(n => `| ${n} | Vol 1, Pg ${n} (Doc ${n}) |`).join('\n')}

## FINAL OWNERSHIP DETERMINATION
| Owner | Reconciled Interest | Royalty/NPRI | Subject To |
|---|---|---|---|
| B | 1/1 | | |

## OPINION QUALIFICATIONS
${'Verify all instruments. '.repeat(25)}`;
const SEGMENT = `## CHAIN ROWS\n| Date | Doc Type | Grantor | Grantee |\n${'| 2001 | Deed | A | B |\n'.repeat(12)}## RUNNING BALANCE\n| B | 1/1 | |`;
const reply = text => ({ text, model: 'fake', stopReason: 'end_turn', usage: {} });

// docs: [{ name, chunks: [{ text } | { fail: true } | { pending: true }] }]
async function addDocuments(jobId, docs, firstOrder = 0) {
  let order = firstOrder;
  const made = [];
  for (const doc of docs) {
    const row = await store.createDocument(jobId, {
      originalFilename: doc.name, mediaType: 'application/pdf', sizeBytes: 10, pageStart: null, pageEnd: null,
      splitFrom: null, fingerprint: doc.name, checksumSha256: null, uploadStatus: 'pending',
    });
    for (const [i, spec] of doc.chunks.entries()) {
      const chunk = await store.createChunk(jobId, row.id, {
        chunkOrder: order++, originalFilename: doc.name, mediaType: 'application/pdf', sizeBytes: 10,
        pageStart: i * 3 + 1, pageEnd: i * 3 + 3, splitFrom: null,
        fingerprint: spec.fingerprint || `${doc.name}:${i}`, checksumSha256: spec.checksum || null, uploadStatus: 'pending',
      });
      await store.updateChunk(jobId, chunk.id, { uploadStatus: 'uploaded', blobKey: chunk.blobKey, blobUrl: `gs://bucket/${chunk.blobKey}` });
      made.push({ chunk, spec });
    }
  }
  return made;
}

async function readChunks(jobId, made) {
  for (const { chunk, spec } of made) {
    if (spec.pending) continue;
    await store.claimChunkForAbstraction(jobId, chunk.id, { workerId: 'w', leaseMs: 90_000 });
    if (spec.fail) {
      await store.markChunkAbstractionFailed(jobId, chunk.id, { errorType: 'invalid_request', errorMessage: 'unreadable', workerId: 'w' });
    } else {
      await store.saveDocumentAbstract({
        jobId, documentId: chunk.documentId, chunkId: chunk.id, abstractText: spec.text, modelUsed: 'fake', payloadBytes: 1,
        latencyMs: 1, inputTokens: 1, outputTokens: 1, status: 'completed', attemptCount: 1, workerId: 'w',
      });
    }
  }
}

async function seedJob(docs, { tract = 'SE/4 Section 14', total = docs.length } = {}) {
  const job = await store.createJob({ subjectTract: tract, contextNotes: '', totalDocuments: total });
  const made = await addDocuments(job.id, docs);
  assert.equal((await store.finalizeUploads(job.id)).ready, true);
  await readChunks(job.id, made);
  return { id: job.id, made };
}

const goodDocs = count => Array.from({ length: count }, (_, i) => ({ name: `deed-${i + 1}.pdf`, chunks: [{ text: `DOC TYPE: Deed\nGRANTOR: A${i + 1}` }] }));

// --- tests ---

test('a long legal description is stored whole or refused, never cut', () => {
  const tract = `${'THENCE North 100 varas to a stake; '.repeat(40)}SAVE AND EXCEPT the NE/4`;
  const accepted = validateCreateJobInput({ subjectTract: tract, contextNotes: 'n'.repeat(5000), totalDocuments: 1 });
  assert.equal(accepted.valid, true);
  assert.equal(accepted.value.subjectTract, tract);
  assert.equal(accepted.value.contextNotes.length, 5000);
  const longTract = validateCreateJobInput({ subjectTract: 'x'.repeat(20_001), totalDocuments: 1 });
  assert.equal(longTract.valid, false);
  assert.match(longTract.reason, /Subject tract is 20001 characters\. The limit is 20000\./);
  assert.equal(validateCreateJobInput({ contextNotes: 'x'.repeat(10_001), totalDocuments: 1 }).valid, false);
});

test('renaming a job never changes the tract the model reads', async () => {
  const { id } = await seedJob(goodDocs(1), { tract: 'SE/4 Section 14' });
  const job = await store.getJob(id);
  const patch = validatePatchJobInput({ jobName: 'Smith Ranch' }, job);
  assert.equal(patch.valid, true);
  await store.updateJob(id, patch.patch);
  let prompt = '';
  await processSynthesisJob(id, { store, modelClient: async request => { prompt = JSON.stringify(request.messages); return reply(opinionCiting(1)); } });
  const renamed = await store.getJob(id, { includePreview: false });
  assert.equal(renamed.jobName, 'Smith Ranch');
  assert.equal(renamed.subjectTract, 'SE/4 Section 14');
  assert.ok(prompt.includes('SE/4 Section 14'));
  assert.ok(!prompt.includes('Smith Ranch'));
  const refused = validatePatchJobInput({ subjectTract: 'Smith Ranch' }, job);
  assert.equal(refused.valid, false);
  assert.equal(refused.statusCode, 400);
});

test('the page saves a new name as jobName and still shows the tract', async () => {
  const sent = [];
  const app = loadIndex({ fetchImpl: async (url, options = {}) => {
    if (options.method === 'PATCH') sent.push(JSON.parse(options.body));
    return jsonResponse(200, { job: { id: 'job_n', status: 'complete', subjectTract: 'SE/4 Section 14', jobName: 'Smith Ranch' } });
  } });
  await app.ctx.saveJobName({ id: 'job_n', status: 'complete', subjectTract: 'SE/4 Section 14' }, 'Smith Ranch');
  assert.deepEqual(sent, [{ jobName: 'Smith Ranch' }]);
  app.ctx.renderJobHeader({ id: 'job_n', status: 'complete', subjectTract: 'SE/4 Section 14', jobName: 'Smith Ranch' });
  const html = app.getEl('jobHeader').innerHTML;
  assert.match(html, /id="jobTitleText"[^>]*>Smith Ranch</);
  assert.ok(html.includes('Subject tract: SE/4 Section 14'));
});

test('both reading prompts ask for the full legal description', async () => {
  const { ABSTRACTION_PROMPT } = await import('../api/_lib/abstraction.js');
  const browserPrompt = loadIndex({ fetchImpl: offline }).run('ABSTRACT_PROMPT');
  for (const prompt of [ABSTRACTION_PROMPT, browserPrompt]) {
    assert.ok(!prompt.includes('abbreviated if long'));
    assert.match(prompt, /LEGAL DESC: \[full description quoted word for word/);
  }
});

test('a long tract is shortened in the title but shown in full below it', () => {
  const app = loadIndex({ fetchImpl: offline });
  const tract = `${'THENCE North 100 varas; '.repeat(50)}SAVE AND EXCEPT the NE/4`;
  app.ctx.renderJobHeader({ id: 'job_n', status: 'complete', subjectTract: tract });
  const html = app.getEl('jobHeader').innerHTML;
  const title = html.match(/id="jobTitleText"[^>]*>([^<]*)</)[1];
  assert.equal(title.length, 160);
  assert.ok(title.endsWith('…'));
  assert.ok(html.includes(`Subject tract: ${tract}`));
  app.ctx.rememberRecentJob({ id: 'job_n', status: 'complete', subjectTract: tract });
  assert.equal(app.run('loadRecentJobs()[0].tractDescription'), title);
});

// --- run ---
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.error(`not ok - ${name}`);
    console.error(err);
  }
}
disposeAll();
await db.close();
