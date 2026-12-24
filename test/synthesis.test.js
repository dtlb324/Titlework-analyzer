import { readFileSync } from 'fs';
import { throws } from 'node:assert/strict';
import { checkPaidMergeGuard } from '../.cursor/skills/verify-synthesis-merge-cancel/verify.mjs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import jobsRouteHandler from '../api/jobs/[...path].js';
import { deriveSynthesisProgress } from '../api/_lib/jobs.js';
import {
  buildFollowupMessages,
  buildSynthesisChunks,
  computePlanId,
  estimateRequestBytes,
  groupAbstractsByDocument,
  planSynthesisSegments,
  PARTIAL_SYNTHESIS_PROMPT,
  planJobSynthesis,
  processSynthesisSegment,
  processSynthesisJob,
  SYNTHESIS_PROMPT,
  getSynthesisConfig,
  getPartialSynthesisConfig,
  resolveFinalSynthesisModel,
  resolvePartialSynthesisModel,
  effectiveSynthesisChunkSize,
  resolveSynthesisBatchLimit,
  summarizeSynthesisWarningFlags,
  buildSynthesisMetricsEvent,
  synthesisStreamEnabled,
  synthesisCompactionEnabled,
  shouldForceMultiSegmentPlanning,
  shouldCompactBeforeMerge,
  COMPACTION_SYNTHESIS_PROMPT,
  tryRecoverMergePreview,
  totalAbstractsFromSegments,
} from '../api/_lib/synthesis.js';
import {
  processSynthesisBatch,
  enqueueSynthesisJob,
  scheduleBackgroundSynthesis,
  getSynthesisBackgroundPromise,
} from '../api/_lib/queue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const indexHtml = readFileSync(join(root, 'public/index.html'), 'utf8');
const appJs = readFileSync(join(root, 'public/app.js'), 'utf8');
const previousAppPassword = process.env.APP_PASSWORD;
process.env.APP_PASSWORD = 'test-password';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-ant-test';
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-gemini-key';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function mockReq(method, body = null, headers = {}, query = {}, url = '/api/jobs/job_test_1') {
  return {
    method,
    body,
    query,
    headers: { 'x-forwarded-for': '198.51.100.10', 'x-app-password': 'test-password', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    url,
  };
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}


function makeAbstract(overrides = {}) {
  return {
    chunkId: overrides.chunkId,
    documentId: Object.hasOwn(overrides, 'documentId') ? overrides.documentId : 'doc_1',
    chunkOrder: overrides.chunkOrder ?? 0,
    originalFilename: overrides.originalFilename || `${overrides.chunkId}.pdf`,
    filename: overrides.filename || overrides.originalFilename || `${overrides.chunkId}.pdf`,
    sourceFilename: overrides.sourceFilename,
    pageStart: overrides.pageStart,
    pageEnd: overrides.pageEnd,
    splitFrom: overrides.splitFrom,
    splitParentChunkId: overrides.splitParentChunkId,
    splitReason: overrides.splitReason,
    createdAt: overrides.createdAt,
    abstractText: overrides.abstractText || `DOC TYPE: Deed\nGRANTOR: Person ${overrides.chunkId}\nGRANTEE: Person ${overrides.chunkId}+1\nFRACTION CONVEYED: 1/4`,
    status: 'completed',
  };
}

function createMemoryPhase5Store(initialState = {}) {
  const now = () => new Date().toISOString();
  const jobs = new Map([[ 'job_test_1', {
    id: 'job_test_1',
    status: initialState.jobStatus || 'synthesizing',
    subjectTract: initialState.tract || 'A.B. Survey, Block 1',
    contextNotes: initialState.contextNotes || 'Test',
    totalDocuments: (initialState.abstracts || []).length,
    completedDocuments: (initialState.abstracts || []).length,
    failedDocuments: (initialState.failedChunks || []).length,
    currentPhase: 'synthesizing',
    errorMessage: null,
    createdAt: now(),
    updatedAt: now(),
    synthesisPlanId: null,
  }]]);

  const abstracts = (initialState.abstracts || []).slice();
  const failedChunks = (initialState.failedChunks || []).slice();
  const pendingChunks = (initialState.pendingChunks || []).slice();
  const segments = new Map();
  const results = new Map();
  const followups = [];
  const synthesisPreviews = new Map();
  let currentPlanIdByJob = new Map();
  let mergeClaimCalls = 0;
  let lastMergeLeaseMs = null;

  function rollupJobStatusOnResult(jobId, status) {
    const job = jobs.get(jobId);
    if (!job || job.status === 'canceled') return;
    const desired = status === 'complete' ? 'complete' : status === 'partial_failed' ? 'partial_failed' : 'failed';
    jobs.set(jobId, { ...job, status: desired, updatedAt: now(), completedAt: job.completedAt || now() });
  }

  return {
    jobs,
    abstracts,
    failedChunks,
    segments,
    results,
    followups,
    __setAbstracts(list) {
      abstracts.length = 0;
      list.forEach(item => abstracts.push(item));
    },
    async getJob(id) {
      return jobs.get(id) || null;
    },
    async updateJob(id, patch) {
      const job = jobs.get(id);
      if (!job) return null;
      const next = { ...job, ...patch, updatedAt: now() };
      jobs.set(id, next);
      return next;
    },
    async cancelJob(jobId, reason) {
      const job = jobs.get(jobId);
      if (!job) return null;
      const next = {
        ...job,
        status: 'canceled',
        currentPhase: 'canceled',
        errorMessage: reason || 'canceled',
        synthesisMergeWorkerId: null,
        synthesisMergeLeaseExpiresAt: null,
        updatedAt: now(),
      };
      jobs.set(jobId, next);
      synthesisPreviews.delete(jobId);
      return next;
    },
    async listDocumentAbstracts(jobId) {
      return abstracts
        .filter(a => (a.jobId || 'job_test_1') === jobId)
        .slice()
        .sort((a, b) => (a.chunkOrder ?? 0) - (b.chunkOrder ?? 0));
    },
    async listChunks(jobId) {
      return [
        ...abstracts.map(a => ({
          id: a.chunkId,
          documentId: a.documentId,
          chunkOrder: a.chunkOrder,
          originalFilename: a.originalFilename,
          abstractionStatus: 'completed',
          pageStart: a.pageStart,
          pageEnd: a.pageEnd,
          splitFrom: a.splitFrom,
          splitParentChunkId: a.splitParentChunkId,
          splitReason: a.splitReason,
        })),
        ...failedChunks.map(f => ({
          id: f.chunkId,
          documentId: f.documentId,
          chunkOrder: f.chunkOrder,
          originalFilename: f.originalFilename,
          abstractionStatus: 'failed',
          abstractionErrorType: f.errorType || 'provider_error',
          abstractionErrorMessage: f.errorMessage || 'failed',
          pageStart: f.pageStart,
          pageEnd: f.pageEnd,
        })),
        ...pendingChunks.map(p => ({
          id: p.chunkId,
          documentId: p.documentId,
          chunkOrder: p.chunkOrder,
          originalFilename: p.originalFilename,
          abstractionStatus: p.abstractionStatus || 'pending',
          abstractionErrorType: p.errorType || null,
          abstractionErrorMessage: p.errorMessage || null,
          pageStart: p.pageStart,
          pageEnd: p.pageEnd,
        })),
      ];
    },
    async saveSynthesisPlan(jobId, planInput) {
      const planId = planInput.planId;
      for (const [id, segment] of segments.entries()) {
        if (segment.jobId === jobId && segment.planId !== planId) segments.delete(id);
      }
      currentPlanIdByJob.set(jobId, planId);
      const saved = [];
      for (const segment of planInput.segments) {
        const existing = [...segments.values()].find(s => s.jobId === jobId && s.planId === planId && s.segmentIndex === segment.segmentIndex);
        const id = existing?.id || `seg_${segment.segmentIndex}_${Math.random().toString(36).slice(2, 8)}`;
        const row = {
          id,
          jobId,
          planId,
          segmentIndex: segment.segmentIndex,
          startSequenceIndex: segment.startSequenceIndex,
          endSequenceIndex: segment.endSequenceIndex,
          documentIds: segment.documentIds.slice(),
          filenames: segment.filenames.slice(),
          estimatedBytes: segment.estimatedBytes ?? null,
          status: existing?.status || 'pending',
          attemptCount: existing?.attemptCount || 0,
          summaryText: existing?.summaryText || null,
          modelUsed: existing?.modelUsed || null,
          inputTokens: existing?.inputTokens || null,
          outputTokens: existing?.outputTokens || null,
          payloadBytes: existing?.payloadBytes || null,
          latencyMs: existing?.latencyMs || null,
          errorType: existing?.errorType || null,
          errorMessage: existing?.errorMessage || null,
          warnings: existing?.warnings || [],
          leaseExpiresAt: null,
          claimedAt: null,
          workerId: null,
          retryAt: null,
          createdAt: existing?.createdAt || now(),
          updatedAt: now(),
          completedAt: existing?.completedAt || null,
        };
        segments.set(id, row);
        saved.push(row);
      }
      return { planId, segments: saved };
    },
    async getCurrentSynthesisPlanId(jobId) {
      return currentPlanIdByJob.get(jobId) || null;
    },
    async listSynthesisSegments(jobId, planId) {
      const effectivePlanId = planId || currentPlanIdByJob.get(jobId);
      if (!effectivePlanId) return [];
      return [...segments.values()]
        .filter(s => s.jobId === jobId && s.planId === effectivePlanId)
        .sort((a, b) => a.segmentIndex - b.segmentIndex)
        .map(s => ({ ...s }));
    },
    async summarizeSynthesisSegments(jobId, planId) {
      const list = await this.listSynthesisSegments(jobId, planId);
      const counts = list.reduce((acc, segment) => {
        acc[segment.status] = (acc[segment.status] || 0) + 1;
        return acc;
      }, {});
      return {
        total: list.length,
        pending: counts.pending || 0,
        processing: counts.processing || 0,
        complete: counts.complete || 0,
        failed: counts.failed || 0,
        retry_wait: counts.retry_wait || 0,
      };
    },
    async listFailedChunks(jobId) {
      return (await this.listChunks(jobId)).filter(chunk => chunk.abstractionStatus === 'failed');
    },
    async listReadySynthesisSegments(jobId, planId, limit = 4) {
      const asOf = Date.now();
      return [...segments.values()]
        .filter(s => s.jobId === jobId && s.planId === planId)
        .filter(s => {
          if (s.status === 'pending') return true;
          if (s.status === 'retry_wait') {
            const retryAt = s.retryAt ? Date.parse(s.retryAt) : 0;
            return !retryAt || retryAt <= asOf;
          }
          if (s.status === 'processing') {
            const expires = s.leaseExpiresAt ? Date.parse(s.leaseExpiresAt) : 0;
            return !expires || expires <= asOf;
          }
          return false;
        })
        .sort((a, b) => a.segmentIndex - b.segmentIndex)
        .slice(0, limit)
        .map(s => ({ ...s }));
    },
    async claimSynthesisSegment(jobId, segmentId, options = {}) {
      const segment = segments.get(segmentId);
      if (!segment || segment.jobId !== jobId) return null;
      const asOf = Date.now();
      const claimable = segment.status === 'pending'
        || (segment.status === 'retry_wait' && (segment.retryAt == null || Date.parse(segment.retryAt) <= asOf))
        || (segment.status === 'processing' && (segment.leaseExpiresAt == null || Date.parse(segment.leaseExpiresAt) <= asOf));
      if (!claimable) return null;
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 120_000) / 1000));
      const next = {
        ...segment,
        status: 'processing',
        attemptCount: (segment.attemptCount || 0) + 1,
        claimedAt: new Date(asOf).toISOString(),
        leaseExpiresAt: new Date(asOf + leaseSeconds * 1000).toISOString(),
        workerId: options.workerId || 'wkr_test',
        retryAt: null,
        errorType: null,
        errorMessage: null,
        updatedAt: now(),
      };
      segments.set(segmentId, next);
      return { ...next };
    },
    async renewSynthesisSegmentLease(jobId, segmentId, options = {}) {
      const segment = segments.get(segmentId);
      if (!segment || segment.jobId !== jobId || segment.status !== 'processing' || segment.workerId !== options.workerId) return null;
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 120_000) / 1000));
      const next = { ...segment, leaseExpiresAt: new Date(Date.now() + leaseSeconds * 1000).toISOString(), updatedAt: now() };
      segments.set(segmentId, next);
      return { ...next };
    },
    async completeSynthesisSegment(jobId, segmentId, payload) {
      const segment = segments.get(segmentId);
      if (!segment) return null;
      if (initialState.enforceWorkerLease && (!payload.workerId || segment.status !== 'processing' || segment.workerId !== payload.workerId)) {
        return null;
      }
      const next = {
        ...segment,
        status: 'complete',
        summaryText: payload.summaryText,
        modelUsed: payload.modelUsed,
        inputTokens: payload.inputTokens ?? null,
        outputTokens: payload.outputTokens ?? null,
        payloadBytes: payload.payloadBytes ?? null,
        latencyMs: payload.latencyMs ?? null,
        errorType: null,
        errorMessage: null,
        warnings: payload.warnings || [],
        claimedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        retryAt: null,
        completedAt: now(),
        updatedAt: now(),
      };
      segments.set(segmentId, next);
      return { ...next };
    },
    async markSynthesisSegmentFailed(jobId, segmentId, failure) {
      const segment = segments.get(segmentId);
      if (!segment) return null;
      if (initialState.enforceWorkerLease && (!failure.workerId || segment.status !== 'processing' || segment.workerId !== failure.workerId)) {
        return null;
      }
      const next = {
        ...segment,
        status: 'failed',
        errorType: failure.errorType,
        errorMessage: failure.errorMessage,
        payloadBytes: failure.payloadBytes ?? segment.payloadBytes,
        latencyMs: failure.latencyMs ?? segment.latencyMs,
        modelUsed: failure.modelUsed ?? segment.modelUsed,
        claimedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        retryAt: null,
        updatedAt: now(),
      };
      segments.set(segmentId, next);
      return { ...next };
    },
    async markSynthesisSegmentRetryWait(jobId, segmentId, failure) {
      const segment = segments.get(segmentId);
      if (!segment) return null;
      if (initialState.enforceWorkerLease && (!failure.workerId || segment.status !== 'processing' || segment.workerId !== failure.workerId)) {
        return null;
      }
      const next = {
        ...segment,
        status: 'retry_wait',
        errorType: failure.errorType,
        errorMessage: failure.errorMessage,
        retryAt: failure.retryAtIso,
        claimedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        updatedAt: now(),
      };
      segments.set(segmentId, next);
      return { ...next };
    },
    async resetStaleSynthesisSegments(jobId, staleMs = 180_000) {
      const asOf = Date.now();
      const stale = [];
      for (const segment of [...segments.values()].filter(s => s.jobId === jobId && s.status === 'processing')) {
        const expires = segment.leaseExpiresAt ? Date.parse(segment.leaseExpiresAt) : 0;
        const updatedAt = segment.updatedAt ? Date.parse(segment.updatedAt) : 0;
        const isStale = (expires && expires <= asOf) || (!expires && updatedAt && (asOf - updatedAt) > staleMs);
        if (isStale) {
          const next = { ...segment, status: 'pending', claimedAt: null, leaseExpiresAt: null, workerId: null, updatedAt: now() };
          segments.set(segment.id, next);
          stale.push(next);
        }
      }
      return stale;
    },
    async resetFailedSynthesisSegments(jobId, planId) {
      const reset = [];
      for (const segment of [...segments.values()].filter(s => s.jobId === jobId && s.planId === planId && ['failed', 'retry_wait'].includes(s.status))) {
        const next = { ...segment, status: 'pending', attemptCount: 0, errorType: null, errorMessage: null, retryAt: null, claimedAt: null, leaseExpiresAt: null, workerId: null, updatedAt: now() };
        segments.set(segment.id, next);
        reset.push(next);
      }
      return reset;
    },
    async saveJobResult(jobId, payload) {
      const job = jobs.get(jobId);
      if (!job || job.status === 'canceled') return null;
      const id = `res_${jobId}`;
      const row = {
        id,
        jobId,
        planId: payload.planId,
        status: payload.status,
        finalTitleOpinion: payload.finalTitleOpinion,
        warnings: payload.warnings || [],
        failedDocuments: payload.failedDocuments || [],
        modelUsed: payload.modelUsed,
        inputTokens: payload.inputTokens,
        outputTokens: payload.outputTokens,
        payloadBytes: payload.payloadBytes,
        synthesisDurationMs: payload.synthesisDurationMs,
        generatedAt: now(),
      };
      results.set(jobId, row);
      rollupJobStatusOnResult(jobId, payload.status);
      return { ...row };
    },
    async getJobResult(jobId) {
      return results.has(jobId) ? { ...results.get(jobId) } : null;
    },
    async getJobResultMeta(jobId) {
      const result = results.get(jobId);
      if (!result) return null;
      return {
        jobId: result.jobId,
        planId: result.planId,
        status: result.status,
        modelUsed: result.modelUsed,
        generatedAt: result.generatedAt,
        hasOpinion: Boolean(result.finalTitleOpinion),
      };
    },
    async clearJobResult(jobId) {
      return results.delete(jobId);
    },
    async setSynthesisPreview(jobId, patch = {}) {
      const text = typeof patch.text === 'string' ? patch.text : '';
      const preview = {
        text,
        complete: Boolean(patch.complete),
        bytesReceived: Number.isFinite(Number(patch.bytesReceived)) ? Number(patch.bytesReceived) : text.length,
        updatedAt: now(),
      };
      synthesisPreviews.set(jobId, preview);
      return { ...preview };
    },
    async getSynthesisPreview(jobId) {
      const preview = synthesisPreviews.get(jobId);
      if (!preview) return { text: '', complete: false, bytesReceived: 0, updatedAt: null };
      return { ...preview };
    },
    async clearSynthesisPreview(jobId) {
      return synthesisPreviews.delete(jobId);
    },
    async claimSynthesisMerge(jobId, planId, options = {}) {
      mergeClaimCalls += 1;
      lastMergeLeaseMs = options.leaseMs || 120_000;
      const job = jobs.get(jobId);
      if (!job || job.status === 'canceled') return null;
      if (initialState.mergeClaimResult === false) return null;
      return {
        jobId,
        planId,
        workerId: options.workerId || 'wkr_merge_test',
        leaseExpiresAt: new Date(Date.now() + (options.leaseMs || 120_000)).toISOString(),
      };
    },
    __mergeClaimCalls() {
      return mergeClaimCalls;
    },
    __lastMergeLeaseMs() {
      return lastMergeLeaseMs;
    },
    async appendFollowupMessage(jobId, payload) {
      const id = `flw_${followups.length + 1}`;
      const row = {
        id,
        jobId,
        question: payload.question,
        answer: payload.answer,
        modelUsed: payload.modelUsed,
        inputTokens: payload.inputTokens,
        outputTokens: payload.outputTokens,
        payloadBytes: payload.payloadBytes,
        retrievedDocumentIds: payload.retrievedDocumentIds || [],
        truncationWarning: payload.truncationWarning || null,
        createdAt: now(),
      };
      followups.push(row);
      return { ...row };
    },
    async listFollowupMessages(jobId, limit = 50) {
      return followups
        .filter(f => f.jobId === jobId)
        .slice(0, limit)
        .map(f => ({ ...f }));
    },
    async getSynthesisStatus(jobId, options = {}) {
      const planId = currentPlanIdByJob.get(jobId);
      const lightweight = options.lightweight !== false;
      const includeSegments = options.includeSegments === true;
      const includeResult = options.includeResult === true;
      const counts = planId
        ? await this.summarizeSynthesisSegments(jobId, planId)
        : { total: 0, pending: 0, processing: 0, complete: 0, failed: 0, retry_wait: 0 };
      const list = includeSegments && planId ? await this.listSynthesisSegments(jobId, planId) : [];
      const job = await this.getJob(jobId);
      const result = includeResult ? await this.getJobResult(jobId) : null;
      const resultMeta = lightweight && !includeResult ? await this.getJobResultMeta(jobId) : null;
      const mergeLeaseExpiresAt = job?.synthesisMergeLeaseExpiresAt ? Date.parse(job.synthesisMergeLeaseExpiresAt) : 0;
      const mergeLeaseHeld = Boolean(job?.synthesisMergeWorkerId && (!mergeLeaseExpiresAt || mergeLeaseExpiresAt > Date.now()));
      const { hasResult, mergeInProgress } = deriveSynthesisProgress({
        job,
        counts,
        hasResultRow: Boolean(result || resultMeta),
        mergeLeaseHeld,
      });
      return {
        job,
        planId,
        total: counts.total,
        pending: counts.pending,
        processing: counts.processing,
        complete: counts.complete,
        failed: counts.failed,
        retry_wait: counts.retry_wait,
        mergeInProgress,
        mergeLeaseHeld,
        segments: list,
        hasResult,
        result,
        resultMeta,
      };
    },
  };
}

