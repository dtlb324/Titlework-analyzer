import {
  JobApiError,
  publicRequestId,
  enforceJobRateLimit,
  getJobStore,
  parseJsonBody,
  requireJobPassword,
  secureCompare,
  sendStorageNotConfigured,
  setJobSecurityHeaders,
  validateCreateChunkInput,
  validateCreateDocumentInput,
  validateFollowupRequestInput,
  validateImportContinuationInput,
  validatePatchChunkInput,
  validatePatchJobInput,
  validateSaveJobResultInput,
  validateSynthesisRequestInput,
  inferSynthesisDriver,
  SYNTHESIS_WORK_STATUSES,
} from '../_lib/jobs.js';
import {
  retryChunkAbstraction,
  serverAbstractionSetupError,
} from '../_lib/abstraction.js';
import {
  abstractionSnapshot,
  cancelAbstractionJob,
  enqueueAbstractionJob,
  enqueueSynthesisJob,
  getWorkflowConfig,
  kickWorkflowOnStart,
  processAbstractionBatch,
  processSynthesisBatch,
  retryFailedAbstractionChunks,
  synthesisSnapshot,
  workflowSetupError,
} from '../_lib/queue.js';
import {
  answerFollowupQuestion,
  synthesisSetupError,
} from '../_lib/synthesis.js';
import { runWithConcurrency } from '../_lib/concurrency.js';
import { redactSecrets } from '../_lib/config-utils.js';
import { objectExists, validateChunkFinalizationStorage, validateObjectRef } from '../_lib/storage.js';

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new JobApiError('Malformed URL path.', 400);
  }
}

