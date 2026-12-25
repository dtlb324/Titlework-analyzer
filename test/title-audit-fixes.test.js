import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createPgliteSql } from './helpers/pglite-sql.js';
import { disposeAll, jsonResponse, loadIndex, makeJobServer } from './helpers/browser-index-harness.js';
import jobsHandler from '../api/jobs.js';
import jobRoutesHandler from '../api/jobs/[...path].js';
import { createPostgresJobStore } from '../api/_lib/jobs.js';
import { ORIGINAL_FILE_EXPIRED_MESSAGE, parseStorageUrl, resolveReadableObject } from '../api/_lib/storage.js';
import { buildFollowupMessages as buildServerFollowupMessages, processSynthesisJob, PARTIAL_SYNTHESIS_PROMPT } from '../api/_lib/synthesis.js';
import { enqueueAbstractionJob, enqueueSynthesisJob, processAbstractionBatch, processSynthesisBatch, retryFailedAbstractionChunks } from '../api/_lib/queue.js';
import { runModelAbstraction } from '../api/_lib/abstraction.js';
import { hasKeyIllegibleMarker } from '../public/ocr-accuracy.js';
import { validateCreateChunkInput, validateCreateJobInput, validateCreateDocumentInput, validateImportContinuationInput, validatePatchJobInput } from '../api/_lib/validators.js';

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
      splitFrom: null, fingerprint: doc.key || doc.name, checksumSha256: null, uploadStatus: 'pending',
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

test('a progress update never erases a new job name, or the other way round', async () => {
  const job = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 5 });
  await store.updateJob(job.id, { status: 'uploading' });
  for (let i = 1; i <= 5; i++) {
    await Promise.all([
      store.updateJob(job.id, { jobName: `Name ${i}` }),
      store.updateJob(job.id, { completedDocuments: i, currentPhase: `Phase ${i}` }),
    ]);
    const saved = await store.getJob(job.id);
    assert.deepEqual([saved.jobName, saved.completedDocuments, saved.currentPhase], [`Name ${i}`, i, `Phase ${i}`]);
  }
});

test('an over-long job name is refused, not cut', () => {
  const refused = validatePatchJobInput({ jobName: 'x'.repeat(501) }, { status: 'complete', totalDocuments: 1 });
  assert.equal(refused.valid, false);
  assert.match(refused.reason, /Job name is 501 characters/);
});

test('the rename box holds the whole name, never the shortened title', () => {
  const app = loadIndex({ fetchImpl: offline });
  const boxValue = job => {
    app.run('jobNameEditor = { jobId: null }');
    app.ctx.renderJobHeader({ id: 'job_n', status: 'complete', ...job });
    app.getEl('jobRenameBtn').onclick();
    return app.getEl('jobTitleBlock').innerHTML.match(/id="jobNameInput" type="text" value="([^"]*)"/)[1];
  };
  const longName = 'Smith Ranch '.repeat(20).trim();
  assert.equal(boxValue({ jobName: longName, subjectTract: 'SE/4' }), longName);
  assert.equal(boxValue({ subjectTract: 'SE/4 Section 14' }), 'SE/4 Section 14');
  assert.equal(boxValue({ subjectTract: 'THENCE North; '.repeat(60) }), '', 'a tract too long to be a name is not offered as one');
});

for (const surface of ['home', 'job page']) {
  for (const [label, stored, expected] of [
    ['saved details', { subjectTract: 'TRACT A', contextNotes: 'NOTES A' }, ['TRACT A', 'NOTES A']],
    ['blank details', { subjectTract: null, contextNotes: null }, ['', '']],
  ]) {
    test(`a high-DPI re-read uses the job's own ${label}, not the home form (${surface})`, async () => {
      const job = { id: 'job_A', status: 'partial_failed', totalDocuments: 1, failedDocuments: 1, ...stored };
      const app = loadIndex({ fetchImpl: async url => (
        String(url) === '/api/jobs/job_A' ? jsonResponse(200, { job })
          : String(url) === '/api/jobs/job_A/abstraction/status' ? jsonResponse(200, { job, status: { failedChunks: [] } })
            : jsonResponse(404, {})
      ) });
      const used = [];
      app.ctx.abstractPdfAsHighDpiImages = async () => ({ abstract: 'DOC TYPE: Deed' });
      app.ctx.hierarchicalSynthesis = async (docs, tract, ctx) => { used.push([tract, ctx]); return 'opinion'; };
      app.getEl('tractDescription').value = 'TRACT B';
      app.getEl('contextNotes').value = 'NOTES B';
      const files = "[{ name: 'a.pdf', type: 'application/pdf', sourceFile: {} }]";
      if (surface === 'home') {
        app.run(`documentAbstracts = [{ filename: 'a.pdf', abstract: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' }];
          lastCompletedSourceFiles = ${files};
          conversationHistory = [{ role: 'user', content: 'x' }, { role: 'assistant', kind: 'title-opinion', content: 'o',
            exportContext: { job: { id: 'job_A', status: 'partial_failed', failedDocuments: 1 }, result: {} } }];`);
        await app.run('rereadFlaggedPdfsAsHighDpi()');
      } else {
        app.run(`sessionSourceFilesByJob.set('job_A', ${files})`);
        await app.ctx.rereadJobPdfsAsHighDpi(job);
      }
      assert.deepEqual(used, [expected]);
    });
  }
}

test('simultaneous count updates cannot total more documents than the job has', async () => {
  const job = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 5 });
  const results = await Promise.allSettled([
    store.updateJob(job.id, { completedDocuments: 5 }),
    store.updateJob(job.id, { failedDocuments: 5 }),
  ]);
  const refused = results.filter(result => result.status === 'rejected');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.statusCode, 409);
  assert.match(refused[0].reason.message, /status or document counts/);
  const saved = await store.getJob(job.id);
  assert.equal(saved.completedDocuments + saved.failedDocuments, 5);

  const mixed = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 5 });
  const [statusWrite] = await Promise.allSettled([
    store.updateJob(mixed.id, { failedDocuments: 5 }).then(() => store.updateJob(mixed.id, { status: 'uploading', completedDocuments: 5 })),
  ]);
  assert.match(statusWrite.reason.message, /status or document counts/, 'the message does not blame the status alone');

  const second = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 5 });
  await Promise.all([
    store.updateJob(second.id, { completedDocuments: 3 }),
    store.updateJob(second.id, { failedDocuments: 2 }),
  ]);
  const both = await store.getJob(second.id);
  assert.deepEqual([both.completedDocuments, both.failedDocuments], [3, 2], 'updates that fit are both kept');
});

test('job names are one line, and a blank phase is not sent on as an old one', () => {
  const existing = { status: 'abstracting', totalDocuments: 1, currentPhase: 'Old phase' };
  assert.equal(validatePatchJobInput({ jobName: 'North\r\n\u2028Ranch' }, existing).patch.jobName, 'North Ranch');
  assert.equal('currentPhase' in validatePatchJobInput({ currentPhase: ' ' }, existing).patch, false);
});

test('adding documents keeps the earlier failures on the new job', async () => {
  const source = await seedJob([goodDocs(1)[0], { name: 'release.pdf', chunks: [{ fail: true }] }]);
  await processSynthesisJob(source.id, { store, modelClient: async () => reply(opinionCiting(1)) });
  const target = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 2 });
  const imported = await store.importContinuationAbstracts(target.id, source.id);
  assert.equal(imported.carriedDocuments, 1);
  const again = await store.importContinuationAbstracts(target.id, source.id);
  assert.equal(again.imported, 0, 'a repeated import adds nothing');
  const made = await addDocuments(target.id, [{ name: 'new.pdf', chunks: [{ text: 'DOC TYPE: Deed' }] }], imported.nextChunkOrder);
  assert.equal((await store.finalizeUploads(target.id)).ready, true);
  await readChunks(target.id, made);
  await processSynthesisJob(target.id, { store, modelClient: async () => reply(opinionCiting(1, 2)) });
  const job = await store.getJob(target.id);
  const result = await store.getJobResult(target.id);
  assert.equal(job.status, 'partial_failed');
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [2, 1, 3]);
  assert.deepEqual(result.failedDocuments.map(d => d.filename), ['release.pdf']);
});

// Adds the given files to a job copied from `source`, finalizes it and returns what is still unread.
async function addFiles(source, files, total = 1) {
  const target = await store.createJob({ subjectTract: 'T', contextNotes: '', totalDocuments: total + files.length });
  const imported = await store.importContinuationAbstracts(target.id, source.id);
  await addDocuments(target.id, files, imported.nextChunkOrder);
  const finalized = await store.finalizeUploads(target.id);
  return { target, imported, job: finalized.job, unread: await store.listFailedChunks(target.id) };
}
const fresh = (name, key) => ({ name, key, chunks: [{ pending: true }] });

test('an unread document stays listed, with its good pages, when a file with the same name and size is added', async () => {
  const source = await finishedSource([goodDocs(1)[0], { name: 'long.pdf', chunks: [{ text: 'DOC TYPE: Old part' }, { fail: true }] }]);
  const { target, job, unread } = await addFiles(source, [fresh('long.pdf', 'other deed')], 2);
  assert.deepEqual(unread.map(c => c.originalFilename), ['long.pdf'], 'a name and size do not prove it is the same document');
  assert.equal(job.totalDocuments, 3);
  assert.ok((await store.listDocumentAbstracts(target.id)).some(a => a.abstractText.includes('Old part')));
});

const lastOpinion = (sourceJobId, failedDocuments, synthesisDriver) => ({
  role: 'assistant', kind: 'title-opinion', content: 'opinion', sourceJobId,
  exportContext: { job: { failedDocuments }, result: { warnings: [], failedDocuments: [], ...(synthesisDriver ? { synthesisDriver } : {}) } },
});

async function addOneDocument(opinion) {
  const server = makeJobServer();
  const app = loadIndex({ fetchImpl: async (url, options) => (
    String(url).includes('/api/blob/upload') ? jsonResponse(503, { error: 'no bucket' }) : server.fetch(url, options)
  ) });
  app.ctx.OPINION = opinion;
  app.run(`conversationHistory = [{ role: 'user', content: 'x' }, OPINION];
    documentAbstracts = [{ filename: 'a.pdf', abstract: 'DOC TYPE: Deed' }, { filename: 'b.pdf', abstract: 'DOC TYPE: Deed' }];
    additionalFiles = [{ name: 'c.png', size: 4, type: 'image/png', data: 'AAAA' }];`);
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1, 2, 3);
  await app.run('analyzeAdditional()');
  return server;
}

test('a browser-written addition remembers the earlier unread documents', async () => {
  const server = await addOneDocument(lastOpinion(null, 1, 'browser'));
  const saved = server.state.resultSaves.at(-1);
  assert.equal(saved.status, 'partial_failed');
  assert.match(saved.warnings.join(' '), /1 document\(s\) were not fully read in the earlier run/);
});

test('an opinion written in the browser is never replaced by an older server copy', async () => {
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.CASES = [lastOpinion('job_old', 0), lastOpinion(null, 0, 'browser'), lastOpinion('job_old', 0, 'browser')];
  assert.deepEqual([...app.run('CASES.map(o => canImportFromServer(o))')], [true, false, false]);
});

async function rereadWithFailedChunks({ readable }) {
  const server = makeJobServer({ hooks: {
    'GET /api/jobs/job_1/abstraction/status': async () => jsonResponse(200, { status: { total: 2, completed: 1, failed: 1, failedChunks: [
      { id: 'c2', documentId: 'doc_1', originalFilename: 'deed.pdf', pageStart: 4, pageEnd: 6, errorMessage: 'unreadable' },
    ] } }),
    'GET /api/jobs/job_1/abstracts': async () => jsonResponse(200, { abstracts: [
      { sourceFilename: 'deed.pdf', abstract: 'DOC TYPE: Deed', chunkId: 'c1', documentId: 'doc_1', chunkOrder: 0, pageStart: 1, pageEnd: 3 },
      { sourceFilename: 'other.pdf', abstract: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY', chunkId: 'c3', documentId: 'doc_2', chunkOrder: 2 },
    ] }),
  } });
  const app = loadIndex({ fetchImpl: server.fetch });
  const read = [];
  app.ctx.abstractPdfAsHighDpiImages = async file => { read.push(file.name); return { abstract: 'DOC TYPE: Deed\nGRANTOR: A' }; };
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1, 2);
  app.ctx.FILES = [
    ...(readable ? [{ name: 'deed.pdf', type: 'application/pdf', documentId: 'doc_1', sourceFile: {} }] : []),
    { name: 'other.pdf', type: 'application/pdf', documentId: 'doc_2', sourceFile: {} },
  ];
  app.run("sessionSourceFilesByJob.set('job_1', FILES)");
  await app.ctx.rereadJobPdfsAsHighDpi({ id: 'job_1', status: 'partial_failed', totalDocuments: 2, failedDocuments: 1 });
  return { read, saved: server.state.resultSaves.at(-1) };
}

test('a high-DPI re-read covers documents with some unread pages', async () => {
  const { read, saved } = await rereadWithFailedChunks({ readable: true });
  assert.deepEqual(read, ['deed.pdf', 'other.pdf']);
  assert.equal(saved.status, 'complete');
});

test('a high-DPI re-read reports pages it could not reach', async () => {
  const { read, saved } = await rereadWithFailedChunks({ readable: false });
  assert.deepEqual(read, ['other.pdf']);
  assert.equal(saved.status, 'partial_failed');
  assert.deepEqual(saved.failedDocuments.map(d => d.originalFilename), ['deed.pdf']);
});

test('documents lost with a failed segment are named and not counted as analyzed', async () => {
  const { id } = await seedJob(goodDocs(4));
  await processSynthesisJob(id, { store, config: { chunkSize: 2, maxAttempts: 1 }, modelClient: async request => {
    const text = JSON.stringify(request.messages);
    if (request.system !== PARTIAL_SYNTHESIS_PROMPT) return reply(opinionCiting(1, 2, 3, 4));
    if (text.includes('deed-1.pdf') || text.includes('deed-2.pdf')) throw Object.assign(new Error('bad request'), { status: 400 });
    return reply(SEGMENT);
  } });
  const result = await store.getJobResult(id);
  assert.equal(result.status, 'partial_failed');
  assert.deepEqual(result.failedDocuments.map(d => d.filename), ['deed-1.pdf', 'deed-2.pdf']);
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.JOB = await store.getJob(id);
  app.ctx.RESULT = result;
  assert.equal(app.run('rdDocumentsAnalyzedLine(JOB, RESULT)'), 'Documents analyzed: 2 of 4');
  assert.match(app.run('JSON.stringify(rdCompletenessNotices(JOB, RESULT))'), /Not reflected in this opinion: deed-1\.pdf, deed-2\.pdf\./);
});

test('the worker never picks up a job whose uploads were not finalized', async () => {
  const job = await store.createJob({ subjectTract: 'T', contextNotes: '', totalDocuments: 2 });
  await addDocuments(job.id, [{ name: 'only.pdf', chunks: [{ pending: true }] }]);
  await store.updateJob(job.id, { status: 'abstracting' });
  assert.ok(!(await store.listRunnableAbstractionJobIds(100)).includes(job.id));
  const ready = await seedJob([{ name: 'a.pdf', chunks: [{ pending: true }] }]);
  assert.ok((await store.listRunnableAbstractionJobIds(100)).includes(ready.id));
});

for (const [label, jobReply, expected] of [
  ["uses the original job's saved tract and notes", { subjectTract: 'TRACT A', contextNotes: 'NOTES A' }, ['TRACT A', 'NOTES A']],
  ['keeps blank details blank', { subjectTract: null, contextNotes: null }, ['', '']],
  ['uses the form when the original job no longer exists', 404, ['FORM TRACT', 'FORM NOTES']],
]) {
  test(`adding documents ${label}`, async () => {
    const { created, used } = await addToJobA(jobReply);
    assert.deepEqual([created.subjectTract, created.contextNotes], expected);
    assert.deepEqual(used, [expected]);
  });
}

test('adding documents stops, with the files kept, when the original details cannot be loaded', async () => {
  const { app, created, used } = await addToJobA(500);
  assert.equal(created, null);
  assert.deepEqual(used, []);
  assert.equal(app.run('additionalFiles.length'), 1);
  assert.match(app.getEl('errorBox').innerHTML + app.getEl('errorBox').textContent, /tract and notes of the earlier job/);
});

async function addToJobA(jobReply) {
  const server = makeJobServer();
  let created = null;
  const app = loadIndex({ fetchImpl: async (url, options = {}) => {
    if (String(url) === '/api/jobs/job_A') {
      return typeof jobReply === 'number'
        ? jsonResponse(jobReply, { error: 'no' })
        : jsonResponse(200, { job: { id: 'job_A', status: 'complete', totalDocuments: 1, failedDocuments: 0, ...jobReply } });
    }
    if (String(url) === '/api/jobs' && options.method === 'POST') created = JSON.parse(options.body);
    if (String(url).includes('/api/blob/upload')) return jsonResponse(503, { error: 'no bucket' });
    return server.fetch(url, options);
  } });
  app.getEl('tractDescription').value = 'FORM TRACT';
  app.getEl('contextNotes').value = 'FORM NOTES';
  app.ctx.OPINION = { role: 'assistant', kind: 'title-opinion', content: 'o', sourceJobId: null,
    exportContext: { job: { id: 'job_A', failedDocuments: 0 }, result: { synthesisDriver: 'browser' } } };
  app.run(`conversationHistory = [{ role: 'user', content: 'x' }, OPINION];
    documentAbstracts = [{ filename: 'a.pdf', abstract: 'DOC TYPE: Deed' }];
    additionalFiles = [{ name: 'c.png', size: 4, type: 'image/png', data: 'AAAA' }];`);
  const used = [];
  app.ctx.hierarchicalSynthesis = async (docs, tract, ctx) => { used.push([tract, ctx]); return opinionCiting(1, 2); };
  await app.run('analyzeAdditional()');
  return { app, created, used };
}

test('retrying a carried failure waits until the new uploads are finalized', async () => {
  const source = await seedJob([goodDocs(1)[0], { name: 'release.pdf', chunks: [{ fail: true }] }]);
  await processSynthesisJob(source.id, { store, modelClient: async () => reply(opinionCiting(1)) });
  const target = await store.createJob({ subjectTract: 'T', contextNotes: '', totalDocuments: 1 });
  await store.importContinuationAbstracts(target.id, source.id);
  assert.equal(await store.retryFailedChunks(target.id), 0);
  assert.equal((await store.getJob(target.id)).status, 'uploading');
  assert.equal((await store.finalizeUploads(target.id)).ready, true);
  assert.equal(await store.retryFailedChunks(target.id), 1);
});

test('a carried failure can be read again from where the earlier job stored it', async () => {
  const source = await seedJob([goodDocs(1)[0], { name: 'release.pdf', chunks: [{ fail: true }] }]);
  await processSynthesisJob(source.id, { store, modelClient: async () => reply(opinionCiting(1)) });
  const target = await store.createJob({ subjectTract: 'T', contextNotes: '', totalDocuments: 1 });
  await store.importContinuationAbstracts(target.id, source.id);
  const [carried] = await store.listFailedChunks(target.id);
  const [original] = await store.listFailedChunks(source.id);
  const chunk = (await store.listChunks(target.id)).find(c => c.id === carried.id);
  const config = { bucket: parseStorageUrl(chunk.blobUrl).bucket };
  assert.equal(resolveReadableObject(chunk, config).objectKey, (await store.listChunks(source.id)).find(c => c.id === original.id).blobKey);
  assert.throws(() => resolveReadableObject({ ...chunk, fingerprint: 'abc' }, config), /inside the job prefix/);
  const outside = 'ops/rate-limits/x.json';
  assert.throws(() => resolveReadableObject({ ...chunk, blobKey: outside, blobUrl: `gs://${config.bucket}/${outside}` }, config), 'only files in a job folder can be read');
});

const failing = (name, extra = {}) => ({ name, chunks: [{ fail: true }], ...extra });
async function finishedSource(docs) {
  const source = await seedJob(docs);
  if (docs.some(d => d.chunks.some(c => c.text))) {
    await processSynthesisJob(source.id, { store, modelClient: async () => reply(opinionCiting(1)) });
  }
  return source;
}
const openTarget = total => store.createJob({ subjectTract: 'T', contextNotes: '', totalDocuments: total });

test('reading a carried document again is what clears it, even two jobs later', async () => {
  const source = await finishedSource([goodDocs(1)[0], { name: 'long.pdf', chunks: [{ text: 'DOC TYPE: Old part' }, { fail: true }] }]);
  const middle = await openTarget(2);
  const first = await store.importContinuationAbstracts(middle.id, source.id);
  assert.deepEqual([first.carriedDocuments, first.unreadDocuments], [0, 1], 'a partly read document is unread, not extra');
  await store.updateJob(middle.id, { status: 'canceled' });
  const { target, unread } = await addFiles(middle, [], 2);
  assert.equal(unread.length, 1);
  assert.equal(await store.retryFailedChunks(target.id), 1);
  const chunk = (await store.listChunks(target.id)).find(c => c.id === unread[0].id);
  await readChunks(target.id, [{ chunk, spec: { text: 'DOC TYPE: Missing part' } }]);
  await processSynthesisJob(target.id, { store, modelClient: async () => reply(opinionCiting(1, 2)) });
  const result = await store.getJobResult(target.id);
  assert.equal(result.status, 'complete');
  assert.deepEqual([(await store.getJob(target.id)).totalDocuments, result.failedDocuments.length], [2, 0]);
});

