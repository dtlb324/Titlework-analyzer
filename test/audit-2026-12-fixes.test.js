import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { processChunkAbstraction } from '../api/_lib/abstraction.js';
import { processMultiChunkAbstraction } from '../api/_lib/abstraction-batch.js';
import { createPostgresJobStore } from '../api/_lib/jobs.js';
import { resolvePdfTextDelivery } from '../api/_lib/pdf-text.js';
import { enqueueSynthesisJob, retryFailedAbstractionChunks } from '../api/_lib/queue.js';
import { validatePatchJobInput } from '../api/_lib/validators.js';
import { processSynthesisJob } from '../api/_lib/synthesis.js';
import { reviewAbstractReread } from '../public/ocr-accuracy.js';
import { disposeAll, jsonResponse, loadIndex, makeJobServer, pngFile, tick } from './helpers/browser-index-harness.js';
import { createPgliteSql } from './helpers/pglite-sql.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const pg = createPgliteSql();
const store = createPostgresJobStore({ sql: pg.sql });

// ---------- H1: the second read is checked before it replaces the first ----------
const DEED = `MINERAL DEED
THE STATE OF TEXAS, COUNTY OF REEVES. KNOW ALL MEN BY THESE PRESENTS:
That John A. Smith, a single man, hereinafter called Grantor, for and in consideration of the sum of
Ten Dollars cash in hand paid, the receipt of which is hereby acknowledged, does hereby grant, bargain,
sell, convey and deliver unto Mary B. Jones, hereinafter called Grantee, an undivided one-half (1/2)
interest in and to all of the oil, gas and other minerals in and under and that may be produced from
Section 14, Block 7, H&GN Ry. Co. Survey, Reeves County, Texas, together with the right of ingress.
TO HAVE AND TO HOLD the above described property unto the said Grantee, her heirs and assigns forever.
WITNESS my hand this 5th day of March, A.D. 1952.
Filed for record March 9, 1952, recorded in Volume 44, Page 310, Deed Records.`;
const FIELDS = {
  'DOC TYPE': 'Mineral Deed', 'DATE EXECUTED': 'March 5, 1952', 'DATE RECORDED': 'March 9, 1952',
  'RECORDING REF': 'Volume 44, Page 310', GRANTOR: 'John A. Smith', GRANTEE: 'Mary B. Jones',
  'LEGAL DESC': 'Section 14, Block 7, H&GN Ry. Co. Survey, Reeves County, Texas', MINERALS: 'yes',
  'FRACTION CONVEYED': 'an undivided one-half (1/2)', RESERVATIONS: 'none stated', CONFIDENCE: 'High confidence.',
};
const abstractOf = over => Object.entries({ ...FIELDS, ...over }).map(([k, v]) => `${k}: ${v}`).join('\n');

async function textPdf(text, build) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  text.split('\n').forEach((line, i) => page.drawText(line, { x: 40, y: 750 - i * 16, size: 9, font }));
  if (build) await build(doc, page);
  return Buffer.from(await doc.save());
}

function chunkStore(ids) {
  const chunks = new Map(ids.map((id, i) => [id, {
    id, jobId: 'job_1', documentId: `doc_${i}`, chunkOrder: i, originalFilename: `${id}.pdf`, mediaType: 'application/pdf',
    sizeBytes: 5000, pageStart: 1, pageEnd: 1, uploadStatus: 'uploaded', abstractionStatus: 'pending', abstractionAttempts: 0,
    blobKey: 'k', blobUrl: 'https://storage.googleapis.com/b/k',
  }]));
  const saved = new Map();
  return {
    chunks,
    saved,
    async claimChunkForAbstraction(_job, id, o) {
      Object.assign(chunks.get(id), { abstractionStatus: 'processing', abstractionWorkerId: o?.workerId, abstractionAttempts: 1 });
      return { ...chunks.get(id) };
    },
    async getChunk(_job, id) { return { ...chunks.get(id) }; },
    async renewChunkAbstractionLease(_job, id) { return { ...chunks.get(id) }; },
    async markChunkEscalationStarted() { return 'started'; },
    async saveDocumentAbstract(record) { saved.set(record.chunkId, record); return record; },
    async markChunkAbstractionFailed(_job, id, failure) { return { ...chunks.get(id), failure }; },
  };
}

async function readDeed(first, reread, bytes = null) {
  const s = chunkStore(['chk_1']);
  const pdf = bytes || await textPdf(DEED);
  const requests = [];
  await processChunkAbstraction(s.chunks.get('chk_1'), {
    store: s, workerId: 'w', model: 'gemini-helium', escalationModel: 'claude-sonnet-5-5',
    blobLoader: async () => ({ bytes: pdf, mediaType: 'application/pdf' }),
    modelClient: async request => {
      requests.push(request);
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (request.escalation) return { model: 'claude-sonnet-5-5', stopReason: 'end_turn', usage, ...await reread() };
      return { model: 'gemini-helium', stopReason: 'end_turn', usage, text: first };
    },
  });
  return { saved: s.saved.get('chk_1'), requests };
}