function getPathParts(req) {
  const queryPath = req.query?.path;
  if (Array.isArray(queryPath)) return queryPath.map(String);
  if (typeof queryPath === 'string') return [queryPath];
  const match = String(req.url || '').match(/\/api\/jobs\/([^?#]+)/);
  return match ? match[1].split('/').filter(Boolean).map(decodePathSegment) : [];
}

function validPrefixedId(id, prefix) {
  return typeof id === 'string' && id.startsWith(prefix) && id.length > prefix.length;
}

const TERMINAL_JOB_STATUSES = new Set(['complete', 'partial_failed', 'failed', 'canceled']);

const UPLOAD_OPEN_STATUSES = new Set(['created', 'uploading']);

function isTerminalJob(job) {
  return TERMINAL_JOB_STATUSES.has(job?.status);
}

async function chunkCanFinalize(chunk) {
  const validation = validateChunkFinalizationStorage(chunk);
  if (!validation.valid) return false;
  if (validation.kind !== 'uploaded_object') return true;
  if (!validateObjectRef(validation.objectRef).valid) return false;
  if (process.env.VERIFY_GCS_OBJECTS === 'true') {
    return await objectExists(chunk);
  }
  return true;
}

function parseBody(req, res, requestId) {
  try {
    return parseJsonBody(req.body);
  } catch {
    res.status(400).json({ error: 'Invalid JSON in request body.', requestId });
    return null;
  }
}

function publicJob(job) {
  if (!job) return null;
  const { synthesisPreviewText: _omittedPreview, ...rest } = job;
  return rest;
}

function publicFailedChunk(chunk) {
  return {
    id: chunk.id,
    documentId: chunk.documentId,
    chunkOrder: chunk.chunkOrder,
    originalFilename: chunk.originalFilename,
    mediaType: chunk.mediaType,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    attemptCount: chunk.abstractionAttempts,
    errorType: chunk.abstractionErrorType,
    errorMessage: chunk.abstractionErrorMessage,
  };
}

function publicAbstract(record) {
  return {
    id: record.id,
    jobId: record.jobId,
    documentId: record.documentId,
    chunkId: record.chunkId,
    chunk_id: record.chunkId,
    chunkOrder: record.chunkOrder,
    sequence_index: record.chunkOrder,
    originalFilename: record.originalFilename,
    sourceFilename: record.sourceFilename,
    pageStart: record.pageStart,
    pageEnd: record.pageEnd,
    splitFrom: record.splitFrom,
    display_name: record.originalFilename,
    filename: record.originalFilename,
    abstractText: record.abstractText,
    modelUsed: record.modelUsed,
    payloadBytes: record.payloadBytes,
    latencyMs: record.latencyMs,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    status: record.status,
    attemptCount: record.attemptCount,
    createdAt: record.createdAt,
  };
}

function requireServerAbstractionPassword(req, res, requestId) {
  const requiredPassword = process.env.APP_PASSWORD;
  if (!requiredPassword) {
    res.status(401).json({ error: 'APP_PASSWORD is required for server-side abstraction endpoints.', requestId });
    return false;
  }
  if (req?._authenticated === true) {
    return true;
  }
  const rawProvided = req.headers?.['x-app-password'];
  const providedPassword = Array.isArray(rawProvided) ? rawProvided[0] : rawProvided;
  if (secureCompare(providedPassword || '', requiredPassword)) return true;
  res.status(401).json({ error: 'Invalid password.', requestId });
  return false;
}

async function handleJobDetail(req, res, requestId, store, jobId) {
  if (!['GET', 'PATCH'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed.', requestId });
  }
  if (!validPrefixedId(jobId, 'job_')) {
    return res.status(400).json({ error: 'Invalid job id.', requestId });
  }
  const existing = await store.getJob(jobId, { includePreview: false });
  if (!existing) {
    return res.status(404).json({ error: 'Job not found.', requestId });
  }
  if (req.method === 'GET') {
    let job = publicJob(existing);
    if (existing.status === 'synthesizing' && existing.synthesisPlanId && typeof store.summarizeSynthesisSegments === 'function') {
      const segCounts = await store.summarizeSynthesisSegments(jobId, existing.synthesisPlanId);
      job = {
        ...job,
        synthesisTotalSegments: segCounts?.total || 0,
        synthesisCompletedSegments: segCounts?.complete || 0,
      };
    }
    return res.status(200).json({ job, requestId });
  }

  const body = parseBody(req, res, requestId);
  if (!body) return;
  const validation = validatePatchJobInput(body, existing);
  if (!validation.valid) {
    return res.status(validation.statusCode).json({ error: validation.reason, requestId });
  }
  const updated = await store.updateJob(jobId, validation.patch);
  return res.status(200).json({ job: publicJob(updated), requestId });
}

async function handleCreateDocument(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const existingJob = await store.getJob(jobId, { includePreview: false });
  if (!existingJob) return res.status(404).json({ error: 'Job not found.', requestId });
  if (isTerminalJob(existingJob)) {
    return res.status(409).json({ error: 'Cannot add documents to a terminal job.', requestId });
  }

  const body = parseBody(req, res, requestId);
  if (!body) return;
  const validation = validateCreateDocumentInput(body);
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });
  if (validation.value.fingerprint && store.findDocumentByFingerprint) {
    const existingDocument = await store.findDocumentByFingerprint(jobId, validation.value.fingerprint);
    if (existingDocument) return res.status(200).json({ document: existingDocument, requestId });
  }

  const document = await store.createDocument(jobId, validation.value);
  if (!document) return res.status(404).json({ error: 'Job not found.', requestId });
  return res.status(201).json({ document, requestId });
}

async function handleCreateChunk(req, res, requestId, store, jobId, documentId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_') || !validPrefixedId(documentId, 'doc_')) {
    return res.status(400).json({ error: 'Invalid job or document id.', requestId });
  }
  const body = parseBody(req, res, requestId);
  if (!body) return;
  const validation = validateCreateChunkInput(body);
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });

  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (isTerminalJob(job)) {
    return res.status(409).json({ error: 'Cannot add chunks to a terminal job.', requestId });
  }
  // Abstraction only reads uploaded chunks, so a chunk added after finalize would block synthesis forever.
  if (!UPLOAD_OPEN_STATUSES.has(job.status)) {
    return res.status(409).json({ error: 'Uploads for this job are already finalized.', requestId });
  }
  const document = await store.getDocument(jobId, documentId);
  if (!document) return res.status(404).json({ error: 'Document not found.', requestId });
  if (validation.value.fingerprint && store.findChunkByFingerprint) {
    const existingChunk = await store.findChunkByFingerprint(jobId, documentId, validation.value.fingerprint, validation.value.chunkOrder);
    if (existingChunk) return res.status(200).json({ chunk: existingChunk, requestId });
  }
  const chunk = await store.createChunk(jobId, documentId, validation.value);
  if (!chunk) return res.status(404).json({ error: 'Document not found.', requestId });
  return res.status(201).json({ chunk, requestId });
}