test('a source job with nothing read still passes on its failures', async () => {
  const source = await finishedSource([failing('lost.pdf')]);
  const target = await openTarget(1);
  const imported = await store.importContinuationAbstracts(target.id, source.id);
  assert.deepEqual([imported.imported, imported.carriedDocuments], [1, 1]);
  assert.equal((await store.getJob(target.id)).totalDocuments, 2);
});

test('the worker finishes the opinion when only carried failures remain', async () => {
  const source = await finishedSource([goodDocs(1)[0], failing('lost.pdf')]);
  const target = await openTarget(2);
  const imported = await store.importContinuationAbstracts(target.id, source.id);
  const made = await addDocuments(target.id, [{ name: 'new.pdf', chunks: [{ text: 'DOC TYPE: Deed' }] }], imported.nextChunkOrder);
  await store.finalizeUploads(target.id);
  await readChunks(target.id, made);
  await store.refreshAbstractionRollup(target.id);
  assert.equal((await store.getJob(target.id)).status, 'synthesizing');
  assert.ok((await store.listRunnableSynthesisJobIds(100)).includes(target.id));
});

test('the server never works on a job whose uploads were not finalized, however it is asked', async () => {
  const job = await store.createJob({ subjectTract: 'T', contextNotes: '', totalDocuments: 1 });
  await addDocuments(job.id, [{ name: 'only.pdf', chunks: [{ pending: true }] }]);
  await store.updateJob(job.id, { status: 'abstracting' });
  await assert.rejects(enqueueAbstractionJob(job.id, { store }), { statusCode: 409 });
  await assert.rejects(processAbstractionBatch(job.id, { store }), { statusCode: 409 });
  await store.updateJob(job.id, { status: 'synthesizing' });
  await db.query("UPDATE document_chunks SET abstraction_status = 'completed' WHERE job_id = $1", [job.id]);
  assert.ok(!(await store.listRunnableSynthesisJobIds(100)).includes(job.id));
});

test('a client cannot label its own upload as carried over', () => {
  const file = { originalFilename: 'a.pdf', mediaType: 'application/pdf', sizeBytes: 10, chunkOrder: 0, fingerprint: 'continuation:job_x:chk_y' };
  for (const validate of [validateCreateDocumentInput, validateCreateChunkInput]) {
    assert.equal(validate(file).valid, false);
    assert.equal(validate({ ...file, fingerprint: 'abc' }).valid, true);
  }
});

test('documents lost with every segment are still named', async () => {
  const { id } = await seedJob(goodDocs(2));
  await processSynthesisJob(id, { store, config: { chunkSize: 1, maxAttempts: 1 }, modelClient: async () => {
    throw Object.assign(new Error('bad request'), { status: 400 });
  } });
  const result = await store.getJobResult(id);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failedDocuments.map(d => d.filename), ['deed-1.pdf', 'deed-2.pdf']);
});

// Runs Add Documents in the browser against a fake server. `imported` is the import reply; null makes the import fail.
async function addWithStorage({ driver = 'server', imported = null, abstractsStatus = 200, abstractsBody, prior = true, names = ['c.png'], earlierTotal = 2, serverRun = null, earlierJob = {}, priorTotal = 1, finalTotal }) {
  const calls = [];
  let created = null;
  const server = makeJobServer();
  const app = loadIndex({ fetchImpl: async (url, options = {}) => {
    const path = String(url);
    calls.push(`${options.method || 'GET'} ${path}`);
    if (path === '/api/jobs' && options.method === 'POST') created = JSON.parse(options.body);
    if (path === '/api/jobs/job_A') return jsonResponse(200, { job: { id: 'job_A', status: 'partial_failed', subjectTract: 'T', contextNotes: '', totalDocuments: earlierTotal, failedDocuments: 1 } });
    if (path === '/api/jobs/job_A/abstracts') return jsonResponse(abstractsStatus, abstractsBody || { abstracts: [], error: 'down' });
    if (path.endsWith('/import-continuation')) return imported ? jsonResponse(200, imported) : jsonResponse(500, { error: 'import failed' });
    return server.fetch(url, options);
  } });
  app.ctx.registerJobUploads = async () => {
    calls.push('REGISTER');
    if (serverRun) return { durable: true, job: { id: 'job_1', totalDocuments: finalTotal } };
    throw new Error('bucket went away');
  };
  if (serverRun) {
    app.ctx.startServerAbstraction = async () => ({ status: serverRun.status });
    app.ctx.fetchServerAbstracts = async () => serverRun.abstracts;
    app.ctx.runServerSynthesis = async () => ({ result: { status: 'partial_failed', finalTitleOpinion: opinionCiting(1, 2), warnings: [], failedDocuments: [] } });
  }
  app.ctx.OPINION = { role: 'assistant', kind: 'title-opinion', content: 'o', sourceJobId: 'job_A',
    exportContext: { job: { id: 'job_A', failedDocuments: 1, totalDocuments: earlierTotal, ...earlierJob }, result: driver === 'browser' ? { synthesisDriver: 'browser' } : {} } };
  app.run(`conversationHistory = [{ role: 'user', content: 'x' }, OPINION];
    documentAbstracts = ${JSON.stringify(prior ? Array.from({ length: priorTotal }, (_, n) => ({ filename: n ? `a${n}.pdf` : 'a.pdf', abstract: 'DOC TYPE: Deed' })) : [])};
    additionalFiles = ${JSON.stringify(names.map(name => ({ name, size: 4, type: 'image/png', data: 'AAAA' })))};`);
  if (names.length > 1) app.ctx.runDocumentAbstraction = async list => list.map(f => ({ sourceFilename: f.name, abstract: f.name === 'blank.png' ? '' : 'DOC TYPE: Deed' }));
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1, 2);
  await app.run('analyzeAdditional()');
  const opinion = app.run('latestTitleOpinion()');
  return { app, calls, created, saved: server.state.resultSaves.at(-1), job: opinion?.exportContext?.job };
}

test('falling back to the browser after an import keeps the unread documents', async () => {
  const { calls, saved, job } = await addWithStorage({ imported: { imported: 2, carriedDocuments: 1, unreadDocuments: 1, nextChunkOrder: 2 } });
  assert.ok(calls.includes('REGISTER'));
  assert.equal(saved.status, 'partial_failed');
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [2, 1, 3]);
});

for (const [label, options] of [['the earlier opinion was written in the browser', { driver: 'browser' }], ['the import fails', {}]]) {
  test(`new files are never sent to the server alone when ${label}`, async () => {
    const { calls, saved, job } = await addWithStorage(options);
    assert.ok(!calls.includes('REGISTER'));
    assert.equal(saved.status, 'partial_failed');
    assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [2, 1, 3]);
  });
}

test('adding documents stops when the earlier readings cannot be loaded', async () => {
  const { app, calls, saved } = await addWithStorage({ prior: false, abstractsStatus: 500 });
  assert.equal(saved, undefined);
  assert.ok(!calls.includes('POST /api/jobs'));
  assert.equal(app.run('additionalFiles.length'), 1);
});

test('a high-DPI re-read does not guess between files with the same name', () => {
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.ABSTRACTS = [{ filename: 'scan.pdf', documentId: 'd1', abstract: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' }];
  const pdf = documentId => ({ name: 'scan.pdf', type: 'application/pdf', documentId, sourceFile: {} });
  app.ctx.TWO = [pdf('x1'), pdf('x2')];
  app.ctx.ONE = [pdf('x1')];
  assert.equal(app.run('findHighDpiRereadCandidates(ABSTRACTS, TWO, { includeMissing: true }).length'), 0);
  assert.equal(app.run('findHighDpiRereadCandidates(ABSTRACTS, ONE).length'), 1);
});

test('a job-page re-read starts from the newer browser readings', async () => {
  const server = makeJobServer({ hooks: {
    'GET /api/jobs/job_1/abstraction/status': async () => jsonResponse(200, { status: { failedChunks: [] } }),
    'GET /api/jobs/job_1/abstracts': async () => jsonResponse(200, { abstracts: [{ sourceFilename: 'a.pdf', abstract: 'STALE', chunkId: 'c', documentId: 'd1' }] }),
  } });
  const app = loadIndex({ fetchImpl: server.fetch });
  let used = null;
  app.ctx.abstractPdfAsHighDpiImages = async () => ({ abstract: 'REREAD' });
  app.ctx.hierarchicalSynthesis = async docs => { used = docs.map(d => d.abstract); return opinionCiting(1); };
  app.run(`sessionSourceFilesByJob.set('job_1', [{ name: 'b.pdf', type: 'application/pdf', documentId: 'd2', sourceFile: {} }]);
    sessionAbstractsByJob.set('job_1', [{ filename: 'a.pdf', documentId: 'd1', abstract: 'NEWER' }, { filename: 'b.pdf', documentId: 'd2', abstract: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' }]);
    rdLatestJob = { ...rdLatestJob, jobId: 'job_1', result: { synthesisDriver: 'browser' } };`);
  await app.ctx.rereadJobPdfsAsHighDpi({ id: 'job_1', status: 'partial_failed', totalDocuments: 2 });
  assert.deepEqual([...used], ['NEWER', 'REREAD']);
});

test('an import reply without an unread count does not clear a known failure', async () => {
  const { saved, job } = await addWithStorage({ imported: { imported: 1, nextChunkOrder: 1 } });
  assert.equal(saved.status, 'partial_failed');
  assert.equal(job.failedDocuments, 1);
});

test('adding documents stops when the reply with the earlier readings is not usable', async () => {
  const { calls, saved } = await addWithStorage({ prior: false, abstractsBody: { unexpected: true } });
  assert.equal(saved, undefined);
  assert.ok(!calls.includes('POST /api/jobs'));
});

test('two different files with the same name are both read, and nothing is reported missing', async () => {
  const { app, saved, job } = await addWithStorage({ driver: 'browser', names: ['scan.png', 'scan.png'] });
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [3, 1, 4], 'only the earlier failure is unread');
  assert.doesNotMatch(saved.warnings.join(' '), /no usable reading/);
  assert.equal(app.run('documentAbstracts.length'), 3);
});

test('an added file without a usable reading is counted as unread', async () => {
  const { saved, job } = await addWithStorage({ driver: 'browser', names: ['c.png', 'blank.png'] });
  assert.match(saved.warnings.join(' '), /1 added document\(s\) had no usable reading/);
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [2, 2, 4]);
});

test('retry never deletes a browser opinion or resets a file that was never uploaded', async () => {
  const source = await finishedSource([goodDocs(1)[0], failing('lost.pdf')]);
  const target = await openTarget(2);
  await store.importContinuationAbstracts(target.id, source.id);
  await store.updateJob(target.id, { status: 'abstracting' });
  await store.updateJob(target.id, { status: 'synthesizing' });
  await store.saveJobResult(target.id, { status: 'partial_failed', finalTitleOpinion: opinionCiting(1), warnings: [], failedDocuments: [], modelUsed: 'browser' });
  assert.equal(await store.retryFailedChunks(target.id), 0);
  assert.ok(await store.getJobResult(target.id));
  const { target: done, unread } = await addFiles(source, [fresh('new.pdf')]);
  await db.query('UPDATE document_chunks SET blob_url = NULL WHERE id = $1', [unread[0].id]);
  assert.equal(await store.retryFailedChunks(done.id), 0);
});

test('a high-DPI re-read never puts a new file in place of an older one with the same name', () => {
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.OLD = [{ filename: 'scan.pdf', documentId: 'd_old', abstract: 'GRANTOR: A' }];
  app.ctx.NEW = [{ name: 'scan.pdf', type: 'application/pdf', documentId: 'd_new', sourceFile: {} }];
  const found = app.run("findHighDpiRereadCandidates(OLD, NEW, { includeMissing: true, unreadDocumentIds: new Set(['d_new']) })");
  assert.deepEqual([...found].map(c => c.abstractIndex), [-1]);
  app.ctx.BOTH = [{ name: 'scan.pdf', type: 'application/pdf', documentId: 'd_old', sourceFile: {} }, ...app.ctx.NEW];
  const both = app.run("findHighDpiRereadCandidates(OLD, BOTH, { includeMissing: true, unreadDocumentIds: new Set(['d_new']) })");
  assert.deepEqual([...both].map(c => [c.file.documentId, c.abstractIndex]), [['d_new', -1]], 'the unread file is still offered');
});

test('the server never writes an opinion from copied readings while the new files are missing', async () => {
  const source = await finishedSource(goodDocs(1));
  const target = await openTarget(2);
  await store.importContinuationAbstracts(target.id, source.id);
  await store.updateJob(target.id, { status: 'abstracting' });
  await store.updateJob(target.id, { status: 'synthesizing' });
  await assert.rejects(processSynthesisBatch(target.id, { store, modelClient: async () => reply(opinionCiting(1)) }), { statusCode: 409 });
  assert.equal(await store.getJobResult(target.id), null);
});

test('pages of a carried document reach the model in order after a retry', async () => {
  const source = await finishedSource([{ name: 'long.pdf', chunks: [{ text: 'PART 1' }, { fail: true }, { text: 'PART 3' }, { fail: true }] }]);
  const { target, unread } = await addFiles(source, []);
  await store.retryFailedChunks(target.id);
  const chunks = await store.listChunks(target.id);
  await readChunks(target.id, unread.map((failed, i) => ({ chunk: chunks.find(c => c.id === failed.id), spec: { text: `PART ${i * 2 + 2}` } })));
  assert.deepEqual((await store.listDocumentAbstracts(target.id)).map(a => a.abstractText), ['PART 1', 'PART 2', 'PART 3', 'PART 4']);
});

test('the import sets the total from what it copied, whatever the page guessed', async () => {
  const source = await finishedSource([goodDocs(1)[0], failing('x.pdf'), failing('y.pdf')]);
  for (const guess of [1, 2, 4, 9]) {
    const target = await openTarget(guess);
    for (const attempt of ['first', 'repeated']) {
      const imported = await store.importContinuationAbstracts(target.id, source.id, { newDocuments: 1 });
      assert.equal(imported.totalDocuments, 4, `${attempt} import, page guessed ${guess}`);
      assert.equal((await store.getJob(target.id)).totalDocuments, 4);
    }
  }
  const older = await openTarget(2);
  await store.importContinuationAbstracts(older.id, source.id);
  assert.equal((await store.getJob(older.id)).totalDocuments, 4, 'a page that does not send the field gets the unread documents added');
});

test('the import refuses a document count it could not store', () => {
  const check = newDocuments => validateImportContinuationInput({ sourceJobId: 'job_a', newDocuments }).valid;
  assert.deepEqual([undefined, 0, 2000, 2001, 2147483648, -1, 1.5].map(check), [true, true, true, false, false, false, false]);
});

test('split pages that share an order are carried in page order', async () => {
  const source = await finishedSource([{ name: 'long.pdf', chunks: [{ fail: true }, { text: 'PART 2' }, { text: 'PART 3' }] }]);
  await db.query('UPDATE document_chunks SET page_start = chunk_order * 3 + 1, page_end = chunk_order * 3 + 3 WHERE job_id = $1', [source.id]);
  await db.query('UPDATE document_chunks SET chunk_order = 0 WHERE job_id = $1 AND page_start < 7', [source.id]);
  const target = await openTarget(1);
  await store.importContinuationAbstracts(target.id, source.id, { newDocuments: 0 });
  assert.deepEqual((await store.listChunks(target.id)).sort((a, b) => a.chunkOrder - b.chunkOrder).map(c => c.pageStart), [1, 4, 7]);
});

test('a split PDF resumed from saved progress keeps its pages in order', async () => {
  const app = loadIndex({ fetchImpl: offline });
  const original = { name: 'long.pdf' };
  app.ctx.PARTS = [[1, 3], [4, 6]].map(pageRange => ({
    name: `long (pp ${pageRange.join('-')}).pdf`, type: 'application/pdf', size: 4, data: 'AAAA', splitFrom: 'long.pdf', sourceOriginalFile: original, pageRange,
  }));
  app.ctx.buildAdaptiveBatches = list => list.map((f, i) => ({ files: [f], globalStart: i }));
  let failSecond = true;
  app.ctx.abstractBatch = async ([file]) => {
    if (file.pageRange[0] === 4 && failSecond) throw new Error('busy');
    return `READING ${file.pageRange.join('-')}`;
  };
  const run = () => app.run("runDocumentAbstraction(PARTS, 0, [], false, 'additional-0')");
  await assert.rejects(run(), /busy/);
  failSecond = false;
  app.ctx.READINGS = await run();
  const [grouped] = app.run('groupAbstractsBySourceDocument(READINGS)');
  assert.equal(grouped.filename, 'long.pdf');
  assert.match(grouped.abstract, /Pages 1-3[\s\S]*READING 1-3[\s\S]*Pages 4-6[\s\S]*READING 4-6/);
});

test('a job the browser finishes after a failed import has the same totals on the server', async () => {
  const { created, job } = await addWithStorage({});
  assert.equal(created.totalDocuments, 3);
  assert.equal(job.totalDocuments, 3);
});

test('a partly read earlier document is counted once', async () => {
  const { created, saved, job } = await addWithStorage({ driver: 'browser', earlierTotal: 1 });
  assert.equal(created.totalDocuments, 2);
  assert.equal(saved.status, 'partial_failed');
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [1, 1, 2]);
});

test('a very large job can still take new documents', async () => {
  const { created, saved } = await addWithStorage({ driver: 'browser', earlierTotal: 2000, priorTotal: 1999 });
  assert.ok(created.totalDocuments <= 2000, `asked for ${created.totalDocuments}`);
  assert.equal(saved.status, 'partial_failed');
});

test('partly and wholly unread documents stay apart through browser-only additions', async () => {
  const { job } = await addWithStorage({ driver: 'browser', earlierTotal: 9, earlierJob: { failedDocuments: 2, whollyUnread: 1 } });
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments, job.whollyUnread], [1, 2, 3, 1]);
});

test('an unread page without a document id is still counted', async () => {
  const { job } = await addWithStorage({
    earlierTotal: 1,
    imported: { imported: 3, carriedDocuments: 1, unreadDocuments: 2, nextChunkOrder: 3, totalDocuments: 3 },
    serverRun: {
      status: { total: 4, completed: 2, failed: 2, pending: 0, processing: 0, retry_wait: 0, failedChunks: [{ documentId: 'p' }, { documentId: null }] },
      abstracts: [{ sourceFilename: 'a.pdf', documentId: 'p', abstract: 'PART' }, { sourceFilename: 'c.png', documentId: 'n', abstract: 'NEW' }],
    },
  });
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [1, 2, 3]);
});

test('a partly read document is not described as excluded', async () => {
  const { app, saved } = await addWithStorage({ driver: 'browser', earlierTotal: 1 });
  app.ctx.SAVED = saved;
  const texts = [...app.run('rdCompletenessNotices({ failedDocuments: 1 }, SAVED)')].map(n => n.text).join(' ');
  assert.match(texts, /1 document was not fully read\. Its unread pages are not reflected in this opinion\./);
  assert.doesNotMatch(texts, /Excluded|failed to read/);
  app.run('renderHomeSubtitle()');
  assert.match(app.run("document.getElementById('homeSubtitle').textContent"), /not every document was fully read/);
});

test('unread pages on the server are counted as documents, not as pages', async () => {
  const { job } = await addWithStorage({
    earlierTotal: 1,
    imported: { imported: 3, carriedDocuments: 0, unreadDocuments: 1, nextChunkOrder: 3 },
    serverRun: {
      status: { total: 4, completed: 2, failed: 2, pending: 0, processing: 0, retry_wait: 0, failedChunks: [{ documentId: 'p' }, { documentId: 'p' }] },
      abstracts: [{ sourceFilename: 'a.pdf', documentId: 'p', abstract: 'PART' }, { sourceFilename: 'c.png', documentId: 'n', abstract: 'NEW' }],
    },
  });
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [1, 1, 2]);
});

test('saveJobResult downgrades complete to partial_failed when a document is still unread', async () => {
  const { id } = await seedJob([goodDocs(1)[0], failing('lost.pdf')]);
  const saved = await store.saveJobResult(id, { status: 'complete', finalTitleOpinion: opinionCiting(1) });
  const job = await store.getJob(id);
  const result = await store.getJobResult(id);
  assert.equal(saved.status, 'partial_failed');
  assert.equal(job.status, 'partial_failed');
  assert.equal(job.currentPhase, 'complete with synthesis warnings');
  assert.equal(result.status, 'partial_failed');
});

test('saveJobResult keeps complete when every document was read', async () => {
  const { id } = await seedJob(goodDocs(1));
  const saved = await store.saveJobResult(id, { status: 'complete', finalTitleOpinion: opinionCiting(1) });
  const job = await store.getJob(id);
  const result = await store.getJobResult(id);
  assert.equal(saved.status, 'complete');
  assert.equal(job.status, 'complete');
  assert.equal(job.currentPhase, 'complete');
  assert.equal(result.status, 'complete');
});