test('H1: a refusal, a partial reply or an apology never replaces a complete first abstract', async () => {
  const first = abstractOf({ GRANTOR: 'Harold Q. Whitfield' });
  for (const reply of [
    { text: 'I am unable to read this instrument.' },
    { text: 'DOC TYPE: Mineral Deed\nGRANTOR: John A. Smith\nGRANTEE: Robert' },
    { text: abstractOf(), stopReason: 'refusal' },
  ]) {
    const { saved } = await readDeed(first, async () => reply);
    assert.equal(saved.modelUsed, 'gemini-helium', reply.text.slice(0, 40));
    assert.match(saved.abstractText, /GRANTEE: Mary B\. Jones/);
    assert.match(saved.abstractText, /^AUTOMATIC CHECK: Unconfirmed: GRANTOR \(not found in the document text\)/m);
  }
});

test('H1: a failed second read leaves a visible note; a clean one replaces the abstract without a note', async () => {
  const first = abstractOf({ GRANTOR: 'Harold Q. Whitfield' });
  const down = await readDeed(first, async () => { throw Object.assign(new Error('Overloaded'), { status: 529 }); });
  assert.match(down.saved.abstractText, /AUTOMATIC CHECK: .*GRANTOR.*second read was not available/);
  const good = await readDeed(first, async () => ({ text: abstractOf() }));
  assert.equal(good.saved.modelUsed, 'claude-sonnet-5-5');
  assert.match(good.saved.abstractText, /GRANTOR: John A\. Smith/);
  assert.doesNotMatch(good.saved.abstractText, /AUTOMATIC CHECK/);
});

test('H1: a value both reads give is confirmed; a value they disagree on is noted', () => {
  const review = (a, b) => reviewAbstractReread({
    initialText: abstractOf({ GRANTOR: a }), initialReasons: ['identity_field_mismatch:GRANTOR'], rereadText: abstractOf({ GRANTOR: b }), documentText: DEED,
  });
  assert.equal(review('Jon Smyth', 'Jon Smyth').note, null);
  assert.match(review('Jon Smyth', 'Joan Smits').note, /GRANTOR/);
  const visible = reviewAbstractReread({ initialText: abstractOf({ GRANTOR: 'ILLEGIBLE - VERIFY MANUALLY' }), initialReasons: ['illegible_marker', 'abstained_required_field:GRANTOR'] });
  assert.equal(visible.note, null, 'ILLEGIBLE is already visible in the abstract');
});

test('H1: the batch path applies the same check', async () => {
  const s = chunkStore(['chk_a', 'chk_b']);
  const pdf = await textPdf(DEED);
  await processMultiChunkAbstraction([...s.chunks.values()], {
    store: s, workerId: 'w', model: 'gemini-helium', escalationModel: 'claude-sonnet-5-5',
    blobLoader: async () => ({ bytes: pdf, mediaType: 'application/pdf' }),
    modelClient: async request => {
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (request.escalation) return { text: 'I am unable to read this instrument.', model: 'claude-sonnet-5-5', stopReason: 'end_turn', usage };
      const text = JSON.stringify([1, 2].map(docIndex => ({ docIndex, abstract: abstractOf(docIndex === 2 ? { GRANTOR: 'Harold Q. Whitfield' } : {}) })));
      return { text, model: 'gemini-helium', stopReason: 'end_turn', usage };
    },
  });
  assert.doesNotMatch(s.saved.get('chk_a').abstractText, /AUTOMATIC CHECK/);
  assert.equal(s.saved.get('chk_b').modelUsed, 'gemini-helium');
  assert.match(s.saved.get('chk_b').abstractText, /GRANTEE: Mary B\. Jones[\s\S]*AUTOMATIC CHECK: .*GRANTOR/);
});

test('H1: the browser path keeps the first abstract when the second read drops the key fields', async () => {
  for (const [reread, expected] of [['I am unable to read this instrument.', /Mary B\. Jones/], [abstractOf({ GRANTEE: 'Second Read' }), /Second Read/]]) {
    const app = loadIndex({ fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const text = /sonnet/.test(body.model) ? reread : abstractOf({ CONFIDENCE: 'low' });
      return jsonResponse(200, { content: [{ type: 'text', text }] });
    } });
    assert.match(await app.run("callAbstractionWithEscalation([{ role: 'user', content: 'x' }], {})"), expected);
    disposeAll();
  }
});

