// Regression tests for the review findings on PR #171.
import assert from 'node:assert/strict';
import * as pdfLib from 'pdf-lib';
import { retryChunkAbstraction } from '../api/_lib/abstraction.js';
import { processMultiChunkAbstraction } from '../api/_lib/abstraction-batch.js';
import { createPostgresJobStore } from '../api/_lib/jobs.js';
import { enqueueSynthesisJob, processAbstractionBatch, retryFailedAbstractionChunks } from '../api/_lib/queue.js';
import { PARTIAL_SYNTHESIS_PROMPT, processSynthesisJob } from '../api/_lib/synthesis.js';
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

async function jobWithChunks(statuses, jobStatus, { sizeBytes = 10 } = {}) {
  const job = await store.createJob({ subjectTract: 'Section 12, Block C-8', contextNotes: '', totalDocuments: statuses.length });
  const created = [];
  for (const i of statuses.keys()) {
    const fingerprint = `fp_${job.id}_${i}`;
    const doc = await store.createDocument(job.id, { originalFilename: `deed${i}.pdf`, mediaType: 'application/pdf', sizeBytes, uploadStatus: 'uploaded', fingerprint });
    const chunk = await store.createChunk(job.id, doc.id, { chunkOrder: i, originalFilename: `deed${i}.pdf`, mediaType: 'application/pdf', sizeBytes, uploadStatus: 'uploaded', fingerprint });
    await pg.db.query('UPDATE document_chunks SET blob_url = $2 WHERE id = $1', [chunk.id, `https://storage.googleapis.com/b/jobs/${job.id}/chunks/${chunk.id}/deed${i}.pdf`]);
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
  if (request.system === PARTIAL_SYNTHESIS_PROMPT) return 'partial';
  if (/Previous response was incomplete/.test(text)) return 'repair';
  return 'original';
}

async function quietly(fn) {
  const previousWarn = console.warn;
  const previousLog = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.warn = previousWarn;
    console.log = previousLog;
  }
}

const timeout = () => Object.assign(new Error('upstream timeout'), { status: 504 });

// ---- Finding 1 ----------------------------------------------------------------------------------

test('finding 1: a one-document single-pass opinion that times out fails closed instead of retrying', async () => {
  const { jobId } = await jobWithChunks(['completed'], 'synthesizing');
  const kinds = [];
  const modelClient = async request => {
    kinds.push(synthesisCallKind(request));
    throw timeout();
  };
  await quietly(() => processSynthesisJob(jobId, { store, modelClient, config: { maxAttempts: 3 }, budgetMs: 1_000 }));
  const { rows } = await pg.db.query('SELECT status, error_type FROM synthesis_segments WHERE job_id = $1', [jobId]);
  assert.deepEqual(kinds, ['original']);
  assert.deepEqual(rows.map(row => row.status), ['failed']);
  assert.equal(rows[0].error_type, 'upstream_timeout');
});

test('finding 1 control: a one-document single-pass opinion that is rate limited still waits to retry', async () => {
  const { jobId } = await jobWithChunks(['completed'], 'synthesizing');
  const modelClient = async () => { throw Object.assign(new Error('rate limit'), { status: 429 }); };
  await quietly(() => processSynthesisJob(jobId, { store, modelClient, config: { maxAttempts: 3 }, budgetMs: 1_000 }));
  const { rows } = await pg.db.query('SELECT status FROM synthesis_segments WHERE job_id = $1', [jobId]);
  assert.deepEqual(rows.map(row => row.status), ['retry_wait']);
});

test('finding 1 control: a one-document partial segment that times out still waits to retry', async () => {
  const { jobId } = await jobWithChunks(['completed', 'completed'], 'synthesizing');
  const modelClient = async request => {
    if (synthesisCallKind(request) === 'partial' && JSON.stringify(request.messages).includes('deed1.pdf')) throw timeout();
    return { text: SEGMENT, stopReason: 'end_turn', model: request.model, usage: {} };
  };
  await quietly(() => processSynthesisJob(jobId, { store, modelClient, config: { maxAttempts: 3, chunkSize: 1 }, budgetMs: 1_000 }));
  const { rows } = await pg.db.query('SELECT status FROM synthesis_segments WHERE job_id = $1 ORDER BY start_sequence_index', [jobId]);
  assert.deepEqual(rows.map(row => row.status), ['complete', 'retry_wait']);
});