async function handleChunkList(req, res, requestId, store, jobId) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  const chunks = await store.listChunks(jobId);
  return res.status(200).json({ chunks, requestId });
}

async function handleChunkPatch(req, res, requestId, store, jobId, chunkId) {
  if (req.method !== 'PATCH') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_') || !validPrefixedId(chunkId, 'chk_')) {
    return res.status(400).json({ error: 'Invalid job or chunk id.', requestId });
  }
  const body = parseBody(req, res, requestId);
  if (!body) return;
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (isTerminalJob(job)) {
    return res.status(409).json({ error: 'Cannot modify chunks on a terminal job.', requestId });
  }
  // Abstraction reads the stored object once uploads are finalized, so its pointer must not change after.
  if (!UPLOAD_OPEN_STATUSES.has(job.status)) {
    return res.status(409).json({ error: 'Uploads for this job are already finalized.', requestId });
  }
  const existing = typeof store.getChunk === 'function'
    ? await store.getChunk(jobId, chunkId)
    : (await store.listChunks(jobId)).find(item => item.id === chunkId);
  if (!existing) return res.status(404).json({ error: 'Chunk not found.', requestId });
  const validation = validatePatchChunkInput(body, {
    jobId,
    chunkId,
    existingBlobKey: existing.blobKey,
    existingBlobUrl: existing.blobUrl,
  });
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });

  const chunk = await store.updateChunk(jobId, chunkId, validation.patch);
  if (!chunk) return res.status(404).json({ error: 'Chunk not found.', requestId });
  return res.status(200).json({ chunk, requestId });
}

async function handleImportContinuation(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  if (!store.importContinuationAbstracts) {
    return res.status(503).json({ error: 'Continuation import is not available for this job store.', requestId });
  }
  const body = parseBody(req, res, requestId);
  if (!body) return;
  const validation = validateImportContinuationInput(body);
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });
  const result = await store.importContinuationAbstracts(jobId, validation.value.sourceJobId);
  return res.status(200).json({ ...result, requestId });
}

async function handleFinalizeUploads(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const chunks = await store.listChunks(jobId);
  const checks = await runWithConcurrency(chunks, 8, async chunk => ({
    chunk,
    usable: await chunkCanFinalize(chunk),
  }));
  // runWithConcurrency turns a thrown storage check into an error item with no chunk; surface the real error.
  const storageFailure = checks.find(item => item.status === 'error');
  if (storageFailure) throw storageFailure.error;
  const invalidUploaded = checks.filter(item => !item.usable).map(item => item.chunk);
  if (invalidUploaded.length) {
    return res.status(409).json({
      error: 'Uploaded chunks must include valid durable storage metadata before finalization.',
      invalidChunks: invalidUploaded.map(chunk => chunk.id),
      requestId,
    });
  }
  const result = await store.finalizeUploads(jobId);
  if (!result) return res.status(404).json({ error: 'Job not found.', requestId });
  if (!result.ready) {
    return res.status(409).json({
      error: 'Uploads are not complete.',
      pendingChunks: result.pendingChunks,
      job: publicJob(result.job),
      requestId,
    });
  }
  return res.status(200).json({ job: publicJob(result.job), pendingChunks: 0, requestId });
}

function publicStatus(snapshot) {
  if (!snapshot) return null;
  return {
    total: snapshot.total || 0,
    pending: snapshot.pending || 0,
    processing: snapshot.processing || 0,
    completed: snapshot.completed || 0,
    failed: snapshot.failed || 0,
    retry_wait: snapshot.retry_wait || 0,
    failedChunks: (snapshot.failedChunks || []).map(publicFailedChunk),
    hasMore: snapshot.hasMore ?? ((snapshot.pending || 0) + (snapshot.processing || 0) + (snapshot.retry_wait || 0) > 0),
  };
}