// ---------- H5: form fields ----------
async function filledForm(doc, page) {
  const form = doc.getForm();
  page.drawText('Reservations:', { x: 40, y: 500, size: 9 });
  const field = form.createTextField('Text7');
  field.addToPage(page, { x: 120, y: 495, width: 400, height: 16 });
  field.setText('Grantor reserves all oil and gas below 8000 feet.');
  const box = form.createCheckBox('surf');
  box.addToPage(page, { x: 40, y: 470, width: 10, height: 10 });
  box.check();
  page.drawText('Surface waiver', { x: 56, y: 472, size: 9 });
  form.createTextField('blank').addToPage(page, { x: 120, y: 440, width: 100, height: 16 });
}

test('H5: typed form values reach the model with their printed label, in text mode', async () => {
  const delivery = await resolvePdfTextDelivery(await textPdf(DEED, filledForm));
  assert.equal(delivery.mode, 'text');
  assert.match(delivery.extractedText, /"Reservations:" \[Text7\]: Grantor reserves all oil and gas below 8000 feet\./);
  assert.match(delivery.extractedText, /"Surface waiver" \[surf\]: CHECKED/);
  assert.doesNotMatch(delivery.extractedText, /\[blank\]/);
  const plain = await resolvePdfTextDelivery(await textPdf(DEED));
  assert.doesNotMatch(plain.extractedText, /FORM FIELDS/);
});

test('H5: typed form values also reach hybrid and visual reads, and the second read', async () => {
  const hybrid = await resolvePdfTextDelivery(await textPdf(DEED, async (doc, page) => { await filledForm(doc, page); doc.addPage([612, 792]); }));
  assert.equal(hybrid.mode, 'hybrid');
  assert.match(hybrid.extractedText, /below 8000 feet/);
  const visual = await resolvePdfTextDelivery(await textPdf('Short', filledForm));
  assert.equal(visual.mode, 'visual');
  assert.match(visual.formText, /below 8000 feet/);
  const { requests } = await readDeed(abstractOf({ CONFIDENCE: 'low' }), async () => ({ text: abstractOf() }), await textPdf(DEED, filledForm));
  assert.equal(requests.length, 2);
  for (const request of requests) assert.match(JSON.stringify(request.messages), /below 8000 feet/);
});

// ---------- shared database helpers ----------
async function addDocument(jobId, order, { failed = false, documentId = null, name = `deed${order}.pdf`, checksum = null, pages = [null, null], text = null } = {}) {
  const doc = documentId ? { id: documentId } : await store.createDocument(jobId, {
    originalFilename: name, mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint: `fp_${jobId}_${order}`, checksumSha256: checksum,
  });
  const chunk = await store.createChunk(jobId, doc.id, {
    chunkOrder: order, originalFilename: name, mediaType: 'application/pdf', sizeBytes: 10, uploadStatus: 'uploaded', fingerprint: `fpc_${jobId}_${order}`, pageStart: pages[0], pageEnd: pages[1],
  });
  const key = `jobs/${jobId}/chunks/${chunk.id}/f.pdf`;
  await pg.db.query("UPDATE document_chunks SET blob_key = $2, blob_url = $3, upload_status = 'uploaded' WHERE id = $1", [chunk.id, key, `https://storage.googleapis.com/b/${key}`]);
  return { doc, chunk, async finish() {
    if (failed) await store.markChunkAbstractionFailed(jobId, chunk.id, { errorType: 'provider_error', errorMessage: 'boom' });
    else await store.saveDocumentAbstract({
      jobId, documentId: doc.id, chunkId: chunk.id, abstractText: text || abstractOf({ GRANTOR: `Owner ${order}` }), modelUsed: 'gemini-helium',
      payloadBytes: 1, latencyMs: 1, inputTokens: 1, outputTokens: 1, status: 'completed', attemptCount: 1,
    });
  } };
}

async function sourceJob(specs, total) {
  const job = await store.createJob({ subjectTract: 'Section 14', contextNotes: '', totalDocuments: total });
  const added = [];
  for (const [i, spec] of specs.entries()) added.push(await addDocument(job.id, i, { ...spec, documentId: spec.sameAs != null ? added[spec.sameAs].doc.id : null }));
  await store.finalizeUploads(job.id);
  for (const item of added) await item.finish();
  return store.getJob(job.id);
}