// ---- Finding 2 ----------------------------------------------------------------------------------

function batchAbstract(grantor, recordingRef = 'Vol 1, Page 2') {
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

const FLAGGED = batchAbstract('Bob Two', 'ILLEGIBLE - VERIFY MANUALLY');

async function escalationFixture() {
  const pdfs = [
    await textPdf('WARRANTY DEED: Grantor Alice One conveys to Grantee Mary Jones.'),
    await textPdf('WARRANTY DEED: Grantor Bob Two conveys to Grantee Mary Jones.'),
  ];
  const { jobId, chunkIds } = await jobWithChunks(['pending', 'pending'], 'abstracting', { sizeBytes: pdfs[0].byteLength });
  for (const [i, id] of chunkIds.entries()) {
    await pg.db.query('UPDATE document_chunks SET size_bytes = $2 WHERE id = $1', [id, pdfs[i].byteLength]);
  }
  const bytesById = new Map(chunkIds.map((id, i) => [id, pdfs[i]]));
  const counts = { escalations: 0 };
  const modelClient = async request => {
    if (request.escalation) {
      counts.escalations += 1;
      return { text: batchAbstract('Bob Two'), model: 'claude-sonnet-5-5', usage: {} };
    }
    if (request.responseSchema?.type === 'array') {
      return {
        text: JSON.stringify([{ docIndex: 1, abstract: batchAbstract('Alice One') }, { docIndex: 2, abstract: FLAGGED }]),
        model: 'gemini-3.1-flash-lite', usage: {},
      };
    }
    return { text: FLAGGED, model: 'gemini-3.1-flash-lite', usage: {} };
  };
  const blobLoader = async chunk => ({ bytes: bytesById.get(chunk.id), mediaType: 'application/pdf' });
  return { jobId, chunkIds, counts, modelClient, blobLoader };
}

async function chunkRow(chunkId) {
  const { rows } = await pg.db.query(
    'SELECT abstraction_status, abstraction_escalation_started FROM document_chunks WHERE id = $1',
    [chunkId],
  );
  return rows[0];
}

test('finding 2: a billed batch escalation is not issued again after the chunk is reclaimed', async () => {
  const { jobId, chunkIds, counts, modelClient, blobLoader } = await escalationFixture();
  const [, flaggedId] = chunkIds;
  // The flagged chunk's save fails, then the fallback claim fails, leaving it processing under worker A.
  let failSave = true;
  let failClaim = false;
  const flakyStore = {
    ...store,
    async saveDocumentAbstract(record, options) {
      if (record.chunkId === flaggedId && failSave) {
        failSave = false;
        failClaim = true;
        throw new Error('Neon: write failed');
      }
      return store.saveDocumentAbstract(record, options);
    },
    async claimChunkForAbstraction(...args) {
      if (failClaim) {
        failClaim = false;
        throw new Error('Neon: connection terminated unexpectedly');
      }
      return store.claimChunkForAbstraction(...args);
    },
  };
  const chunks = await store.listChunks(jobId);
  await quietly(() => processMultiChunkAbstraction(chunks, {
    store: flakyStore, workerId: 'wkr_A', leaseMs: 60_000, maxAttempts: 3, blobLoader, modelClient,
  }).catch(() => null));
  assert.equal(counts.escalations, 1);
  assert.deepEqual(await chunkRow(flaggedId), { abstraction_status: 'processing', abstraction_escalation_started: true });

  // Worker A's lease runs out; worker B picks the chunk up through the normal queue.
  await pg.db.query("UPDATE document_chunks SET abstraction_lease_expires_at = now() - interval '1 minute' WHERE id = $1", [flaggedId]);
  await quietly(() => processAbstractionBatch(jobId, { store, workerId: 'wkr_B', modelClient, blobLoader, budgetMs: 5_000 }));
  assert.equal(counts.escalations, 1, 'the reclaimed chunk keeps its Tier 1 abstract instead of paying again');
  assert.equal((await chunkRow(flaggedId)).abstraction_status, 'completed');
  const savedAbstract = await store.getDocumentAbstractByChunkId(jobId, flaggedId);
  assert.ok(savedAbstract?.abstractText?.includes('Bob Two'), 'expected saved Tier 1 abstract text');
  assert.ok(!savedAbstract.abstractText.trimStart().startsWith('['), 'solo reclaim must not save a batch JSON array');
});

test('finding 2: a reclaimed batch whose escalations were already billed issues none again', async () => {
  const { jobId, chunkIds, counts, modelClient, blobLoader } = await escalationFixture();
  // Worker A marked (and paid for) both escalations, then its leases expired.
  await pg.db.query(`UPDATE document_chunks SET abstraction_status = 'processing', abstraction_worker_id = 'wkr_A',
    abstraction_escalation_started = true, abstraction_lease_expires_at = now() - interval '1 minute' WHERE job_id = $1`, [jobId]);
  const both = async request => {
    if (request.responseSchema?.type === 'array') {
      return { text: JSON.stringify([{ docIndex: 1, abstract: FLAGGED }, { docIndex: 2, abstract: FLAGGED }]), model: 'gemini-3.1-flash-lite', usage: {} };
    }
    return modelClient(request);
  };
  const chunks = await store.listChunks(jobId);
  await quietly(() => processMultiChunkAbstraction(chunks, { store, workerId: 'wkr_B', leaseMs: 60_000, maxAttempts: 3, blobLoader, modelClient: both }));
  assert.equal(counts.escalations, 0);
  for (const id of chunkIds) assert.equal((await chunkRow(id)).abstraction_status, 'completed');
});

test('finding 2 control: a first escalation is marked under the lease and a manual retry clears the mark', async () => {
  const { jobId, chunkIds, counts, modelClient, blobLoader } = await escalationFixture();
  const chunks = await store.listChunks(jobId);
  await quietly(() => processMultiChunkAbstraction(chunks, { store, workerId: 'wkr_A', leaseMs: 60_000, maxAttempts: 3, blobLoader, modelClient }));
  assert.equal(counts.escalations, 1);
  assert.equal((await chunkRow(chunkIds[1])).abstraction_escalation_started, true);
  // Another worker's lease, or an expired one, cannot take the mark.
  await pg.db.query(`UPDATE document_chunks SET abstraction_status = 'processing', abstraction_worker_id = 'wkr_A',
    abstraction_escalation_started = false, abstraction_lease_expires_at = now() + interval '1 minute' WHERE id = $1`, [chunkIds[0]]);
  assert.equal(await store.markChunkEscalationStarted(jobId, chunkIds[0], { workerId: 'wkr_B' }), 'lost');
  await pg.db.query("UPDATE document_chunks SET abstraction_lease_expires_at = now() - interval '1 second' WHERE id = $1", [chunkIds[0]]);
  assert.equal(await store.markChunkEscalationStarted(jobId, chunkIds[0], { workerId: 'wkr_A' }), 'lost');
  await pg.db.query('UPDATE document_chunks SET abstraction_lease_expires_at = NULL WHERE id = $1', [chunkIds[0]]);
  assert.equal(await store.markChunkEscalationStarted(jobId, chunkIds[0], { workerId: 'wkr_A' }), 'lost');
  assert.equal((await chunkRow(chunkIds[0])).abstraction_escalation_started, false);

  await pg.db.query("UPDATE document_chunks SET abstraction_status = 'failed' WHERE id = $1", [chunkIds[1]]);
  await pg.db.query("UPDATE analysis_jobs SET status = 'partial_failed' WHERE id = $1", [jobId]);
  assert.ok(await store.resetChunkAbstraction(jobId, chunkIds[1]));
  assert.equal((await chunkRow(chunkIds[1])).abstraction_escalation_started, false);
});

// ---- Finding 3 ----------------------------------------------------------------------------------

test('finding 3: an inline "Document #2" reference does not start the next section', () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(404, {}) });
  try {
    const files = [{ name: 'deed1.pdf' }, { name: 'deed2.pdf' }];
    const parse = result => {
      app.ctx.__args = { result, files };
      return app.run('parseBatchResult(__args.result, __args.files, 0)').map(p => p.abstract);
    };
    assert.deepEqual(
      parse('DOCUMENT #1:\nGRANTOR: Alice. See Document #2 for the prior deed. A reserves 1/2 minerals.\n\nDOCUMENT #2:\nGRANTOR: Bob'),
      ['GRANTOR: Alice. See Document #2 for the prior deed. A reserves 1/2 minerals.', 'GRANTOR: Bob'],
    );
    // A body line that only starts with the phrase is still text, and the inline mention never opens deed 2.
    assert.throws(() => parse('DOCUMENT #1:\nGRANTOR: Alice\nDocument #2 for the prior deed. A reserves 1/2.'), /deed2\.pdf/);
    // Legitimate header forms keep working: filename, Markdown heading, bold, no colon.
    assert.deepEqual(
      parse('DOCUMENT #1 (deed1.pdf):\nGRANTOR: Alice\n\nDOCUMENT #2 (deed2.pdf):\nGRANTOR: Bob'),
      ['(deed1.pdf):\nGRANTOR: Alice', '(deed2.pdf):\nGRANTOR: Bob'],
    );
    assert.deepEqual(parse('## DOCUMENT #1\nGRANTOR: Alice\n\n## DOCUMENT #2\nGRANTOR: Bob'), ['GRANTOR: Alice', 'GRANTOR: Bob']);
    // A wrapped prose line that starts with the phrase stays in the body; a header with a same-line body still opens.
    assert.deepEqual(
      parse('DOCUMENT #1: GRANTOR: Alice, who took from the grantee of the deed that\nDocument #2 conveys to Bob.\nDOCUMENT #2: GRANTOR: Bob'),
      ['GRANTOR: Alice, who took from the grantee of the deed that\nDocument #2 conveys to Bob.', 'GRANTOR: Bob'],
    );
    assert.deepEqual(parse('**DOCUMENT #1:**\nGRANTOR: Alice\n**DOCUMENT #2:**\nGRANTOR: Bob'), ['**\nGRANTOR: Alice', '**\nGRANTOR: Bob']);
    // A one-file batch keeps its unlabeled answer.
    app.ctx.__args = { result: 'GRANTOR: Alice', files: [{ name: 'deed1.pdf' }] };
    assert.deepEqual(app.run('parseBatchResult(__args.result, __args.files, 0)').map(p => p.abstract), ['GRANTOR: Alice']);
  } finally {
    disposeAll();
  }
});