function manyAbstracts(count, opts = {}) {
  return Array.from({ length: count }, (_, i) => makeAbstract({
    chunkId: `chk_${String(i + 1).padStart(3, '0')}`,
    documentId: `doc_${String(i + 1).padStart(3, '0')}`,
    chunkOrder: i,
    originalFilename: `doc_${i + 1}.pdf`,
    abstractText: (opts.abstractTextFor && opts.abstractTextFor(i))
      || `DOC TYPE: Deed\nGRANTOR: Person ${i + 1}\nGRANTEE: Person ${i + 2}\nFRACTION CONVEYED: 1/4`,
  }));
}

function goodSegmentSummary(idx) {
  return [
    '## CHAIN ROWS',
    '| Date | Doc Type | Recording Ref | Grantor | Grantee | Interest Conveyed | Running Balance | Flags |',
    `| 1900 | Deed | Vol 1 p 2 | Person ${idx + 1} | Person ${idx + 2} | 1/4 mineral | 1/4 | |`,
    '## DEFECTS',
    '| Issue | Curative Needed | Source Doc |',
    '| none | | |',
    '## RUNNING BALANCE',
    '| Owner/Interest | Mineral Balance | Notes |',
    `| Person ${idx + 2} | 1/4 | end of segment ${idx + 1} |`,
    'x'.repeat(220),
  ].join('\n');
}

// Cites Doc 1 to `docs`, because an opinion that skips a document is not complete.
function goodFinalOpinion(noteWarnings = '', docs = 250) {
  return [
    '## CHAIN OF TITLE',
    'Chronological chain has been reconstructed for the subject tract with running fractional balances.',
    `Sources: Docs ${Array.from({ length: docs }, (_, i) => i + 1).join(', ')}.`,
    '## MINERAL INTEREST CALCULATION',
    '| Owner | Mineral Interest |',
    '| Person | 1/4 |',
    '## TITLE DEFECTS & CURATIVE REQUIREMENTS',
    'No outstanding curative items identified beyond the noted exclusions.',
    '## FINAL OWNERSHIP DETERMINATION',
    '| Owner | Mineral Interest | Royalty/NPRI | Subject To | Notes |',
    '| Final Owner | 1/4 | none | none | as determined from the chain |',
    '## OPINION QUALIFICATIONS',
    'This is an AI-assisted analytical aid and is not a formal title opinion. Verify with counsel.',
    noteWarnings,
    'x'.repeat(600),
  ].join('\n');
}


const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('Ordering: chunk order preserved and failed abstracts excluded from segment plan', async () => {
  const abstracts = [
    makeAbstract({ chunkId: 'chk_2', chunkOrder: 1, originalFilename: 'B.pdf', abstractText: 'BBBBB' }),
    makeAbstract({ chunkId: 'chk_1', chunkOrder: 0, originalFilename: 'A.pdf', abstractText: 'AAAAA' }),
  ];
  const store = createMemoryPhase5Store({ abstracts });
  const planInput = await store.listDocumentAbstracts('job_test_1');
  assert(planInput.map(a => a.chunkId).join(',') === 'chk_1,chk_2', 'Expected sorted by chunkOrder');
  const mixed = [
    ...planInput,
    { chunkId: 'chk_3', chunkOrder: 2, originalFilename: 'C.pdf', abstractText: '' },
  ];
  const ok = mixed.filter(a => (a.abstractText || '').trim().length > 0);
  assert(ok.length === 2, 'Expected failed abstract excluded');
});

test('groupAbstractsByDocument preserves single chunk abstracts unchanged', () => {
  const grouped = groupAbstractsByDocument([
    makeAbstract({
      chunkId: 'chk_single',
      documentId: 'doc_single',
      sourceFilename: 'Single Source.pdf',
      abstractText: 'single chunk abstract',
    }),
  ]);

  assert(grouped.length === 1, `Expected one grouped document, got ${grouped.length}`);
  assert(grouped[0].documentId === 'doc_single', 'Expected source document ID');
  assert(grouped[0].filename === 'Single Source.pdf', 'Expected canonical source filename');
  assert(grouped[0].abstract === 'single chunk abstract', 'Expected single chunk abstract to pass through unchanged');
  assert(grouped[0].chunkIds.join(',') === 'chk_single', 'Expected chunk provenance to be retained');
  assert(!Object.hasOwn(grouped[0], 'chunkId'), 'Grouped document should not expose a top-level chunkId');
});

test('groupAbstractsByDocument merges split chunks with page headings in stable order', () => {
  const grouped = groupAbstractsByDocument([
    makeAbstract({
      chunkId: 'chk_2',
      documentId: 'doc_split',
      chunkOrder: 1,
      pageStart: 13,
      pageEnd: 24,
      sourceFilename: 'Split Source.pdf',
      abstractText: 'second chunk abstract',
      createdAt: '2026-05-23T00:00:02.000Z',
    }),
    makeAbstract({
      chunkId: 'chk_1',
      documentId: 'doc_split',
      chunkOrder: 0,
      pageStart: 1,
      pageEnd: 12,
      sourceFilename: 'Split Source.pdf',
      abstractText: 'first chunk abstract',
      createdAt: '2026-05-23T00:00:01.000Z',
    }),
  ]);

  assert(grouped.length === 1, `Expected one grouped document, got ${grouped.length}`);
  assert(grouped[0].chunkIds.join(',') === 'chk_1,chk_2', 'Expected chunk IDs in sorted order');
  assert(grouped[0].abstract.includes('**Pages 1-12:**\n\nfirst chunk abstract'), 'Expected first page range heading');
  assert(grouped[0].abstract.includes('**Pages 13-24:**\n\nsecond chunk abstract'), 'Expected second page range heading');
  assert(grouped[0].abstract.indexOf('first chunk abstract') < grouped[0].abstract.indexOf('second chunk abstract'), 'Expected chunk order to be stable');
});