test('continuation import copies carried unread blobs into the target job prefix', async () => {
  const copies = [];
  globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ = async ({ sourceKey, destKey }) => {
    copies.push({ sourceKey, destKey });
    return { blobKey: destKey, blobUrl: `gs://bucket/${destKey}` };
  };
  try {
    const source = await finishedSource([goodDocs(1)[0], failing('lost.pdf')]);
    const sourceChunk = (await store.listChunks(source.id)).find(chunk => chunk.originalFilename === 'lost.pdf');
    const target = await openTarget(2);
    await store.importContinuationAbstracts(target.id, source.id);
    const carried = (await store.listChunks(target.id)).find(chunk => chunk.abstractionStatus === 'failed');
    assert.equal(copies.length, 1);
    assert.equal(copies[0].sourceKey, sourceChunk.blobKey);
    assert.equal(carried.blobKey, copies[0].destKey);
    assert.ok(carried.blobKey.startsWith(`jobs/${target.id}/chunks/${carried.id}/`));
    assert.equal(carried.blobUrl, `gs://bucket/${carried.blobKey}`);
  } finally {
    delete globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
  }
});

test('continuation import marks a carried unread document expired when the source file is gone', async () => {
  globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ = async () => {
    throw Object.assign(new Error('No such object'), { code: 404 });
  };
  try {
    const source = await finishedSource([goodDocs(1)[0], failing('lost.pdf')]);
    const target = await openTarget(2);
    await store.importContinuationAbstracts(target.id, source.id);
    const carried = (await store.listChunks(target.id)).find(chunk => chunk.abstractionStatus === 'failed');
    assert.equal(carried.abstractionErrorType, 'original_file_expired');
    assert.equal(carried.abstractionErrorMessage, ORIGINAL_FILE_EXPIRED_MESSAGE);
  } finally {
    delete globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
  }
});

test('retrying a carried unread document whose file expired reports a non-retriable error', async () => {
  globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ = async ({ destKey }) => ({ blobKey: destKey, blobUrl: `gs://bucket/${destKey}` });
  globalThis.__TITLE_ANALYZER_OBJECT_EXISTS__ = async () => false;
  try {
    const source = await finishedSource([goodDocs(1)[0], failing('lost.pdf')]);
    const { target } = await addFiles(source, [], 2);
    await assert.rejects(
      retryFailedAbstractionChunks(target.id, { store }),
      err => err.statusCode === 409 && err.message === ORIGINAL_FILE_EXPIRED_MESSAGE,
    );
    const unread = await store.listFailedChunks(target.id);
    assert.equal(unread.length, 1);
    assert.equal(unread[0].abstractionErrorType, 'original_file_expired');
    assert.equal(await store.retryFailedChunks(target.id), 0);
  } finally {
    delete globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
    delete globalThis.__TITLE_ANALYZER_OBJECT_EXISTS__;
  }
});

// Runs the real page against the real job routes and database.
function jobRoutesFetch(calls = []) {
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  process.env.APP_PASSWORD = 'test-password';
  return async (url, options = {}) => {
    const parsed = new URL(String(url), 'https://harness.invalid');
    if (!parsed.pathname.startsWith('/api/jobs')) return jsonResponse(404, {});
    const req = {
      method: options.method || 'GET', url: parsed.pathname, headers: { 'x-app-password': 'test-password' }, socket: { remoteAddress: '127.0.0.1' },
      query: { path: parsed.pathname.replace('/api/jobs', '').split('/').filter(Boolean) },
      body: options.body ? JSON.parse(options.body) : undefined,
    };
    const res = { statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await (parsed.pathname === '/api/jobs' ? jobsHandler : jobRoutesHandler)(req, res);
    calls.push(`${req.method} ${parsed.pathname}`);
    return jsonResponse(res.statusCode, JSON.parse(JSON.stringify(res.body)));
  };
}
const partlyRead = { name: 'long.pdf', chunks: [{ text: 'DOC TYPE: Deed\nGRANTOR: OLD READING' }, { fail: true }] };

// Opens a finished server job in a tab that still holds its files. `unreadable` names files a re-read cannot read either.
async function openInTab(docs, { driver = null } = {}) {
  const source = await finishedSource(docs);
  const calls = [];
  const app = loadIndex({ fetchImpl: jobRoutesFetch(calls) });
  const tab = { app, calls, id: source.id, reads: [], unreadable: [], synthesized: [] };
  const [job, result] = [await store.getJob(source.id), await store.getJobResult(source.id)];
  const readings = (await store.listDocumentAbstracts(source.id)).map(row => ({ ...row, abstract: row.abstractText }));
  const documents = new Map(source.made.map(({ chunk }) => [chunk.originalFilename, chunk.documentId]));
  app.ctx.abstractPdfAsHighDpiImages = async file => {
    tab.reads.push(file.name);
    return { abstract: tab.unreadable.includes(file.name) ? '' : `DOC TYPE: Deed\nGRANTOR: REREAD ${file.name}` };
  };
  app.ctx.hierarchicalSynthesis = async list => { tab.synthesized.push(list.map(item => item.abstract).join('\n')); return opinionCiting(...list.map((_, i) => i + 1)); };
  app.ctx.SETUP = {
    id: source.id, readings, files: [...documents].map(([name, documentId]) => tabPdf(name, documentId)),
    opinion: { role: 'assistant', kind: 'title-opinion', content: 'FIRST OPINION', sourceJobId: driver ? null : source.id, exportContext: {
      job: { id: source.id, status: job.status, totalDocuments: job.totalDocuments, failedDocuments: job.failedDocuments },
      result: { warnings: [], failedDocuments: JSON.parse(JSON.stringify(result?.failedDocuments || [])), ...(driver ? { synthesisDriver: driver } : {}) },
    } },
  };
  app.run(`conversationHistory = [{ role: 'user', content: 'x' }, SETUP.opinion];
    documentAbstracts = groupAbstractsBySourceDocument(SETUP.readings);
    activeJobId = SETUP.id;
    lastCompletedSourceFiles = SETUP.files;
    sessionSourceFilesByJob.set(SETUP.id, SETUP.files);
    sessionAbstractsByJob.set(SETUP.id, documentAbstracts.slice());`);
  return tab;
}
const tabPdf = (name, documentId) => ({ name, type: 'application/pdf', size: 4, documentId, sourceFile: {}, sourceOriginalFile: { name } });
const homeJobId = tab => tab.app.run('latestTitleOpinion().exportContext.job.id');

async function rereadOnJobPage(tab, jobId) {
  const fetchJson = async path => (await jobRoutesFetch()(path)).json();
  tab.app.ctx.OPEN = { jobId, job: (await fetchJson(`/api/jobs/${jobId}`)).job, result: (await fetchJson(`/api/jobs/${jobId}/result`)).result };
  tab.app.run('rdLatestJob = { ...rdLatestJob, ...OPEN }');
  tab.reads.length = 0;
  await tab.app.ctx.rereadJobPdfsAsHighDpi(tab.app.ctx.OPEN.job);
  return tab.app.run('jobActionError.text');
}

// Adds new.pdf. Without `onServer` the browser reads it; with it, uploads and reading succeed on the server.
async function addNewPdf(tab, { reading = 'DOC TYPE: Deed\nGRANTOR: NEW', onServer = false, registered = false, serverWrites = true } = {}) {
  const { app } = tab;
  app.ctx.ADDED = [tabPdf('new.pdf')];
  app.ctx.runDocumentAbstraction = async list => list.map(file => ({ sourceFilename: file.name, abstract: reading }));
  app.ctx.registerJobUploads = async (jobId, list, { chunkOrderOffset = 0 } = {}) => {
    if (registered) list[0].documentId = (await addDocuments(jobId, [{ name: 'new.pdf', chunks: [{ pending: true }] }], chunkOrderOffset))[0].chunk.documentId;
    if (!onServer) throw new Error('bucket went away');
    const made = await addDocuments(jobId, [{ name: 'new.pdf', chunks: [{ text: reading }] }], chunkOrderOffset);
    list[0].documentId = made[0].chunk.documentId;
    const { job } = await store.finalizeUploads(jobId);
    await readChunks(jobId, made);
    return { durable: true, job };
  };
  app.ctx.startServerAbstraction = async jobId => ({ status: await store.getAbstractionStatus(jobId) });
  app.ctx.runServerSynthesis = async jobId => {
    if (!serverWrites) throw Object.assign(new Error('unavailable'), { browserFallback: true });
    await processSynthesisJob(jobId, { store, modelClient: async request => {
      tab.synthesized.push(JSON.stringify(request.messages));
      return reply(opinionCiting(1, 2, 3));
    } });
    return { result: await store.getJobResult(jobId) };
  };
  app.run('additionalFiles = ADDED');
  await app.run('analyzeAdditional()');
  return homeJobId(tab);
}

const outcome = async jobId => {
  const [job, result] = [await store.getJob(jobId), await store.getJobResult(jobId)];
  assert.equal(job.status, result.status, 'the job and its opinion agree');
  return [job.status, job.completedDocuments, job.failedDocuments, job.totalDocuments, result.failedDocuments.map(doc => doc.filename || doc.originalFilename)];
};

test('re-reading every unread document completes the job, one document at a time', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead, failing('release.pdf')]);
  tab.unreadable = ['release.pdf'];
  assert.equal(await rereadOnJobPage(tab, tab.id), '');
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['release.pdf']]);
  tab.unreadable = [];
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(tab.reads, ['release.pdf'], 'a document already re-read in this tab is not read again');
  assert.match(tab.synthesized.at(-1), /REREAD long\.pdf/);
  assert.deepEqual(await outcome(tab.id), ['complete', 3, 0, 3, []]);
});

test('a re-read stops counting once a server retry has replaced its opinion', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead, failing('release.pdf')]);
  tab.unreadable = ['release.pdf'];
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['release.pdf']]);
  // The retry reads release.pdf but not long.pdf, and the server knows nothing of the re-read.
  await retryFailedAbstractionChunks(tab.id, { store });
  const retried = (await store.listChunks(tab.id)).filter(chunk => chunk.abstractionStatus === 'pending');
  await readChunks(tab.id, retried.map(chunk => ({ chunk, spec: chunk.originalFilename === 'release.pdf' ? { text: 'DOC TYPE: Release' } : { fail: true } })));
  await processSynthesisJob(tab.id, { store, modelClient: async () => reply(opinionCiting(1, 2, 3)) });
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['long.pdf']]);
  tab.unreadable = ['long.pdf'];
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(tab.reads, ['long.pdf']);
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['long.pdf']]);
});

test('the server excuses only the unread documents a browser says it read itself', async () => {
  const { id } = await seedJob([goodDocs(1)[0], failing('lost.pdf'), failing('other.pdf')]);
  const [lost, other] = (await store.listFailedChunks(id)).map(chunk => chunk.documentId);
  const post = readDocumentIds => jobRoutesFetch()(`/api/jobs/${id}/result`, { method: 'POST', body: JSON.stringify({
    status: 'complete', finalTitleOpinion: opinionCiting(1, 2, 3), synthesisDriver: 'browser', readDocumentIds,
  }) });
  for (const ids of [undefined, 'all', [lost], [lost, 'doc_unknown', null, {}]]) {
    assert.equal((await (await post(ids)).json()).result.status, 'partial_failed', JSON.stringify(ids));
  }
  assert.equal((await (await post([lost, other])).json()).result.status, 'complete');
});

test('a browser that reads every file itself completes the job after its uploads failed', async () => {
  const app = loadIndex({ fetchImpl: jobRoutesFetch() });
  app.ctx.getDurableStorageStatus = async () => ({ available: true, maxUploadBytes: 1e9 });
  app.ctx.entryChecksum = async () => null;
  app.ctx.uploadChunkToBlob = async () => { throw new Error('bucket went away'); };
  app.ctx.runDocumentAbstraction = async list => list.map(file => ({ sourceFilename: file.name, abstract: 'DOC TYPE: Deed' }));
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1);
  app.ctx.PICKED = [tabPdf('a.pdf')];
  app.run('files = PICKED');
  await app.run('analyze()');
  const jobId = homeJobId({ app });
  assert.equal((await db.query('SELECT id FROM job_documents WHERE job_id = $1', [jobId])).rows.length, 1, 'the upload had registered the document');
  assert.deepEqual((await outcome(jobId)).slice(0, 1), ['complete']);
});

for (const [label, unreadable, expected] of [
  ['stays unread until it is read', ['long.pdf'], ['partial_failed', 2, 1, 3, ['long.pdf']]],
  ['is cleared once it is read', [], ['complete', 3, 0, 3, []]],
]) {
  test(`an unread document carried into a browser-only job ${label}`, async () => {
    const tab = await openInTab([goodDocs(1)[0], partlyRead], { driver: 'browser' });
    const added = await addNewPdf(tab, { reading: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' });
    assert.notEqual(added, tab.id);
    assert.deepEqual(await outcome(added), ['partial_failed', 2, 1, 3, ['long.pdf']]);
    tab.unreadable = unreadable;
    await rereadOnJobPage(tab, added);
    assert.deepEqual(tab.reads.sort(), ['long.pdf', 'new.pdf']);
    assert.deepEqual(await outcome(added), expected);
  });
}

test('documents added after a job-page re-read keep what it found', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead]);
  await rereadOnJobPage(tab, tab.id);
  const home = tab.app.run('latestTitleOpinion()');
  assert.notEqual(home.content, 'FIRST OPINION', 'the home page shows the newer opinion');
  assert.deepEqual([home.exportContext.job.status, home.exportContext.job.failedDocuments], ['complete', 0]);
  assert.deepEqual([home.exportContext.job.subjectTract, home.exportContext.job.totalDocuments], ['SE/4 Section 14', 2]);
  const added = await addNewPdf(tab, { onServer: true });
  assert.ok(!tab.calls.some(call => call.endsWith('/import-continuation')), 'the older server readings are not used');
  assert.match(tab.synthesized.at(-1), /REREAD long\.pdf/);
  assert.match(tab.synthesized.at(-1), /GRANTOR: NEW/);
  assert.deepEqual(await outcome(added), ['complete', 3, 0, 3, []]);
});

test('a re-read whose opinion could not be saved is still used when documents are added', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead]);
  const { saveBrowserJobResult } = tab.app.ctx;
  tab.app.ctx.saveBrowserJobResult = async () => { throw new Error('offline'); };
  assert.match(await rereadOnJobPage(tab, tab.id), /offline/);
  tab.app.ctx.saveBrowserJobResult = saveBrowserJobResult;
  const added = await addNewPdf(tab, { onServer: true });
  assert.match(tab.synthesized.at(-1), /REREAD long\.pdf/);
  assert.deepEqual(await outcome(added), ['complete', 3, 0, 3, []]);
});

for (const [label, unread] of [['partly read', partlyRead], ['never read', failing('long.pdf')]]) {
  test(`re-reading a ${label} document carried from an earlier job clears it`, async () => {
    const tab = await openInTab([goodDocs(1)[0], unread]);
    const added = await addNewPdf(tab, { onServer: true });
    assert.deepEqual(await outcome(added), ['partial_failed', 2, 1, 3, ['long.pdf']]);
    await rereadOnJobPage(tab, added);
    assert.deepEqual(tab.reads, ['long.pdf']);
    assert.deepEqual(await outcome(added), ['complete', 3, 0, 3, []]);
  });
}

test('a re-read still clears a carried document when the new upload failed after the import', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead]);
  const added = await addNewPdf(tab);
  assert.ok(tab.calls.some(call => call.endsWith('/import-continuation')));
  assert.deepEqual(await outcome(added), ['partial_failed', 2, 1, 3, ['long.pdf']]);
  assert.equal((await store.getJobResult(added)).failedDocuments[0].partlyRead, true, 'its readings and its file moved to the new ID together');
  await rereadOnJobPage(tab, added);
  assert.deepEqual(tab.reads, ['long.pdf']);
  assert.deepEqual(await outcome(added), ['complete', 3, 0, 3, []]);
});

test('a browser-written addition still names the documents an earlier run could not read', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead, failing('release.pdf')], { driver: 'browser' });
  const added = await addNewPdf(tab);
  tab.app.ctx.JOB = await store.getJob(added);
  tab.app.ctx.RESULT = await store.getJobResult(added);
  const notices = [...tab.app.run('rdCompletenessNotices(JOB, RESULT).map(notice => notice.text)')];
  assert.ok(notices.includes('Not reflected in this opinion: release.pdf.'), notices.join('\n'));
  assert.ok(notices.includes('Some pages were not read: long.pdf.'), notices.join('\n'));
  assert.ok(notices.some(text => /^Excluded 1 failed document\./.test(text)), notices.join('\n'));
  assert.deepEqual((await outcome(added)).slice(0, 4), ['partial_failed', 2, 2, 4]);
});

test('a re-read also remembers the files this tab read itself after an upload stopped', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead]);
  const added = await addNewPdf(tab, { registered: true });
  assert.deepEqual(await outcome(added), ['partial_failed', 2, 1, 3, ['long.pdf']]);
  await rereadOnJobPage(tab, added);
  assert.deepEqual(tab.reads, ['long.pdf']);
  assert.deepEqual(await outcome(added), ['complete', 3, 0, 3, []]);
});

test('documents added twice in the browser can all be re-read', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead, failing('release.pdf')]);
  await addNewPdf(tab, { reading: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' });
  const added = await addNewPdf(tab);
  assert.deepEqual(await outcome(added), ['partial_failed', 3, 2, 5, ['long.pdf', 'release.pdf']]);
  await rereadOnJobPage(tab, added);
  assert.deepEqual(tab.reads, ['long.pdf', 'release.pdf', 'new.pdf'], 'the files of the first addition are still at hand');
  assert.deepEqual(await outcome(added), ['complete', 5, 0, 5, []]);
});

test('documents the server could not read are named when the browser writes the opinion', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead, failing('release.pdf')]);
  const added = await addNewPdf(tab, { onServer: true, serverWrites: false });
  assert.deepEqual(await outcome(added), ['partial_failed', 2, 2, 4, ['long.pdf', 'release.pdf']]);
  assert.deepEqual((await store.getJobResult(added)).failedDocuments.map(doc => Boolean(doc.partlyRead)), [true, false]);
});

// A job page holding two files, where only good.pdf can be read again. `job` and `result` are what the page has loaded.
async function rereadGoodPdf({ failedChunks = [], readings, files, job = {}, result = {} }) {
  const server = makeJobServer({ hooks: {
    'GET /api/jobs/job_1/abstraction/status': async () => jsonResponse(200, { status: { failedChunks } }),
    'GET /api/jobs/job_1/abstracts': async () => jsonResponse(200, { abstracts: readings }),
  } });
  const app = loadIndex({ fetchImpl: server.fetch });
  app.ctx.abstractPdfAsHighDpiImages = async () => ({ abstract: 'DOC TYPE: Deed' });
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1, 2);
  app.ctx.SETUP = { files, readings, result };
  app.run("sessionSourceFilesByJob.set('job_1', SETUP.files); sessionAbstractsByJob.set('job_1', SETUP.readings); rdLatestJob = { ...rdLatestJob, jobId: 'job_1', result: SETUP.result };");
  await app.ctx.rereadJobPdfsAsHighDpi({ id: 'job_1', status: 'partial_failed', totalDocuments: 2, ...job });
  return server.state.resultSaves.at(-1);
}

test('a re-read clears the document its reading belongs to, even when the file has an older ID', async () => {
  const saved = await rereadGoodPdf({
    failedChunks: [{ documentId: 'doc_new', originalFilename: 'good.pdf' }],
    readings: [{ sourceFilename: 'good.pdf', documentId: 'doc_new', abstract: 'DOC TYPE: Deed' }, { sourceFilename: 'b.pdf', documentId: 'doc_b', abstract: 'DOC TYPE: Deed' }],
    files: [tabPdf('good.pdf', 'doc_old')],
  });
  assert.deepEqual([saved.status, saved.readDocumentIds], ['complete', ['doc_new']]);
});

test('a re-read never clears an earlier unread document that has no name', async () => {
  const saved = await rereadGoodPdf({
    readings: [{ sourceFilename: 'good.pdf', documentId: 'doc_a', abstract: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' }, { sourceFilename: 'b.pdf', documentId: 'doc_b', abstract: 'DOC TYPE: Deed' }],
    files: [tabPdf('good.pdf', 'doc_a')],
    job: { failedDocuments: 1 },
    result: { synthesisDriver: 'browser', failedDocuments: [] },
  });
  assert.equal(saved.status, 'partial_failed');
  assert.match(saved.warnings.join(' '), /1 document\(s\) failed/);
});

test('a re-read whose save failed can be saved again without reading anything twice', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead, failing('release.pdf')]);
  tab.unreadable = ['release.pdf'];
  await rereadOnJobPage(tab, tab.id);
  tab.unreadable = [];
  const { saveBrowserJobResult } = tab.app.ctx;
  tab.app.ctx.saveBrowserJobResult = async () => { throw new Error('offline'); };
  assert.match(await rereadOnJobPage(tab, tab.id), /offline/);
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['release.pdf']]);
  tab.app.ctx.saveBrowserJobResult = saveBrowserJobResult;
  assert.equal(await rereadOnJobPage(tab, tab.id), '');
  assert.deepEqual(tab.reads, []);
  assert.deepEqual(await outcome(tab.id), ['complete', 3, 0, 3, []]);
});