const SEGMENT = '## CHAIN ROWS\n| Date | Doc Type | Grantor | Grantee |\n| 2001 | Deed | A | B |\n\n## DEFECTS\nnone\n\n## RUNNING BALANCE\n| B | 1/2 | ' + 'chain content filler '.repeat(12) + ' |';
const OPINION = `## CHAIN OF TITLE\n## FINAL OWNERSHIP\n${'Grantor sold one half to Grantee (record 666/333). '.repeat(12)}\n## OPINION QUALIFICATIONS\nVerify all documents.`;
async function synthesize(jobId, onPartial = () => {}) {
  const prompts = [];
  await enqueueSynthesisJob(jobId, { store });
  let out;
  for (let i = 0; i < 5; i++) {
    out = await processSynthesisJob(jobId, { store, modelClient: async request => {
      const body = JSON.stringify(request.messages);
      const partial = /Produce a partial chain-of-title segment/.test(body);
      if (partial) onPartial(body);
      else prompts.push(body);
      return { text: partial ? SEGMENT : OPINION, model: request.model, stopReason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
    } });
    if (out.result) break;
  }
  return { result: out.result, prompts };
}

// ---------- H2: continuation ----------
test('H2: a continuation carries failed documents and pages, and its opinion says so', async () => {
  const source = await sourceJob([{}, { failed: true, name: 'lost.pdf' }, { pages: [1, 3], name: 'split.pdf' }, { sameAs: 2, failed: true, pages: [4, 8], name: 'split.pdf' }], 3);
  assert.equal(source.status, 'partial_failed');
  const target = await store.createJob({ subjectTract: 'Section 14', contextNotes: '', totalDocuments: 3 });
  const imported = await store.importContinuationAbstracts(target.id, source.id);
  assert.deepEqual([imported.imported, imported.carriedFailures, imported.totalDocuments], [2, 2, 4]);
  assert.equal((await store.importContinuationAbstracts(target.id, source.id)).totalDocuments, 4, 'a repeated import adds nothing');
  const added = await addDocument(target.id, imported.nextChunkOrder, { name: 'new.pdf' });
  assert.equal((await store.finalizeUploads(target.id)).ready, true);
  await added.finish();
  const { result } = await synthesize(target.id);
  assert.equal(result.status, 'partial_failed');
  assert.deepEqual(result.failedDocuments.map(d => [d.filename, d.pageStart, d.pageEnd]), [['lost.pdf', null, null], ['split.pdf', 4, 8]]);
  const job = await store.getJob(target.id);
  assert.deepEqual([job.totalDocuments, job.completedDocuments, job.failedDocuments], [4, 2, 2]);
  assert.equal((await retryFailedAbstractionChunks(target.id, { store })).reset, 0, 'the file is not in this job, so there is nothing to retry');
  assert.ok(await store.getJobResult(target.id), 'a no-op retry keeps the opinion');
});

test('H2: uploading the failed file again resolves the carried failure', async () => {
  const checksum = 'c'.repeat(64);
  const source = await sourceJob([{}, { failed: true, name: 'lost.pdf', checksum }], 2);
  const target = await store.createJob({ subjectTract: 'Section 14', contextNotes: '', totalDocuments: 2 });
  const imported = await store.importContinuationAbstracts(target.id, source.id);
  assert.equal(imported.totalDocuments, 3);
  const again = await addDocument(target.id, imported.nextChunkOrder, { name: 'lost.pdf', checksum });
  const finalized = await store.finalizeUploads(target.id);
  assert.equal(finalized.job.totalDocuments, 2);
  await again.finish();
  const { result } = await synthesize(target.id);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.failedDocuments, []);
});

async function continueInPage({ synthesisDriver, failed, failedDocuments = [], ready = false, hooks = {} }) {
  const server = makeJobServer({ hooks, ...(ready ? { abstractionReadyAfter: 0, synthesisReadyAfter: 0 } : {}) });
  const app = loadIndex({ fetchImpl: server.fetch });
  app.ctx.newFile = pngFile('new.png');
  app.ctx.exportCtx = { job: { id: 'job_0', totalDocuments: 1 + failed, failedDocuments: failed }, result: { warnings: [], failedDocuments, synthesisDriver } };
  await app.run(`(async () => {
    documentAbstracts = [{ filename: 'old.pdf', documentId: 'doc_old', abstract: 'DOC TYPE: Deed\\nRE-READ TEXT' }];
    conversationHistory = [{ role: 'user', content: 'x' }, { role: 'assistant', kind: 'title-opinion', content: 'OLD', sourceJobId: 'job_0', exportContext: exportCtx }];
    activeJobId = 'job_0';
    await queueIntake(intakeLanes.additional, [newFile]);
    await analyzeAdditional();
  })()`);
  await tick(20);
  const out = { server, last: app.run("conversationHistory.at(-1)"), notices: app.run('rdCompletenessNotices(conversationHistory.at(-1).exportContext.job, conversationHistory.at(-1).exportContext.result).map(n => n.kind).join()') };
  disposeAll();
  return out;
}

test('H2: after a high-DPI re-read, the page combines the text in the tab and still reports earlier failures', async () => {
  const { server, last, notices } = await continueInPage({ synthesisDriver: 'browser', failed: 1 });
  assert.ok(!server.calls.some(c => /import-continuation/.test(c)), 'the server copy is older than the re-read text');
  assert.ok(server.analyze.some(c => /RE-READ TEXT/.test(c.content)), 'the re-read text reaches the new opinion');
  assert.equal(server.state.resultSaves.at(-1).status, 'partial_failed');
  assert.equal(last.exportContext.job.totalDocuments, 3);
  assert.match(notices, /omitted_documents/);
});