test('groupAbstractsByDocument falls back to chunk grouping and chunk headings', () => {
  const grouped = groupAbstractsByDocument([
    makeAbstract({
      chunkId: 'chk_orphan_1',
      documentId: null,
      chunkOrder: 0,
      abstractText: 'first orphan abstract',
    }),
    makeAbstract({
      chunkId: 'chk_orphan_2',
      documentId: null,
      chunkOrder: 1,
      abstractText: 'second orphan abstract',
    }),
    makeAbstract({
      chunkId: 'chk_missing_pages_1',
      documentId: 'doc_missing_pages',
      chunkOrder: 0,
      sourceFilename: 'Missing Pages.pdf',
      abstractText: 'first missing-pages abstract',
    }),
    makeAbstract({
      chunkId: 'chk_missing_pages_2',
      documentId: 'doc_missing_pages',
      chunkOrder: 1,
      sourceFilename: 'Missing Pages.pdf',
      abstractText: 'second missing-pages abstract',
    }),
  ]);

  assert(grouped.length === 3, `Expected orphan chunks plus grouped split doc, got ${grouped.length}`);
  assert(grouped[0].id === 'chk_orphan_1', 'Expected orphan fallback ID to use chunk ID');
  assert(grouped[0].chunkIds.join(',') === 'chk_orphan_1', 'Expected first orphan to remain separate');
  assert(grouped[1].id === 'chk_orphan_2', 'Expected second orphan fallback ID to use chunk ID');
  assert(grouped[1].chunkIds.join(',') === 'chk_orphan_2', 'Expected second orphan to remain separate');
  assert(grouped[2].id === 'doc_missing_pages', 'Expected grouped document ID to be usable as fallback ID');
  assert(grouped[2].abstract.includes('**Chunk 1:**\n\nfirst missing-pages abstract'), 'Expected missing page range to use chunk heading');
  assert(grouped[2].abstract.includes('**Chunk 2:**\n\nsecond missing-pages abstract'), 'Expected second missing page range to use chunk heading');
});

test('buildSynthesisChunks respects 120-doc cap and byte cap', () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  const previousChunkSize = process.env.SYNTHESIS_CHUNK_SIZE;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  process.env.SYNTHESIS_CHUNK_SIZE = '120';
  const small = Array.from({ length: 250 }, (_, i) => ({ filename: `d${i}.pdf`, abstract: 'small abstract' }));
  const chunks = buildSynthesisChunks(small, '', '', 'pre', SYNTHESIS_PROMPT);
  assert(chunks.length >= 2, 'Expected multiple chunks at >120 docs');
  assert(chunks[0].length === 120, 'Expected first chunk capped at 120');
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
  if (previousChunkSize === undefined) delete process.env.SYNTHESIS_CHUNK_SIZE;
  else process.env.SYNTHESIS_CHUNK_SIZE = previousChunkSize;
  const big = [
    { filename: 'a.pdf', abstract: 'a'.repeat(10) },
    { filename: 'b.pdf', abstract: 'x'.repeat(13_000_000) },
    { filename: 'c.pdf', abstract: 'short' },
  ];
  const bigChunks = buildSynthesisChunks(big, '', '', 'pre', SYNTHESIS_PROMPT);
  assert(bigChunks.some(c => c.length === 1 && c[0].filename === 'b.pdf'), 'Expected oversized abstract in its own chunk');
});

test('planSynthesisSegments produces stable planId for same inputs', () => {
  const abstracts = manyAbstracts(8);
  const plan1 = planSynthesisSegments(abstracts, 'Tract A', 'Notes');
  const planId1 = computePlanId({ jobId: 'job_test_1', tract: 'Tract A', contextNotes: 'Notes', documentIds: abstracts.map(a => a.chunkId) });
  const planId2 = computePlanId({ jobId: 'job_test_1', tract: 'Tract A', contextNotes: 'Notes', documentIds: abstracts.map(a => a.chunkId) });
  assert(planId1 === planId2, 'Expected stable planId');
  const planId3 = computePlanId({ jobId: 'job_test_1', tract: 'Tract A', contextNotes: 'Notes', documentIds: abstracts.slice(0, 5).map(a => a.chunkId) });
  assert(planId3 !== planId1, 'Expected different planId when documents change');
  assert(plan1.segments.length >= 1, 'Expected at least one segment');
});

test('computePlanId changes when abstract content changes', () => {
  const base = { jobId: 'job_test_1', tract: 'Tract A', contextNotes: 'Notes', documentIds: ['chk_1'] };
  const planId1 = computePlanId({ ...base, abstractDigests: ['first abstract version'] });
  const planId2 = computePlanId({ ...base, abstractDigests: ['updated abstract version'] });
  assert(planId1 !== planId2, 'Expected planId to change when abstract content changes');
});

test('planJobSynthesis groups split chunks and stores source document IDs', async () => {
  const abstracts = [
    makeAbstract({
      chunkId: 'chk_split_1',
      documentId: 'doc_split',
      chunkOrder: 0,
      pageStart: 1,
      pageEnd: 10,
      sourceFilename: 'Split Source.pdf',
      abstractText: 'split abstract one',
    }),
    makeAbstract({
      chunkId: 'chk_split_2',
      documentId: 'doc_split',
      chunkOrder: 1,
      pageStart: 11,
      pageEnd: 20,
      sourceFilename: 'Split Source.pdf',
      abstractText: 'split abstract two',
    }),
    makeAbstract({
      chunkId: 'chk_single',
      documentId: 'doc_single',
      chunkOrder: 2,
      sourceFilename: 'Single Source.pdf',
      abstractText: 'single abstract',
    }),
  ];
  const store = createMemoryPhase5Store({ abstracts });

  const { plan, abstracts: plannedAbstracts } = await planJobSynthesis('job_test_1', { store });

  assert(plannedAbstracts.length === 2, `Expected 2 grouped abstracts, got ${plannedAbstracts.length}`);
  assert(plannedAbstracts[0].documentId === 'doc_split', 'Expected split document first');
  assert(plannedAbstracts[0].abstract.includes('**Pages 1-10:**'), 'Expected grouped split abstract to include first page range');
  assert(plannedAbstracts[0].abstract.includes('**Pages 11-20:**'), 'Expected grouped split abstract to include second page range');
  assert(plannedAbstracts[1].abstract === 'single abstract', 'Expected single document abstract to pass through');
  assert(plan.segments[0].documentIds.join(',') === 'doc_split,doc_single', `Expected source document IDs, got ${plan.segments[0].documentIds.join(',')}`);
});

test('planJobSynthesis rejects pending abstraction chunks', async () => {
  const store = createMemoryPhase5Store({
    abstracts: manyAbstracts(1),
    pendingChunks: [{
      chunkId: 'chk_pending',
      documentId: 'doc_pending',
      chunkOrder: 1,
      originalFilename: 'pending.pdf',
      abstractionStatus: 'processing',
    }],
  });

  let rejected = false;
  try {
    await planJobSynthesis('job_test_1', { store });
  } catch (err) {
    rejected = err.statusCode === 409 && /abstraction/i.test(err.message);
  }
  assert(rejected, 'Expected synthesis planning to reject incomplete abstraction work');
});

test('processSynthesisSegment resolves grouped abstracts by document ID', async () => {
  const store = createMemoryPhase5Store({ abstracts: [] });
  const segment = {
    id: 'seg_grouped',
    jobId: 'job_test_1',
    planId: 'plan_grouped',
    segmentIndex: 0,
    startSequenceIndex: 0,
    endSequenceIndex: 0,
    documentIds: ['doc_grouped'],
    filenames: ['Grouped Source.pdf'],
    status: 'pending',
    attemptCount: 0,
  };
  store.segments.set(segment.id, segment);

  let promptContent = '';
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    promptContent = request.messages[0].content;
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };

  const result = await processSynthesisSegment('job_test_1', segment, [{
    documentId: 'doc_grouped',
    filename: 'Grouped Source.pdf',
    abstract: 'grouped source abstract',
    chunkIds: ['chk_1', 'chk_2'],
  }], {
    store,
    workerId: 'wkr_grouped',
    singlePass: true,
  });

  assert(result.status === 'complete', `Expected grouped segment to complete, got ${result.status}`);
  assert(promptContent.includes('Grouped Source.pdf'), 'Expected grouped source filename in synthesis prompt');
  assert(promptContent.includes('grouped source abstract'), 'Expected grouped abstract in synthesis prompt');
});

test('processSynthesisSegment resolves legacy chunk IDs against grouped chunkIds', async () => {
  const store = createMemoryPhase5Store({ abstracts: [] });
  const segment = {
    id: 'seg_legacy_chunk',
    jobId: 'job_test_1',
    planId: 'plan_legacy_chunk',
    segmentIndex: 0,
    startSequenceIndex: 0,
    endSequenceIndex: 0,
    documentIds: ['chk_legacy_1'],
    filenames: ['Grouped Legacy.pdf'],
    status: 'pending',
    attemptCount: 0,
  };
  store.segments.set(segment.id, segment);

  let promptContent = '';
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    promptContent = request.messages[0].content;
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };

  const result = await processSynthesisSegment('job_test_1', segment, [{
    id: 'doc_legacy',
    documentId: 'doc_legacy',
    filename: 'Grouped Legacy.pdf',
    abstract: 'legacy grouped abstract',
    chunkIds: ['chk_legacy_1', 'chk_legacy_2'],
  }], {
    store,
    workerId: 'wkr_legacy',
    singlePass: true,
  });

  assert(result.status === 'complete', `Expected legacy chunk segment to complete, got ${result.status}`);
  assert(promptContent.includes('legacy grouped abstract'), 'Expected grouped abstract resolved by legacy chunk ID');
});

test('processSynthesisSegment deduplicates legacy chunk IDs from one grouped document', async () => {
  const store = createMemoryPhase5Store({ abstracts: [] });
  const segment = {
    id: 'seg_legacy_duplicate_chunks',
    jobId: 'job_test_1',
    planId: 'plan_legacy_duplicate_chunks',
    segmentIndex: 0,
    startSequenceIndex: 0,
    endSequenceIndex: 1,
    documentIds: ['chk_legacy_1', 'chk_legacy_2'],
    filenames: ['Grouped Legacy.pdf', 'Grouped Legacy.pdf'],
    status: 'pending',
    attemptCount: 0,
  };
  store.segments.set(segment.id, segment);

  let promptContent = '';
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    promptContent = request.messages[0].content;
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };

  const result = await processSynthesisSegment('job_test_1', segment, [{
    id: 'doc_legacy',
    documentId: 'doc_legacy',
    filename: 'Grouped Legacy.pdf',
    abstract: 'legacy grouped abstract',
    chunkIds: ['chk_legacy_1', 'chk_legacy_2'],
  }], {
    store,
    workerId: 'wkr_legacy_dedupe',
    singlePass: true,
  });

  assert(result.status === 'complete', `Expected legacy chunk segment to complete, got ${result.status}`);
  assert((promptContent.match(/legacy grouped abstract/g) || []).length === 1, 'Expected grouped abstract to appear once');
  assert(!/Document 2:\s+Grouped Legacy\.pdf/.test(promptContent), 'Expected no duplicate document heading for the same grouped source');
});

test('Single-pass synthesis: ≤50 ok abstracts → one synthesis call yields title opinion', async () => {
  const abstracts = manyAbstracts(5);
  const store = createMemoryPhase5Store({ abstracts });
  let calls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    calls += 1;
    assert(request.system === SYNTHESIS_PROMPT, 'Single-pass should use SYNTHESIS_PROMPT');
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 800 } };
  };
  const result = await processSynthesisJob('job_test_1', { store });
  assert(calls === 1, `Expected one model call, got ${calls}`);
  assert(result.result?.finalTitleOpinion.includes('CHAIN OF TITLE'), 'Expected stored final opinion');
  assert(result.result.status === 'complete', `Expected complete status, got ${result.result.status}`);
  const job = await store.getJob('job_test_1');
  assert(job.status === 'complete', `Expected job complete, got ${job.status}`);
});

test('SYNTHESIS_PROMPT uses table format for chain of title', () => {
  assert(
    SYNTHESIS_PROMPT.includes('## CHAIN OF TITLE'),
    'SYNTHESIS_PROMPT must include CHAIN OF TITLE heading',
  );
  assert(
    /\| # \| Date \| Doc Type \| Recording Ref \| Grantor \| Grantee \| Interest Conveyed \| Running Balance \| Flags \|/.test(SYNTHESIS_PROMPT),
    'SYNTHESIS_PROMPT must include the full chain-of-title table header',
  );
  assert(
    SYNTHESIS_PROMPT.includes('Reconciled Interest'),
    'SYNTHESIS_PROMPT must include Reconciled Interest column',
  );
  assert(
    SYNTHESIS_PROMPT.includes('AI-assisted analytical aid'),
    'SYNTHESIS_PROMPT must include the AI-disclaimer text verbatim',
  );
});

test('Synthesis segment stale worker cannot overwrite a reclaimed segment', async () => {
  const abstracts = manyAbstracts(1);
  const store = createMemoryPhase5Store({ abstracts, enforceWorkerLease: true });
  const { plan } = await planJobSynthesis('job_test_1', { store });
  const segment = plan.segments[0];
  let raced = false;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    if (!raced) {
      raced = true;
      const current = store.segments.get(segment.id);
      store.segments.set(segment.id, {
        ...current,
        status: 'complete',
        summaryText: goodFinalOpinion('new worker result'),
        workerId: null,
        leaseExpiresAt: null,
        completedAt: new Date().toISOString(),
      });
    }
    return { text: goodFinalOpinion('stale worker result'), model: 'claude-sonnet-5', usage: {} };
  };

  const result = await processSynthesisSegment('job_test_1', segment, abstracts, {
    store,
    workerId: 'wkr_old',
    singlePass: true,
    config: { maxAttempts: 1 },
  });

  const finalSegment = (await store.listSynthesisSegments('job_test_1', plan.planId))[0];
  assert(result.status === 'stale', `Expected stale segment writer to be skipped, got ${result.status}`);
  assert(finalSegment.summaryText.includes('new worker result'), 'Expected newer segment summary to remain intact');
});

test('Invalid single-pass model output fails instead of persisting a complete result', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: 'too short',
    model: 'claude-sonnet-5',
    usage: {},
  });

  const result = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 1 },
  });

  assert(result.result?.status === 'failed', `Expected invalid output to save failed result, got ${result.result?.status}`);
  assert(!result.result.finalTitleOpinion, 'Expected invalid final opinion not to be persisted');
  const segments = await store.listSynthesisSegments('job_test_1', result.planId);
  assert(segments[0].status === 'failed', `Expected segment failed, got ${segments[0].status}`);
  assert(segments[0].errorType === 'validation_failed', `Expected validation_failed, got ${segments[0].errorType}`);
});