// ---- Finding 4 ----------------------------------------------------------------------------------

function trackStatusPatches() {
  const patches = [];
  const hooks = {
    'PATCH /api/jobs/job_1': async (srv, options) => {
      const { status } = JSON.parse(options.body);
      if (status) patches.push({ status, afterStart: srv.calls.includes('POST /api/jobs/job_1/synthesis/start') });
    },
  };
  return { patches, hooks };
}

const synthesizingPatches = patches => patches.filter(p => p.status === 'synthesizing');

test('finding 4: Build sends no synthesizing PATCH around server synthesis', async () => {
  const { patches, hooks } = trackStatusPatches();
  const server = makeJobServer({ abstractionReadyAfter: 1, synthesisReadyAfter: 1, hooks });
  const app = loadIndex({ fetchImpl: server.fetch });
  try {
    await app.ctx.handleFiles([pngFile('deed.png', 'x'.repeat(50))]);
    await app.run('analyze()');
    await tick(30);
    assert.ok(server.calls.includes('POST /api/jobs/job_1/synthesis/start'));
    assert.deepEqual(synthesizingPatches(patches), []);
  } finally {
    disposeAll();
  }
});

test('finding 4: Add Documents sends no synthesizing PATCH around server synthesis', async () => {
  const { patches, hooks } = trackStatusPatches();
  const server = makeJobServer({ abstractionReadyAfter: 1, synthesisReadyAfter: 1, hooks });
  const app = loadIndex({ fetchImpl: server.fetch });
  try {
    app.run("activeJobId = 'job_0'; documentAbstracts = [{ filename: 'old.png', sourceFilename: 'old.png', abstract: 'OLD FACTS' }]");
    await app.ctx.handleAdditionalFiles([pngFile('new.png', 'y'.repeat(50))]);
    await app.run('analyzeAdditional()');
    await tick(30);
    assert.ok(server.calls.includes('POST /api/jobs/job_1/synthesis/start'));
    assert.deepEqual(synthesizingPatches(patches), []);
  } finally {
    disposeAll();
  }
});