test('H2: a clean browser-written job still continues to a complete opinion', async () => {
  const { server } = await continueInPage({ synthesisDriver: 'browser', failed: 0 });
  assert.equal(server.state.resultSaves.at(-1).status, 'complete');
});

// ---------- H3: failed synthesis segment ----------
test('H3: documents in a failed segment are named to the model, listed as left out, and not counted as analyzed', async () => {
  const job = await sourceJob(Array.from({ length: 9 }, () => ({})), 9);
  const { result, prompts } = await synthesize(job.id, body => {
    if (body.includes('deed0.pdf')) throw Object.assign(new Error('bad request'), { status: 400 });
  });
  assert.equal(result.status, 'partial_failed');
  const leftOut = result.failedDocuments.filter(d => d.errorType === 'synthesis_segment_failed');
  assert.ok(leftOut.length > 0 && leftOut.some(d => d.filename === 'deed0.pdf'));
  assert.doesNotMatch(prompts.at(-1), /covering all/);
  assert.match(prompts.at(-1), new RegExp(`covering only ${9 - leftOut.length} of 9 documents[^.]*`));
  assert.ok(prompts.at(-1).includes('deed0.pdf'));
  const app = loadIndex({ fetchImpl: async () => jsonResponse(404, {}) });
  Object.assign(app.ctx, { job: await store.getJob(job.id), result });
  assert.equal(app.run('rdDocumentsAnalyzedLine(job, result)'), `Documents analyzed: ${9 - leftOut.length} of 9`);
  const text = app.run("rdCompletenessNotices(job, result).map(n => n.text).join(' ')");
  assert.match(text, new RegExp(`${leftOut.length} documents were read but left out`));
  assert.doesNotMatch(text, /could not be read/);
  disposeAll();
});

test('H1: an unconfirmed detail is listed with the opinion', async () => {
  const job = await sourceJob([{ text: `${abstractOf()}\nAUTOMATIC CHECK: Unconfirmed: GRANTOR (not found in the document text).` }], 1);
  const { result } = await synthesize(job.id);
  assert.ok(result.warnings.includes('deed0.pdf: Unconfirmed: GRANTOR (not found in the document text).'), JSON.stringify(result.warnings));
});

// ---------- H4: rename ----------
test('H4: renaming a job never changes the tract the model is given, or the synthesis plan', async () => {
  const job = await sourceJob([{}], 1);
  const patches = [];
  const app = loadIndex({ fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body);
    patches.push(body);
    const checked = validatePatchJobInput(body, await store.getJob(job.id));
    return jsonResponse(200, { job: await store.updateJob(job.id, checked.patch) });
  } });
  app.ctx.job = job;
  await app.run("saveJobName(job, 'Smith lease review')");
  assert.deepEqual(patches.map(p => Object.keys(p)), [['name']]);
  const renamed = await store.getJob(job.id, { includePreview: false });
  assert.deepEqual([renamed.name, renamed.subjectTract], ['Smith lease review', 'Section 14']);
  app.ctx.renamed = renamed;
  assert.equal(app.run('jobTitle(renamed)'), 'Smith lease review');
  app.run('renderJobHeader(renamed)');
  assert.match(app.getEl('jobHeader').innerHTML, /Subject tract: Section 14/);
  disposeAll();
  const { prompts } = await synthesize(job.id);
  assert.match(prompts[0], /Section 14/);
  assert.doesNotMatch(prompts[0], /Smith lease review/);
});

test('H4: a version 3 database gains the name column without losing jobs', async () => {
  const old = createPgliteSql();
  await createPostgresJobStore({ sql: old.sql }).createJob({ subjectTract: 'Kept', contextNotes: '', totalDocuments: 1 });
  await old.db.exec("ALTER TABLE analysis_jobs DROP COLUMN job_name; UPDATE schema_meta SET version = 3");
  const upgraded = createPostgresJobStore({ sql: old.sql });
  const { rows } = await old.db.query('SELECT id FROM analysis_jobs');
  await upgraded.updateJob(rows[0].id, { name: 'New' });
  const job = await upgraded.getJob(rows[0].id);
  assert.deepEqual([job.name, job.subjectTract], ['New', 'Kept']);
  await old.db.close();
});