async function handleAbstractionStart(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const setupError = serverAbstractionSetupError() || workflowSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_abstraction', requestId });
  }
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (job.status === 'canceled') {
    return res.status(409).json({ error: 'Job has been canceled.', requestId });
  }
  const snapshot = await enqueueAbstractionJob(jobId, { store });
  kickWorkflowOnStart(jobId, 'abstraction', { store, waitUntil: req.waitUntil });
  const config = getWorkflowConfig();
  return res.status(202).json({
    status: publicStatus(snapshot),
    job: publicJob(snapshot.job),
    workflow: { driver: config.driver, batchLimit: config.batchLimit, concurrency: config.concurrency },
    requestId,
  });
}

async function handleAbstractionStatus(req, res, requestId, store, jobId) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  const snapshot = await abstractionSnapshot(jobId, { store });
  return res.status(200).json({
    status: publicStatus(snapshot),
    job: publicJob(snapshot.job || job),
    requestId,
  });
}

async function handleAbstractionProcess(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const setupError = serverAbstractionSetupError() || workflowSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_abstraction', requestId });
  }
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (job.status === 'canceled') {
    return res.status(409).json({ error: 'Job has been canceled.', requestId });
  }
  if (job.status === 'created' || job.status === 'uploading') {
    return res.status(409).json({ error: 'Uploads must be finalized before processing abstraction.', requestId });
  }
  const result = await processAbstractionBatch(jobId, { store });
  return res.status(200).json({
    status: publicStatus(result),
    job: publicJob(result.job || job),
    hasMore: result.hasMore,
    completedInBatch: result.completedInBatch,
    failedInBatch: result.failedInBatch,
    retryScheduledInBatch: result.retryScheduledInBatch,
    splitsInBatch: result.splitsInBatch,
    elapsedMs: result.elapsedMs,
    lastError: result.lastError,
    requestId,
  });
}

async function handleJobCancel(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const body = req.body ? parseBody(req, res, requestId) : {};
  if (req.body && !body) return;
  const reason = typeof body?.reason === 'string' ? body.reason.slice(0, 500) : undefined;
  const { job, alreadyCanceled } = await cancelAbstractionJob(jobId, { store, reason });
  return res.status(200).json({ job: publicJob(job), alreadyCanceled: Boolean(alreadyCanceled), requestId });
}

async function handleRetryFailedChunks(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const setupError = serverAbstractionSetupError() || workflowSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_abstraction', requestId });
  }
  const result = await retryFailedAbstractionChunks(jobId, { store });
  return res.status(200).json({
    reset: result.reset,
    status: publicStatus(result.snapshot),
    job: publicJob(result.snapshot?.job),
    requeuedAt: result.requeuedAt,
    requestId,
  });
}

async function handleAbstractList(req, res, requestId, store, jobId) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  const abstracts = store.listDocumentAbstracts ? await store.listDocumentAbstracts(jobId) : [];
  return res.status(200).json({ abstracts: abstracts.map(publicAbstract), requestId });
}

function publicSynthesisSegment(segment) {
  if (!segment) return null;
  return {
    id: segment.id,
    segmentIndex: segment.segmentIndex,
    startSequenceIndex: segment.startSequenceIndex,
    endSequenceIndex: segment.endSequenceIndex,
    documentIds: segment.documentIds || [],
    filenames: segment.filenames || [],
    status: segment.status,
    attemptCount: segment.attemptCount,
    estimatedBytes: segment.estimatedBytes,
    modelUsed: segment.modelUsed,
    inputTokens: segment.inputTokens,
    outputTokens: segment.outputTokens,
    payloadBytes: segment.payloadBytes,
    latencyMs: segment.latencyMs,
    errorType: segment.errorType,
    errorMessage: segment.errorMessage,
    warnings: segment.warnings || [],
    completedAt: segment.completedAt,
  };
}