test('finding 4 control: a browser synthesis fallback still marks the job synthesizing', async () => {
  const fallback = { 'POST /api/jobs/job_1/synthesis/start': async () => jsonResponse(503, { error: 'Synthesis not configured', fallback: 'browser_synthesis' }) };
  const analyzeReply = body => (body.model.startsWith('gemini') ? 'DOCUMENT #1:\nGRANTOR: Alice\n' : '## FINAL OWNERSHIP DETERMINATION\nBob.');
  for (const entry of ['build', 'add']) {
    const { patches, hooks } = trackStatusPatches();
    const server = makeJobServer({ abstractionReadyAfter: 1, analyzeReply, hooks: { ...hooks, ...fallback } });
    const app = loadIndex({ fetchImpl: server.fetch });
    try {
      if (entry === 'build') {
        await app.ctx.handleFiles([pngFile('deed.png', 'x'.repeat(50))]);
        await app.run('analyze()');
      } else {
        app.run("activeJobId = 'job_0'; documentAbstracts = [{ filename: 'old.png', sourceFilename: 'old.png', abstract: 'OLD FACTS' }]");
        await app.ctx.handleAdditionalFiles([pngFile('new.png', 'y'.repeat(50))]);
        await app.run('analyzeAdditional()');
      }
      await tick(30);
      assert.equal(server.state.resultSaves[0]?.synthesisDriver, 'browser', entry);
      assert.ok(synthesizingPatches(patches).some(p => p.afterStart), `${entry}: browser synthesis sets the status`);
    } finally {
      disposeAll();
    }
  }
});