test('Multi-segment: 250 abstracts → segments + merge with checkpoints written', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  const previousChunkSize = process.env.SYNTHESIS_CHUNK_SIZE;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  process.env.SYNTHESIS_CHUNK_SIZE = '120';
  const abstracts = manyAbstracts(250);
  const store = createMemoryPhase5Store({ abstracts });
  let segmentCalls = 0;
  let mergeCalls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      segmentCalls += 1;
      return { text: goodSegmentSummary(segmentCalls - 1), model: 'claude-sonnet-5', usage: { input_tokens: 500, output_tokens: 400 } };
    }
    if (request.system === SYNTHESIS_PROMPT) {
      mergeCalls += 1;
      return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: { input_tokens: 800, output_tokens: 1200 } };
    }
    throw new Error('unexpected system prompt');
  };
  const result = await processSynthesisJob('job_test_1', { store, budgetMs: 30_000 });
  assert(segmentCalls === 3, `Expected 3 partial syntheses for 250/120, got ${segmentCalls}`);
  assert(mergeCalls === 1, `Expected one final merge call, got ${mergeCalls}`);
  const segments = await store.listSynthesisSegments('job_test_1');
  assert(segments.length === 3, `Expected 3 segments stored, got ${segments.length}`);
  assert(segments.every(s => s.status === 'complete'), 'Expected all segments complete');
  assert(result.result?.status === 'complete', `Expected complete status, got ${result.result?.status}`);
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
  if (previousChunkSize === undefined) delete process.env.SYNTHESIS_CHUNK_SIZE;
  else process.env.SYNTHESIS_CHUNK_SIZE = previousChunkSize;
});

test('Final merge claim lease exceeds upstream model timeout by default', async () => {
  const abstracts = manyAbstracts(120);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'claude-sonnet-5', usage: {} };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };

  await processSynthesisJob('job_test_1', { store, budgetMs: 30_000 });

  const defaultModelTimeoutMs = 240_000;
  assert(store.__lastMergeLeaseMs() > defaultModelTimeoutMs, `Expected merge lease ${store.__lastMergeLeaseMs()} to exceed model timeout ${defaultModelTimeoutMs}`);
});

test('Final merge honors single-writer claim and skips merge when claim is unavailable', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  const abstracts = manyAbstracts(250);
  const store = createMemoryPhase5Store({ abstracts, mergeClaimResult: false });
  let segmentCalls = 0;
  let mergeCalls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      segmentCalls += 1;
      return { text: goodSegmentSummary(segmentCalls - 1), model: 'claude-sonnet-5', usage: {} };
    }
    mergeCalls += 1;
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };

  const result = await processSynthesisJob('job_test_1', { store, budgetMs: 30_000 });

  assert(store.__mergeClaimCalls() >= 1, 'Expected final merge claim to be attempted');
  assert(mergeCalls === 0, `Expected no merge call without claim, got ${mergeCalls}`);
  assert(!result.result, 'Expected no final result when merge claim is unavailable');
  assert(result.hasMore === true, 'Expected caller to keep polling when another worker owns final merge');
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
});

test('Final merge error persists failed result instead of leaving no-result terminal state', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  const abstracts = manyAbstracts(250);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'claude-sonnet-5', usage: {} };
    }
    const err = new Error('merge provider failure');
    err.status = 500;
    throw err;
  };

  const result = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 1 },
  });

  assert(result.result?.status === 'failed', `Expected failed result, got ${result.result?.status}`);
  assert(result.result.warnings.some(w => /final_merge_failed/i.test(w)), `Expected final merge warning, got ${JSON.stringify(result.result?.warnings)}`);
  assert(result.hasMore === false, 'Expected terminal failed result rather than polling a no-result state');
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
});

test('Partial job: failed abstract omitted; warnings list excluded documents', async () => {
  const abstracts = manyAbstracts(3);
  const failedChunks = [{
    chunkId: 'chk_fail',
    documentId: 'doc_fail',
    chunkOrder: 3,
    originalFilename: 'missing.pdf',
    errorType: 'provider_error',
    errorMessage: 'failed during abstraction',
  }];
  const store = createMemoryPhase5Store({ abstracts, failedChunks });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const result = await processSynthesisJob('job_test_1', { store });
  assert(result.result?.status === 'partial_failed', `Expected partial_failed, got ${result.result?.status}`);
  assert(result.result.failedDocuments.some(f => f.chunkId === 'chk_fail'), 'Expected failed chunk listed');
  assert(result.result.warnings.some(w => /excluded/i.test(w)), `Expected exclusion warning, got ${JSON.stringify(result.result.warnings)}`);
});

test('Split-degraded documents produce final result warnings even when all chunks succeed', async () => {
  const abstracts = [
    makeAbstract({
      chunkId: 'chk_split_left',
      documentId: 'doc_deed',
      chunkOrder: 0,
      originalFilename: 'Deed (pp 1-2).pdf',
      splitFrom: 'Deed.pdf',
      splitParentChunkId: 'chk_parent',
      splitReason: 'payload_too_large',
      pageStart: 1,
      pageEnd: 2,
      abstractText: 'DOC TYPE: Deed\nGRANTOR: A\nGRANTEE: B\nFRACTION CONVEYED: 1/2',
    }),
    makeAbstract({
      chunkId: 'chk_split_right',
      documentId: 'doc_deed',
      chunkOrder: 0,
      originalFilename: 'Deed (pp 3-4).pdf',
      splitFrom: 'Deed.pdf',
      splitParentChunkId: 'chk_parent',
      splitReason: 'payload_too_large',
      pageStart: 3,
      pageEnd: 4,
      abstractText: 'DOC TYPE: Deed\nGRANTOR: A\nGRANTEE: B\nFRACTION CONVEYED: 1/2',
    }),
  ];
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const result = await processSynthesisJob('job_test_1', { store });

  assert(result.result?.status === 'complete', `Expected complete result, got ${result.result?.status}`);
  assert(result.result.failedDocuments.length === 0, 'Expected no failed documents');
  assert(result.result.warnings.some(w => /page-range segments/i.test(w) && /Deed\.pdf/.test(w)), `Expected split degradation warning, got ${JSON.stringify(result.result.warnings)}`);
  assert(result.result.warnings.some(w => /clause continuity|legal descriptions|exhibits/i.test(w)), 'Expected legal continuity warning language');
  assert(!result.result.warnings.some(w => /instrument separation/i.test(w)), 'Split warning should not mention multi-instrument separation');
});

test('Segment timeout triggers binary split retry', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  const abstracts = manyAbstracts(250);
  const store = createMemoryPhase5Store({ abstracts });
  let segmentCalls = 0;
  let timeoutTriggered = false;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      segmentCalls += 1;
      if (!timeoutTriggered) {
        timeoutTriggered = true;
        const err = new Error('Timeout error (HTTP 504): synthetic test');
        err.status = 504;
        throw err;
      }
      return { text: goodSegmentSummary(segmentCalls - 1), model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const result = await processSynthesisJob('job_test_1', { store, budgetMs: 30_000 });
  assert(timeoutTriggered, 'Expected a 504 to be issued');
  assert(result.result?.status === 'complete', `Expected complete after split, got ${result.result?.status}`);
  assert(segmentCalls > 2, `Expected extra calls from binary split; saw ${segmentCalls}`);
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
});

test('A context-window stop on the opinion does not split into a second billable opinion call', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  try {
    for (const abstractCount of [4, 250]) {
      const store = createMemoryPhase5Store({ abstracts: manyAbstracts(abstractCount) });
      let opinionCalls = 0;
      globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
        if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
          return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
        }
        if (request.system === SYNTHESIS_PROMPT) opinionCalls += 1;
        return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {}, stopReason: 'model_context_window_exceeded' };
      };
      await processSynthesisJob('job_test_1', { store, budgetMs: 30_000 }).catch(() => {});
      assert(opinionCalls === 1, `Expected one opinion call for ${abstractCount} abstracts, got ${opinionCalls}`);
    }
  } finally {
    if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
    else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
  }
});

test('Merge too large triggers tree merge of segment summaries', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  const previousCompaction = process.env.SYNTHESIS_COMPACTION_ENABLED;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  process.env.SYNTHESIS_COMPACTION_ENABLED = 'false';
  const abstracts = manyAbstracts(250);
  const store = createMemoryPhase5Store({ abstracts });
  let treeMergeCalls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      const userText = request.messages[0].content;
      if (/Merge these two adjacent partial chain-of-title segments/.test(userText)) {
        treeMergeCalls += 1;
        return {
          text: 'consolidated segment summary ' + treeMergeCalls + '\nChain summary preserved across segments.' + 'x'.repeat(220),
          model: 'claude-sonnet-5',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      }
      const big = 'a'.repeat(5_000_000);
      return { text: 'CHAIN big section ' + big, model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const result = await processSynthesisJob('job_test_1', { store, budgetMs: 30_000 });
  assert(treeMergeCalls > 0, `Expected tree-merge to run, got ${treeMergeCalls}`);
  assert(result.result?.status === 'complete', `Expected complete after tree merge, got ${result.result?.status}`);
  assert(result.result.warnings.some(w => w === 'merge_tree_applied'), `Expected merge_tree_applied warning, got ${JSON.stringify(result.result.warnings)}`);
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
  if (previousCompaction === undefined) delete process.env.SYNTHESIS_COMPACTION_ENABLED;
  else process.env.SYNTHESIS_COMPACTION_ENABLED = previousCompaction;
});

test('Resume: completed segments are not re-run on a second process pass', async () => {
  const previousMulti = process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  const previousBulk = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = 'true';
  process.env.BULK_JOB_MIN_ABSTRACTS = '50';
  try {
    const abstracts = manyAbstracts(120);
    const store = createMemoryPhase5Store({ abstracts });
    let pass = 0;
    let totalCalls = 0;
    globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
      totalCalls += 1;
      if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
        if (pass === 0 && totalCalls >= 2) {
          const err = new Error('synthetic worker crash');
          err.status = 500;
          throw err;
        }
        return { text: goodSegmentSummary(totalCalls), model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } };
      }
      return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: { input_tokens: 1, output_tokens: 1 } };
    };
    await processSynthesisJob('job_test_1', { store, budgetMs: 30_000, config: { maxAttempts: 1, chunkSize: 30 } }).catch(() => {});
    const after1 = await store.listSynthesisSegments('job_test_1');
    const completedAfter1 = after1.filter(s => s.status === 'complete').length;
    assert(after1.length > 1, `Expected a multi-segment plan, got ${after1.length} segment(s)`);
    assert(completedAfter1 >= 1 && completedAfter1 < after1.length, 'Expected the crash to leave some segments complete and some failed');
    const currentPlanId = await store.getCurrentSynthesisPlanId('job_test_1');
    await store.resetFailedSynthesisSegments('job_test_1', currentPlanId);
    pass = 1;
    const callsBeforePass2 = totalCalls;
    await processSynthesisJob('job_test_1', { store, budgetMs: 30_000, config: { chunkSize: 30 } });
    const callsAfterPass2 = totalCalls;
    const segmentsCount = (await store.listSynthesisSegments('job_test_1')).length;
    assert(callsAfterPass2 - callsBeforePass2 <= segmentsCount, `Expected at most ${segmentsCount} model calls in pass 2, got ${callsAfterPass2 - callsBeforePass2}`);
    const finalSegments = await store.listSynthesisSegments('job_test_1');
    assert(finalSegments.every(s => s.status === 'complete'), 'Expected all segments complete after resume');
  } finally {
    if (previousMulti === undefined) delete process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
    else process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = previousMulti;
    if (previousBulk === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
    else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulk;
  }
});

test('Synthesis retryable errors schedule durable retry_wait instead of terminal failure', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  let calls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    calls += 1;
    const err = new Error('rate limit');
    err.status = 429;
    err.retryAfterMs = 60_000;
    throw err;
  };

  const result = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 2 },
  });
  const segments = await store.listSynthesisSegments('job_test_1');

  assert(calls === 1, `Expected one model call before durable backoff, got ${calls}`);
  assert(result.retryScheduledInBatch === 1, `Expected one retry_wait segment, got ${result.retryScheduledInBatch}`);
  assert(segments[0].status === 'retry_wait', `Expected segment retry_wait, got ${segments[0].status}`);
  assert(!result.result, 'Retry-waiting synthesis should not persist a terminal result');
});

test('Synthesis retry_wait honors an HTTP-date Retry-After', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  const markRetryWait = store.markSynthesisSegmentRetryWait.bind(store);
  let retryAtIso = null;
  store.markSynthesisSegmentRetryWait = (jobId, segmentId, failure) => {
    retryAtIso = failure.retryAtIso;
    return markRetryWait(jobId, segmentId, failure);
  };
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    throw Object.assign(new Error('rate limit'), { status: 429, retryAfter: new Date(Date.now() + 60_000).toUTCString() });
  };

  const started = Date.now();
  await processSynthesisJob('job_test_1', { store, budgetMs: 30_000, config: { maxAttempts: 2 } });
  const waitMs = Date.parse(retryAtIso) - started;
  assert(waitMs > 50_000, `Expected the retry to wait for the Retry-After date (~60s), got ${waitMs}ms`);
});

test('Synthesis retryable errors stop at maxAttempts across polls', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  const markRetryWait = store.markSynthesisSegmentRetryWait.bind(store);
  store.markSynthesisSegmentRetryWait = (jobId, segmentId, failure) => markRetryWait(jobId, segmentId, { ...failure, retryAtIso: new Date(0).toISOString() });
  let calls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    calls += 1;
    throw Object.assign(new Error('rate limit'), { status: 429 });
  };

  for (let poll = 0; poll < 5; poll++) {
    await processSynthesisJob('job_test_1', { store, budgetMs: 30_000, config: { maxAttempts: 2 } });
  }
  const [segment] = await store.listSynthesisSegments('job_test_1');

  assert(calls === 2, `Expected 2 model calls with maxAttempts 2, got ${calls}`);
  assert(segment.status === 'failed', `Expected segment failed after its attempt budget, got ${segment.status}`);
});