function publicSynthesisStatusBody(snapshot) {
  if (!snapshot) return null;
  const raw = snapshot.raw || snapshot;
  const status = snapshot.status || {};
  const isCanceled = (raw?.job?.status ?? status.job?.status) === 'canceled';
  return {
    total: status.total ?? raw?.total ?? 0,
    pending: status.pending ?? raw?.pending ?? 0,
    processing: status.processing ?? raw?.processing ?? 0,
    complete: status.complete ?? raw?.complete ?? 0,
    failed: status.failed ?? raw?.failed ?? 0,
    retry_wait: status.retry_wait ?? raw?.retry_wait ?? 0,
    planId: status.planId ?? raw?.planId ?? null,
    hasResult: status.hasResult ?? raw?.hasResult ?? false,
    mergeInProgress: status.mergeInProgress ?? raw?.mergeInProgress ?? false,
    mergeLeaseHeld: status.mergeLeaseHeld ?? raw?.mergeLeaseHeld ?? false,
    segments: (raw?.segments || []).map(publicSynthesisSegment),
    warnings: raw?.result?.warnings || [],
    failedDocuments: raw?.result?.failedDocuments || [],
    hasMore: !isCanceled && (
      Boolean(status.mergeInProgress ?? raw?.mergeInProgress)
      || ((status.pending ?? 0) + (status.processing ?? 0) + (status.retry_wait ?? 0)) > 0
    ),
  };
}

function publicJobResult(result) {
  if (!result) return null;
  const synthesisDriver = inferSynthesisDriver(result);
  return {
    jobId: result.jobId,
    planId: result.planId,
    status: result.status,
    finalTitleOpinion: result.finalTitleOpinion,
    warnings: result.warnings || [],
    failedDocuments: result.failedDocuments || [],
    modelUsed: result.modelUsed,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    payloadBytes: result.payloadBytes,
    synthesisDurationMs: result.synthesisDurationMs,
    generatedAt: result.generatedAt,
    synthesisDriver,
  };
}

function synthesisCombinedSetupError() {
  return workflowSetupError() || synthesisSetupError();
}

async function handleSynthesisStart(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const body = req.body ? parseBody(req, res, requestId) : {};
  if (req.body && !body) return;
  const validation = validateSynthesisRequestInput(body);
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });
  const setupError = synthesisCombinedSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_synthesis', requestId });
  }
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (job.status === 'canceled' || job.status === 'complete') {
    return res.status(409).json({ error: job.status === 'canceled' ? 'Job has been canceled.' : 'Job is already complete.', requestId });
  }
  let snapshot;
  try {
    snapshot = await enqueueSynthesisJob(jobId, { store, rebuild: validation.value.rebuild });
  } catch (err) {
    if (err?.statusCode === 409 || /No abstracts available/i.test(err?.message || '')) {
      return res.status(409).json({ error: err.message || 'Synthesis cannot start before abstracts are available.', requestId });
    }
    throw err;
  }
  const workflow = getWorkflowConfig();
  kickWorkflowOnStart(jobId, 'synthesis', { store, waitUntil: req.waitUntil });
  return res.status(202).json({
    status: publicSynthesisStatusBody(snapshot),
    job: publicJob(snapshot.job),
    workflow: { driver: workflow.driver },
    requestId,
  });
}

async function handleSynthesisStatus(req, res, requestId, store, jobId) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  const detail = req.query?.detail === '1' || req.query?.detail === 'true';
  const snapshot = await synthesisSnapshot(jobId, {
    store,
    lightweight: !detail,
    includeSegments: detail,
    includeResult: detail,
  });
  return res.status(200).json({
    status: publicSynthesisStatusBody(snapshot),
    job: publicJob(snapshot.job || job),
    requestId,
  });
}

async function handleSynthesisPreview(req, res, requestId, store, jobId) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (!store.getSynthesisPreview) {
    return res.status(200).json({ preview: { text: '', complete: false, bytesReceived: 0 }, requestId });
  }
  const preview = await store.getSynthesisPreview(jobId);
  return res.status(200).json({ preview: preview || { text: '', complete: false, bytesReceived: 0 }, requestId });
}