test('a storage problem during the import keeps the unread files where a retry can read them', async () => {
  const source = await finishedSource([goodDocs(1)[0], failing('first.pdf'), failing('second.pdf')]);
  const oldKeys = Object.fromEntries((await store.listChunks(source.id)).map(chunk => [chunk.originalFilename, chunk.blobKey]));
  let copies = 0;
  globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ = async ({ destKey }) => {
    copies += 1;
    if (copies > 1) throw Object.assign(new Error('storage unavailable'), { code: 503 });
    return { blobKey: destKey, blobUrl: `gs://bucket/${destKey}` };
  };
  try {
    const { target } = await addFiles(source, [], 3);
    const chunks = await store.listChunks(target.id);
    const [first, second] = ['first.pdf', 'second.pdf'].map(name => chunks.find(chunk => chunk.originalFilename === name));
    assert.notEqual(first.blobKey, oldKeys['first.pdf']);
    assert.equal(second.blobKey, oldKeys['second.pdf']);
    assert.notEqual(second.abstractionErrorType, 'original_file_expired');
    assert.equal(resolveReadableObject(second, { bucket: 'bucket' }).objectKey, oldKeys['second.pdf']);
    assert.equal(await store.retryFailedChunks(target.id), 2);
  } finally {
    delete globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
  }
});

test('an unread part with no document ID is never excused and is still named', async () => {
  const { id } = await seedJob([goodDocs(1)[0], failing('legacy.pdf'), failing('read-here.pdf')]);
  const [legacy, readHere] = await store.listFailedChunks(id);
  await db.query('ALTER TABLE document_chunks ALTER COLUMN document_id DROP NOT NULL');
  await db.query('UPDATE document_chunks SET document_id = NULL WHERE id = $1', [legacy.id]);
  try {
    const response = await jobRoutesFetch()(`/api/jobs/${id}/result`, { method: 'POST', body: JSON.stringify({
      status: 'complete', finalTitleOpinion: opinionCiting(1, 2, 3), synthesisDriver: 'browser', readDocumentIds: [readHere.documentId],
    }) });
    const { result, job } = await response.json();
    assert.deepEqual([result.status, job.status], ['partial_failed', 'partial_failed']);
    assert.ok(result.warnings.includes('The server still had unread pages when this opinion was saved, so it is not marked complete.'));
  } finally {
    await db.query('UPDATE document_chunks SET document_id = $1 WHERE id = $2', [legacy.documentId, legacy.id]);
    await db.query('ALTER TABLE document_chunks ALTER COLUMN document_id SET NOT NULL');
  }
  const saved = await rereadGoodPdf({
    failedChunks: [{ id: 'chk_1', documentId: null, originalFilename: 'legacy.pdf' }, { id: 'chk_2', documentId: null, originalFilename: 'other.pdf' }, { documentId: 'doc_a', originalFilename: 'good.pdf' }],
    readings: [{ sourceFilename: 'good.pdf', documentId: 'doc_a', abstract: 'DOC TYPE: Deed' }],
    files: [tabPdf('good.pdf', 'doc_a')],
    job: { totalDocuments: 3 },
  });
  assert.deepEqual([saved.status, saved.failedDocuments.map(doc => doc.originalFilename)], ['partial_failed', ['legacy.pdf', 'other.pdf']]);
});

const BLURRED = { name: 'blurred.pdf', chunks: [{ text: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' }] };
const chunkStates = async id => (await store.listChunks(id)).map(chunk => chunk.abstractionStatus);

for (const [when, hook] of [['before the status check', 'fetchServerAbstractionStatus'], ['after the status check', 'hierarchicalSynthesis']]) {
  test(`a re-read gives way when another tab presses Retry ${when}`, async () => {
    const tab = await openInTab([BLURRED, partlyRead]);
    const original = tab.app.ctx[hook];
    tab.app.ctx[hook] = async (...args) => { await retryFailedAbstractionChunks(tab.id, { store }); return original(...args); };
    assert.match(await rereadOnJobPage(tab, tab.id), /changed/);
    tab.app.ctx[hook] = original;
    if (hook === 'fetchServerAbstractionStatus') assert.deepEqual(tab.reads, [], 'no page is read for a job the server is working on');
    assert.equal((await store.getJob(tab.id)).status, 'abstracting');
    assert.deepEqual(await chunkStates(tab.id), ['completed', 'completed', 'pending']);
    assert.ok((await store.listRunnableAbstractionJobIds(100)).includes(tab.id), 'the retry still runs');
    assert.equal(tab.app.run('latestTitleOpinion().content'), 'FIRST OPINION');
  });
}

test('a re-read stops before reading anything when it cannot check what is unread', async () => {
  const tab = await openInTab([BLURRED, partlyRead]);
  const { fetchServerAbstractionStatus } = tab.app.ctx;
  tab.app.ctx.fetchServerAbstractionStatus = async () => { throw new Error('502'); };
  assert.match(await rereadOnJobPage(tab, tab.id), /Could not check which pages are unread/);
  tab.app.ctx.fetchServerAbstractionStatus = fetchServerAbstractionStatus;
  assert.deepEqual(tab.reads, []);
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 1, 1, 2, ['long.pdf']]);
  assert.deepEqual(await outcome(await addNewPdf(tab)), ['partial_failed', 2, 1, 3, ['long.pdf']]);
});

test('a document only the server knows is unread is named, counted, and carried into the next job', async () => {
  const tab = await openInTab([BLURRED, partlyRead]);
  const { fetchServerAbstractionStatus } = tab.app.ctx;
  tab.app.ctx.fetchServerAbstractionStatus = async jobId => {
    const data = await fetchServerAbstractionStatus(jobId);
    return { ...data, status: { ...data.status, failedChunks: [] } };
  };
  await rereadOnJobPage(tab, tab.id);
  tab.app.ctx.fetchServerAbstractionStatus = fetchServerAbstractionStatus;
  assert.deepEqual(tab.reads, ['blurred.pdf']);
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 1, 1, 2, ['long.pdf']]);
  assert.equal((await store.getJobResult(tab.id)).failedDocuments[0].partlyRead, true);
  const { job, result } = tab.app.run('latestTitleOpinion()').exportContext;
  assert.deepEqual([job.status, job.completedDocuments, job.failedDocuments, job.whollyUnread], ['partial_failed', 1, 1, 0]);
  assert.match(result.warnings.join(' '), /server still had unread pages/);
  const added = await addNewPdf(tab);
  assert.deepEqual(await outcome(added), ['partial_failed', 2, 1, 3, ['long.pdf']]);
  await rereadOnJobPage(tab, added);
  assert.deepEqual(await outcome(added), ['complete', 3, 0, 3, []]);
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(await outcome(tab.id), ['complete', 2, 0, 2, []]);
});

test('an added document only the server counts as unread still counts in the addition after it', async () => {
  const tab = await openInTab(goodDocs(2));
  const { app } = tab;
  app.ctx.ADDED = [tabPdf('lost-reply.pdf')];
  app.ctx.runDocumentAbstraction = async list => list.map(file => ({ sourceFilename: file.name, abstract: 'DOC TYPE: Deed' }));
  // The server recorded the upload, but its reply never reached the page.
  app.ctx.registerJobUploads = async (jobId, list, { chunkOrderOffset = 0 } = {}) => {
    await addDocuments(jobId, [{ name: 'lost-reply.pdf', chunks: [{ pending: true }] }], chunkOrderOffset);
    throw new Error('connection lost');
  };
  app.run('additionalFiles = ADDED');
  await app.run('analyzeAdditional()');
  const added = homeJobId(tab);
  assert.deepEqual((await outcome(added)).filter((_, i) => i !== 1), ['partial_failed', 1, 3, ['lost-reply.pdf']]);
  const { job } = app.run('latestTitleOpinion()').exportContext;
  assert.deepEqual([job.status, job.completedDocuments, job.failedDocuments, job.whollyUnread], ['partial_failed', 2, 1, 1]);
  const next = await outcome(await addNewPdf(tab));
  assert.deepEqual([next[0], next[4]], ['partial_failed', ['lost-reply.pdf']]);
});

test('the server adds unread documents a browser opinion leaves out, whatever status it asks for', async () => {
  for (const status of ['complete', 'partial_failed']) {
    const { id } = await seedJob([goodDocs(1)[0], partlyRead, failing('gone.pdf'), failing('listed.pdf')]);
    const listed = (await store.listFailedChunks(id)).find(chunk => chunk.originalFilename === 'listed.pdf');
    await db.query('UPDATE analysis_jobs SET completed_documents = 4, failed_documents = 0 WHERE id = $1', [id]);
    const response = await jobRoutesFetch()(`/api/jobs/${id}/result`, { method: 'POST', body: JSON.stringify({
      status, finalTitleOpinion: opinionCiting(1, 2), synthesisDriver: 'browser', failedDocuments: [{ documentId: listed.documentId, originalFilename: 'listed.pdf' }],
    }) });
    const { result, job } = await response.json();
    assert.equal(result.status, 'partial_failed');
    assert.deepEqual(result.failedDocuments.map(doc => [doc.originalFilename, Boolean(doc.partlyRead)]), [['listed.pdf', false], ['long.pdf', true], ['gone.pdf', false]]);
    assert.deepEqual([job.failedDocuments, job.completedDocuments], [3, 1]);
  }
});