// ---------- independent review of the fixes above ----------
test('review: a second read that answers less than the first is not used', async () => {
  const doubtful = abstractOf({ CONFIDENCE: 'low' });
  const blank = Object.keys(FIELDS).map(k => `${k}: Unable to read`).join('\n');
  const { saved } = await readDeed(doubtful, async () => ({ text: blank }));
  assert.equal(saved.modelUsed, 'gemini-helium');
  assert.match(saved.abstractText, /GRANTOR: John A\. Smith/);
  for (const useless of ['Not readable', 'Too faint to read', 'Indecipherable', 'Obscured by stamp', 'No text visible', 'See image', 'NOT STATED', 'ILLEGIBLE - VERIFY MANUALLY']) {
    const all = abstractOf(Object.fromEntries(['GRANTOR', 'GRANTEE', 'DATE EXECUTED', 'RECORDING REF', 'LEGAL DESC'].map(k => [k, useless])));
    for (const initialReasons of [['low_confidence'], ['low_text_match']]) {
      assert.equal(reviewAbstractReread({ initialText: abstractOf(), initialReasons, rereadText: all }).usedReread, false, useless);
    }
  }
  const lost = await readDeed(doubtful, async () => ({ text: abstractOf({ GRANTOR: 'not stated', GRANTEE: 'not stated' }) }));
  assert.match(lost.saved.abstractText, /GRANTOR: John A\. Smith[\s\S]*AUTOMATIC CHECK: .*GRANTOR \(first read: "John A\. Smith"; second read: "not stated"\).*could not be used/);
});

test('review: the second read may withdraw a doubted value, and may be a table for a CSV', () => {
  const withdrawn = reviewAbstractReread({
    initialText: abstractOf({ GRANTEE: 'Invented Person' }), initialReasons: ['identity_field_mismatch:GRANTEE'],
    rereadText: abstractOf({ GRANTEE: 'ILLEGIBLE - VERIFY MANUALLY' }), documentText: DEED,
  });
  assert.equal(withdrawn.usedReread, true);
  const csv = rereadText => reviewAbstractReread({ initialText: abstractOf(), rereadText, isCsv: true }).usedReread;
  assert.equal(csv('| Date | Grantor |\n| 1952 | Smith |'), true);
  assert.equal(csv('I am unable to read this file.'), false);
});

test('review: the browser judges each document of a batch on its own', () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(404, {}) });
  const batch = docs => docs.map((d, i) => `DOCUMENT #${i + 1}:\n${d}`).join('\n\n');
  app.ctx.first = batch([abstractOf(), abstractOf(), abstractOf({ GRANTOR: 'ILLEGIBLE - VERIFY MANUALLY' })]);
  app.ctx.second = batch([abstractOf({ GRANTOR: 'not stated', GRANTEE: 'not stated' }), 'No abstractable content.', abstractOf({ GRANTOR: 'Robert Brown' })]);
  const sections = app.run('[1, 2, 3].map(n => batchSection(mergeReread(first, second, false, [1, 2, 3]), n))');
  assert.equal(sections.length, 3);
  assert.match(sections[0], /GRANTOR: John A\. Smith/);
  assert.match(sections[1], /GRANTOR: John A\. Smith/);
  assert.match(sections[2], /GRANTOR: Robert Brown/);
  disposeAll();
});

test('review: check boxes and shared text runs get the right printed label', async () => {
  const bytes = await textPdf(DEED, async (doc, page) => {
    const form = doc.getForm();
    page.drawText('Yes', { x: 150, y: 500, size: 9 });
    page.drawText('No', { x: 200, y: 500, size: 9 });
    for (const [name, x] of [['yesBox', 172], ['noBox', 218]]) form.createCheckBox(name).addToPage(page, { x, y: 498, width: 10, height: 10 });
    form.getCheckBox('yesBox').check();
    page.drawText('Grantor: __________________ Grantee: __________________', { x: 40, y: 470, size: 9 });
    for (const [name, x, value] of [['t1', 82, 'Ann'], ['t2', 220, 'Bob']]) {
      const field = form.createTextField(name);
      field.addToPage(page, { x, y: 466, width: 60, height: 14 });
      field.setText(value);
    }
  });
  const { extractedText } = await resolvePdfTextDelivery(bytes);
  assert.doesNotMatch(extractedText, /- "No" \[yesBox\]/);
  assert.match(extractedText, /"Yes".*\[yesBox\]: CHECKED/);
  assert.match(extractedText, /"Grantor:" \[t1\]: Ann/);
  assert.match(extractedText, /"Grantee:" \[t2\]: Bob/);
});

test('review: a continuation with carried failures is still finished by the worker when the tab closes', async () => {
  const source = await sourceJob([{}, { failed: true }], 2);
  const target = await store.createJob({ subjectTract: 'Section 14', contextNotes: '', totalDocuments: 2 });
  const { nextChunkOrder } = await store.importContinuationAbstracts(target.id, source.id);
  const added = await addDocument(target.id, nextChunkOrder);
  await store.finalizeUploads(target.id);
  await added.finish();
  assert.equal((await store.getJob(target.id)).status, 'synthesizing');
  assert.ok((await store.listRunnableSynthesisJobIds(100)).includes(target.id));
  const own = await sourceJob([{}, { failed: true }], 2);
  assert.equal(own.status, 'partial_failed', 'a failure in this job still waits for a retry decision');
});