// ---- Finding 5 ----------------------------------------------------------------------------------

// A sql client that runs `before` once, right before the first transaction that resets failed chunks.
function sqlRunningBefore(before) {
  let fired = false;
  const probe = strings => ({ text: strings.join('?') });
  const sql = (strings, ...values) => pg.sql(strings, ...values);
  sql.transaction = async build => {
    if (!fired && build(probe).some(query => /WITH reset AS/.test(query.text))) {
      fired = true;
      await before();
    }
    return pg.sql.transaction(build);
  };
  return sql;
}

// A partial_failed job with a synthesis plan, one completed chunk and one failed chunk. With an opinion, a rebuild
// restarts it; without one, an ordinary start resumes it.
async function partialFailedJob({ opinion = true } = {}) {
  const { jobId, chunkIds } = await jobWithChunks(['completed', 'failed'], 'partial_failed');
  await enqueueSynthesisJob(jobId, { store }); // plans synthesis
  await pg.db.query("UPDATE analysis_jobs SET synthesis_merge_started = $2 WHERE id = $1", [jobId, opinion]);
  if (opinion) await store.saveJobResult(jobId, { status: 'partial_failed', finalTitleOpinion: 'Opinion with warnings' });
  await pg.db.query("UPDATE analysis_jobs SET status = 'partial_failed' WHERE id = $1", [jobId]);
  return { jobId, failedChunkId: chunkIds[1] };
}

async function jobState(jobId, chunkId) {
  const job = await store.getJob(jobId);
  return {
    status: job.status,
    chunk: (await store.getChunk(jobId, chunkId)).abstractionStatus,
    result: Boolean(await store.getJobResult(jobId)),
  };
}

// The API entry points: the bulk retry route and the single-chunk retry route (409 before any model call when it loses).
const retries = {
  bulk: (jobId, _chunkId, retryStore) => retryFailedAbstractionChunks(jobId, { store: retryStore }),
  single: (jobId, chunkId, retryStore) => retryChunkAbstraction(jobId, chunkId, { store: retryStore, modelClient: async () => assert.fail('no model call') }),
};

for (const [kind, retry] of Object.entries(retries)) {
  test(`finding 5 (${kind}): a rebuild that restarts while the retry is mid-flight wins alone`, async () => {
    const { jobId, failedChunkId } = await partialFailedJob();
    let rebuilt = null;
    const retryStore = createPostgresJobStore({
      sql: sqlRunningBefore(async () => { rebuilt = await enqueueSynthesisJob(jobId, { store, rebuild: true }); }),
    });
    await assert.rejects(retry(jobId, failedChunkId, retryStore), { statusCode: 409 });
    assert.equal(rebuilt.job.status, 'synthesizing');
    assert.deepEqual(await jobState(jobId, failedChunkId), { status: 'synthesizing', chunk: 'failed', result: false });
  });

  test(`finding 5 (${kind}): a retry that lands before restartSynthesis wins alone`, async () => {
    const { jobId, failedChunkId } = await partialFailedJob();
    const rebuildStore = {
      ...store,
      async restartSynthesis(...args) {
        // The single route's reset is what the race is about; its abstraction afterwards is not.
        if (kind === 'single') await store.resetChunkAbstraction(jobId, failedChunkId);
        else await retry(jobId, failedChunkId, store);
        return store.restartSynthesis(...args);
      },
    };
    await assert.rejects(enqueueSynthesisJob(jobId, { store: rebuildStore, rebuild: true }), { statusCode: 409 });
    assert.deepEqual(await jobState(jobId, failedChunkId), { status: 'abstracting', chunk: 'pending', result: false });
    const { rows } = await pg.db.query('SELECT synthesis_merge_started FROM analysis_jobs WHERE id = $1', [jobId]);
    assert.equal(rows[0].synthesis_merge_started, false, 'the retry clears the finished merge so the next one can start');
  });
}