test('a job update that expects another status is refused', async () => {
  const { id } = await seedJob([goodDocs(1)[0], partlyRead]);
  await db.query("UPDATE analysis_jobs SET status = 'abstracting' WHERE id = $1", [id]);
  const patch = body => jobRoutesFetch()(`/api/jobs/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
  assert.equal((await patch({ status: 'synthesizing', expectedStatus: 'partial_failed' })).status, 409);
  assert.equal((await store.getJob(id)).status, 'abstracting');
  assert.equal((await patch({ status: 'synthesizing', expectedStatus: 'abstracting' })).status, 200);
  assert.equal((await patch({ status: 'synthesizing', expectedStatus: 'abstracting' })).status, 409, 'strict expectedStatus refuses a stale status even when already at nextStatus');
  assert.equal((await patch({ status: 'synthesizing', expectedStatus: 'synthesizing' })).status, 200);
});

test('a home-page re-read does not save over a job another tab restarted', async () => {
  const tab = await openInTab([BLURRED, partlyRead]);
  const { hierarchicalSynthesis } = tab.app.ctx;
  tab.app.ctx.hierarchicalSynthesis = async (...args) => { await retryFailedAbstractionChunks(tab.id, { store }); return hierarchicalSynthesis(...args); };
  await tab.app.run('rereadFlaggedPdfsAsHighDpi()');
  assert.equal((await store.getJob(tab.id)).status, 'abstracting');
  assert.ok((await store.listRunnableAbstractionJobIds(100)).includes(tab.id), 'the retry still runs');
  assert.notEqual(tab.app.run('latestTitleOpinion()').exportContext.job.status, 'complete');
});

test('documents cannot be added while a re-read is running', async () => {
  const tab = await openInTab([goodDocs(1)[0], partlyRead]);
  tab.app.run('highDpiRereadInFlight = true');
  assert.equal(await addNewPdf(tab), tab.id);
  assert.equal(tab.app.run('additionalFiles.length'), 1, 'the files stay staged');
  assert.ok(!tab.calls.includes('POST /api/jobs'));
});

test('a failed added document is named and does not also show a generic failed-to-read notice', async () => {
  const { app, saved } = await addWithStorage({ driver: 'browser', names: ['c.png', 'blank.png'] });
  assert.deepEqual(saved.failedDocuments.map(doc => doc.filename || doc.originalFilename), ['blank.png']);
  app.ctx.SAVED = saved;
  const notices = [...app.run('rdCompletenessNotices({ failedDocuments: 2 }, SAVED)')];
  const texts = notices.map(notice => notice.text).join(' ');
  assert.match(texts, /blank\.png/);
  assert.doesNotMatch(texts, /had no usable reading/);
  assert.equal(notices.filter(notice => /failed to read/.test(notice.text)).length, 0);
  assert.equal(notices.filter(notice => notice.kind === 'omitted_documents').length, 1);
});

test('a first run that leaves pages unread is not reported complete', async () => {
  const server = makeJobServer();
  const app = loadIndex({ fetchImpl: server.fetch });
  app.ctx.registerJobUploads = async () => ({ durable: true, job: { id: 'job_1' } });
  app.ctx.startServerAbstraction = async () => ({ status: { total: 3, completed: 1, failed: 2, pending: 0, processing: 0, retry_wait: 0, failedChunks: [{ documentId: 'd2' }, { id: 'c3', documentId: null, originalFilename: 'legacy.pdf' }] } });
  app.ctx.fetchServerAbstracts = async () => [{ sourceFilename: 'a.png', documentId: 'd1', abstract: 'DOC TYPE: Deed' }];
  app.ctx.runServerSynthesis = async () => { throw Object.assign(new Error('unavailable'), { browserFallback: true }); };
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1);
  app.run("files = [{ name: 'a.png', size: 4, type: 'image/png', data: 'AAAA' }, { name: 'b.png', size: 4, type: 'image/png', data: 'BBBB' }, { name: 'legacy.pdf', size: 4, type: 'image/png', data: 'CCCC' }];");
  await app.run('analyze()');
  assert.equal(server.state.resultSaves.at(-1).status, 'partial_failed');
  assert.deepEqual(server.state.resultSaves.at(-1).failedDocuments.map(doc => doc.documentId || doc.originalFilename), ['d2', 'legacy.pdf']);
  assert.equal(app.run('latestTitleOpinion().exportContext.job.failedDocuments'), 2);
});

async function deedPdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([900, 700]);
  const text = 'WARRANTY DEED. John Smith, Grantor, to Mary Jones, Grantee, dated March 3, 1950, conveys an undivided 1/16 mineral interest in Section 14, Block 5. Recorded Volume 12, Page 34.';
  for (let i = 0; i < 8; i++) page.drawText(text, { x: 10, y: 650 - i * 30, size: 8, font });
  return Buffer.from(await pdf.save());
}
const deedAbstract = fraction => `DOC TYPE: Mineral Deed\nDATE EXECUTED: March 3, 1950\nDATE RECORDED: not stated\nRECORDING REF: Volume 12, Page 34\nGRANTOR: John Smith\nGRANTEE: Mary Jones\nLEGAL DESC: Section 14, Block 5\nMINERALS: yes\nFRACTION CONVEYED: ${fraction}\nRESERVATIONS: none stated\nISSUES: none noted\nCONFIDENCE: High.`;

for (const path of ['single', 'batch']) {
  for (const escalation of ['agrees', 'unavailable', 'corrects']) {
    test(`a wrong fraction is flagged (${path} read, second model ${escalation})`, async () => {
      const { processChunkAbstraction } = await import('../api/_lib/abstraction.js');
      const { processMultiChunkAbstraction } = await import('../api/_lib/abstraction-batch.js');
      const names = path === 'batch' ? ['a.pdf', 'b.pdf'] : ['a.pdf'];
      const { id, made } = await seedJob(names.map(name => ({ name, chunks: [{ pending: true }] })));
      const bytes = await deedPdf();
      const options = {
        store, workerId: 'w', globalStart: 0,
        blobLoader: async () => ({ bytes, mediaType: 'application/pdf' }),
        modelClient: async request => {
          if (request.escalation && escalation === 'unavailable') throw Object.assign(new Error('down'), { status: 503 });
          if (request.escalation) return reply(deedAbstract(escalation === 'corrects' ? '1/16' : '1/6'));
          return reply(request.responseSchema?.type === 'array'
            ? JSON.stringify(names.map((_, i) => ({ docIndex: i + 1, abstract: deedAbstract('1/6') })))
            : deedAbstract('1/6'));
        },
      };
      const chunks = made.map(item => item.chunk);
      if (path === 'batch') await processMultiChunkAbstraction(await store.listChunks(id), options);
      else await processChunkAbstraction(chunks[0], options);
      const [first] = await store.listDocumentAbstracts(id);
      await processSynthesisJob(id, { store, modelClient: async () => reply(opinionCiting(1, 2)) });
      const result = await store.getJobResult(id);
      if (escalation === 'corrects') {
        assert.ok(!first.abstractText.includes('REVIEW REQUIRED'));
        assert.equal(result.status, 'complete');
      } else {
        assert.match(first.abstractText, /REVIEW REQUIRED: .*fraction_mismatch/);
        assert.equal(result.status, 'complete', 'a contradiction is a warning, not a failed job');
        assert.ok(result.warnings.some(w => w.startsWith('Parts of these summaries could not be confirmed in the document text, so check them by hand: a.pdf (Doc 1): fraction conveyed')), JSON.stringify(result.warnings));
      }
    });
  }
}

test('document numbers continue across segments', async () => {
  const { id } = await seedJob(goodDocs(5));
  const headings = [];
  await processSynthesisJob(id, { store, config: { chunkSize: 2, maxAttempts: 1, concurrency: 1 }, modelClient: async request => {
    const text = JSON.stringify(request.messages);
    headings.push(...[...text.matchAll(/### (Document \d+: deed-\d+\.pdf|Segment \d+|Document \d+: Segment)/g)].map(m => m[1]));
    return reply(request.system === PARTIAL_SYNTHESIS_PROMPT ? SEGMENT : opinionCiting(1, 2, 3, 4, 5));
  } });
  assert.deepEqual(headings, [
    ...[1, 2, 3, 4, 5].map(n => `Document ${n}: deed-${n}.pdf`),
    'Segment 1', 'Segment 2', 'Segment 3',
  ]);
});

test('browser synthesis numbers documents across segments too', async () => {
  const app = loadIndex({ fetchImpl: offline });
  const inputs = [];
  app.ctx.callBackend = async messages => { inputs.push(messages[0].content); return SEGMENT; };
  app.ctx.DOCS = Array.from({ length: 260 }, (_, i) => ({ filename: `deed-${i + 1}.pdf`, abstract: 'DOC TYPE: Deed' }));
  await app.run("hierarchicalSynthesis(DOCS, '', '', () => {})");
  assert.ok(inputs.length > 2, 'this many documents must use more than one segment');
  const numbers = inputs.join('\n').matchAll(/### Document (\d+): deed-(\d+)\.pdf/g);
  const pairs = [...numbers].map(m => [m[1], m[2]]);
  assert.equal(pairs.length, 260);
  assert.ok(pairs.every(([number, file]) => number === file));
  assert.match(inputs.at(-1), /### Segment 1 \(Documents 1-/);
});

test('a document missing from the final opinion is named', async () => {
  const { id } = await seedJob([...goodDocs(3), { name: 'lien.pdf', chunks: [{ text: 'DOC TYPE: Deed of Trust' }] }]);
  await processSynthesisJob(id, { store, config: { chunkSize: 2, maxAttempts: 1 }, modelClient: async request => (
    reply(request.system === PARTIAL_SYNTHESIS_PROMPT ? SEGMENT : opinionCiting(1, 2, 3))
  ) });
  const { status, warnings } = await store.getJobResult(id);
  assert.equal(status, 'partial_failed', 'an opinion must cite every document');
  assert.deepEqual(warnings, ['The opinion never cites these documents, so check them by hand: lien.pdf (Doc 4).']);
});

test('citations are read one number at a time, never as a range or a fraction', async () => {
  await import('../public/opinion-checks.js');
  const { citedDocumentNumbers } = globalThis.TitleOpinionChecks;
  assert.deepEqual([...citedDocumentNumbers('Vol 3 (Doc 7); Docs 8, 9 and 10; Doc 11, 1/8 interest')], [7, 8, 9, 10, 11]);
  assert.deepEqual([...citedDocumentNumbers('Docs 1-120')], []);
  assert.deepEqual([...citedDocumentNumbers('Docs 1, 2; 3 wells are producing. Docs 4, 5, 6 wells. County filing Doc 7-54321. Docs 8, 9; 10 of them were recorded late.')], [1, 2, 4, 5, 8, 9]);
  assert.deepEqual([...citedDocumentNumbers('Docs 2 – 3; Docs 4 through 6; Docs 7 to Doc 9; Docs 1, 5 - 8')], [9, 1]);
  for (const text of ['Docs 1 and 2 — 80 acres affected', 'Docs 1, 2 — 25% interest', 'Docs 1 and 2 — 3 wells covered', 'Docs 1, 2 - 12.5 net acres', 'Docs 1 and 2 – 1/8 royalty', 'Docs 1. The release (Doc 2) — 80 acres']) {
    assert.deepEqual([...citedDocumentNumbers(text)], [1, 2], text);
  }
  for (const text of ['Docs 2 through 1000', 'Documents 2 through Documents 3', 'Docs 2 – 3.', 'Docs 2 to 3 are unrelated', 'Documents 2—3']) {
    assert.ok(!citedDocumentNumbers(text).has(2), text);
  }
  assert.deepEqual([...citedDocumentNumbers('Doc 1 - 1950 deed; Docs 2, 3 – 3/3/1950; Docs 4 and 5 - 1951 leases; Doc 6 to Jones')], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...citedDocumentNumbers('Deed (Document 1); Release (Doc **2**); __Doc__ 3; `Doc 4`; Docs **5**, **6**')], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...citedDocumentNumbers('Doc 1, 2 acres conveyed; Doc 3 and 4 tracts; Docs 5, 6 acres; Doc 7.5; Doc 8b; Doc 9, 2 wells')], [1, 3, 5, 9]);
  assert.deepEqual([...citedDocumentNumbers('Document 9; Documents 10 and 11; **Doc 12**; Doc #13; Doc. 014')], [9, 10, 11, 12, 13, 14]);
  assert.deepEqual([...citedDocumentNumbers('Document No. 2001123; Document 2001123')], []);
});

test('browser opinions get the same review and coverage checks', () => {
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.DOCS = [
    { filename: 'a.pdf', abstract: 'DOC TYPE: Deed\nREVIEW REQUIRED: This abstract may not match the source document (fraction_mismatch). Verify manually.' },
    { filename: 'lien.pdf', abstract: 'DOC TYPE: Deed of Trust' },
  ];
  app.ctx.TEXT = opinionCiting(1);
  const checked = JSON.parse(app.run("JSON.stringify(withOpinionChecks({ status: 'complete', finalTitleOpinion: TEXT, warnings: [] }, DOCS))"));
  assert.equal(checked.status, 'partial_failed');
  assert.deepEqual(checked.warnings, [
    'Parts of these summaries could not be confirmed in the document text, so check them by hand: a.pdf (Doc 1): fraction conveyed.',
    'The opinion never cites these documents, so check them by hand: lien.pdf (Doc 2).',
  ]);
  app.ctx.CITED = opinionCiting(1, 2);
  const cited = JSON.parse(app.run("JSON.stringify(withOpinionChecks({ status: 'complete', finalTitleOpinion: CITED, warnings: [] }, DOCS))"));
  assert.equal(cited.status, 'complete', 'a contradiction is a warning, not a failed job');
  assert.deepEqual(cited.warnings, ['Parts of these summaries could not be confirmed in the document text, so check them by hand: a.pdf (Doc 1): fraction conveyed.']);
});

test('a refused or cut-off reply is an error, not an answer', async () => {
  const { invokeModel } = await import('../api/_lib/model-client.js');
  const realFetch = globalThis.fetch;
  const saved = { gemini: process.env.GEMINI_API_KEY, provider: process.env.MODEL_PROVIDER };
  process.env.GEMINI_API_KEY = 'fixture-not-a-real-key';
  delete process.env.MODEL_PROVIDER;
  try {
    for (const [finishReason, ok] of [['STOP', true], ['MAX_TOKENS', true], ['RECITATION', false], ['SAFETY', false]]) {
      globalThis.fetch = async () => Response.json({ candidates: [{ finishReason, content: { parts: [{ text: 'partial' }] } }] });
      const call = invokeModel({ model: 'gemini-helium', maxTokens: 10, messages: [{ role: 'user', content: 'a' }] });
      if (ok) assert.equal((await call).text, 'partial');
      else await assert.rejects(call, new RegExp(`stopped before finishing \\(${finishReason}\\)`));
    }
  } finally {
    globalThis.fetch = realFetch;
    if (saved.gemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved.gemini;
    if (saved.provider !== undefined) process.env.MODEL_PROVIDER = saved.provider;
  }
  const app = loadIndex({ fetchImpl: async () => jsonResponse(200, { content: [{ type: 'text', text: 'half' }], stop_reason: 'model_context_window_exceeded' }) });
  await assert.rejects(app.run("callBackend([{ role: 'user', content: 'x' }], 'system', {})"), /Output truncated/);
});

test('follow-up questions tell the model what the opinion left out', async () => {
  const { buildFollowupMessages } = await import('../api/_lib/synthesis.js');
  const result = { warnings: ['synthesis_driver:browser', 'Parts of these summaries could not be confirmed in the document text, so check them by hand: a.pdf (Doc 1): fraction conveyed.'], failedDocuments: [{ filename: 'release.pdf' }] };
  const server = buildFollowupMessages({ question: 'Is the lien released?', finalTitleOpinion: 'opinion', result }).messages[0].content;
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.RESULT = result;
  const browser = app.run("buildFollowupMessages('Is the lien released?', 'opinion', [], RESULT)[0].content");
  for (const content of [server, browser]) {
    assert.ok(content.includes('Documents not reflected in this opinion: release.pdf.'));
    assert.ok(content.includes('Parts of these summaries could not be confirmed in the document text, so check them by hand: a.pdf (Doc 1): fraction conveyed.'));
    assert.ok(!content.includes('synthesis_driver'));
    assert.ok(content.endsWith('## Follow-up Question\n\nIs the lien released?'));
  }
});

test('an abstract is reused only when the whole file matches', async () => {
  const fingerprint = 'scan.csv:1000:same-sample';
  const { id, made } = await seedJob([
    { name: 'one.csv', chunks: [{ text: 'DOC TYPE: Deed', fingerprint, checksum: 'a'.repeat(64) }] },
    { name: 'two.csv', chunks: [{ pending: true, fingerprint, checksum: 'b'.repeat(64) }] },
    { name: 'three.csv', chunks: [{ pending: true, fingerprint, checksum: 'a'.repeat(64) }] },
  ]);
  const chunks = await store.listChunks(id);
  assert.equal(made.length, 3);
  assert.equal(await store.findReusableAbstractForChunk(id, chunks[1]), null);
  assert.equal((await store.findReusableAbstractForChunk(id, chunks[2])).abstractText, 'DOC TYPE: Deed');
});

test('the opinion is compared with the documents it cites', async () => {
  await import('../public/opinion-checks.js');
  const { opinionConflictWarnings } = globalThis.TitleOpinionChecks;
  const base = { type: 'Mineral Deed', executed: 'March 3, 1950', recorded: 'April 9, 1950', ref: 'Volume 12, Page 034', grantor: 'John Smith', grantee: 'Mary Jones', fraction: 'an undivided 1/2 of 1/8', reservations: 'none stated' };
  const abstract = changes => {
    const d = { ...base, ...changes };
    return `DOC TYPE: ${d.type}\nDATE EXECUTED: ${d.executed}\nDATE RECORDED: ${d.recorded}\nRECORDING REF: ${d.ref}\nGRANTOR: ${d.grantor}\nGRANTEE: ${d.grantee}\nLEGAL DESC: NW 1/4 of Section 14\nSURFACE: no\nFRACTION CONVEYED: ${d.fraction}\nRESERVATIONS: ${d.reservations}`;
  };
  const good = { date: '03/03/1950', ref: 'Vol 12, Pg 34 (Doc 1)', grantor: 'SMITH, John', grantee: 'Mary Jones', interest: '1/2 x 1/8 = 1/16' };
  const check = (row = {}, doc = {}, wrap = text => text) => {
    const r = { type: 'MD', ...good, ...row };
    const text = wrap(`## CHAIN OF TITLE\n| # | Date | Doc Type | Recording Ref | Grantor | Grantee | Interest Conveyed | Running Balance | Flags |\n|---|---|---|---|---|---|---|---|---|\n| 1 | ${r.date} | ${r.type} | ${r.ref} | ${r.grantor} | ${r.grantee} | ${r.interest} | Jones: 1/16 | NONE |\n\n## FINAL OWNERSHIP DETERMINATION\n`);
    return opinionConflictWarnings([{ filename: 'a.pdf', abstract: abstract(doc) }, { filename: 'b.pdf', abstract: abstract() }], text)
      .map(w => w.replace(/^.*a\.pdf \(Doc 1\): |\.$/g, ''));
  };
  const quiet = {
    'shortened company': [{ grantee: 'Int’l Petro. Co.' }, { grantee: 'International Petroleum Company' }],
    'partly illegible number': [{ ref: 'Instrument No. 2024-12346 (Doc 1)' }, { ref: 'Instrument No. 2024-12?46' }],
    'same kind of instrument': [{ type: 'ROGL' }, { type: 'Partial Release of Oil and Gas Lease' }],
    'assignment of a lease': [{ type: 'Assignment' }, { type: 'Assignment of Oil and Gas Lease' }],
    'release that conveys nothing': [{ type: 'Release', interest: '0%' }, { type: 'Release of Oil and Gas Lease', fraction: '1/8' }],
    'all of the grantor’s minerals': [{ interest: 'All of grantor’s minerals in the tract' }],
    'surface only': [{ type: 'WD', interest: '0% mineral interest; surface only' }, { type: 'Warranty Deed', fraction: '100% of surface estate', reservations: 'all minerals' }],
    'zero minerals under a surface deed': [{ type: 'WD', interest: '0% of the minerals' }, { type: 'Warranty Deed', fraction: '100% of the surface' }],
    'effective date column': [{ date: '3/1/1950' }, {}, text => text.replace('| Date |', '| Effective Date |')],
    'lease with a surrender clause': [{ type: 'Oil and Gas Lease (with right of surrender)' }, { type: 'Oil and Gas Lease' }],
    'all of what the grantor owned': [{ interest: 'All of his interest' }],
    'typed date column': [{ date: '4/9/1950' }, {}, text => text.replace('| Date |', '| Date Recorded |')],
    'matching row': [], 'product only': [{ interest: '1/16 MI' }], 'percent': [{ interest: '6.25%' }],
    'ISO date': [{ date: '1950-03-03' }], 'recording date': [{ date: 'Apr. 9, 1950' }], 'both dates': [{ date: '3/3/1950, rec. 4/9/1950' }],
    'day-first date': [{ date: '3rd day of March, 1950' }], 'date with A.D.': [{}, { executed: 'March 3rd, A.D. 1950' }],
    'nothing comparable': [{ date: 'not stated', ref: '(Doc 1)', grantor: 'ILLEGIBLE', interest: 'All' }],
    'no recording date in the abstract': [{ date: '03/03/1950' }, { recorded: 'ILLEGIBLE - VERIFY MANUALLY' }],
    'fraction in words': [{ interest: '1/2' }, { fraction: 'an undivided one-half (1/2) interest' }],
    'all less a reservation': [{ interest: '3/4' }, { fraction: '100%', reservations: 'an undivided 1/4 of the minerals' }],
    'two documents': [{ ref: 'Doc 1, Doc 2', interest: '1/3' }],
    'initials and spouse': [{ grantor: 'J. Smith et ux.', grantee: 'M. Jones' }],
    'abbreviated given name': [{ grantor: 'Wm. Smith' }, { grantor: 'William Smith and wife, Sue Smith' }],
    'one of several grantors': [{ grantor: 'John Smith, et al.' }, { grantor: 'John Smith; Bob Smith; Ann Lee' }],
    'one misread letter': [{ grantor: 'John Srnith'.replace('rn', 'n') }, { grantor: 'John Smith' }],
    'company suffix': [{ grantee: 'Acme Oil Co.' }, { grantee: 'Acme Oil Company, a Texas corporation' }],
    'partly legible party': [{ grantor: 'John Smythe' }, { grantor: 'J[ILLEGIBLE] Sm??' }],
    'instrument number': [{ ref: "Inst. No. 2001-00123 (Doc 1)" }, { ref: 'Instrument No. 200100123' }],
    'plain volume over page': [{ ref: '12/34 (Doc 1)' }],
    'royalty shown as royalty': [{ interest: '1/16 RI' }, { type: 'Royalty Deed', fraction: '1/16 royalty' }],
  };
  for (const [name, args] of Object.entries(quiet)) assert.deepEqual(check(...args), [], name);
  const conflicts = {
    'release reported as a lease': [[{ type: 'Oil and Gas Lease' }, { type: 'Release of Oil and Gas Lease' }], 'document type'],
    'zero interest': [[{ interest: '0% minerals conveyed' }], 'interest conveyed'],
    'zero surface under a surface deed': [[{ type: 'WD', interest: '0% of the surface' }, { type: 'Warranty Deed', fraction: '100% of the surface estate' }], 'interest conveyed'],
    'full fee': [[{ interest: 'All minerals in the tract (full fee)' }], 'interest conveyed'],
    'recording date shown as execution': [[{ date: '4/9/1950' }, {}, text => text.replace('| Date |', '| Date Executed |')], 'date'],
    'alternate heading': [[{ grantor: 'Aaron Brown' }, {}, text => text.replace('CHAIN OF TITLE', 'TITLE CHAIN')], 'grantor'],
    'one factor only': [[{ interest: '1/2' }], 'interest conveyed'],
    'whole interest': [[{ interest: '100%' }], 'interest conveyed'],
    'right factors, wrong result': [[{ interest: '1/2 x 1/8 = 1/8' }], 'interest conveyed'],
    'right result, wrong factors': [[{ interest: '1/4 x 1/8 = 1/16' }], 'interest conveyed'],
    'squared factor': [[{ interest: '1/4' }], 'interest conveyed'],
    'reservation shown as the grant': [[{ interest: '1/4' }, { fraction: '100%', reservations: '1/4 of the minerals' }], 'interest conveyed'],
    'royalty shown as minerals': [[{ interest: '1/16 MI' }, { type: 'Royalty Deed', fraction: '1/16 royalty' }], 'interest conveyed'],
    'another given name': [[{ grantor: 'James Smith' }], 'grantor'],
    'invented co-grantor': [[{ grantor: 'John Smith and Bob Reed' }], 'grantor'],
    'swapped parties': [[{ grantor: 'Mary Jones', grantee: 'John Smith' }], 'grantor and grantee'],
    'swapped volume and page': [[{ ref: 'Vol 34, Pg 12 (Doc 1)' }], 'recording reference'],
    'shortened instrument number': [[{ ref: 'Inst. No. 2001-0012 (Doc 1)' }, { ref: 'Instrument No. 2001-00123' }], 'recording reference'],
    'wrong recording date beside a right one': [[{ date: '3/3/1950, rec. 4/9/1960' }], 'date'],
    'no outer pipes': [[{ interest: '1/4' }, {}, text => text.replace(/^\| | \|$/gm, '')], 'interest conveyed'],
    'bold headers': [[{ interest: '1/4' }, {}, text => text.replace(/(Interest Conveyed|Grantor|Date)/, '**$1**').replace('## CHAIN OF TITLE', '**CHAIN OF TITLE**')], 'interest conveyed'],
    'deeper heading': [[{ interest: '1/4' }, {}, text => text.replace('## CHAIN', '### CHAIN')], 'interest conveyed'],
  };
  for (const [name, [args, expected]] of Object.entries(conflicts)) assert.deepEqual(check(...args), [expected], name);
  assert.deepEqual(opinionConflictWarnings([{ filename: 'a.pdf', abstract: '' }], 'See Doc 9 and Doc 1.'), ['The opinion cites documents that are not in this job: Doc 9.']);
});

test('the opinion checks stay fast and never drop a name', async () => {
  await import('../public/opinion-checks.js');
  const { documentCoverageWarnings, opinionConflictWarnings, abstractReviewWarnings, citedDocumentNumbers } = globalThis.TitleOpinionChecks;
  const many = Array.from({ length: 2000 }, (_, i) => ({ filename: `a-rather-long-recorded-instrument-name-${i + 1}.pdf`, abstract: '' }));
  const { validateSaveJobResultInput } = await import('../api/_lib/validators.js');
  const saved = validateSaveJobResultInput({ finalTitleOpinion: 'x', warnings: documentCoverageWarnings(many, 'none') });
  const text = JSON.stringify(saved);
  assert.ok(many.every(item => text.includes(`${item.filename} (Doc`)), 'every uncited document must survive saving');
  const row = ref => `| 1 | ${'1/'.repeat(1000)} | D | ${ref} | ${'a '.repeat(900)} | b | ${'1/2 '.repeat(500)} | x | y |`;
  const opinion = `## CHAIN OF TITLE\n| # | Date | Doc Type | Recording Ref | Grantor | Grantee | Interest Conveyed | Running Balance | Flags |\n${Array.from({ length: 200 }, () => row('Vol 1 (Doc 1)')).join('\n')}`;
  const noisy = ['GRANTOR', 'FRACTION CONVEYED', 'ISSUES', 'RECORDING REF', 'DATE EXECUTED'].map(f => `${f}: ${'1'.repeat(30_000)} ${'1/2 '.repeat(5_000)}${'vol 1 '.repeat(5_000)}`).join('\n');
  const start = performance.now();
  opinionConflictWarnings([{ filename: 'a.pdf', abstract: noisy }], opinion);
  abstractReviewWarnings([{ filename: 'a.pdf', abstract: `REVIEW REQUIRED: ${'('.repeat(50_000)}` }]);
  citedDocumentNumbers(`Docs ${'1, '.repeat(20_000)}`);
  assert.ok(performance.now() - start < 3000, `${Math.round(performance.now() - start)} ms`);
});

test('changing the numbering version never costs a saved opinion or a finished preview', async () => {
  const { computePlanId } = await import('../api/_lib/synthesis.js');
  const { enqueueSynthesisJob } = await import('../api/_lib/queue.js');
  const { createHash } = await import('node:crypto');
  const digest = (id, text) => createHash('sha256').update(`${id}|${text}`).digest('hex').slice(0, 16);
  const earlier = async docs => {
    const { id } = await seedJob(goodDocs(docs));
    const abstracts = await store.listDocumentAbstracts(id);
    const job = await store.getJob(id);
    const planId = computePlanId({ jobId: id, tract: job.subjectTract, contextNotes: job.contextNotes, documentIds: abstracts.map(a => a.documentId), abstractDigests: abstracts.map(a => digest(a.documentId, a.abstractText)), segmentFormat: '' });
    await store.saveSynthesisPlan(id, { planId, segments: [{ segmentIndex: 0, startSequenceIndex: 0, endSequenceIndex: docs - 1, documentIds: abstracts.map(a => a.documentId), filenames: [] }] });
    return { id, planId };
  };

  // Saved by the server, or by the page, which stores no plan ID.
  for (const byServer of [true, false]) {
    const { id, planId } = await earlier(2);
    await store.saveJobResult(id, { planId: byServer ? planId : null, status: 'partial_failed', finalTitleOpinion: opinionCiting(1), warnings: [], failedDocuments: [] });
    await enqueueSynthesisJob(id, { store });
    assert.equal(await store.getCurrentSynthesisPlanId(id), planId);
    assert.equal((await store.getJobResult(id))?.finalTitleOpinion, opinionCiting(1), `byServer=${byServer}`);
    await enqueueSynthesisJob(id, { store, rebuild: true });
    assert.notEqual(await store.getCurrentSynthesisPlanId(id), planId);
  }

  // An interrupted run is redone, unless its opinion was already written and cites everything.
  for (const [text, reused] of [[null, false], [opinionCiting(1), false], [opinionCiting(1, 2), true]]) {
    const { id, planId } = await earlier(2);
    if (text) await db.query("UPDATE analysis_jobs SET synthesis_preview_text = $2, synthesis_preview_complete = true WHERE id = $1", [id, text]);
    await enqueueSynthesisJob(id, { store });
    assert.equal(await store.getCurrentSynthesisPlanId(id) === planId, reused, String(text).slice(-40));
  }
});

test('a document nothing was read from keeps its job and any later job from being complete', async () => {
  for (const blank of [null, " \n\t", '\u00a0', '\ufeff']) {
    const { id } = await seedJob(blank ? [...goodDocs(1), { name: 'release.pdf', chunks: [{ text: 'DOC TYPE: Release' }] }] : goodDocs(1));
    if (blank) await db.query("UPDATE document_abstracts SET abstract_text = $2 WHERE chunk_id IN (SELECT id FROM document_chunks WHERE job_id = $1 AND original_filename = 'release.pdf')", [id, blank]);
    else await db.query("INSERT INTO job_documents (id, job_id, original_filename, media_type, size_bytes) VALUES ($1, $2, 'release.pdf', 'application/pdf', 10)", [`doc_${id}_x`, id]);
    await processSynthesisJob(id, { store, modelClient: async () => reply(opinionCiting(1)) });
    const result = await store.getJobResult(id);
    assert.equal(result.status, 'partial_failed', `blank=${JSON.stringify(blank)}`);
    assert.deepEqual(result.failedDocuments.map(d => d.filename), ['release.pdf']);

    const next = await store.createJob({ title: 'next', subjectTract: 'Section 14', totalDocuments: 0 });
    const first = await store.importContinuationAbstracts(next.id, id, { newDocuments: 0 });
    assert.deepEqual([first.unreadDocuments, first.totalDocuments], [1, 2]);
    assert.equal((await store.importContinuationAbstracts(next.id, id, { newDocuments: 0 })).totalDocuments, 2);
    assert.deepEqual((await store.listUnreadDocuments(next.id)).map(d => d.filename), ['release.pdf']);
  }
});