test('review: re-adding a partly read file replaces its old pages instead of repeating them', async () => {
  const checksum = 'd'.repeat(64);
  const source = await sourceJob([{ pages: [1, 3], name: 'split.pdf', checksum }, { sameAs: 0, failed: true, pages: [4, 8], name: 'split.pdf' }], 1);
  const target = await store.createJob({ subjectTract: 'Section 14', contextNotes: '', totalDocuments: 2 });
  const { nextChunkOrder } = await store.importContinuationAbstracts(target.id, source.id);
  const again = await addDocument(target.id, nextChunkOrder, { name: 'split.pdf', checksum });
  assert.equal((await store.finalizeUploads(target.id)).job.totalDocuments, 1);
  await again.finish();
  assert.deepEqual((await store.listDocumentAbstracts(target.id)).map(a => a.chunkId), [again.chunk.id]);
});

test('review: totals include earlier failures when the import fails, and count a partly read file once', async () => {
  const imported = await continueInPage({ failed: 1, hooks: { 'POST /api/jobs/job_1/import-continuation': async () => jsonResponse(500, { error: 'down' }), 'GET /api/blob/upload': async () => jsonResponse(200, { available: false }) } });
  assert.equal(imported.last.exportContext.job.totalDocuments, 3);
  assert.ok(imported.server.state.patches.some(p => p.totalDocuments === 3));
  const partial = await continueInPage({ synthesisDriver: 'browser', failed: 1, failedDocuments: [{ documentId: 'doc_old', filename: 'old.pdf' }] });
  assert.equal(partial.last.exportContext.job.totalDocuments, 2);
  assert.equal(partial.server.state.resultSaves.at(-1).status, 'partial_failed');
  const job = await store.createJob({ subjectTract: 'x', contextNotes: '', totalDocuments: 2 });
  assert.equal((await store.updateJob(job.id, validatePatchJobInput({ totalDocuments: 3 }, job).patch)).totalDocuments, 3);
  assert.equal(validatePatchJobInput({ totalDocuments: 1 }, job).valid, false);
});

test('review: a document with failed pages in a failed segment is subtracted once', () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(404, {}) });
  app.ctx.result = { failedDocuments: [
    { documentId: 'a', errorType: 'provider_error' }, { documentId: 'a', errorType: 'synthesis_segment_failed' }, { documentId: 'b', errorType: 'synthesis_segment_failed' },
  ] };
  assert.equal(app.run('rdDocumentsAnalyzedLine({ totalDocuments: 3, completedDocuments: 2 }, result)'), 'Documents analyzed: 1 of 3');
  disposeAll();
});

// ---------- second review ----------
test('review 2: a correction is kept when the second read only adds a remark or loses one answer', () => {
  const first = abstractOf({ 'FRACTION CONVEYED': 'an undivided one-fourth (1/4)' });
  const review = over => reviewAbstractReread({ initialText: first, initialReasons: ['fraction_mismatch'], rereadText: abstractOf(over), documentText: DEED });
  for (const over of [
    { 'LEGAL DESC': `${FIELDS['LEGAL DESC']} (acreage not stated)` }, { 'LEGAL DESC': `${FIELDS['LEGAL DESC']}, acreage not stated` },
    { GRANTEE: 'Mary B. Jones (address not shown)' }, { GRANTOR: 'John A. Smith (middle initial unclear)' },
  ]) {
    const result = review(over);
    assert.deepEqual([result.usedReread, result.note], [true, null], JSON.stringify(over));
  }
  const undated = review({ 'DATE EXECUTED': 'Not stated' });
  assert.equal(undated.usedReread, true);
  assert.match(undated.text, /FRACTION CONVEYED: an undivided one-half/);
  assert.match(undated.note, /DATE EXECUTED \(first read: "March 5, 1952"; second read: "Not stated"\)/);
  const release = reviewAbstractReread({
    initialText: abstractOf({ 'DOC TYPE': 'Release of Oil and Gas Lease', GRANTEE: 'N/A' }), initialReasons: ['low_confidence'],
    rereadText: abstractOf({ 'DOC TYPE': 'Release of Oil and Gas Lease', GRANTEE: 'Not stated (a release has no grantee)' }),
  });
  assert.deepEqual([release.usedReread, release.note], [true, null]);
});