test('finding 5: an ordinary partial_failed resume and a retry also leave one winner in either order', async () => {
  {
    const { jobId, failedChunkId } = await partialFailedJob({ opinion: false });
    const resumeStore = {
      ...store,
      async updateJob(...args) {
        await retryFailedAbstractionChunks(jobId, { store });
        return store.updateJob(...args);
      },
    };
    await assert.rejects(enqueueSynthesisJob(jobId, { store: resumeStore }), { statusCode: 409 });
    assert.deepEqual(await jobState(jobId, failedChunkId), { status: 'abstracting', chunk: 'pending', result: false });
  }
  {
    const { jobId, failedChunkId } = await partialFailedJob({ opinion: false });
    const retryStore = createPostgresJobStore({
      sql: sqlRunningBefore(() => enqueueSynthesisJob(jobId, { store })),
    });
    await assert.rejects(retryFailedAbstractionChunks(jobId, { store: retryStore }), { statusCode: 409 });
    assert.deepEqual(await jobState(jobId, failedChunkId), { status: 'synthesizing', chunk: 'failed', result: false });
  }
});

test('finding 5: retry with no eligible chunks leaves an open upload alone', async () => {
  const { jobId } = await jobWithChunks(['pending'], 'uploading');
  const before = await store.getJob(jobId);
  const result = await retryFailedAbstractionChunks(jobId, { store });
  assert.equal(result.reset, 0);
  assert.deepEqual(await store.getJob(jobId), before);
});

test('finding 5: a result saved after the retry transaction survives the retry response', async () => {
  const { jobId, failedChunkId } = await partialFailedJob();
  const retryStore = {
    ...store,
    async retryFailedChunks(...args) {
      const reset = await store.retryFailedChunks(...args);
      await pg.db.query("UPDATE document_chunks SET abstraction_status = 'completed' WHERE id = $1", [failedChunkId]);
      await store.refreshAbstractionRollup(jobId);
      await store.saveJobResult(jobId, { status: 'complete', finalTitleOpinion: 'Revised opinion' });
      return reset;
    },
  };
  assert.equal((await retryFailedAbstractionChunks(jobId, { store: retryStore })).reset, 1);
  assert.equal((await store.getJobResult(jobId))?.finalTitleOpinion, 'Revised opinion');
});

// ---- Finding 6 ----------------------------------------------------------------------------------

test('finding 6: a chunk write that passed the route check cannot land on a finalized job', async () => {
  for (const status of ['ready', 'abstracting', 'synthesizing']) {
    const { jobId, chunkIds } = await jobWithChunks(['pending'], status);
    const before = await store.getChunk(jobId, chunkIds[0]);
    await assert.rejects(
      store.updateChunk(jobId, chunkIds[0], { uploadStatus: 'uploaded', blobUrl: 'https://storage.googleapis.com/b/jobs/late/chunks/late/late.pdf', checksumSha256: 'a'.repeat(64) }),
      { statusCode: 409 },
      status,
    );
    const after = await store.getChunk(jobId, chunkIds[0]);
    assert.equal(after.blobUrl, before.blobUrl, status);
    assert.equal(after.checksumSha256, before.checksumSha256, status);
  }
});

test('finding 6 control: chunk writes still land while uploads are open', async () => {
  for (const status of ['created', 'uploading']) {
    const { jobId, chunkIds } = await jobWithChunks(['pending'], status);
    const updated = await store.updateChunk(jobId, chunkIds[0], { uploadStatus: 'uploaded', checksumSha256: 'b'.repeat(64) });
    assert.equal(updated.checksumSha256, 'b'.repeat(64), status);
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