test('uploading the same file again clears a carried document that was never read, whatever the order', async () => {
  const [same, other, short] = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(32)];
  // [checksums of the unread originals, checksum uploaded, order of steps, total after finalizing, documents still unread]
  const cases = [
    [[same], same, ['import', 'register', 'import'], 2, []],
    [[same], same, ['register', 'import', 'import'], 2, []],
    [[same, same], same, ['import', 'register'], 2, []],
    [[same, same], same, ['register', 'import'], 2, []],
    [[same], other, ['import', 'register'], 3, ['release-0.pdf']],
    [[same], null, ['import', 'register'], 3, ['release-0.pdf']],
    [[null], null, ['import', 'register'], 3, ['release-0.pdf']],
    [[short], short, ['import', 'register'], 3, ['release-0.pdf']],
  ];
  for (const [originals, checksumSha256, steps, total, unread] of cases) {
    const label = JSON.stringify([originals.map(c => c?.length), checksumSha256?.length, steps]);
    const { id } = await seedJob(goodDocs(1));
    for (const [i, checksum] of originals.entries()) {
      await db.query("INSERT INTO job_documents (id, job_id, original_filename, media_type, size_bytes, checksum_sha256) VALUES ($1, $2, $3, 'application/pdf', 10, $4)", [`doc_${id}_${i}`, id, `release-${i}.pdf`, checksum]);
    }
    await processSynthesisJob(id, { store, modelClient: async () => reply(opinionCiting(1)) });
    const next = await store.createJob({ title: 'next', subjectTract: 'Section 14', totalDocuments: 1 });
    let document;
    for (const step of steps) {
      if (step === 'import') await store.importContinuationAbstracts(next.id, id, { newDocuments: 1 });
      else document = await store.createDocument(next.id, { originalFilename: 'release-0.pdf', mediaType: 'application/pdf', sizeBytes: 10, fingerprint: 'upload', checksumSha256, uploadStatus: 'pending' });
    }
    const chunk = await store.createChunk(next.id, document.id, { originalFilename: 'release-0.pdf', fingerprint: 'upload', mediaType: 'application/pdf', sizeBytes: 10, chunkOrder: 5, uploadStatus: 'pending' });
    await store.updateChunk(next.id, chunk.id, { uploadStatus: 'uploaded', blobKey: chunk.blobKey, blobUrl: `gs://fixture/${chunk.blobKey}` });
    const finalized = await store.finalizeUploads(next.id);
    assert.equal(finalized.ready, true, label);
    assert.equal(finalized.job.totalDocuments, total, label);
    assert.equal((await store.getAbstractionStatus(next.id)).unreadDocuments.length, 0, 'nothing is reported unread while work is pending');
    assert.ok(await store.claimChunkForAbstraction(next.id, chunk.id, { workerId: 'w', leaseMs: 60_000 }));
    await store.saveDocumentAbstract({ jobId: next.id, chunkId: chunk.id, documentId: document.id, workerId: 'w', abstractText: 'DOC TYPE: Release', modelUsed: 'fake', payloadBytes: 1, latencyMs: 1, status: 'completed', attemptCount: 1 });
    assert.deepEqual((await store.getAbstractionStatus(next.id)).unreadDocuments.map(d => d.originalFilename), unread, label);
    await processSynthesisJob(next.id, { store, modelClient: async () => reply(opinionCiting(1, 2)) });
    assert.equal((await store.getJobResult(next.id)).status, unread.length ? 'partial_failed' : 'complete', label);
  }
});

test('closing uploads never removes a file that is still being added, and a late import cannot leave a stray document', async () => {
  const checksumSha256 = 'd'.repeat(64);
  const register = (jobId, name) => store.createDocument(jobId, { originalFilename: name, mediaType: 'application/pdf', sizeBytes: 10, fingerprint: name, checksumSha256, uploadStatus: 'pending' });
  const addChunk = (jobId, document, order) => store.createChunk(jobId, document.id, { originalFilename: document.originalFilename, fingerprint: document.id, mediaType: 'application/pdf', sizeBytes: 10, chunkOrder: order, uploadStatus: 'pending' });
  const upload = (jobId, chunk) => store.updateChunk(jobId, chunk.id, { uploadStatus: 'uploaded', blobKey: chunk.blobKey, blobUrl: `gs://fixture/${chunk.blobKey}` });
  // Runs `during` just before the statement that closes uploads.
  const racing = during => {
    let done = false;
    const wrapped = (strings, ...values) => sql(strings, ...values);
    wrapped.transaction = async build => {
      if (!done && String(build).includes('finalize_analysis_uploads(')) { done = true; await during(); }
      return sql.transaction(build);
    };
    return createPostgresJobStore({ sql: wrapped });
  };

  const open = await store.createJob({ title: 'open', subjectTract: 'Section 14', totalDocuments: 2 });
  await upload(open.id, await addChunk(open.id, await register(open.id, 'first.pdf'), 0));
  const late = await register(open.id, 'late.pdf');
  let lateChunk;
  await assert.rejects(racing(async () => { lateChunk = await addChunk(open.id, late, 1); }).finalizeUploads(open.id), /changed during finalization/);
  assert.ok(lateChunk);
  await upload(open.id, lateChunk);
  // The same bytes registered twice, with pages under only one of them.
  const twin = await register(open.id, 'twin.pdf');
  assert.equal((await store.finalizeUploads(open.id)).job.totalDocuments, 2);
  assert.ok(await store.getDocument(open.id, twin.id));
  assert.ok(!(await store.listUnreadDocuments(open.id)).some(d => d.id === twin.id));

  const { id } = await seedJob(goodDocs(1));
  await db.query("INSERT INTO job_documents (id, job_id, original_filename, media_type, size_bytes, checksum_sha256) VALUES ($1, $2, 'release.pdf', 'application/pdf', 10, $3)", [`doc_${id}_x`, id, checksumSha256]);
  await processSynthesisJob(id, { store, modelClient: async () => reply(opinionCiting(1)) });
  const next = await store.createJob({ title: 'next', subjectTract: 'Section 14', totalDocuments: 1 });
  await upload(next.id, await addChunk(next.id, await register(next.id, 'again.pdf'), 5));
  const closed = await racing(() => store.importContinuationAbstracts(next.id, id, { newDocuments: 1 })).finalizeUploads(next.id);
  assert.equal(closed.job.totalDocuments, 2);
  assert.deepEqual((await store.listUnreadDocuments(next.id)).map(d => d.filename), ['again.pdf']); // uploaded, not read yet
  assert.equal((await store.finalizeUploads(next.id)).job.totalDocuments, 2);

  // Nothing is removed when uploads cannot close yet.
  const early = await store.createJob({ title: 'early', subjectTract: 'Section 14', totalDocuments: 2 });
  await store.importContinuationAbstracts(early.id, id, { newDocuments: 2 });
  const again = await register(early.id, 'again.pdf');
  await upload(early.id, await addChunk(early.id, again, 5));
  const countDocuments = async () => (await db.query('SELECT count(*)::int AS n FROM job_documents WHERE job_id = $1', [early.id])).rows[0].n;
  const before = await countDocuments();
  await assert.rejects(racing(() => store.createChunk(early.id, again.id, { originalFilename: 'again.pdf', fingerprint: 'page 2', mediaType: 'application/pdf', sizeBytes: 10, chunkOrder: 6, uploadStatus: 'pending' })).finalizeUploads(early.id), /changed during finalization/);
  assert.equal(await countDocuments(), before);

  // An interruption leaves uploads open, so a retry still corrects the total.
  const retried = await store.createJob({ title: 'retried', subjectTract: 'Section 14', totalDocuments: 1 });
  await store.importContinuationAbstracts(retried.id, id, { newDocuments: 1 });
  await upload(retried.id, await addChunk(retried.id, await register(retried.id, 'again.pdf'), 5));
  const cutOff = (strings, ...values) => {
    if (strings.join('').includes('DELETE FROM job_documents')) throw new Error('connection lost');
    return sql(strings, ...values);
  };
  cutOff.transaction = build => sql.transaction(txn => build((strings, ...values) => (
    strings.join('').includes('DELETE FROM job_documents') ? txn`SELECT 1 / 0` : txn(strings, ...values)
  )));
  await assert.rejects(createPostgresJobStore({ sql: cutOff }).finalizeUploads(retried.id));
  assert.equal((await store.getJob(retried.id)).status, 'uploading');
  assert.equal((await store.finalizeUploads(retried.id)).job.totalDocuments, 2);
});

test('a high-DPI re-read does not call a file unread when this tab read it', async () => {
  // The upload stopped after a file was registered, so the server holds the document without its pages.
  for (const [label, reading, status] of [
    ['matched by document id', { sourceDocumentKey: 'doc_9' }, 'complete'],
    ['matched by source key', { sourceDocumentKey: 'cached.png:4:abc' }, 'complete'],
    ['only the name matches', { sourceDocumentKey: 'cached.png:4:other' }, 'partial_failed'],
    ['its page failed on the server', { documentId: 'doc_8' }, 'partial_failed'],
  ]) {
    const server = makeJobServer({ hooks: {
      'GET /api/jobs/job_1/abstraction/status': async () => jsonResponse(200, { status: {
        failedChunks: label.includes('failed') ? [{ documentId: 'doc_8', originalFilename: 'cached.png' }] : [],
        unreadDocuments: label.includes('failed') ? [] : [{ documentId: 'doc_9', originalFilename: 'cached.png', sourceDocumentKey: 'cached.png:4:abc' }],
      } }),
    } });
    const app = loadIndex({ fetchImpl: server.fetch });
    app.ctx.abstractPdfAsHighDpiImages = async () => ({ abstract: 'DOC TYPE: Deed' });
    app.ctx.hierarchicalSynthesis = async () => opinionCiting(1, 2);
    app.ctx.READINGS = [{ filename: 'cached.png', abstract: 'DOC TYPE: Release', ...reading }, { filename: 'b.pdf', documentId: 'd2', abstract: 'GRANTOR: ILLEGIBLE - VERIFY MANUALLY' }];
    app.run(`sessionSourceFilesByJob.set('job_1', [{ name: 'b.pdf', type: 'application/pdf', documentId: 'd2', sourceFile: {} }]);
      sessionAbstractsByJob.set('job_1', READINGS);
      rdLatestJob = { ...rdLatestJob, jobId: 'job_1', result: { synthesisDriver: 'browser' } };`);
    await app.ctx.rereadJobPdfsAsHighDpi({ id: 'job_1', status: 'partial_failed', totalDocuments: 2 });
    assert.equal(server.state.resultSaves.at(-1).status, status, label);
  }
});

test('a browser-written opinion names documents the server holds but never read', async () => {
  const status = { total: 2, completed: 2, failed: 0, pending: 0, processing: 0, retry_wait: 0, failedChunks: [], unreadDocuments: [{ documentId: 'd9', originalFilename: 'release.pdf' }] };
  const server = makeJobServer();
  const app = loadIndex({ fetchImpl: server.fetch });
  app.ctx.registerJobUploads = async () => ({ durable: true, job: { id: 'job_1' } });
  app.ctx.startServerAbstraction = async () => ({ status });
  app.ctx.fetchServerAbstracts = async () => [{ sourceFilename: 'a.png', documentId: 'd1', abstract: 'DOC TYPE: Deed' }];
  app.ctx.runServerSynthesis = async () => { throw Object.assign(new Error('unavailable'), { browserFallback: true }); };
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1);
  app.run("files = [{ name: 'a.png', size: 4, type: 'image/png', data: 'AAAA' }, { name: 'release.pdf', size: 4, type: 'image/png', data: 'BBBB' }];");
  await app.run('analyze()');
  const saved = server.state.resultSaves.at(-1);
  assert.equal(saved.status, 'partial_failed');
  assert.deepEqual(saved.failedDocuments.map(doc => doc.originalFilename), ['release.pdf']);
});

test('a file the browser reads back blank is named and keeps the job from being complete', async () => {
  const server = makeJobServer();
  const app = loadIndex({ fetchImpl: server.fetch });
  app.ctx.registerJobUploads = async () => { throw new Error('no storage'); };
  app.ctx.runDocumentAbstraction = async list => list.map(f => ({ sourceFilename: f.name, abstract: f.name === 'blank.png' ? ' ' : 'DOC TYPE: Deed' }));
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1);
  app.run("files = [{ name: 'a.png', size: 4, type: 'image/png', data: 'AAAA' }, { name: 'blank.png', size: 4, type: 'image/png', data: 'BBBB' }];");
  await app.run('analyze()');
  const first = server.state.resultSaves.at(-1);
  assert.equal(first.status, 'partial_failed');
  assert.deepEqual(first.failedDocuments.map(doc => doc.originalFilename), ['blank.png']);
  app.ctx.FIRST = first;
  assert.match(app.run('JSON.stringify(rdCompletenessNotices({}, FIRST))'), /Not reflected in this opinion: blank\.png\./);
  const { saved } = await addWithStorage({ names: ['b.png', 'blank.png'] });
  assert.deepEqual(saved.failedDocuments.map(doc => doc.originalFilename), ['blank.png']);
});

test('adding documents uses the total the server settled on', async () => {
  const { job } = await addWithStorage({
    imported: { imported: 1, carriedDocuments: 1, unreadDocuments: 1, totalDocuments: 3, nextChunkOrder: 1 }, finalTotal: 2,
    serverRun: { status: { total: 2, completed: 2, failed: 0, pending: 0, processing: 0, retry_wait: 0, failedChunks: [] }, abstracts: [{ sourceFilename: 'a.pdf', documentId: 'd1', abstract: 'DOC TYPE: Deed' }, { sourceFilename: 'b.png', documentId: 'd2', abstract: 'DOC TYPE: Release' }] },
  });
  assert.deepEqual([job.completedDocuments, job.failedDocuments, job.totalDocuments], [2, 0, 2]);
});

test('a refusal is not retried, and an unexplained stop still is', async () => {
  const { classifyProviderError } = await import('../api/_lib/provider-error.js');
  const { invokeModel } = await import('../api/_lib/model-client.js');
  const realFetch = globalThis.fetch;
  const saved = { gemini: process.env.GEMINI_API_KEY, provider: process.env.MODEL_PROVIDER };
  process.env.GEMINI_API_KEY = 'fixture-not-a-real-key';
  delete process.env.MODEL_PROVIDER;
  try {
    for (const [finishReason, type] of [['RECITATION', 'model_refused'], ['SAFETY', 'model_refused'], ['OTHER', null]]) {
      globalThis.fetch = async () => Response.json({ candidates: [{ finishReason, content: { parts: [{ text: 'partial' }] } }] });

      const err = await invokeModel({ model: 'gemini-helium', maxTokens: 10, messages: [{ role: 'user', content: 'a' }] }).catch(e => e);
      assert.equal(classifyProviderError(err), type, finishReason);
    }
    globalThis.fetch = async () => Response.json({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } });
    const blocked = await invokeModel({ model: 'gemini-helium', maxTokens: 10, messages: [{ role: 'user', content: 'a' }] }).catch(e => e);
    assert.equal(classifyProviderError(blocked), 'model_refused', 'a blocked prompt');
  } finally {
    globalThis.fetch = realFetch;
    if (saved.gemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved.gemini;
    if (saved.provider !== undefined) process.env.MODEL_PROVIDER = saved.provider;
  }
});