async function handleSynthesisProcess(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const body = req.body ? parseBody(req, res, requestId) : {};
  if (req.body && !body) return;
  const validation = validateSynthesisRequestInput(body);
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });
  const setupError = synthesisCombinedSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_synthesis', requestId });
  }
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (job.status === 'canceled' || job.status === 'complete') {
    return res.status(409).json({ error: job.status === 'canceled' ? 'Job has been canceled.' : 'Job is already complete.', requestId });
  }
  // Planning writes a synthesis plan, so a job that cannot claim segments (still uploading or abstracting, or
  // failed before /synthesis/start reopens it) must not reach it.
  if (!SYNTHESIS_WORK_STATUSES.includes(job.status)) {
    return res.status(409).json({ error: `Synthesis cannot run while the job is ${job.status}.`, requestId });
  }
  let result;
  try {
    result = await processSynthesisBatch(jobId, { store });
  } catch (err) {
    if (err?.statusCode === 409 || /No abstracts available/i.test(err?.message || '')) {
      return res.status(409).json({ error: err.message || 'Synthesis cannot run before abstracts are available.', requestId });
    }
    throw err;
  }
  return res.status(200).json({
    status: publicSynthesisStatusBody({ status: result.status, raw: result.rawStatus }),
    job: publicJob(result.rawStatus?.job || job),
    completedInBatch: result.completedInBatch,
    failedInBatch: result.failedInBatch,
    retryScheduledInBatch: result.retryScheduledInBatch,
    mergeRan: result.mergeRan,
    elapsedMs: result.elapsedMs,
    lastError: result.lastError,
    result: publicJobResult(result.result),
    hasMore: result.hasMore,
    requestId,
  });
}

async function handleJobResult(req, res, requestId, store, jobId) {
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (req.method === 'POST') {
    if (job.status === 'canceled') {
      return res.status(409).json({ error: 'Cannot save a result for a canceled job.', requestId });
    }
    if (job.status === 'complete') {
      return res.status(409).json({ error: 'Cannot overwrite a result for a complete job.', requestId });
    }
    if (!store.saveJobResult) {
      return res.status(503).json({ error: 'Job result storage is not available.', requestId });
    }
    const body = parseBody(req, res, requestId);
    if (!body) return;
    const validation = validateSaveJobResultInput(body);
    if (!validation.valid) {
      return res.status(validation.statusCode).json({ error: validation.reason, requestId });
    }
    const result = await store.saveJobResult(jobId, validation.payload);
    if (!result) {
      const latestJob = await store.getJob(jobId, { includePreview: false });
      if (!latestJob) return res.status(404).json({ error: 'Job not found.', requestId });
      return res.status(409).json({ error: `Cannot save result because job status is ${latestJob.status}.`, requestId });
    }
    if (validation.payload.synthesisDriver === 'browser') {
      const fallbackPayload = {
        event: 'server_synthesis_fallback',
        jobId,
        requestId,
        synthesisDriver: 'browser',
        ts: new Date().toISOString(),
      };
      console.log(JSON.stringify(fallbackPayload));
      console.log(JSON.stringify({ ...fallbackPayload, event: 'synthesis_driver_browser_fallback' }));
    }
    const updatedJob = await store.getJob(jobId, { includePreview: false });
    return res.status(200).json({
      result: publicJobResult(result),
      job: publicJob(updatedJob || job),
      requestId,
    });
  }
  const result = store.getJobResult ? await store.getJobResult(jobId) : null;
  if (!result) {
    return res.status(404).json({ error: 'Final title opinion is not available yet for this job.', requestId, job: publicJob(job) });
  }
  return res.status(200).json({
    result: publicJobResult(result),
    job: publicJob(job),
    requestId,
  });
}

async function handleFollowup(req, res, requestId, store, jobId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  const body = parseBody(req, res, requestId);
  if (!body) return;
  const validation = validateFollowupRequestInput(body);
  if (!validation.valid) return res.status(400).json({ error: validation.reason, requestId });
  const job = await store.getJob(jobId, { includePreview: false });
  if (!job) return res.status(404).json({ error: 'Job not found.', requestId });
  if (job.status === 'canceled') {
    return res.status(409).json({ error: 'Cannot ask follow-up questions on a canceled job.', requestId });
  }
  const setupError = synthesisSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_synthesis', requestId });
  }
  try {
    const { followup, truncationWarning } = await answerFollowupQuestion(jobId, validation.value.question, { store });
    return res.status(200).json({
      followup,
      truncationWarning,
      requestId,
    });
  } catch (err) {
    const statusCode = Number(err?.statusCode);
    if (statusCode && (err?.expose === true || (statusCode >= 400 && statusCode < 500))) {
      return res.status(statusCode).json({ error: err.message, requestId });
    }
    throw err;
  }
}