test('review 2: a batch survives cross-references and repeated headers, and a refusal leaves it untouched', () => {
  const app = loadIndex({ fetchImpl: async () => jsonResponse(404, {}) });
  const low = abstractOf({ CONFIDENCE: 'low' });
  const texts = [
    `DOCUMENT #1:\n${low}\n\nDOCUMENT #2:\n${abstractOf()}\nNOTES:\nDocument #1 is the deed this instrument corrects.\nTERM: none`,
    `DOCUMENT #1:\n${low}\nNOTES:\nDocument #2 later corrects this deed.\nTERM: none\n\nDOCUMENT #2:\n${abstractOf()}`,
    `DOCUMENT #1 (deed.pdf):\n${low}\n\nDOCUMENT #1 (deed.pdf), second instrument:\n${abstractOf()}\n\nDOCUMENT #2:\n${abstractOf()}`,
  ];
  app.ctx.fixed = `DOCUMENT #1:\n${abstractOf({ GRANTOR: 'Fixed Name' })}\n\nDOCUMENT #2:\nNo abstractable content.`;
  for (const text of texts) {
    app.ctx.text = text;
    assert.equal(app.run("mergeReread(text, 'I am unable to read these documents.', false, [1, 2])"), text);
    const parsed = app.run("parseBatchResult(mergeReread(text, fixed, false, [1, 2]), [{ name: 'a' }, { name: 'b' }], 0).map(p => p.abstract)");
    assert.match(parsed[0], /Fixed Name/);
    assert.equal(parsed[1], app.run('batchSection(text, 2)'));
  }
  app.ctx.second = abstractOf({ GRANTOR: 'not stated' });
  app.ctx.text = low;
  assert.match(app.run('mergeReread(text, second, false, [1])'), /AUTOMATIC CHECK: Unconfirmed: GRANTOR \(first read: "John A\. Smith"/);
  disposeAll();
});

test('review 2: two carried copies of one file never count as each other\'s new upload', async () => {
  const checksum = 'e'.repeat(64);
  const half = name => ({ pages: [1, 3], name, checksum });
  const rest = (sameAs, name) => ({ sameAs, failed: true, pages: [4, 8], name });
  const source = await sourceJob([half('deed.pdf'), rest(0, 'deed.pdf'), half('copy.pdf'), rest(2, 'copy.pdf')], 2);
  const target = await store.createJob({ subjectTract: 'x', contextNotes: '', totalDocuments: 3 });
  const { nextChunkOrder } = await store.importContinuationAbstracts(target.id, source.id);
  await addDocument(target.id, nextChunkOrder, { name: 'unrelated.pdf' });
  assert.equal((await store.finalizeUploads(target.id)).job.totalDocuments, 3);
  assert.equal((await store.listDocumentAbstracts(target.id)).length, 2);
});

test('review 2: the page uses the total the server returns once uploads are finalized', async () => {
  const { last } = await continueInPage({ synthesisDriver: 'server', failed: 1, ready: true, hooks: {
    'POST /api/jobs/job_1/import-continuation': async () => jsonResponse(200, { imported: 1, carriedFailures: 1, totalDocuments: 3, nextChunkOrder: 2 }),
    'POST /api/jobs/job_1/finalize-uploads': async () => jsonResponse(200, { job: { id: 'job_1', status: 'ready', totalDocuments: 2 } }),
  } });
  assert.equal(last.content, 'SERVER OPINION');
  assert.equal(last.exportContext.job.totalDocuments, 2);
});

test('review 2: a row of check boxes is labeled by its order, at any spacing, and never by a guess', async () => {
  const row = async (parts, gap) => {
    const bytes = await textPdf(DEED, async (doc, page) => {
      const form = doc.getForm();
      let x = 60;
      for (const part of parts) {
        if (part.startsWith('#')) { form.createCheckBox(part.slice(1)).addToPage(page, { x, y: 498, width: 10, height: 10 }); x += 10 + gap; }
        else { page.drawText(part, { x, y: 500, size: 9 }); x += part.length * 4.5 + gap; }
      }
      form.getCheckBox('b').check();
    });
    return (await resolvePdfTextDelivery(bytes)).extractedText;
  };
  for (const gap of [2, 5, 12, 30]) {
    assert.match(await row(['#a', 'Yes', '#b', 'No'], gap), /"Yes" \[a\]: not checked\n- "No" \[b\]: CHECKED/, `after, ${gap}`);
    assert.match(await row(['Yes', '#a', 'No', '#b'], gap), /"Yes" \[a\]: not checked\n- "No" \[b\]: CHECKED/, `before, ${gap}`);
    assert.match(await row(['#a', 'Oil', '#b', 'Gas', '#c', 'Other'], gap), /"Oil" \[a\]: not checked\n- "Gas" \[b\]: CHECKED\n- "Other" \[c\]: not checked/);
    assert.match(await row(['Surface included?', '#a', 'Yes', '#b', 'No'], gap), /between "Yes" on its left and "No" on its right \[b\]: CHECKED/);
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (err) { failed++; disposeAll(); console.log(`not ok - ${name}\n${err.stack}`); }
}
await pg.db.close();
process.exit(failed ? 1 : 0);