test('browser synthesis halves its input at the context limit, keeps job-wide numbers and stops', async () => {
  const run = async (docs, overLimit) => {
    const inputs = [];
    const app = loadIndex({ fetchImpl: async (url, options) => {
      const content = JSON.parse(options.body).messages[0].content;
      inputs.push(content);
      return jsonResponse(200, overLimit(content) ? { content: [{ type: 'text', text: 'half' }], stop_reason: 'model_context_window_exceeded' } : { content: [{ type: 'text', text: SEGMENT }], stop_reason: 'end_turn' });
    } });
    app.ctx.DOCS = docs;
    const outcome = await app.run("hierarchicalSynthesis(DOCS, '', '', () => {})").catch(e => e);
    return { inputs, outcome };
  };
  const docs = Array.from({ length: 4 }, (_, i) => ({ filename: `deed-${i + 1}.pdf`, abstract: 'DOC TYPE: Deed' }));
  const count = text => (text.match(/### Document \d+: deed/g) || []).length;
  const ok = await run(docs, text => count(text) > 2);
  assert.equal(ok.outcome, SEGMENT);
  assert.match(ok.inputs.at(-1), /### Merged \(Documents 1-2\)[\s\S]*### Merged \(Documents 3-4\)/);
  const stuck = await run(docs, () => true);
  assert.match(String(stuck.outcome), /Output truncated/);
  assert.ok(stuck.inputs.length <= 8, `${stuck.inputs.length} calls`);
  let calls = 0;
  const merging = await run(docs, text => {
    if (++calls > 40) throw new Error('endless paid calls');
    return count(text) > 2 || text.includes('### Merged');
  });
  assert.match(String(merging.outcome), /Output truncated/);
  assert.ok(merging.inputs.length <= 4, `${merging.inputs.length} calls`);
});

test('follow-up limits stay small even with a very long list', async () => {
  const { buildFollowupMessages } = await import('../api/_lib/synthesis.js');
  const result = { warnings: Array.from({ length: 300 }, (_, i) => `warning ${i} ${'x'.repeat(800)}`), failedDocuments: [{ filename: 'release.pdf' }] };
  const { messages } = buildFollowupMessages({ question: 'Is it released?', finalTitleOpinion: 'opinion', result });
  assert.ok(messages[0].content.length < 25_000, `${messages[0].content.length}`);
  assert.match(messages[0].content, /release\.pdf[\s\S]*list cut short/);
});

test('a summary that multiplies out a stated fraction is not flagged', async () => {
  const { validateAbstractQuality } = await import('../public/ocr-accuracy.js');
  const source = 'John Smith to Mary Jones, an undivided 1/2 of 1/8 mineral interest in Section 14, Block 5, dated March 3, 1950, recorded Volume 12, Page 34.';
  const reasons = fraction => validateAbstractQuality(deedAbstract(fraction), { documentText: source, textCoverage: 'full' }).reasons;
  assert.ok(!reasons('1/16').includes('fraction_mismatch'));
  assert.ok(reasons('1/6').includes('fraction_mismatch'));
});

test('an opinion that contradicts a document is saved as complete with a warning', async () => {
  const { id } = await seedJob([{ name: 'a.pdf', chunks: [{ text: 'DOC TYPE: Deed\nRECORDING REF: Vol 5, Page 77' }] }]);
  await processSynthesisJob(id, { store, modelClient: async () => reply(opinionCiting(1)) });
  const { status, warnings } = await store.getJobResult(id);
  assert.equal(status, 'complete');
  assert.deepEqual(warnings, ['The opinion may contradict these documents, so check them by hand: a.pdf (Doc 1): recording reference.']);
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.SAVED = { warnings };
  assert.match(app.run('rdCompletenessNotices({}, SAVED).map(n => n.text).join(" ")'), /may contradict these documents.*a\.pdf/);
});

test('a file name containing "truncated" does not hide the warning about it', () => {
  const app = loadIndex({ fetchImpl: offline });
  const lead = 'The opinion never cites these documents, so check them by hand: truncated-release.pdf (Doc 2).';
  app.ctx.SAVED = { warnings: [lead, 'Title opinion was truncated at the output limit'] };
  const notices = JSON.parse(app.run('JSON.stringify(rdCompletenessNotices({}, SAVED))'));
  assert.ok(notices.some(n => n.text === lead));
  assert.ok(notices.some(n => n.kind === 'truncated_opinion'));
});

test('the headline never rounds an open interest up to 100%', () => {
  const app = loadIndex({ fetchImpl: offline });
  const stats = owners => { app.ctx.OWNERS = owners; return app.run('rdOpinionStats({ owners: OWNERS })'); };
  const pct = (...values) => stats(values.map(value => ({ value }))).reconciledPct;
  assert.equal(pct(0.99961), 99.9);
  assert.equal(pct(0.99999), 99.9);
  assert.equal(pct(0.5, 0.5), 100);
  assert.equal(pct(0.33333333, 0.33333333, 0.33333333), 100);
  assert.equal(pct(0.875), 87.5);
  const open = { owners: [], defects: [], sections: [], summary: '', stats: stats([{ value: 0.9996, name: 'A' }, { value: 0.0004, name: 'B', interest: '1/2500', unreconciled: true }]) };
  assert.equal(open.stats.reconciledPct, 99.9);
  app.ctx.PARSED = open;
  const sub = () => app.run('rdReconciledKpi(PARSED).sub.join(" ")');
  assert.equal(sub(), 'Less than 0.1% open B 1/2500');
  app.ctx.PARSED = { ...open, stats: stats([{ value: 0.3333 }, { value: 0.3333 }, { value: 0.3333 }]) };
  assert.equal(sub(), 'Less than 0.1% open');
  app.ctx.PARSED = { ...open, stats: stats([{ value: 0.998 }]) };
  assert.equal(sub(), '0.2% open');
});

function pdfApp() {
  const app = loadIndex({ fetchImpl: offline });
  const saved = [];
  const pages = [];
  app.ctx.jspdf = { jsPDF: class {
    constructor() { this.internal = { pageSize: { getWidth: () => 216, getHeight: () => 279 }, getNumberOfPages: () => 1 }; }
    splitTextToSize(text) { return String(text).split('\n'); }
    text(text, x, y) { pages.push({ text: String(text), y }); }
    save(name) { saved.push(name); }
    setFillColor() {} setDrawColor() {} setTextColor() {} setFontSize() {} setFont() {} rect() {} line() {} addPage() { pages.push({ text: '<page>' }); } setPage() {}
  } };
  const card = { querySelector: () => ({ childNodes: [{ tagName: 'P', innerHTML: 'OPINION BODY', textContent: 'OPINION BODY' }] }), closest: () => null };
  for (const id of ['results', 'jobResults']) app.getEl(id).querySelectorAll = selector => (selector === '.analysis-card' ? [card] : []);
  return { app, saved, pages, text: () => pages.map(p => p.text).join('\n') };
}

test('PDFs of two jobs with the same name get different file names and show their own tract', () => {
  const names = [];
  for (const [id, tract] of [['job_aaaaaaaa-1111', 'SE/4 Section 14\nReeves County'], ['job_bbbbbbbb-2222', 'NW/4 Section 20']]) {
    const { app, saved, text } = pdfApp();
    app.ctx.JOB = { id, jobName: 'Smith Ranch', subjectTract: tract, status: 'complete' };
    app.run('rdLatestJob = { jobId: JOB.id, job: JOB, result: { warnings: [] } }');
    assert.equal(app.run("downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: 'Smith Ranch' })"), true);
    names.push(...saved);
    for (const line of tract.split('\n')) assert.ok(text().includes(line), line);
    assert.ok(text().indexOf(tract.split('\n')[0]) < text().indexOf('OPINION BODY'), 'the tract comes before the opinion');
  }
  const date = new Date().toISOString().slice(0, 10);
  assert.deepEqual(names, [`Title-Analysis-Smith-Ranch-aaaaaaaa-${date}.pdf`, `Title-Analysis-Smith-Ranch-bbbbbbbb-${date}.pdf`]);
});

test('a home-page PDF uses the tract its opinion was written for, not the form', () => {
  const { app, saved, text } = pdfApp();
  app.getEl('tractDescription').value = 'TRACT TYPED LATER';
  app.run(`conversationHistory = [{ role: 'assistant', kind: 'title-opinion', content: 'o', exportContext: homeRunExportContext('job_cccccccc-3', 'SW/4 Section 9', 1, 1, 0, { status: 'complete' }) }]`);
  app.run('downloadPDF()');
  assert.match(saved[0], /^Title-Analysis-SW-4-Section-9-cccccccc-/);
  assert.ok(text().includes('SW/4 Section 9'));
  assert.ok(!text().includes('TRACT TYPED LATER'));
});

test('a job without a name or tract still gets one clean PDF file name', () => {
  const { app, saved, text } = pdfApp();
  app.run("rdLatestJob = { jobId: 'job_dddddddd-4', job: { id: 'job_dddddddd-4', status: 'complete' }, result: {} }");
  app.run("downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: 'Job dddddddd' })");
  assert.match(saved[0], /^Title-Analysis-Job-dddddddd-\d{4}-\d\d-\d\d\.pdf$/);
  assert.ok(!text().includes('LEGAL DESCRIPTION'));

  // The name happens to contain the ID, and the form holds another job's tract.
  app.run("downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: 'Tract dddddddd' })");
  assert.match(saved[1], /^Title-Analysis-Tract-dddddddd-dddddddd-/);
  app.getEl('tractDescription').value = 'DRAFT FOR ANOTHER JOB';
  app.run(`conversationHistory = [{ role: 'assistant', kind: 'title-opinion', content: 'o', exportContext: homeRunExportContext('job_eeeeeeee-5', '', 1, 1, 0, { status: 'complete' }) }]`);
  app.run('downloadPDF()');
  assert.match(saved[2], /^Title-Analysis-eeeeeeee-/);
});

test('the tract heading is never left alone at the bottom of a page', () => {
  for (let count = 20; count < 60; count++) {
    const { app, pages } = pdfApp();
    app.ctx.WARNINGS = Array.from({ length: count }, (_, i) => `warning ${i}`);
    app.run("rdLatestJob = { jobId: 'job_f', job: { id: 'job_f', status: 'complete', subjectTract: 'SE/4 Section 14' }, result: { warnings: WARNINGS } }");
    app.run("downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: 'x' })");
    const at = pages.findIndex(p => p.text === 'LEGAL DESCRIPTION');
    assert.equal(pages[at + 1].text, 'SE/4 Section 14', `${count} warnings`);
  }
});

test('a long tract is printed whole, and characters the PDF cannot show are reported', () => {
  const { app, pages, text } = pdfApp();
  const lines = Array.from({ length: 200 }, (_, i) => `CALL ${i + 1}: thence north`);
  app.ctx.TRACT = [...lines, 'Bearing \u2220 45'].join('\n');
  app.run("rdLatestJob = { jobId: 'job_e', job: { id: 'job_e', status: 'complete', subjectTract: TRACT }, result: {} }");
  app.run("downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: 'x' })");
  for (const line of lines) assert.ok(pages.some(p => p.text === line), line);
  assert.ok(pages.filter(p => p.y).every(p => p.y <= 279), 'nothing runs off the page');
  assert.match(text(), /1 character in this opinion could not be shown in this PDF/);
});

const twoPartsFailed = { name: 'long.pdf', chunks: [{ text: 'DOC TYPE: Deed\nGRANTOR: OLD READING' }, { fail: true }, { fail: true }] };
const homeCounts = tab => {
  const { job } = tab.app.run('latestTitleOpinion()').exportContext;
  return [job.completedDocuments, job.failedDocuments, job.whollyUnread];
};

test('a document with two failed parts counts once through a home re-read and a job-page re-read', async () => {
  const tab = await openInTab([BLURRED, twoPartsFailed, goodDocs(1)[0]]);
  assert.equal((await store.getJobResult(tab.id)).failedDocuments.length, 2, 'the server lists each failed part');
  await tab.app.run('rereadFlaggedPdfsAsHighDpi()');
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['long.pdf']]);
  assert.equal((await store.getJobResult(tab.id)).failedDocuments[0].partlyRead, true);
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(await outcome(tab.id), ['complete', 3, 0, 3, []]);
});

test('a document with two failed parts counts once through a server addition and a browser addition', async () => {
  const tab = await openInTab([goodDocs(1)[0], twoPartsFailed]);
  await addNewPdf(tab, { onServer: true });
  assert.deepEqual(homeCounts(tab), [2, 1, 0]);
  const second = await addNewPdf(tab);
  assert.deepEqual(await outcome(second), ['partial_failed', 3, 1, 4, ['long.pdf']]);
  await rereadOnJobPage(tab, second);
  assert.deepEqual(await outcome(second), ['complete', 4, 0, 4, []]);
});

test('a home re-read clears documents that were read but left out of the earlier opinion', async () => {
  const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
  const [read] = await store.listDocumentAbstracts(tab.id);
  const lost = { documentId: read.documentId, filename: read.sourceFilename, errorType: 'synthesis_segment_failed', errorMessage: 'Read, but left out.' };
  await db.query('UPDATE job_results SET failed_documents_json = failed_documents_json || $1::jsonb WHERE job_id = $2', [JSON.stringify([lost]), tab.id]);
  tab.app.ctx.LOST = lost;
  tab.app.run('latestTitleOpinion().exportContext.result.failedDocuments.push(LOST)');
  await tab.app.run('rereadFlaggedPdfsAsHighDpi()');
  assert.deepEqual(await outcome(tab.id), ['partial_failed', 2, 1, 3, ['gone.pdf']]);
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(await outcome(tab.id), ['complete', 3, 0, 3, []]);
});

test('a first run counts a document with two failed parts once', async () => {
  const server = makeJobServer();
  const app = loadIndex({ fetchImpl: server.fetch });
  app.ctx.registerJobUploads = async () => ({ durable: true, job: { id: 'job_1' } });
  app.ctx.startServerAbstraction = async () => ({ status: { total: 4, completed: 2, failed: 2, pending: 0, processing: 0, retry_wait: 0, failedChunks: [
    { id: 'c3', documentId: 'd2', originalFilename: 'long.pdf' }, { id: 'c4', documentId: 'd2', originalFilename: 'long.pdf' },
  ] } });
  app.ctx.fetchServerAbstracts = async () => [
    { sourceFilename: 'a.png', documentId: 'd1', abstract: 'DOC TYPE: Deed' }, { sourceFilename: 'long.pdf', documentId: 'd2', abstract: 'DOC TYPE: Lease' },
  ];
  app.ctx.runServerSynthesis = async () => { throw Object.assign(new Error('unavailable'), { browserFallback: true }); };
  app.ctx.hierarchicalSynthesis = async () => opinionCiting(1, 2);
  app.run("files = [{ name: 'a.png', size: 4, type: 'image/png', data: 'AAAA' }, { name: 'long.pdf', size: 4, type: 'image/png', data: 'BBBB' }];");
  await app.run('analyze()');
  const saved = server.state.resultSaves.at(-1);
  assert.deepEqual([saved.status, saved.failedDocuments.length], ['partial_failed', 1]);
  assert.match(saved.warnings.join(' '), /^1 document/);
  assert.equal(app.run('latestTitleOpinion().exportContext.job.failedDocuments'), 1);
});

const UNREADABLE_GRANTOR = 'DOC TYPE: Deed\nGRANTOR: ILLEGIBLE - VERIFY MANUALLY\nGRANTEE: Mary Jones';
const UNREADABLE_LEAD = 'Key details could not be read in these documents, so check them by hand: ';

for (const segments of [1, 2]) {
  test(`a document whose key details could not be read is named, and the job can still be complete (${segments} segment)`, async () => {
    const { id } = await seedJob([goodDocs(1)[0], { name: 'blurred.pdf', chunks: [{ text: UNREADABLE_GRANTOR }] }]);
    await processSynthesisJob(id, { store, config: { chunkSize: segments === 1 ? 10 : 1, maxAttempts: 1, concurrency: 1 },
      modelClient: async request => reply(request.system === PARTIAL_SYNTHESIS_PROMPT ? SEGMENT : opinionCiting(1, 2)) });
    const { status, warnings } = await store.getJobResult(id);
    assert.equal(status, 'complete');
    assert.deepEqual(warnings.filter(w => w.startsWith(UNREADABLE_LEAD)), [`${UNREADABLE_LEAD}blurred.pdf (Doc 2): grantor.`]);
  });
}

test('a re-read that still cannot read a key detail says so, and one that can does not', async () => {
  const tab = await openInTab([goodDocs(1)[0], failing('gone.pdf')]);
  tab.app.ctx.abstractPdfAsHighDpiImages = async () => ({ abstract: UNREADABLE_GRANTOR });
  await rereadOnJobPage(tab, tab.id);
  assert.deepEqual(await outcome(tab.id), ['complete', 2, 0, 2, []]);
  assert.ok((await store.getJobResult(tab.id)).warnings.includes(`${UNREADABLE_LEAD}gone.pdf (Doc 2): grantor.`));
  const readable = await openInTab([goodDocs(1)[0], failing('gone.pdf')]);
  await rereadOnJobPage(readable, readable.id);
  assert.ok(!(await store.getJobResult(readable.id)).warnings.some(w => w.startsWith(UNREADABLE_LEAD)));
});

test('a home re-read drops the document warnings of the opinion it replaces', async () => {
  const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
  tab.app.ctx.STALE = [`${UNREADABLE_LEAD}blurred.pdf (Doc 1): grantor.`, 'The opinion may contradict these documents, so check them by hand: deed-1.pdf (Doc 2): date.', 'Another warning.'];
  tab.app.run('latestTitleOpinion().exportContext.result.warnings = STALE');
  await tab.app.run('rereadFlaggedPdfsAsHighDpi()');
  const { status, warnings } = await store.getJobResult(tab.id);
  assert.equal(status, 'partial_failed');
  assert.deepEqual(warnings.filter(w => /by hand/.test(w)), []);
  assert.ok(warnings.includes('Another warning.'));
});

test('unreadable key details are found the same way everywhere', async () => {
  await import('../public/opinion-checks.js');
  const { hasKeyIllegibleMarker } = await import('../public/ocr-accuracy.js');
  const app = loadIndex({ fetchImpl: offline });
  const MARK = 'ILLEGIBLE - VERIFY MANUALLY';
  for (const [text, expected] of [
    [`GRANTOR: ${MARK}\nRECORDING REF: Vol ${MARK}\nLEGAL DESC: Section 1\n${MARK} acres`, ['grantor', 'recording reference', 'legal description']],
    [`**GRANTEE:** [ILLEGIBLE — VERIFY MANUALLY]\r\nDATE EXECUTED: 1950`, ['grantee']],
    [`[deed.pdf (pp 1-50)]\nGRANTOR: A\n[deed.pdf (pp 51-60)]\nGRANTOR: ${MARK}`, ['grantor']],
    [`GRANTOR:\n[${MARK}]\nGRANTEE: B`, ['grantor']],
    [`DOC TYPE: Deed\nGrantor: ${MARK}`, ['grantor']],
    [`ISSUES: none\n**Recording Ref:** ${MARK}`, ['recording reference']],
    [`GRANTOR: A\nIssues: notary seal ${MARK}`, []],
    [`GRANTOR: A\nTogether with: ${MARK}`, ['grantor']],
    [`GRANTOR: A\nISSUES: notary seal ${MARK}`, []],
    [`GRANTOR: A\n[deed.pdf (pp 51-60)]\n${MARK}`, []],
    [`Instrument: Deed\nDate: ${MARK}`, ['details']],
    ['GRANTOR: A', []], ['', []],
  ]) {
    assert.deepEqual(globalThis.TitleOpinionChecks.unreadableFields(text), expected, text);
    app.ctx.TEXT = text;
    assert.deepEqual([hasKeyIllegibleMarker(text), app.run('hasKeyIllegibleMarker(TEXT)')], [expected.length > 0, expected.length > 0], text);
  }
});

test('the home page shows the warnings of the opinion on screen', async () => {
  const tab = await openInTab([goodDocs(1)[0], failing('gone.pdf')]);
  tab.app.ctx.abstractPdfAsHighDpiImages = async () => ({ abstract: UNREADABLE_GRANTOR });
  await rereadOnJobPage(tab, tab.id);
  const shown = homeHtml(tab);
  assert.equal(shown.split(`${UNREADABLE_LEAD}gone.pdf (Doc 2): grantor.`).length, 2, 'shown once');
  assert.ok(shown.indexOf('This result may be incomplete') < shown.indexOf('Executive summary'), 'above the opinion');
  assert.ok(shown.includes('Documents analyzed: 2 of 2'));
  assert.doesNotMatch(shown, /id="rdIncompleteTitle"/, 'the job page uses that ID in the same document');
  tab.app.run("latestTitleOpinion().exportContext.result.warnings = ['The opinion may contradict these documents, so check them by hand: a<b>.pdf (Doc 1): date.']");
  assert.ok(homeHtml(tab).includes('a&lt;b&gt;.pdf (Doc 1): date.'));
  await addNewPdf(tab);
  assert.equal(homeHtml(tab).split('This result may be incomplete').length, 2, 'only the newest opinion carries warnings');
  tab.app.run("Object.assign(latestTitleOpinion().exportContext, { job: { status: 'complete', totalDocuments: 3, completedDocuments: 3, failedDocuments: 0 }, result: { warnings: [], failedDocuments: [] } })");
  assert.doesNotMatch(homeHtml(tab), /This result may be incomplete/);
});

for (const chunkSize of [10, 1]) {
  test(`a partly read document is not called missing from a server opinion (segments of ${chunkSize})`, async () => {
    const { id } = await seedJob([goodDocs(1)[0], { name: 'long.pdf', chunks: [{ text: 'DOC TYPE: Deed\nGRANTOR: B' }, { fail: true }, { fail: true }] }, { name: 'gone.pdf', chunks: [{ fail: true }, { fail: true }] }]);
    await processSynthesisJob(id, { store, config: { chunkSize, maxAttempts: 1, concurrency: 1 },
      modelClient: async request => reply(request.system === PARTIAL_SYNTHESIS_PROMPT ? SEGMENT : opinionCiting(1, 2)) });
    const result = await store.getJobResult(id);
    assert.equal(result.status, 'partial_failed');
    assert.deepEqual(result.failedDocuments.map(d => [d.filename, d.partlyRead === true]), [['long.pdf', true], ['long.pdf', true], ['gone.pdf', false], ['gone.pdf', false]]);
    const app = loadIndex({ fetchImpl: offline });
    app.ctx.RESULT = result;
    const texts = JSON.parse(app.run('JSON.stringify(rdCompletenessNotices({}, RESULT).map(n => n.text))'));
    assert.deepEqual(texts, [
      'Excluded 1 failed document. It could not be read and is not reflected in this opinion.',
      'Not reflected in this opinion: gone.pdf.',
      'Some pages were not read: long.pdf.',
      '1 document was not fully read. Its unread pages are not reflected in this opinion.',
    ]);
    const { buildFollowupMessages } = await import('../api/_lib/synthesis.js');
    for (const content of [
      buildFollowupMessages({ question: 'q', finalTitleOpinion: 'opinion', result }).messages[0].content,
      app.run("buildFollowupMessages('q', 'opinion', [], RESULT)[0].content"),
    ]) {
      assert.ok(content.includes('Documents not reflected in this opinion: gone.pdf.'));
      assert.ok(content.includes('Documents with some pages not read: long.pdf.'));
    }
  });
}

test('a partly read document lost with a failed segment is still called missing', async () => {
  const { id } = await seedJob([goodDocs(1)[0], partlyRead]);
  await processSynthesisJob(id, { store, config: { chunkSize: 1, maxAttempts: 1, concurrency: 1 },
    modelClient: async request => {
      if (request.system !== PARTIAL_SYNTHESIS_PROMPT) return reply(opinionCiting(1));
      if (JSON.stringify(request.messages).includes('OLD READING')) throw Object.assign(new Error('bad request'), { status: 400 });
      return reply(SEGMENT);
    } });
  const result = await store.getJobResult(id);
  assert.equal(result.status, 'partial_failed');
  assert.deepEqual(result.failedDocuments.map(d => [d.filename, d.partlyRead === true]), [['long.pdf', false]]);
  assert.ok(!result.warnings.some(w => /not be fully read/.test(w)));
});

test('a warning above an opinion does not replace its label in the PDF', () => {
  const app = loadIndex({ fetchImpl: offline });
  const has = name => ({ contains: value => value === name });
  const root = {};
  const question = { parentElement: root, classList: has('q-card'), textContent: 'Added 1 more document(s)' };
  const notice = { parentElement: root, classList: has('rd-incomplete'), textContent: 'This result may be incomplete', previousElementSibling: question };
  app.ctx.ROOT = root;
  app.ctx.CARD = { parentElement: root, classList: has('analysis-card'), previousElementSibling: notice };
  assert.equal(app.run('pdfCardLabel(CARD, ROOT)'), 'Added 1 more document(s)');
});

test('the page shows the unreadable-details warning whatever the file is called', () => {
  const app = loadIndex({ fetchImpl: offline });
  const warning = `${UNREADABLE_LEAD}opinion truncated output limit.pdf (Doc 2): grantor.`;
  app.ctx.RESULT = { warnings: [warning] };
  assert.equal(app.run('JSON.stringify(rdCompletenessNotices({}, RESULT))'), JSON.stringify([{ kind: 'other', text: warning }]));
});

const OLD_ANSWER_NOTE = /Q: Who owns it\?[^<]*<em>\(asked about an earlier draft of this opinion\)<\/em>/;
async function askOnHomePage(tab, question, answer) {
  tab.app.ctx.askServerFollowup = async () => ({ followup: { answer: typeof answer === 'function' ? await answer() : answer } });
  await tab.app.ctx.askFollowup(question);
}
const homeHtml = tab => { tab.app.run('renderResults()'); return tab.app.getEl('results').innerHTML; };

for (const [route, reread] of [['home page', tab => tab.app.run('rereadFlaggedPdfsAsHighDpi()')], ['job page', tab => rereadOnJobPage(tab, tab.id)]]) {
  test(`answers about the opinion a ${route} re-read replaced are marked and left out of new questions`, async () => {
    const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
    await askOnHomePage(tab, 'Who owns it?', 'OLD ANSWER');
    assert.doesNotMatch(homeHtml(tab), OLD_ANSWER_NOTE);
    await reread(tab);
    assert.match(homeHtml(tab), OLD_ANSWER_NOTE);
    await askOnHomePage(tab, 'Any liens?', 'NEW ANSWER');
    assert.equal(homeHtml(tab).split('asked about an earlier draft').length, 2, 'only the old answer is marked');
    const prompt = tab.app.run("conversationHistory.push({ role: 'user', content: 'Next?', kind: 'followup' }), buildFollowupMessages('Next?')[0].content");
    assert.ok(!prompt.includes('OLD ANSWER') && !prompt.includes('Who owns it?'));
    assert.ok(prompt.includes('NEW ANSWER'));
  });
}

test('an answer that arrives after a re-read replaced its opinion is marked', async () => {
  const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
  await askOnHomePage(tab, 'Who owns it?', async () => { await rereadOnJobPage(tab, tab.id); return 'LATE ANSWER'; });
  assert.match(homeHtml(tab), OLD_ANSWER_NOTE);
});

test('an answer the browser writes from the new opinion is not marked as old', async () => {
  const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
  let prompt = '';
  tab.app.ctx.callBackend = async messages => { prompt = messages[0].content; return 'FALLBACK ANSWER'; };
  tab.app.ctx.askServerFollowup = async () => { await rereadOnJobPage(tab, tab.id); throw Object.assign(new Error('unavailable'), { status: 503 }); };
  await tab.app.ctx.askFollowup('Who owns it?');
  assert.ok(!prompt.includes('FIRST OPINION'), 'the fallback answers from the new opinion');
  assert.doesNotMatch(homeHtml(tab), OLD_ANSWER_NOTE);
  assert.ok(tab.app.run("conversationHistory.push({ role: 'user', content: 'Next?', kind: 'followup' }), buildFollowupMessages('Next?')[0].content").includes('FALLBACK ANSWER'));
});

test('an answer that arrives after documents were added stays with its question', async () => {
  const tab = await openInTab(goodDocs(2));
  await askOnHomePage(tab, 'Who owns it?', async () => { await addNewPdf(tab); return 'LATE ANSWER'; });
  const kinds = tab.app.run('JSON.stringify(conversationHistory.slice(1).map(m => m.kind))');
  assert.equal(kinds, JSON.stringify(['title-opinion', 'followup', 'followup', 'analysis-input', 'title-opinion']));
  assert.ok(homeHtml(tab).indexOf('LATE ANSWER') < homeHtml(tab).indexOf('Added 1 more document(s)'));
});

for (const [route, reread] of [
  ['home page', tab => tab.app.run('rereadFlaggedPdfsAsHighDpi()')],
  ['job page', tab => rereadOnJobPage(tab, tab.app.run('latestTitleOpinion().exportContext.job.id'))],
]) {
  for (const settled of ['answered', 'failed']) {
    test(`a ${route} re-read replaces the right opinion when an earlier question is ${settled} meanwhile`, async () => {
      const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
      let settle;
      const waiting = new Promise((resolve, reject) => { settle = () => settled === 'answered' ? resolve('LATE ANSWER') : reject(new Error('timed out')); });
      const asked = askOnHomePage(tab, 'Who owns it?', () => waiting);
      await addNewPdf(tab);
      const before = tab.app.run('latestTitleOpinion()');
      const reopen = tab.app.ctx.reopenJobForBrowserResult;
      let reopened = 0;
      tab.app.ctx.reopenJobForBrowserResult = async (...args) => { reopened++; settle(); await asked; return reopen(...args); };
      await reread(tab);
      assert.equal(reopened, 1);
      assert.notEqual(tab.app.run('latestTitleOpinion()'), before);
      assert.deepEqual(JSON.parse(tab.app.run('JSON.stringify(conversationHistory.map(m => m.kind))')).slice(1),
        ['title-opinion', ...(settled === 'answered' ? ['followup', 'followup'] : []), 'analysis-input', 'title-opinion']);
    });
  }
}

test('answers above an opinion that added documents are not marked', async () => {
  const tab = await openInTab(goodDocs(2));
  await askOnHomePage(tab, 'Who owns it?', 'OLD ANSWER');
  await addNewPdf(tab);
  assert.ok(homeHtml(tab).includes('OLD ANSWER'));
  assert.doesNotMatch(homeHtml(tab), OLD_ANSWER_NOTE);
});

test('the job page leaves answers about an earlier opinion out of new questions', async () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(503, { error: 'unavailable' }) });
  let prompt = '';
  app.ctx.callBackend = async messages => { prompt = messages[0].content; return 'ANSWER'; };
  app.ctx.JOB = { id: 'job_q', totalDocuments: 1 };
  app.run(`jobFollowupHistoryByJob.set('job_q', [
    { question: 'q1', answer: 'OLD ANSWER', opinionHash: rdHash('first') }, { question: 'q2', answer: 'CURRENT ANSWER', opinionHash: rdHash('second') },
  ])`);
  await app.run("submitJobFollowup(JOB, { finalTitleOpinion: 'second', warnings: [] }, 'q3')");
  assert.ok(prompt.includes('CURRENT ANSWER'));
  assert.ok(!prompt.includes('OLD ANSWER'));
});