async function handleChunkRetry(req, res, requestId, store, jobId, chunkId) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.', requestId });
  if (!requireServerAbstractionPassword(req, res, requestId)) return;
  if (!validPrefixedId(jobId, 'job_')) return res.status(400).json({ error: 'Invalid job id.', requestId });
  if (!validPrefixedId(chunkId, 'chk_')) return res.status(400).json({ error: 'Invalid chunk id.', requestId });
  const setupError = serverAbstractionSetupError();
  if (setupError) {
    return res.status(503).json({ error: setupError, fallback: 'browser_abstraction', requestId });
  }
  const retry = await retryChunkAbstraction(jobId, chunkId, { store });
  const sanitizedStatus = publicStatus(retry.status);
  const sanitizedResult = retry.result ? {
    status: retry.result.status,
    chunkId: retry.result.chunkId,
    ...(retry.result.failure ? {
      failure: {
        errorType: retry.result.failure.errorType,
        errorMessage: retry.result.failure.errorMessage,
      },
    } : {}),
    ...(retry.result.retryAt ? { retryAt: retry.result.retryAt } : {}),
  } : null;
  return res.status(200).json({
    retry: { result: sanitizedResult, status: sanitizedStatus },
    status: sanitizedStatus,
    requestId,
  });
}

export default async function handler(req, res) {
  setJobSecurityHeaders(res);
  const requestId = publicRequestId(req.headers['x-request-id']);
  res.setHeader('X-Request-Id', requestId);

  if (!(await enforceJobRateLimit(req, res, requestId))) return;
  if (!(await requireJobPassword(req, res, requestId))) return;

  const store = getJobStore();
  if (!store) return sendStorageNotConfigured(res, requestId);

  let parts = [];
  try {
    parts = getPathParts(req);
    const [jobId, second, third, fourth] = parts;
    if (parts.length === 1) return await handleJobDetail(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'documents') return await handleCreateDocument(req, res, requestId, store, jobId);
    if (parts.length === 4 && second === 'documents' && fourth === 'chunks') return await handleCreateChunk(req, res, requestId, store, jobId, third);
    if (parts.length === 2 && second === 'chunks') return await handleChunkList(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'chunks') return await handleChunkPatch(req, res, requestId, store, jobId, third);
    if (parts.length === 4 && second === 'chunks' && fourth === 'retry') return await handleChunkRetry(req, res, requestId, store, jobId, third);
    if (parts.length === 2 && second === 'import-continuation') return await handleImportContinuation(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'finalize-uploads') return await handleFinalizeUploads(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'abstraction' && third === 'start') return await handleAbstractionStart(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'abstraction' && third === 'status') return await handleAbstractionStatus(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'abstraction' && third === 'process') return await handleAbstractionProcess(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'synthesis' && third === 'start') return await handleSynthesisStart(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'synthesis' && third === 'status') return await handleSynthesisStatus(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'synthesis' && third === 'preview') return await handleSynthesisPreview(req, res, requestId, store, jobId);
    if (parts.length === 3 && second === 'synthesis' && third === 'process') return await handleSynthesisProcess(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'result') return await handleJobResult(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'followup') return await handleFollowup(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'abstracts') return await handleAbstractList(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'cancel') return await handleJobCancel(req, res, requestId, store, jobId);
    if (parts.length === 2 && second === 'retry-failed') return await handleRetryFailedChunks(req, res, requestId, store, jobId);
    return res.status(404).json({ error: 'Job route not found.', requestId });
  } catch (err) {
    const statusCode = Number(err?.statusCode) || 500;
    if (err?.expose === true || (statusCode >= 400 && statusCode < 500 && !err?.response && !err?.cause)) {
      return res.status(statusCode).json({ error: err.message, requestId });
    }
    console.error(JSON.stringify({
      event: 'job_route_error',
      requestId,
      path: parts.join('/'),
      statusCode,
      reason: redactSecrets(err),
    }));
    return res.status(statusCode >= 500 ? statusCode : 500).json({ error: 'Could not process job route.', requestId });
  }
}