test('Memory synthesis claims admit only pending, due retries, or expired processing', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  const { plan } = await planJobSynthesis('job_test_1', { store });
  const segmentId = plan.segments[0].id;
  const original = store.segments.get(segmentId);
  const future = new Date(Date.now() + 60_000).toISOString();
  const expired = new Date(0).toISOString();
  for (const [patch, workerId, accepted] of [
    [{ status: 'pending' }, 'wkr_next', true],
    [{ status: 'retry_wait', retryAt: null }, 'wkr_next', true],
    [{ status: 'retry_wait', retryAt: expired }, 'wkr_next', true],
    [{ status: 'retry_wait', retryAt: future }, 'wkr_next', false],
    [{ status: 'processing', leaseExpiresAt: null }, 'wkr_next', true],
    [{ status: 'processing', leaseExpiresAt: expired }, 'wkr_next', true],
    [{ status: 'processing', leaseExpiresAt: future }, 'wkr_next', false],
    [{ status: 'processing', leaseExpiresAt: future }, 'wkr_current', false],
    [{ status: 'complete' }, 'wkr_next', false],
    [{ status: 'failed' }, 'wkr_next', false],
  ]) {
    const row = { ...original, ...patch, workerId: 'wkr_current', attemptCount: 2 };
    store.segments.set(segmentId, row);
    const claim = await store.claimSynthesisSegment('job_test_1', segmentId, { workerId, leaseMs: 1001 });
    assert(Boolean(claim) === accepted, `Expected ${patch.status}/${patch.retryAt || patch.leaseExpiresAt}/${workerId} claim accepted=${accepted}`);
    if (accepted) {
      assert(claim.attemptCount === 3 && claim.workerId === workerId, 'Expected one claim attempt owned by the new worker');
      assert(Date.parse(claim.leaseExpiresAt) - Date.parse(claim.claimedAt) === 2000, 'Expected leases rounded up to whole seconds');
      assert(claim.retryAt === null, 'Expected a claimed retry to clear its due time');
    } else {
      assert(store.segments.get(segmentId) === row, 'Rejected claims must not mutate the row');
    }
  }
  store.segments.set(segmentId, original);
  assert(await store.claimSynthesisSegment('job_other', segmentId) === null, 'Expected wrong-job claims rejected');
  assert(await store.claimSynthesisSegment('job_test_1', 'seg_missing') === null, 'Expected missing-segment claims rejected');
});

test('Synthesis segment reclaimed past maxAttempts fails without a model call', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  const { plan } = await planJobSynthesis('job_test_1', { store });
  const segmentId = plan.segments[0].id;
  const first = await store.claimSynthesisSegment('job_test_1', segmentId, { workerId: 'wkr_dead_1', leaseMs: 1 });
  assert(Date.parse(first.leaseExpiresAt) - Date.parse(first.claimedAt) === 1000, 'Expected the minimum one-second lease');
  assert(await store.claimSynthesisSegment('job_test_1', segmentId, { workerId: 'wkr_other', leaseMs: 1 }) === null,
    'A different worker must not claim a live lease');
  store.segments.get(segmentId).leaseExpiresAt = new Date(0).toISOString();
  const second = await store.claimSynthesisSegment('job_test_1', segmentId, { workerId: 'wkr_dead_2', leaseMs: 1 });
  assert(second?.attemptCount === 2, 'Expected the second attempt only after lease expiry');
  store.segments.get(segmentId).leaseExpiresAt = new Date(0).toISOString();
  let calls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    calls += 1;
    throw new Error('should not be called');
  };

  await processSynthesisJob('job_test_1', { store, budgetMs: 30_000, config: { maxAttempts: 2 } });
  const [segment] = await store.listSynthesisSegments('job_test_1');

  assert(calls === 0, `Expected no model call past the attempt budget, got ${calls}`);
  assert(segment.status === 'failed' && segment.errorType === 'max_attempts', `Expected max_attempts failure, got ${segment.status}/${segment.errorType}`);
});

test('Retry synthesis resets the segment attempt budget', () => {
  const source = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  const start = source.indexOf('async resetFailedSynthesisSegments(');
  const body = source.slice(start, source.indexOf('\n    async ', start + 1));
  assert(body.includes('attempt_count = 0'), 'resetFailedSynthesisSegments must reset attempt_count');
});

test('Postgres segment lease renewal only extends a row the caller still owns', () => {
  const source = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  const start = source.indexOf('async renewSynthesisSegmentLease(');
  assert(start > 0, 'renewSynthesisSegmentLease must exist on the Postgres store');
  const body = source.slice(start, source.indexOf('\n    async ', start + 1));
  assert(body.includes("status = 'processing'"), 'renewal must require a processing row');
  assert(body.includes('worker_id = ${options.workerId'), 'renewal must require the same worker');
  assert(body.includes('lease_expires_at = now() + make_interval'), 'renewal must push the lease forward');
  assert(!body.includes('attempt_count'), 'renewal must not spend an attempt');
});

test('Mixed synthesis segment failures persist partial_failed result instead of stranding the job', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(2) });
  let partialCalls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      partialCalls += 1;
      if (partialCalls === 1) {
        return { text: goodSegmentSummary(0), model: 'claude-sonnet-5', usage: {} };
      }
      const err = new Error('bad segment');
      err.status = 400;
      throw err;
    }
    return { text: goodFinalOpinion('One synthesis segment failed.'), model: 'claude-sonnet-5', usage: {} };
  };

  const result = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { chunkSize: 1, maxAttempts: 1 },
  });

  assert(result.result?.status === 'partial_failed', `Expected partial_failed result, got ${result.result?.status}`);
  assert(result.result.finalTitleOpinion.includes('CHAIN OF TITLE'), 'Expected a persisted degraded final opinion');
  assert(result.result.warnings.some(w => /segment_2_failed/i.test(w)), `Expected failed segment warning, got ${JSON.stringify(result.result.warnings)}`);
  assert(result.hasMore === false, 'Mixed terminal segment state should not report more work');
});

test('Retry synthesis clears failed result and requeues failed segments', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1), jobStatus: 'failed' });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    const err = new Error('first synthesis failed');
    err.status = 400;
    throw err;
  };
  await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 1 },
  });
  const failedResult = await store.getJobResult('job_test_1');
  assert(failedResult?.status === 'failed', 'Expected initial failed result');

  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: {},
  });
  await enqueueSynthesisJob('job_test_1', { store });
  const retry = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 1 },
  });

  assert(retry.result?.status === 'complete', `Expected retry to save complete result, got ${retry.result?.status}`);
  assert(retry.result.finalTitleOpinion.includes('CHAIN OF TITLE'), 'Expected retry to replace failed result with final opinion');
});

test('Synthesize with warnings moves partial_failed jobs to synthesizing so the worker can pick them up', async () => {
  const store = createMemoryPhase5Store({
    jobStatus: 'partial_failed',
    abstracts: manyAbstracts(2),
    failedChunks: [{
      chunkId: 'chk_failed',
      documentId: 'doc_failed',
      chunkOrder: 99,
      originalFilename: 'unreadable.pdf',
    }],
  });
  const before = await store.getJob('job_test_1');
  assert(before.status === 'partial_failed', `Expected starting status partial_failed, got ${before.status}`);
  assert(!(await store.getJobResult('job_test_1')), 'Expected no saved opinion before first synthesis');

  const snapshot = await enqueueSynthesisJob('job_test_1', { store });
  const job = await store.getJob('job_test_1');
  assert(job.status === 'synthesizing', `Expected synthesizing after enqueue from partial_failed, got ${job.status}`);
  assert(snapshot.job?.status === 'synthesizing', `Expected returned job synthesizing, got ${snapshot.job?.status}`);

  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion('Excluded one unreadable document.'),
    model: 'claude-sonnet-5',
    usage: {},
  });
  const result = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 1 },
  });
  assert(result.result?.finalTitleOpinion?.includes('CHAIN OF TITLE'), 'Expected synthesis from remaining abstracts to persist an opinion');
  assert(['complete', 'partial_failed'].includes(result.result?.status), `Expected a saved opinion status, got ${result.result?.status}`);
});

test('Synthesize with warnings does not clobber an existing partial_failed opinion', async () => {
  const store = createMemoryPhase5Store({
    jobStatus: 'partial_failed',
    abstracts: manyAbstracts(1),
    failedChunks: [{ chunkId: 'chk_failed', documentId: 'doc_failed', chunkOrder: 1, originalFilename: 'unreadable.pdf' }],
  });
  await store.saveJobResult('job_test_1', {
    planId: 'plan_existing',
    status: 'partial_failed',
    finalTitleOpinion: goodFinalOpinion('Existing opinion'),
    warnings: ['existing'],
    failedDocuments: [{ id: 'doc_failed' }],
  });
  const before = await store.getJobResult('job_test_1');
  assert(before?.finalTitleOpinion.includes('Existing opinion'), 'Expected fixture opinion to be saved');

  await enqueueSynthesisJob('job_test_1', { store });
  const job = await store.getJob('job_test_1');
  const after = await store.getJobResult('job_test_1');
  assert(job.status === 'partial_failed', `Expected existing synthesized job to stay partial_failed, got ${job.status}`);
  assert(after?.finalTitleOpinion.includes('Existing opinion'), 'Expected existing opinion to remain');
});

test('paid merge verifier rejects missing ownership, skipped authorization and ignored refusal', () => {
  const synthesis = readFileSync(join(root, 'api/_lib/synthesis.js'), 'utf8');
  const jobs = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  checkPaidMergeGuard(synthesis, jobs);
  const unowned = jobs.replace(/(async beginPaidMerge[^]*?)AND synthesis_merge_worker_id = \$\{workerId\}/, '$1');
  throws(() => checkPaidMergeGuard(synthesis, unowned), /merge ownership/);
  const skipped = synthesis.replace('await store.beginPaidMerge(', 'await store.skipGuard(');
  throws(() => checkPaidMergeGuard(skipped, jobs), /before billing/);
  const ignored = synthesis.replace('throw new Error(\'Merge already attempted', 'new Error(\'Merge already attempted');
  throws(() => checkPaidMergeGuard(ignored, jobs), /before billing/);
});

test('canceled jobs skip the final merge and save no result', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  await planJobSynthesis('job_test_1', { store });
  const realList = store.listSynthesisSegments.bind(store);
  store.listSynthesisSegments = async (...args) => {
    const list = await realList(...args);
    if (list.length && list.every(segment => segment.status === 'complete')) {
      const job = await store.getJob('job_test_1');
      await store.updateJob('job_test_1', { ...job, status: 'canceled' });
    }
    return list;
  };
  let modelCalls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    modelCalls += 1;
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };
  const out = await processSynthesisJob('job_test_1', {
    store,
    budgetMs: 30_000,
    config: { maxAttempts: 1 },
  });
  assert(out.mergeRan === false, `Expected no merge on a canceled job, got mergeRan=${out.mergeRan}`);
  assert(modelCalls === 1, `Expected only the segment model call, got ${modelCalls}`);
  assert(!(await store.getJobResult('job_test_1')), 'Expected no result saved for a canceled job');
});

test('Cancellation during synthesis stops further segment work', async () => {
  const abstracts = manyAbstracts(120);
  const store = createMemoryPhase5Store({ abstracts });
  await store.cancelJob('job_test_1', 'test cancel');
  let calls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    calls += 1;
    return { text: goodSegmentSummary(0), model: 'claude-sonnet-5', usage: {} };
  };
  let threw = false;
  try {
    await enqueueSynthesisJob('job_test_1', { store });
  } catch (err) {
    threw = err.statusCode === 409;
  }
  assert(threw, 'Expected 409 when enqueueing canceled job');
  await processSynthesisJob('job_test_1', { store }).catch(() => {});
  assert(calls === 0, `Expected zero model calls after cancel, got ${calls}`);
});

test('GET /api/jobs/:id/result returns stored title opinion via route handler', async () => {
  const abstracts = manyAbstracts(4);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: { input_tokens: 100, output_tokens: 200 },
  });
  await processSynthesisJob('job_test_1', { store });

  const res = mockRes();
  await jobsRouteHandler(mockReq('GET', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/result'), res);
  assert(res.statusCode === 200, `Expected 200, got ${res.statusCode}`);
  assert(res.body.result?.finalTitleOpinion?.includes('FINAL OWNERSHIP'), 'Expected final opinion in response');
  assert(res.body.result.status === 'complete', `Expected complete, got ${res.body.result.status}`);
});