test('updateJob rejects expectedStatus mismatch even when the job is already at nextStatus', async () => {
  const { id } = await seedJob([goodDocs(1)[0]]);
  await db.query("UPDATE analysis_jobs SET status = 'synthesizing' WHERE id = $1", [id]);
  await assert.rejects(
    () => store.updateJob(id, { status: 'synthesizing' }, { expectedStatus: 'partial_failed' }),
    err => err.statusCode === 409 && /changed concurrently from partial_failed to synthesizing/.test(err.message),
  );

  // Browser high-DPI re-read must refuse to overwrite a concurrent synthesizing run.
  const tab = await openInTab([BLURRED, failing('gone.pdf'), goodDocs(1)[0]]);
  const before = (await store.getJobResult(tab.id)).finalTitleOpinion;
  const callsBefore = tab.calls.length;
  const { hierarchicalSynthesis } = tab.app.ctx;
  tab.app.ctx.hierarchicalSynthesis = async (...args) => {
    await db.query("UPDATE analysis_jobs SET status = 'synthesizing' WHERE id = $1", [tab.id]);
    return hierarchicalSynthesis(...args);
  };
  await rereadOnJobPage(tab, tab.id);
  assert.equal((await store.getJob(tab.id)).status, 'synthesizing');
  assert.equal((await store.getJobResult(tab.id)).finalTitleOpinion, before);
  assert.ok(!tab.calls.slice(callsBefore).some(call => call.endsWith('/result')));
});

test('retrying importContinuationAbstracts skips copying blobs for already-carried failed chunks', async () => {
  const { id: sourceJobId } = await seedJob([failing('gone.pdf'), goodDocs(1)[0]]);
  const target = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 2 });
  const copies = [];
  const previous = globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
  globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ = async args => {
    copies.push(args);
    return { blobKey: args.destKey, blobUrl: `gs://bucket/${args.destKey}` };
  };
  try {
    const first = await store.importContinuationAbstracts(target.id, sourceJobId);
    assert.equal(first.carriedDocuments, 1);
    assert.equal(copies.length, 1);
    const second = await store.importContinuationAbstracts(target.id, sourceJobId);
    assert.equal(second.carriedDocuments, 1);
    assert.equal(copies.length, 1, 'already-carried chunk should not trigger a second GCS copy');
  } finally {
    if (previous === undefined) delete globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
    else globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ = previous;
  }
});

test('saveJobResult catches carried zero-chunk and blank-abstract unread documents', async () => {
  // Zero-chunk unread document carried from an earlier job.
  const source = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 1 });
  const unreadChecksum = 'a'.repeat(64);
  await store.createDocument(source.id, {
    originalFilename: 'never-read.pdf', mediaType: 'application/pdf', sizeBytes: 10,
    fingerprint: 'never-read.pdf', checksumSha256: unreadChecksum, uploadStatus: 'uploaded',
  });
  await db.query("UPDATE analysis_jobs SET status = 'partial_failed' WHERE id = $1", [source.id]);
  const target = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 1 });
  const good = await addDocuments(target.id, goodDocs(1));
  await store.importContinuationAbstracts(target.id, source.id, { newDocuments: 1 });
  await store.finalizeUploads(target.id);
  await readChunks(target.id, good);

  const saved = await store.saveJobResult(target.id, {
    status: 'complete', finalTitleOpinion: opinionCiting(1), synthesisDriver: 'browser',
  });
  assert.equal(saved.status, 'partial_failed');
  assert.ok(saved.failedDocuments.some(d => d.originalFilename === 'never-read.pdf'));

  // Byte-identical replacement with chunks lets the job complete.
  const replaced = await store.createJob({ subjectTract: 'SE/4 Section 14', contextNotes: '', totalDocuments: 1 });
  const replacedDoc = await store.createDocument(replaced.id, {
    originalFilename: 'never-read.pdf', mediaType: 'application/pdf', sizeBytes: 10,
    fingerprint: 'replacement.pdf', checksumSha256: unreadChecksum, uploadStatus: 'uploaded',
  });
  const replacedChunk = await store.createChunk(replaced.id, replacedDoc.id, {
    chunkOrder: 0, originalFilename: 'never-read.pdf', mediaType: 'application/pdf', sizeBytes: 10,
    fingerprint: 'replacement.pdf:0', checksumSha256: unreadChecksum, uploadStatus: 'uploaded',
  });
  await store.updateChunk(replaced.id, replacedChunk.id, { uploadStatus: 'uploaded', blobKey: replacedChunk.blobKey, blobUrl: `gs://bucket/${replacedChunk.blobKey}` });
  await store.importContinuationAbstracts(replaced.id, source.id, { newDocuments: 1 });
  await store.finalizeUploads(replaced.id);
  await readChunks(replaced.id, [{ chunk: replacedChunk, spec: { text: 'DOC TYPE: Deed\nGRANTOR: A' } }]);
  const okSaved = await store.saveJobResult(replaced.id, {
    status: 'complete', finalTitleOpinion: opinionCiting(1), synthesisDriver: 'browser',
  });
  assert.equal(okSaved.status, 'complete');

  // Whitespace-only abstract is also treated as unread.
  const blank = await seedJob([{ name: 'blank.pdf', chunks: [{ text: '   \n\t  ' }] }]);
  const blankSaved = await store.saveJobResult(blank.id, {
    status: 'complete', finalTitleOpinion: opinionCiting(1), synthesisDriver: 'browser',
  });
  assert.equal(blankSaved.status, 'partial_failed');
  assert.ok(blankSaved.failedDocuments.some(d => d.originalFilename === 'blank.pdf'));
});

test('single-pass Rebuild re-runs the model while multi-segment Rebuild preserves completed segments', async () => {
  const { id } = await seedJob(goodDocs(2));
  let calls = 0;
  await processSynthesisJob(id, {
    store,
    modelClient: async () => { calls += 1; return reply(opinionCiting(1)); },
  });
  assert.equal(calls, 1);
  assert.equal((await store.getJob(id)).status, 'partial_failed');

  await enqueueSynthesisJob(id, { store, rebuild: true });
  await processSynthesisJob(id, {
    store,
    modelClient: async () => { calls += 1; return reply(opinionCiting(1, 2)); },
  });
  assert.equal(calls, 2, 'single-pass rebuild must reset segment 0 and invoke the model again');
  assert.equal((await store.getJob(id)).status, 'complete');

  // Multi-segment rebuild must keep completed segments and only re-run the final merge.
  const multi = await seedJob(goodDocs(4));
  let segmentCalls = 0;
  let mergeCalls = 0;
  const multiOpts = {
    store,
    config: { chunkSize: 2, bulkJobMinAbstracts: 1, largeJobMultiSegment: true },
    modelClient: async request => {
      if (request.system === PARTIAL_SYNTHESIS_PROMPT) { segmentCalls += 1; return reply(SEGMENT); }
      mergeCalls += 1;
      return reply(mergeCalls === 1 ? opinionCiting(1, 2) : opinionCiting(1, 2, 3, 4));
    },
  };
  await processSynthesisJob(multi.id, multiOpts);
  assert.deepEqual([segmentCalls, mergeCalls, (await store.getJob(multi.id)).status], [2, 1, 'partial_failed']);

  await enqueueSynthesisJob(multi.id, { store, rebuild: true, config: multiOpts.config });
  await processSynthesisJob(multi.id, multiOpts);
  assert.deepEqual([segmentCalls, mergeCalls, (await store.getJob(multi.id)).status], [2, 2, 'complete']);
});

test('opinion checks catch plural unknown citations, repeated fractions, estate separation, and swapped surnames', () => {
  const { opinionConflictWarnings } = globalThis.TitleOpinionChecks;
  const check = (abstracts, opinion) => opinionConflictWarnings(abstracts, opinion).join(' ');

  // Unknown citation in a plural list.
  const oneDoc = [{ docNumber: 1, filename: 'a.pdf', abstract: 'DOC TYPE: Deed\nGRANTOR: Alice' }];
  assert.match(check(oneDoc, 'See Docs 1 and 99.'), /Doc 99/);

  // Repeated fractions across split PDFs vs genuinely ambiguous vs non-numeric tail.
  const table = (grantor, interest) => `## CHAIN OF TITLE\n| Grantor | Interest | Recording Ref |\n|---|---|---|\n| ${grantor} | ${interest} | Vol 1, Pg 1 (Doc 1) |\n`;
  const splitSame = [{ docNumber: 1, filename: 'split.pdf', abstract: 'DOC TYPE: Deed\nGRANTOR: Alice\nFRACTION CONVEYED: 1/8; 1/8' }];
  assert.match(check(splitSame, table('Alice', '1/4')), /interest conveyed/);
  assert.equal(check(splitSame, table('Alice', '1/8')), '');
  const splitDiff = [{ docNumber: 1, filename: 'split.pdf', abstract: 'DOC TYPE: Deed\nGRANTOR: Alice\nFRACTION CONVEYED: 1/8; 1/4' }];
  assert.equal(check(splitDiff, table('Alice', '1/2')), '');
  const surfaceNote = [{ docNumber: 1, filename: 'surf.pdf', abstract: 'DOC TYPE: Deed\nGRANTOR: Alice\nFRACTION CONVEYED: 0% mineral interest; surface only' }];
  assert.match(check(surfaceNote, table('Alice', '1/4 mineral')), /interest conveyed/);

  // Surface share vs mineral fraction should not falsely conflict; royalty-to-mineral still warns.
  const mixedEstate = [{ docNumber: 1, filename: 'mixed.pdf', abstract: 'DOC TYPE: Deed\nGRANTOR: Alice\nFRACTION CONVEYED: 1/8 of the minerals' }];
  assert.equal(check(mixedEstate, table('Alice', '100% surface')), '');
  const royaltyDeed = [{ docNumber: 1, filename: 'roy.pdf', abstract: 'DOC TYPE: Royalty Deed\nGRANTOR: Alice\nFRACTION CONVEYED: 1/8' }];
  assert.match(check(royaltyDeed, table('Alice', '1/8 mineral')), /interest conveyed/);

  // Swapped surnames caught while valid forms still pass.
  const coGrantors = [{ docNumber: 1, filename: 'co.pdf', abstract: 'DOC TYPE: Deed\nGRANTOR: John Smith and Mary Jones' }];
  assert.match(check(coGrantors, table('John Jones and Mary Smith', '')), /grantor/);
  assert.equal(check(coGrantors, table('Smith, John and M. Jones', '')), '');
  assert.equal(check(coGrantors, table('John A. Smith and Mary Jones', '')), '');
});

test('runModelAbstraction treats model_context_window_exceeded as output_truncated', async () => {
  await assert.rejects(
    () => runModelAbstraction({
      messages: [{ role: 'user', content: 'hi' }],
      model: 'claude-sonnet-5-6',
      maxTokens: 1000,
      payloadBytes: 10,
      options: {
        escalationEnabled: false,
        modelClient: async () => ({ text: 'partial', model: 'claude-sonnet-5-6', stopReason: 'model_context_window_exceeded', usage: {} }),
      },
    }),
    err => err.code === 'output_truncated' && /model_context_window_exceeded/.test(err.message),
  );
});

test('KPI agreement compares unclamped percentages near 100% without hiding open shares', () => {
  const app = loadIndex({ fetchImpl: offline });
  const kpi = (owners, summary) => {
    app.ctx.OWNERS = owners;
    app.ctx.SUMMARY = [summary];
    return JSON.parse(app.run('JSON.stringify(rdReconciledKpi({ owners: OWNERS, defects: [], sections: [], summary: SUMMARY, stats: rdOpinionStats({ owners: OWNERS, defects: [], sections: [], summary: SUMMARY }) }))'));
  };

  // Exact 99.96% reconciled agrees with 2499/2500 + 1/2500 open.
  const exact = kpi([{ value: 0.9996, name: 'A' }, { value: 0.0004, name: 'B', interest: '1/2500', unreconciled: true }], '99.96% reconciled');
  assert.equal(exact.state, 'stated');
  assert.equal(exact.warn, '');
  assert.equal(exact.center, 99.96);
  assert.ok(exact.sub.join(' ').includes('Less than 0.1% open'));

  // Exact 0.04% unreconciled complements 99.96% without warning.
  const openOnly = kpi([{ value: 0.9996, name: 'A' }, { value: 0.0004, name: 'B', interest: '1/2500', unreconciled: true }], '0.04% unreconciled');
  assert.equal(openOnly.state, 'computed');
  assert.equal(openOnly.warn, '');
  assert.equal(openOnly.value, 99.9);
  assert.equal(openOnly.center, 99.9);
  assert.ok(openOnly.sub.join(' ').includes('Less than 0.1% open'));

  // Claiming 100% reconciled while 0.01% remains open still warns.
  const falseFull = kpi([{ value: 0.9999, name: 'A' }], '100% reconciled');
  assert.equal(falseFull.state, 'mismatch');
  assert.ok(falseFull.warn);

  // Rounded thirds still match 100%.
  const thirds = kpi([{ value: 0.33333333 }, { value: 0.33333333 }, { value: 0.33333333 }], '100% reconciled');
  assert.equal(thirds.state, 'stated');
  assert.equal(thirds.warn, '');
  assert.equal(thirds.center, 100);
});

test('rdCompletenessNotices counts legacy failed chunks without documentId individually', () => {
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.RESULT = {
    failedDocuments: [
      { chunkId: 'chk_1', filename: 'deed.pdf' },
      { chunkId: 'chk_2', filename: 'deed.pdf' },
    ],
    warnings: [],
  };
  const notices = JSON.parse(app.run('JSON.stringify(rdCompletenessNotices({}, RESULT))'));
  assert.ok(notices.some(n => n.kind === 'omitted_documents' && /Excluded 2 failed documents/.test(n.text)), JSON.stringify(notices));

  // Multiple failed chunks sharing one documentId still count once.
  app.ctx.RESULT = {
    failedDocuments: [
      { documentId: 'doc_1', chunkId: 'chk_1', filename: 'long.pdf' },
      { documentId: 'doc_1', chunkId: 'chk_2', filename: 'long.pdf' },
    ],
    warnings: [],
  };
  const grouped = JSON.parse(app.run('JSON.stringify(rdCompletenessNotices({}, RESULT))'));
  assert.ok(grouped.some(n => n.kind === 'omitted_documents' && /Excluded 1 failed document\./.test(n.text)), JSON.stringify(grouped));
});

test('followupLimitations disambiguates same-named deeds with mixed read outcomes on server and browser', () => {
  const result = {
    failedDocuments: [
      { documentId: 'doc_a', filename: 'deed.pdf', partlyRead: true, docNumber: 1 },
      { documentId: 'doc_b', filename: 'deed.pdf' },
      { documentId: 'doc_c', filename: 'unique.pdf' },
    ],
    warnings: [],
  };
  const serverPrompt = buildServerFollowupMessages({
    question: 'What was omitted?',
    finalTitleOpinion: 'Opinion text',
    result,
  }).messages[0].content;
  const app = loadIndex({ fetchImpl: offline });
  app.ctx.RESULT = result;
  const browserPrompt = app.run("buildFollowupMessages('What was omitted?', 'Opinion text', [], RESULT)[0].content");
  for (const prompt of [serverPrompt, browserPrompt]) {
    assert.match(prompt, /Documents not reflected in this opinion: deed\.pdf \(omitted upload doc_b\), unique\.pdf\./);
    assert.match(prompt, /Documents with some pages not read: deed\.pdf \(Doc 1\)\./);
  }
});

test('hasKeyIllegibleMarker stays aligned with TitleOpinionChecks.unreadableFields', () => {
  const { unreadableFields } = globalThis.TitleOpinionChecks;
  const samples = [
    ['uppercase key field', 'DOC TYPE: Deed\nGRANTOR: ILLEGIBLE - VERIFY MANUALLY\nGRANTEE: Mary Jones'],
    ['mixed-case key field', 'DOC TYPE: Deed\nGrantor: ILLEGIBLE - VERIFY MANUALLY\nGrantee: Mary Jones'],
    ['bold bulleted key field', '- **Recording Ref**: ILLEGIBLE - VERIFY MANUALLY'],
    ['continuation under key field', 'LEGAL DESC: SE/4 Section 14\nILLEGIBLE - VERIFY MANUALLY'],
    ['bracketed note under key field', 'GRANTEE: John Smith\n[signature ILLEGIBLE - VERIFY MANUALLY]'],
    ['non-key template field SURFACE', 'DOC TYPE: Deed\nSURFACE: ILLEGIBLE - VERIFY MANUALLY'],
    ['non-key template field TERM', 'DOC TYPE: Lease\nTERM: ILLEGIBLE - VERIFY MANUALLY'],
    ['non-key template field WARRANTY', 'DOC TYPE: Deed\nWARRANTY: ILLEGIBLE - VERIFY MANUALLY'],
    ['non-key template field ACKNOWLEDGMENT', 'DOC TYPE: Deed\nACKNOWLEDGMENT: ILLEGIBLE - VERIFY MANUALLY'],
    ['non-key template field AFTER-ACQUIRED TITLE', 'DOC TYPE: Deed\nAFTER-ACQUIRED TITLE: ILLEGIBLE - VERIFY MANUALLY'],
    ['non-key template field ISSUES', 'DOC TYPE: Deed\nISSUES: ILLEGIBLE - VERIFY MANUALLY'],
    ['non-key template field CONFIDENCE', 'DOC TYPE: Deed\nCONFIDENCE: ILLEGIBLE - VERIFY MANUALLY'],
    ['reset by DOCUMENT header', 'GRANTOR: John Smith\nDOCUMENT #2 (extra):\nILLEGIBLE - VERIFY MANUALLY'],
    ['reset by bracketed header', 'GRANTOR: John Smith\n[NOTES]\nILLEGIBLE - VERIFY MANUALLY'],
    ['free-form non-template text', 'This deed has text that is ILLEGIBLE - VERIFY MANUALLY near the seal.'],
    ['clean abstract', 'DOC TYPE: Deed\nGRANTOR: John Smith\nGRANTEE: Mary Jones\nCONFIDENCE: high'],
  ];
  for (const [label, text] of samples) {
    assert.equal(
      hasKeyIllegibleMarker(text),
      unreadableFields(text).length > 0,
      `parity mismatch for ${label}`,
    );
  }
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