test('Follow-up uses stored title opinion only — no raw analysis-input payloads', async () => {
  const abstracts = manyAbstracts(4);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  let observedMessages = null;
  let callCount = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    callCount += 1;
    if (callCount === 1) {
      return { text: goodFinalOpinion('Reservation noted in deed #3.'), model: 'claude-sonnet-5', usage: {} };
    }
    observedMessages = request.messages;
    return { text: 'Direct answer using only title opinion.', model: 'claude-sonnet-5', usage: {} };
  };
  await processSynthesisJob('job_test_1', { store });

  const res = mockRes();
  await jobsRouteHandler(mockReq('POST', { question: 'What does the chain say about Person 2?' }, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/followup'), res);
  assert(res.statusCode === 200, `Expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert(res.body.followup?.answer === 'Direct answer using only title opinion.', `Expected stored answer, got ${res.body.followup?.answer}`);
  const followupContent = observedMessages?.[0]?.content || '';
  assert(followupContent.includes('Completed Title Opinion'), 'Expected title opinion in follow-up prompt');
  assert(!/Document\s+\d+:\s+chk_/i.test(followupContent), 'Expected no raw analysis-input bundle in follow-up');
});

test('Follow-up rejects a max_tokens answer instead of storing it', async () => {
  const abstracts = manyAbstracts(4);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  let callCount = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    callCount += 1;
    if (callCount === 1) {
      return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {}, stopReason: 'end_turn' };
    }
    return {
      text: 'Bob owns an undivided 1/',
      model: 'claude-sonnet-5',
      usage: { input_tokens: 20, output_tokens: 8000 },
      stopReason: 'max_tokens',
    };
  };
  await processSynthesisJob('job_test_1', { store });

  const res = mockRes();
  await jobsRouteHandler(
    mockReq('POST', { question: 'Who owns the minerals?' }, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/followup'),
    res,
  );
  assert(res.statusCode === 502, `Expected 502, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert(/truncated/i.test(res.body.error || ''), `Expected truncation error, got ${res.body.error}`);
  const saved = store.listFollowupMessages
    ? await store.listFollowupMessages('job_test_1', 10)
    : store.followups || [];
  assert(saved.length === 0, `A truncated follow-up must not be stored, got ${saved.length}`);
});

test('Follow-up endpoint rejects raw payload fields', async () => {
  const abstracts = manyAbstracts(2);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  const res = mockRes();
  await jobsRouteHandler(
    mockReq('POST', { question: 'Q', abstract: 'should reject' }, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/followup'),
    res,
  );
  assert(res.statusCode === 400, `Expected 400, got ${res.statusCode}`);
  assert(/must not include raw/i.test(res.body.error), `Expected rejection message, got ${res.body.error}`);
});

test('Synthesis routes reject raw payload fields', async () => {
  const abstracts = manyAbstracts(2);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  const res = mockRes();
  await jobsRouteHandler(
    mockReq('POST', { abstractText: 'should reject' }, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/start'),
    res,
  );
  assert(res.statusCode === 400, `Expected 400, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert(/must not accept/i.test(res.body.error), `Expected raw-payload rejection, got ${res.body.error}`);
});

test('Synthesis endpoint returns 503 with fallback hint when API keys missing', async () => {
  const previousAnthropic = process.env.ANTHROPIC_API_KEY;
  const previousGemini = process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  delete globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__;
  delete globalThis.__TITLE_ANALYZER_MODEL_CLIENT__;
  const abstracts = manyAbstracts(2);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  const res = mockRes();
  await jobsRouteHandler(mockReq('POST', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/start'), res);
  assert(res.statusCode === 503, `Expected 503, got ${res.statusCode}`);
  assert(res.body.fallback === 'browser_synthesis', `Expected browser_synthesis fallback, got ${res.body.fallback}`);
  if (previousAnthropic) process.env.ANTHROPIC_API_KEY = previousAnthropic;
  else process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
  if (previousGemini) process.env.GEMINI_API_KEY = previousGemini;
  else process.env.GEMINI_API_KEY = 'test-gemini-key';
});

test('effectiveSynthesisChunkSize enlarges segments for bulk jobs', () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  const previousChunkSize = process.env.SYNTHESIS_CHUNK_SIZE;
  delete process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.SYNTHESIS_CHUNK_SIZE = '120';
  assert(effectiveSynthesisChunkSize(50, {}) === 120, 'Small jobs should use explicit SYNTHESIS_CHUNK_SIZE');
  assert(effectiveSynthesisChunkSize(150, {}) >= 200, 'Bulk jobs should use larger synthesis segments');
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
  if (previousChunkSize === undefined) delete process.env.SYNTHESIS_CHUNK_SIZE;
  else process.env.SYNTHESIS_CHUNK_SIZE = previousChunkSize;
});

test('resolveFinalSynthesisModel keeps Sonnet for final title opinions', () => {
  const previous = process.env.SYNTHESIS_MODEL;
  process.env.SYNTHESIS_MODEL = 'gemini-2.5-pro';
  assert(resolveFinalSynthesisModel() === 'claude-sonnet-5-6', 'Gemini SYNTHESIS_MODEL must not be used for final opinions');
  process.env.SYNTHESIS_MODEL = 'claude-haiku-4-5';
  assert(resolveFinalSynthesisModel() === 'claude-sonnet-5-6', 'Haiku SYNTHESIS_MODEL must not be used for final opinions');
  process.env.SYNTHESIS_MODEL = 'claude-sonnet-5-6';
  assert(resolveFinalSynthesisModel() === 'claude-sonnet-5-6', 'Sonnet 5.6 should be honored');
  if (previous) process.env.SYNTHESIS_MODEL = previous;
  else delete process.env.SYNTHESIS_MODEL;
});

test('getSynthesisConfig uses Sonnet for final merge model', () => {
  const config = getSynthesisConfig();
  assert(config.model === 'claude-sonnet-5-6', `Expected Sonnet 5.6 final model, got ${config.model}`);
});

test('resolvePartialSynthesisModel uses Gemini Helium for segment work', () => {
  const previous = process.env.SYNTHESIS_PARTIAL_MODEL;
  process.env.SYNTHESIS_PARTIAL_MODEL = 'claude-haiku-4-5';
  assert(resolvePartialSynthesisModel() === 'gemini-helium', 'Haiku partial override must fall back to Gemini Helium');
  process.env.SYNTHESIS_PARTIAL_MODEL = 'claude-sonnet-5';
  assert(resolvePartialSynthesisModel() === 'gemini-helium', 'Sonnet partial override must fall back to Gemini Helium');
  if (previous) process.env.SYNTHESIS_PARTIAL_MODEL = previous;
  else delete process.env.SYNTHESIS_PARTIAL_MODEL;
});

test('getPartialSynthesisConfig defaults to Gemini Helium for segment work', () => {
  const partial = getPartialSynthesisConfig();
  assert(partial.model === 'gemini-helium', `Expected Gemini Helium partial model, got ${partial.model}`);
  assert(partial.maxTokens === 5000, 'Partial synthesis should use the configured partial output cap');
});

test('Synthesis status lightweight poll omits full title opinion payload', async () => {
  const abstracts = manyAbstracts(4);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: {},
  });
  await processSynthesisJob('job_test_1', { store });
  const res = mockRes();
  await jobsRouteHandler(mockReq('GET', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/status'), res);
  assert(res.statusCode === 200, `Expected 200, got ${res.statusCode}`);
  assert(res.body.status.hasResult === true, 'Expected hasResult true');
  assert(!res.body.status.segments?.length, 'Lightweight status should omit segment rows');
  const detailRes = mockRes();
  await jobsRouteHandler(mockReq('GET', null, {}, { detail: 'true', id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/status?detail=true'), detailRes);
  assert(detailRes.body.status.segments?.length >= 1, 'Detail status should include segments');
});

test('Synthesis status reports segment progress and warnings', async () => {
  const abstracts = manyAbstracts(60);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'claude-sonnet-5', usage: {} };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };
  await processSynthesisJob('job_test_1', { store });
  const res = mockRes();
  await jobsRouteHandler(mockReq('GET', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/status'), res);
  assert(res.statusCode === 200, `Expected 200, got ${res.statusCode}`);
  assert(res.body.status.complete >= 1, `Expected complete segments reported, got ${res.body.status.complete}`);
  assert(res.body.status.hasResult === true, 'Expected hasResult true');
});

test('Synthesis /start enqueues quickly for the Cloud Run worker', async () => {
  const abstracts = manyAbstracts(4);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: {},
  });
  const startedAt = Date.now();
  const res = mockRes();
  await jobsRouteHandler(mockReq('POST', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/start'), res);
  const elapsed = Date.now() - startedAt;
  assert(res.statusCode === 202, `Expected 202, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert(elapsed < 2000, `Expected /synthesis/start to return quickly, took ${elapsed}ms`);
  const kickPromise = getSynthesisBackgroundPromise('job_test_1');
  assert(kickPromise, 'Expected synthesis/start to kick a bounded background batch');
  await kickPromise;
  const result = await store.getJobResult('job_test_1');
  assert(result?.finalTitleOpinion?.includes('FINAL OWNERSHIP'), 'Expected background work to save final opinion');
});

test('Cancellation during /synthesis/process returns 409 and runs no work', async () => {
  const abstracts = manyAbstracts(4);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  await store.cancelJob('job_test_1', 'test cancel');
  let calls = 0;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => {
    calls += 1;
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };
  const res = mockRes();
  await jobsRouteHandler(mockReq('POST', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/process'), res);
  assert(res.statusCode === 409, `Expected 409, got ${res.statusCode}`);
  assert(calls === 0, `Expected no model calls on canceled job, got ${calls}`);
});

test('Frontend contains server-synthesis start/poll/result hooks and browser fallback', () => {
  assert(appJs.includes('startServerSynthesis'), 'Expected server synthesis start hook');
  assert(appJs.includes('/synthesis/status'), 'Expected synthesis status polling endpoint');
  assert(appJs.includes('/synthesis/process'), 'Expected synthesis process endpoint hook');
  assert(appJs.includes('fetchServerJobResult'), 'Expected final result fetch helper');
  assert(appJs.includes('falling back to browser synthesis'), 'Expected browser fallback warning');
  assert(appJs.includes('askServerFollowup'), 'Expected server follow-up hook');
  assert(appJs.includes('hierarchicalSynthesis'), 'Expected browser fallback synthesis preserved');
});

test('buildFollowupMessages keeps the full opinion after dropping the last history turn', () => {
  const opinion = 'Full opinion detail. '.repeat(100);
  const { messages, truncationWarning } = buildFollowupMessages({
    question: 'Who owns the minerals?',
    finalTitleOpinion: opinion,
    recentTurns: [{ question: 'Earlier question', answer: 'Earlier answer. '.repeat(2000) }],
    configOverrides: { requestEnvelopeSafeBytes: 10_000, followupHistoryTurns: 1 },
  });
  assert(truncationWarning === null, 'Expected no truncation after dropping the last history turn');
  assert(messages[0].content.includes(opinion), 'Expected the full opinion to remain');
  assert(!messages[0].content.includes('Earlier question'), 'Expected the last history turn to be dropped');
});

test('buildFollowupMessages prefers full title opinion + recent turns and truncates when oversized', () => {
  const recent = Array.from({ length: 8 }, (_, i) => ({ question: `q${i}`, answer: `a${i}` }));
  const { messages, truncationWarning } = buildFollowupMessages({
    question: 'final question',
    finalTitleOpinion: 'Opinion content.',
    recentTurns: recent,
  });
  const config = getSynthesisConfig({});
  const bytes = estimateRequestBytes(config.model, config.maxTokens, SYNTHESIS_PROMPT, messages);
  assert(bytes <= config.requestEnvelopeSafeBytes, 'Expected follow-up below safe envelope');
  assert(messages[0].content.includes('Opinion content.'), 'Expected opinion included');
  assert(messages[0].content.includes('final question'), 'Expected current question included');
  assert(!truncationWarning, 'Did not expect truncation for small opinion');
  const big = 'x'.repeat(14_000_000);
  const oversized = buildFollowupMessages({
    question: 'q',
    finalTitleOpinion: big,
    recentTurns: [],
  });
  const bytesOver = estimateRequestBytes(config.model, config.maxTokens, SYNTHESIS_PROMPT, oversized.messages);
  assert(bytesOver <= config.requestEnvelopeSafeBytes, 'Expected truncated follow-up below safe envelope');
  assert(oversized.truncationWarning, 'Expected truncation warning on oversized opinion');
});

test('Synthesis /process drains next batch and reports result for the route', async () => {
  const abstracts = manyAbstracts(5);
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async () => ({
    text: goodFinalOpinion(),
    model: 'claude-sonnet-5',
    usage: { input_tokens: 100, output_tokens: 200 },
  });
  const res = mockRes();
  await jobsRouteHandler(mockReq('POST', null, {}, { id: 'job_test_1' }, '/api/jobs/job_test_1/synthesis/process'), res);
  assert(res.statusCode === 200, `Expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert(res.body.result?.status === 'complete', `Expected complete after process, got ${res.body.result?.status}`);
  assert(res.body.hasMore === false, 'Expected no more work after batch drain');
});

test('summarizeSynthesisWarningFlags extracts repair and merge flags', () => {
  const flags = summarizeSynthesisWarningFlags([
    'segment_1:repair_retry',
    'merge_tree_applied',
    'final_validation_failed: missing section',
  ]);
  assert(flags.includes('repair_retry'), 'Expected repair_retry flag');
  assert(flags.includes('merge_tree_applied'), 'Expected merge_tree_applied flag');
  assert(flags.includes('final_validation_failed'), 'Expected final_validation_failed flag');
});

test('buildSynthesisMetricsEvent includes event name and timestamp', () => {
  const event = buildSynthesisMetricsEvent({ event: 'synthesis_merge_complete', jobId: 'job_test_1' });
  assert(event.event === 'synthesis_merge_complete', 'Expected event name');
  assert(typeof event.ts === 'string' && event.ts.includes('T'), 'Expected ISO timestamp');
});

test('resolveSynthesisBatchLimit defaults to 4 and honors SYNTHESIS_BATCH_LIMIT', () => {
  const previous = process.env.SYNTHESIS_BATCH_LIMIT;
  delete process.env.SYNTHESIS_BATCH_LIMIT;
  assert(resolveSynthesisBatchLimit() === 4, 'Expected default synthesis batch limit of 4');
  assert(resolveSynthesisBatchLimit({ batchLimit: 8 }) === 8, 'Expected explicit batchLimit override');
  process.env.SYNTHESIS_BATCH_LIMIT = '8';
  assert(resolveSynthesisBatchLimit() === 8, 'Expected env SYNTHESIS_BATCH_LIMIT=8');
  if (previous === undefined) delete process.env.SYNTHESIS_BATCH_LIMIT;
  else process.env.SYNTHESIS_BATCH_LIMIT = previous;
});

test('processSynthesisBatch claims up to configured batchLimit ready segments per pass', async () => {
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  const abstracts = manyAbstracts(250);
  let maxReadyLimit = 0;
  const store = createMemoryPhase5Store({ abstracts });
  const originalListReady = store.listReadySynthesisSegments.bind(store);
  store.listReadySynthesisSegments = async (jobId, planId, limit = 4) => {
    maxReadyLimit = Math.max(maxReadyLimit, limit);
    return originalListReady(jobId, planId, limit);
  };
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };
  await processSynthesisBatch('job_test_1', { store, budgetMs: 5_000, batchLimit: 8 });
  assert(maxReadyLimit === 8, `Expected batch limit 8, saw ${maxReadyLimit}`);
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
});

test('synthesisStreamEnabled respects env and option overrides', () => {
  const previous = process.env.SYNTHESIS_STREAM_ENABLED;
  delete process.env.SYNTHESIS_STREAM_ENABLED;
  assert(synthesisStreamEnabled() === false, 'Expected streaming disabled by default');
  process.env.SYNTHESIS_STREAM_ENABLED = 'true';
  assert(synthesisStreamEnabled() === true, 'Expected streaming enabled from env');
  assert(synthesisStreamEnabled({ streamFinalOpinion: false }) === false, 'Expected option override off');
  if (previous === undefined) delete process.env.SYNTHESIS_STREAM_ENABLED;
  else process.env.SYNTHESIS_STREAM_ENABLED = previous;
});

test('final merge writes streaming preview during Sonnet merge when enabled', async () => {
  const previousStream = process.env.SYNTHESIS_STREAM_ENABLED;
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.SYNTHESIS_STREAM_ENABLED = 'true';
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  const abstracts = manyAbstracts(250);
  let maxPreviewBytes = 0;
  let streamCalled = false;
  const store = createMemoryPhase5Store({ abstracts });
  const originalSetPreview = store.setSynthesisPreview.bind(store);
  store.setSynthesisPreview = async (...args) => {
    const preview = await originalSetPreview(...args);
    maxPreviewBytes = Math.max(maxPreviewBytes, preview.bytesReceived || 0);
    return preview;
  };
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
    }
    if (request.stream) {
      streamCalled = true;
      if (request.onDelta) {
        await request.onDelta('## CHAIN', '## CHAIN');
        await request.onDelta(' OF TITLE\n', '## CHAIN OF TITLE\n');
      }
      return {
        text: goodFinalOpinion(),
        model: 'claude-sonnet-5',
        usage: { input_tokens: 10, output_tokens: 20 },
        timeToFirstDeltaMs: 12,
      };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };
  const batch = await processSynthesisJob('job_test_1', { store, budgetMs: 60_000, batchLimit: 8 });
  assert(streamCalled, 'Expected streaming final merge call');
  assert(maxPreviewBytes > 0, 'Expected preview bytes while streaming');
  assert(batch.result?.finalTitleOpinion, 'Expected saved final opinion after streamed merge');
  if (previousStream === undefined) delete process.env.SYNTHESIS_STREAM_ENABLED;
  else process.env.SYNTHESIS_STREAM_ENABLED = previousStream;
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
});

test('merge recovers a completed preview after a lost save without re-running Sonnet', async () => {
  const prevStream = process.env.SYNTHESIS_STREAM_ENABLED;
  const prevBulk = process.env.BULK_JOB_MIN_ABSTRACTS;
  const prevCompact = process.env.SYNTHESIS_COMPACTION_ENABLED;
  process.env.SYNTHESIS_STREAM_ENABLED = 'true';
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  process.env.SYNTHESIS_COMPACTION_ENABLED = 'false';
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(250) });

  let mergeCalls = 0;
  const opinion = goodFinalOpinion('Recovered merge output.');
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
    }
    mergeCalls += 1;
    if (request.onDelta) await request.onDelta(opinion, opinion);
    return { text: opinion, model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20 }, timeToFirstDeltaMs: 5 };
  };

  const realSave = store.saveJobResult.bind(store);
  let saveAttempts = 0;
  store.saveJobResult = async (...args) => {
    saveAttempts += 1;
    if (saveAttempts === 1) return null;
    return realSave(...args);
  };
  await processSynthesisJob('job_test_1', { store, budgetMs: 60_000, batchLimit: 8 });
  assert(mergeCalls === 1, `Expected exactly one Sonnet merge on the first pass, got ${mergeCalls}`);
  assert((await store.getSynthesisPreview('job_test_1')).complete === true, 'Expected a completed preview after the crashed first pass');
  assert((await store.getJobResult('job_test_1')) === null, 'Expected no saved result after the crashed first pass');

  const mergeCallsBefore = mergeCalls;
  await processSynthesisJob('job_test_1', { store, budgetMs: 60_000, batchLimit: 8 });
  assert(mergeCalls === mergeCallsBefore, `Expected NO additional Sonnet merge on recovery, got ${mergeCalls - mergeCallsBefore}`);
  const saved = await store.getJobResult('job_test_1');
  assert(saved && saved.finalTitleOpinion.includes('Recovered merge output.'), 'Expected the recovered preview text saved as the result');
  assert(saved.warnings.some(w => /merge_recovered/.test(w)), `Expected a merge_recovered warning, got ${JSON.stringify(saved?.warnings)}`);

  if (prevStream === undefined) delete process.env.SYNTHESIS_STREAM_ENABLED; else process.env.SYNTHESIS_STREAM_ENABLED = prevStream;
  if (prevBulk === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS; else process.env.BULK_JOB_MIN_ABSTRACTS = prevBulk;
  if (prevCompact === undefined) delete process.env.SYNTHESIS_COMPACTION_ENABLED; else process.env.SYNTHESIS_COMPACTION_ENABLED = prevCompact;
});

test('a stale merge writer cannot republish a recoverable preview after a re-plan', async () => {
  const { runInNewContext } = await import('node:vm');
  const synthesisSource = readFileSync(join(root, 'api/_lib/synthesis.js'), 'utf8');
  const writerStart = synthesisSource.indexOf('function createPreviewWriter(');
  const writerEnd = synthesisSource.indexOf('\nexport function logSynthesisMetrics', writerStart);
  const createWriter = runInNewContext(`${synthesisSource.slice(writerStart, writerEnd)}; createPreviewWriter;`, { Date });
  const jobsSource = readFileSync(join(root, 'api/_lib/jobs.js'), 'utf8');
  let activePlan = 'plan_old';
  let activeWorker = 'worker_old';
  let preview = null;
  const sql = async (strings, ...values) => {
    for (const [column, expected] of [['synthesis_plan_id', activePlan], ['synthesis_merge_worker_id', activeWorker]]) {
      const index = strings.findIndex(text => text.trimEnd().endsWith(`${column} =`));
      if (index >= 0 && values[index] !== expected) return [];
    }
    const query = strings.join('?');
    if (query.includes('synthesis_preview_text = NULL')) { preview = null; return [{ id: 'job_test_1' }]; }
    preview = { text: values[0], complete: values[1], bytesReceived: values[2], modelUsed: values[3] };
    return [{ synthesis_preview_text: preview.text, synthesis_preview_complete: preview.complete,
      synthesis_preview_bytes: preview.bytesReceived, synthesis_preview_model_used: preview.modelUsed }];
  };
  const store = { getSynthesisPreview: async () => preview };
  for (const name of ['setSynthesisPreview', 'clearSynthesisPreview']) {
    const start = jobsSource.indexOf(`    async ${name}(`);
    const end = jobsSource.indexOf('\n    },', start) + 6;
    store[name] = runInNewContext(`({ ${jobsSource.slice(start, end)} })`, { ensureSchema: async () => {}, sql })[name];
  }
  const oldWriter = createWriter(store, 'job_test_1', 'claude-sonnet-5-6', { planId: activePlan, mergeWorkerId: activeWorker });
  await oldWriter.begin();
  const opinion = goodFinalOpinion('Old plan opinion.');
  await oldWriter.onDelta(opinion, opinion);
  assert(preview?.text === opinion, 'Expected the current writer to persist its preview');
  activePlan = 'plan_new';
  activeWorker = null;
  preview = null;
  await oldWriter.complete();
  assert(await tryRecoverMergePreview(store, 'job_test_1', getSynthesisConfig()) === null,
    'Expected no recovery of an old writer preview after a re-plan clears ownership');
  activeWorker = 'worker_old';
  await oldWriter.complete();
  assert(preview === null, 'Expected plan identity to guard against reusing a worker id on a new plan');
  const newWriter = createWriter(store, 'job_test_1', 'claude-sonnet-5-6', { planId: activePlan, mergeWorkerId: activeWorker });
  await newWriter.begin();
  await newWriter.onDelta(opinion, opinion);
  await newWriter.complete();
  assert((await tryRecoverMergePreview(store, 'job_test_1', getSynthesisConfig()))?.text === opinion,
    'Expected recovery of a current-plan writer preview');
  await oldWriter.discard();
  assert(preview?.complete === true, 'Expected stale discard not to clear the current preview');
});

test('final merge uses a higher merge-specific max_tokens than the single-pass cap', async () => {
  const prevStream = process.env.SYNTHESIS_STREAM_ENABLED;
  const prevBulk = process.env.BULK_JOB_MIN_ABSTRACTS;
  const prevCompact = process.env.SYNTHESIS_COMPACTION_ENABLED;
  const prevMerge = process.env.SYNTHESIS_MERGE_MAX_TOKENS;
  process.env.SYNTHESIS_STREAM_ENABLED = 'true';
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  process.env.SYNTHESIS_COMPACTION_ENABLED = 'false';
  delete process.env.SYNTHESIS_MERGE_MAX_TOKENS;
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(250) });
  let finalMergeMaxTokens = null;
  const partialMaxTokensSeen = [];
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      partialMaxTokensSeen.push(request.maxTokens);
      return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
    }
    finalMergeMaxTokens = request.maxTokens;
    if (request.onDelta) await request.onDelta(goodFinalOpinion(), goodFinalOpinion());
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: { input_tokens: 10, output_tokens: 20 }, timeToFirstDeltaMs: 5 };
  };
  await processSynthesisJob('job_test_1', { store, budgetMs: 60_000, batchLimit: 8 });
  assert(finalMergeMaxTokens === 16000, `Expected final merge max_tokens to default to 16000, got ${finalMergeMaxTokens}`);
  assert(partialMaxTokensSeen.length > 0 && partialMaxTokensSeen.every(m => m < 16000), `Expected partial/segment calls to keep the lower cap, saw ${JSON.stringify(partialMaxTokensSeen)}`);

  if (prevStream === undefined) delete process.env.SYNTHESIS_STREAM_ENABLED; else process.env.SYNTHESIS_STREAM_ENABLED = prevStream;
  if (prevBulk === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS; else process.env.BULK_JOB_MIN_ABSTRACTS = prevBulk;
  if (prevCompact === undefined) delete process.env.SYNTHESIS_COMPACTION_ENABLED; else process.env.SYNTHESIS_COMPACTION_ENABLED = prevCompact;
  if (prevMerge === undefined) delete process.env.SYNTHESIS_MERGE_MAX_TOKENS; else process.env.SYNTHESIS_MERGE_MAX_TOKENS = prevMerge;
});

test('GET /api/jobs/:id/synthesis/preview returns buffered merge text', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  await store.setSynthesisPreview('job_test_1', {
    text: 'Draft opinion preview',
    complete: false,
    bytesReceived: 21,
  });
  globalThis.__TITLE_ANALYZER_JOB_STORE__ = store;
  const req = {
    method: 'GET',
    url: '/api/jobs/job_test_1/synthesis/preview',
    query: { path: ['job_test_1', 'synthesis', 'preview'] },
    headers: { 'x-app-password': process.env.APP_PASSWORD || 'test-password' },
  };
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await jobsRouteHandler(req, res);
  assert(res.statusCode === 200, `Expected 200, got ${res.statusCode}`);
  assert(res.body.preview.text === 'Draft opinion preview', 'Expected preview text');
  assert(res.body.preview.bytesReceived === 21, 'Expected preview byte count');
});

test('tryRecoverMergePreview reuses a completed, valid preview', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  const opinion = goodFinalOpinion('Recovered from preview.');
  await store.setSynthesisPreview('job_test_1', { text: opinion, complete: true });
  const recovered = await tryRecoverMergePreview(store, 'job_test_1', getSynthesisConfig());
  assert(recovered, 'Expected recovery from a completed valid preview');
  assert(recovered.text === opinion, 'Expected the preview text returned verbatim');
  assert(recovered.streamed === false && recovered.recovered === true, 'Expected recovered metadata flags');
  assert(recovered.timeToFirstDeltaMs === null, 'Expected timeToFirstDeltaMs present (null) for contract parity with the merge object');
});

test('tryRecoverMergePreview returns null when the preview is incomplete', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  await store.setSynthesisPreview('job_test_1', { text: goodFinalOpinion('partial'), complete: false });
  const recovered = await tryRecoverMergePreview(store, 'job_test_1', getSynthesisConfig());
  assert(recovered === null, 'Expected null for an incomplete preview');
});

test('tryRecoverMergePreview returns null when completed preview text is not a valid opinion', async () => {
  const store = createMemoryPhase5Store({ abstracts: manyAbstracts(1) });
  await store.setSynthesisPreview('job_test_1', { text: 'too short / garbage', complete: true });
  const recovered = await tryRecoverMergePreview(store, 'job_test_1', getSynthesisConfig());
  assert(recovered === null, 'Expected null when completed preview fails opinion validation');
});

test('shouldForceMultiSegmentPlanning is gated by SYNTHESIS_LARGE_JOB_MULTI_SEGMENT', () => {
  const previousMulti = process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  const previousForce = process.env.SYNTHESIS_FORCE_SINGLE_PASS;
  const previousBulk = process.env.BULK_JOB_MIN_ABSTRACTS;
  delete process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  delete process.env.SYNTHESIS_FORCE_SINGLE_PASS;
  process.env.BULK_JOB_MIN_ABSTRACTS = '50';
  assert(shouldForceMultiSegmentPlanning(100) === false, 'Expected multi-segment forcing off by default');
  process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = 'true';
  assert(shouldForceMultiSegmentPlanning(100) === true, 'Expected forcing when enabled and above bulk min');
  process.env.SYNTHESIS_FORCE_SINGLE_PASS = 'true';
  assert(shouldForceMultiSegmentPlanning(100) === false, 'Expected opt-out via SYNTHESIS_FORCE_SINGLE_PASS');
  if (previousMulti === undefined) delete process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  else process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = previousMulti;
  if (previousForce === undefined) delete process.env.SYNTHESIS_FORCE_SINGLE_PASS;
  else process.env.SYNTHESIS_FORCE_SINGLE_PASS = previousForce;
  if (previousBulk === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulk;
});

test('shouldCompactBeforeMerge triggers at segment threshold', () => {
  const previous = process.env.SYNTHESIS_COMPACTION_ENABLED;
  process.env.SYNTHESIS_COMPACTION_ENABLED = 'true';
  assert(shouldCompactBeforeMerge({ segmentCount: 6, mergeInputBytes: 1000 }) === true, 'Expected compaction at 6 segments');
  assert(shouldCompactBeforeMerge({ segmentCount: 2, mergeInputBytes: 200_000 }) === true, 'Expected compaction for large merge input');
  assert(shouldCompactBeforeMerge({ segmentCount: 2, mergeInputBytes: 1000 }) === false, 'Expected no compaction for small jobs');
  if (previous === undefined) delete process.env.SYNTHESIS_COMPACTION_ENABLED;
  else process.env.SYNTHESIS_COMPACTION_ENABLED = previous;
});

test('totalAbstractsFromSegments counts the document span of each segment', () => {
  assert(
    totalAbstractsFromSegments([{ startSequenceIndex: 0, endSequenceIndex: 4 }]) === 5,
    'Expected an inclusive span of 0..4 to count 5 documents',
  );
  assert(
    totalAbstractsFromSegments([
      { startSequenceIndex: 0, endSequenceIndex: 4 },
      { startSequenceIndex: 5, endSequenceIndex: 7 },
    ]) === 8,
    'Expected the count to be the sum of segment spans',
  );
  assert(totalAbstractsFromSegments([]) === 0, 'Expected an empty segment list to count 0 documents');
  assert(
    totalAbstractsFromSegments([{ startSequenceIndex: 5, endSequenceIndex: 2 }]) === 0,
    'Expected an inverted span to clamp to 0',
  );
});

test('H8: a failed or invalid merge compaction falls back to the uncompacted segments that already fit', async () => {
  const saved = ['SYNTHESIS_COMPACTION_ENABLED', 'SYNTHESIS_COMPACTION_MIN_SEGMENTS', 'BULK_JOB_MIN_ABSTRACTS'].map(key => [key, process.env[key]]);
  process.env.SYNTHESIS_COMPACTION_ENABLED = 'true';
  process.env.SYNTHESIS_COMPACTION_MIN_SEGMENTS = '3';
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  try {
    const compactionFailures = {
      rate_limit: () => { throw Object.assign(new Error('rate limit'), { status: 429 }); },
      truncated: () => ({ text: 'partial', stopReason: 'max_tokens' }),
      empty: () => ({ text: '', stopReason: 'end_turn' }),
    };
    const outcomes = {};
    for (const [name, compact] of Object.entries(compactionFailures)) {
      const store = createMemoryPhase5Store({ abstracts: manyAbstracts(250) });
      let finalMergeSegments = null;
      globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
        if (request.system === COMPACTION_SYNTHESIS_PROMPT) return { model: 'gemini-2.5-flash', usage: {}, ...compact() };
        if (request.system === PARTIAL_SYNTHESIS_PROMPT) return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
        finalMergeSegments = (JSON.stringify(request.messages).match(/Segment \d+ \(Documents/g) || []).length;
        return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
      };
      const batch = await processSynthesisJob('job_test_1', { store, budgetMs: 120_000, batchLimit: 8 });
      const segmentCount = (await store.listSynthesisSegments('job_test_1')).length;
      outcomes[name] = {
        status: batch.result?.status,
        mergedAllSegments: finalMergeSegments === segmentCount,
        skipped: (batch.result?.warnings || []).some(w => String(w).startsWith('merge_compaction_skipped')),
        applied: (batch.result?.warnings || []).includes('merge_compaction_applied'),
      };
    }
    const expected = { status: 'complete', mergedAllSegments: true, skipped: true, applied: false };
    assert(
      JSON.stringify(outcomes) === JSON.stringify({ rate_limit: expected, truncated: expected, empty: expected }),
      `Expected every compaction failure to fall back to the uncompacted merge, got ${JSON.stringify(outcomes)}`,
    );
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('merge compaction applies Gemini scaffold before final Sonnet merge', async () => {
  const previousCompaction = process.env.SYNTHESIS_COMPACTION_ENABLED;
  const previousMinSegments = process.env.SYNTHESIS_COMPACTION_MIN_SEGMENTS;
  const previousBulkMin = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.SYNTHESIS_COMPACTION_ENABLED = 'true';
  process.env.SYNTHESIS_COMPACTION_MIN_SEGMENTS = '3';
  process.env.BULK_JOB_MIN_ABSTRACTS = '999';
  const abstracts = manyAbstracts(250);
  let compactionCalls = 0;
  const store = createMemoryPhase5Store({ abstracts });
  globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
    if (request.system === COMPACTION_SYNTHESIS_PROMPT) {
      compactionCalls += 1;
      return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: { input_tokens: 1, output_tokens: 1 } };
    }
    if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
      return { text: goodSegmentSummary(0), model: 'gemini-2.5-flash', usage: {} };
    }
    return { text: goodFinalOpinion(), model: 'claude-sonnet-5', usage: {} };
  };
  const batch = await processSynthesisJob('job_test_1', { store, budgetMs: 120_000, batchLimit: 8 });
  assert(compactionCalls >= 1, `Expected compaction call, saw ${compactionCalls}`);
  assert((batch.result?.warnings || []).some(w => String(w).includes('merge_compaction_applied')), 'Expected compaction warning');
  if (previousCompaction === undefined) delete process.env.SYNTHESIS_COMPACTION_ENABLED;
  else process.env.SYNTHESIS_COMPACTION_ENABLED = previousCompaction;
  if (previousMinSegments === undefined) delete process.env.SYNTHESIS_COMPACTION_MIN_SEGMENTS;
  else process.env.SYNTHESIS_COMPACTION_MIN_SEGMENTS = previousMinSegments;
  if (previousBulkMin === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulkMin;
});

test('planSynthesisSegments splits large single-pass jobs when multi-segment forcing enabled', () => {
  const previousMulti = process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  const previousBulk = process.env.BULK_JOB_MIN_ABSTRACTS;
  process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = 'true';
  process.env.BULK_JOB_MIN_ABSTRACTS = '50';
  const abstracts = manyAbstracts(200);
  const plan = planSynthesisSegments(abstracts, 'Tract A', 'Notes');
  assert(plan.segments.length > 1, `Expected multiple segments, got ${plan.segments.length}`);
  if (previousMulti === undefined) delete process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  else process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = previousMulti;
  if (previousBulk === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulk;
});

test('planSynthesisSegments uses configured chunk size for all forced multi-segment jobs', () => {
  const previousMulti = process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  const previousBulk = process.env.BULK_JOB_MIN_ABSTRACTS;
  const previousBulkSize = process.env.BULK_SYNTHESIS_CHUNK_SIZE;
  process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = 'true';
  process.env.BULK_JOB_MIN_ABSTRACTS = '50';
  delete process.env.BULK_SYNTHESIS_CHUNK_SIZE;
  const abstracts = manyAbstracts(400);
  const plan = planSynthesisSegments(abstracts, 'Tract A', 'Notes', { chunkSize: 50 });
  assert(plan.segments.length === 8, `Expected 8 forced 50-doc segments, got ${plan.segments.length}`);
  assert(plan.segments.every(seg => seg.documentIds.length <= 50), 'Expected every forced segment capped at 50 docs');
  if (previousMulti === undefined) delete process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT;
  else process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = previousMulti;
  if (previousBulk === undefined) delete process.env.BULK_JOB_MIN_ABSTRACTS;
  else process.env.BULK_JOB_MIN_ABSTRACTS = previousBulk;
  if (previousBulkSize === undefined) delete process.env.BULK_SYNTHESIS_CHUNK_SIZE;
  else process.env.BULK_SYNTHESIS_CHUNK_SIZE = previousBulkSize;
});

test('priority 8: production synthesis caps default to 8000 / 5000 and 50- vs 60-doc runs log clean synthesis_merge_complete metrics', async () => {
  const { getSynthesisConfig } = await import('../api/_lib/synthesis.js');
  const defaults = getSynthesisConfig();
  assert(defaults.maxTokens === 8000, `Expected default maxTokens 8000, got ${defaults.maxTokens}`);
  assert(defaults.partialMaxTokens === 5000, `Expected default partialMaxTokens 5000, got ${defaults.partialMaxTokens}`);

  const envKeys = [
    'SYNTHESIS_LARGE_JOB_MULTI_SEGMENT',
    'BULK_JOB_MIN_ABSTRACTS',
    'SYNTHESIS_CHUNK_SIZE',
    'BULK_SYNTHESIS_CHUNK_SIZE',
    'SYNTHESIS_STREAM_ENABLED',
  ];
  const prevEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const prevClient = globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__;
  const prevLog = console.log;

  const parseMergeCompleteLogs = lines =>
    lines
      .map(line => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(entry => entry && entry.event === 'synthesis_merge_complete');

  try {
    process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT = 'true';
    process.env.BULK_JOB_MIN_ABSTRACTS = '50';
    process.env.SYNTHESIS_CHUNK_SIZE = '50';
    process.env.BULK_SYNTHESIS_CHUNK_SIZE = '50';
    process.env.SYNTHESIS_STREAM_ENABLED = 'false';

    const singleLogs = [];
    const singleRequests = [];
    console.log = (...args) => { singleLogs.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
      singleRequests.push(request);
      return { text: goodFinalOpinion('50-doc single pass complete.'), model: 'claude-sonnet-5-6', usage: { input_tokens: 100, output_tokens: 200 } };
    };
    const store50 = createMemoryPhase5Store({ abstracts: manyAbstracts(50) });
    const res50 = await processSynthesisJob('job_test_1', { store: store50, budgetMs: 120_000, batchLimit: 20, config: { chunkSize: 50 } });
    assert(res50.result?.status === 'complete', `Expected 50-doc job complete, got ${res50.result?.status}`);
    assert(singleRequests.length === 1, `Expected 1 Sonnet call for 50 docs, got ${singleRequests.length}`);
    assert(singleRequests[0].maxTokens === 8000, `Expected single-pass maxTokens 8000, got ${singleRequests[0].maxTokens}`);
    const merge50 = parseMergeCompleteLogs(singleLogs);
    assert(merge50.length === 1, `Expected 1 synthesis_merge_complete log for 50 docs, got ${merge50.length}`);
    assert(merge50[0].singlePass === true, `Expected singlePass=true, got ${merge50[0].singlePass}`);
    assert(merge50[0].status === 'complete', `Expected status=complete, got ${merge50[0].status}`);
    assert(Array.isArray(merge50[0].warningFlags) && merge50[0].warningFlags.length === 0, `Expected empty warningFlags, got ${JSON.stringify(merge50[0].warningFlags)}`);

    const multiLogs = [];
    const partialRequests = [];
    console.log = (...args) => { multiLogs.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = async request => {
      if (request.system === PARTIAL_SYNTHESIS_PROMPT) {
        partialRequests.push(request);
        return { text: goodSegmentSummary(partialRequests.length - 1), model: 'gemini-3.1-flash-lite', usage: { input_tokens: 50, output_tokens: 100 } };
      }
      return { text: goodFinalOpinion('60-doc merge complete.'), model: 'claude-sonnet-5-6', usage: { input_tokens: 200, output_tokens: 400 } };
    };
    const store60 = createMemoryPhase5Store({ abstracts: manyAbstracts(60) });
    let batch60 = null;
    for (let i = 0; i < 20; i++) {
      batch60 = await processSynthesisJob('job_test_1', { store: store60, budgetMs: 120_000, batchLimit: 20, config: { chunkSize: 50 } });
      if (batch60.result) break;
    }
    assert(batch60?.result?.status === 'complete', `Expected 60-doc job complete, got ${batch60?.result?.status}`);
    assert(partialRequests.length === 2, `Expected 2 partial segment calls for 60 docs, got ${partialRequests.length}`);
    assert(partialRequests.every(req => req.maxTokens === 5000), `Expected every partial call maxTokens=5000, got ${partialRequests.map(r => r.maxTokens)}`);
    const merge60 = parseMergeCompleteLogs(multiLogs);
    assert(merge60.length === 1, `Expected 1 synthesis_merge_complete log for 60 docs, got ${merge60.length}`);
    assert(merge60[0].singlePass === false, `Expected singlePass=false, got ${merge60[0].singlePass}`);
    assert(merge60[0].segmentCount === 2, `Expected segmentCount=2, got ${merge60[0].segmentCount}`);
    assert(merge60[0].status === 'complete', `Expected status=complete, got ${merge60[0].status}`);
    assert(Array.isArray(merge60[0].warningFlags) && merge60[0].warningFlags.length === 0, `Expected empty warningFlags, got ${JSON.stringify(merge60[0].warningFlags)}`);
  } finally {
    console.log = prevLog;
    if (prevClient === undefined) delete globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__;
    else globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ = prevClient;
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }
});


let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  delete globalThis.__TITLE_ANALYZER_JOB_STORE__;
  delete globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__;
  delete globalThis.__TITLE_ANALYZER_MODEL_CLIENT__;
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
console.log(`\n${passed} passed, ${failed} failed`);
delete globalThis.__TITLE_ANALYZER_JOB_STORE__;
delete globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__;
delete globalThis.__TITLE_ANALYZER_MODEL_CLIENT__;
if (previousAppPassword) process.env.APP_PASSWORD = previousAppPassword;
process.exit(failed > 0 ? 1 : 0);
