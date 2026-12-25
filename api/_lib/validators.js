import { buildObjectKey, isAllowedStorageUrl, validateObjectRef } from './storage.js';

export const ALLOWED_STATUSES = new Set([
  'created',
  'uploading',
  'ready',
  'queued',
  'planning',
  'abstracting',
  'synthesizing',
  'complete',
  'partial_failed',
  'failed',
  'canceled',
]);
export const TERMINAL_STATUSES = new Set(['complete', 'partial_failed', 'failed', 'canceled']);
export const VALID_TRANSITIONS = {
  created: new Set(['created', 'uploading', 'abstracting', 'failed', 'canceled']),
  uploading: new Set(['uploading', 'ready', 'abstracting', 'failed', 'canceled']),
  ready: new Set(['ready', 'queued', 'planning', 'abstracting', 'synthesizing', 'complete', 'partial_failed', 'failed', 'canceled']),
  queued: new Set(['queued', 'planning', 'abstracting', 'failed', 'canceled']),
  planning: new Set(['planning', 'abstracting', 'failed', 'canceled']),
  abstracting: new Set(['abstracting', 'synthesizing', 'partial_failed', 'failed', 'canceled']),
  synthesizing: new Set(['synthesizing', 'complete', 'partial_failed', 'failed', 'canceled']),
  complete: new Set(['complete']),
  partial_failed: new Set(['partial_failed', 'abstracting', 'synthesizing', 'complete', 'failed', 'canceled']),
  failed: new Set(['failed', 'abstracting', 'synthesizing', 'canceled']),
  canceled: new Set(['canceled']),
};

export const MAX_TOTAL_DOCUMENTS = 2000;
export const MAX_INT4 = 2147483647;
export const MAX_FILENAME_LENGTH = 255;
export const MAX_MEDIA_TYPE_LENGTH = 100;
export const MAX_FINGERPRINT_LENGTH = 512;
export const MAX_BLOB_REF_LENGTH = 2048;
export const DOCUMENT_UPLOAD_STATUSES = new Set(['pending', 'uploading', 'uploaded', 'failed', 'skipped']);
export const CHUNK_UPLOAD_STATUSES = new Set(['pending', 'uploading', 'uploaded', 'failed']);
export const CHUNK_ABSTRACTION_STATUSES = new Set(['pending', 'processing', 'completed', 'failed', 'split_superseded', 'retry_wait']);
export const SYNTHESIS_SEGMENT_STATUSES = new Set(['pending', 'processing', 'complete', 'failed', 'retry_wait']);
export const JOB_RESULT_STATUSES = new Set(['complete', 'partial_failed', 'failed']);
export const SYNTHESIS_WORK_STATUSES = Object.keys(VALID_TRANSITIONS)
  .filter(status => [...JOB_RESULT_STATUSES].every(next => VALID_TRANSITIONS[status].has(next)));
export const ABSTRACTION_RUNNABLE_STATUSES = ['ready', 'queued', 'planning', 'abstracting'];

const RAW_PAYLOAD_KEYS = new Set([
  'data',
  'base64',
  'csvText',
  'abstract',
  'abstractText',
  'finalTitleOpinion',
  'titleOpinion',
  'opinion',
]);
const MAX_FOLLOWUP_QUESTION_CHARS = 2000;
const MAX_RESULT_WARNINGS = 500;
const MAX_RESULT_FAILED_DOCUMENTS = 1000;
const MAX_RESULT_READ_DOCUMENTS = 5000;
const MAX_TITLE_OPINION_CHARS = 4_000_000;
const ALLOWED_IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const DEFAULT_ABSTRACTION_MAX_ATTEMPTS = 5;
const DEFAULT_ABSTRACTION_MAX_RECLAIMS = 8;

const EXTENSION_MEDIA_TYPES = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

export class JobApiError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
    this.expose = statusCode >= 400 && statusCode < 500;
  }
}

export function parseJsonBody(body) {
  if (body === undefined || body === null || body === '') return {};
  if (typeof body === 'string') {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('JSON body must be an object.');
    }
    return parsed;
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new SyntaxError('JSON body must be an object.');
  }
  return body;
}

export function abstractionMaxAttempts(options = {}) {
  const raw = options.maxAttempts ?? process.env.ABSTRACTION_MAX_ATTEMPTS;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 1) return Math.min(value, 12);
  return DEFAULT_ABSTRACTION_MAX_ATTEMPTS;
}

export function abstractionMaxReclaims(options = {}) {
  const raw = options.maxReclaims;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 1) return Math.min(value, 32);
  return DEFAULT_ABSTRACTION_MAX_RECLAIMS;
}

export function applyAbstractionClaim(chunk, options = {}) {
  const workerId = options.workerId || `wkr_${Math.random().toString(36).slice(2, 10)}`;
  const leaseMs = Math.max(1, Number(options.leaseMs) || 90_000);
  const maxAttempts = abstractionMaxAttempts(options);
  const maxReclaims = abstractionMaxReclaims(options);
  const sameWorker = chunk.abstractionStatus === 'processing' && chunk.abstractionWorkerId === workerId;
  const nextAttempts = sameWorker
    ? (Number(chunk.abstractionAttempts) || 0)
    : (Number(chunk.abstractionAttempts) || 0) + 1;
  const nextReclaims = sameWorker ? (Number(chunk.abstractionReclaims) || 0) + 1 : 0;
  const nowIso = options.nowIso || new Date().toISOString();
  if (nextAttempts > maxAttempts || nextReclaims > maxReclaims) {
    return {
      ...chunk,
      abstractionStatus: 'failed',
      abstractionAttempts: nextAttempts,
      abstractionReclaims: nextReclaims,
      abstractionErrorType: 'max_attempts',
      abstractionErrorMessage: 'Abstraction attempt limit exceeded.',
      abstractionClaimedAt: null,
      abstractionLeaseExpiresAt: null,
      abstractionWorkerId: null,
      abstractionRetryAt: null,
      updatedAt: nowIso,
    };
  }
  return {
    ...chunk,
    abstractionStatus: 'processing',
    abstractionAttempts: nextAttempts,
    abstractionReclaims: nextReclaims,
    abstractionErrorType: null,
    abstractionErrorMessage: null,
    abstractionClaimedAt: nowIso,
    abstractionLeaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
    abstractionWorkerId: workerId,
    abstractionRetryAt: null,
    updatedAt: nowIso,
  };
}

export function deriveSynthesisProgress({
  job,
  counts,
  hasResultRow,
  mergeLeaseHeld,
}) {
  const hasResult = Boolean(hasResultRow);
  const jobTerminal = TERMINAL_STATUSES.has(job?.status);
  const segmentsAllFinished = (counts?.total || 0) > 0
    && ((counts.pending || 0) + (counts.processing || 0) + (counts.retry_wait || 0)) === 0;
  const mergeInProgress = !jobTerminal && (Boolean(mergeLeaseHeld) || (segmentsAllFinished && !hasResult));
  return { hasResult, mergeInProgress, mergeLeaseHeld: Boolean(mergeLeaseHeld) };
}

export function hasRawPayloadFields(value) {
  const stack = [value];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, nested] of Object.entries(current)) {
      if (RAW_PAYLOAD_KEYS.has(key)) return true;
      stack.push(nested);
    }
  }
  return false;
}

export const MAX_SUBJECT_TRACT_CHARS = 20_000;
export const MAX_CONTEXT_NOTES_CHARS = 10_000;
export const MAX_JOB_NAME_CHARS = 500;

function tooLongReason(value, maxLength, label) {
  const length = typeof value === 'string' ? value.trim().length : 0;
  return length > maxLength
    ? `${label} is ${length} characters. The limit is ${maxLength}. Shorten it and try again.`
    : null;
}

function truncateText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function toInteger(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return NaN;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return NaN;
  return parsed;
}

function isSafeMetadataString(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

function isAllowedMediaType(value) {
  return value === 'application/pdf' || value === 'text/csv' || ALLOWED_IMAGE_MEDIA_TYPES.has(value || '');
}

export function normalizeMediaType(value, filename = '') {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const provided = raw === 'image/jpg' ? 'image/jpeg' : raw;
  if (isAllowedMediaType(provided)) return provided;
  const match = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  const ext = match ? match[1].toLowerCase() : '';
  return EXTENSION_MEDIA_TYPES[ext] || provided || 'application/octet-stream';
}

function normalizeChecksum(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{32,128}$/i.test(value.trim())) return false;
  return value.trim().toLowerCase();
}

function isAllowedBlobUrl(value) {
  return isAllowedStorageUrl(value);
}

export function buildChunkBlobKey(jobId, chunkId, originalFilename) {
  return buildObjectKey(jobId, chunkId, originalFilename);
}

function buildChunkBlobPrefix(jobId, chunkId) {
  return `jobs/${jobId}/chunks/${chunkId}/`;
}

export function validateCreateJobInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid job request body.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Phase 1 job metadata must not include raw documents, abstracts, CSV text, base64 payloads, or title opinions.' };
  }
  const totalDocuments = toInteger(input.totalDocuments, Array.isArray(input.documents) ? input.documents.length : 0);
  if (!Number.isInteger(totalDocuments) || totalDocuments < 0 || totalDocuments > MAX_TOTAL_DOCUMENTS) {
    return { valid: false, reason: `totalDocuments must be an integer from 0 to ${MAX_TOTAL_DOCUMENTS}.` };
  }
  const subjectTract = input.subjectTract ?? input.tractDescription;
  const tooLong = tooLongReason(subjectTract, MAX_SUBJECT_TRACT_CHARS, 'Subject tract')
    || tooLongReason(input.contextNotes, MAX_CONTEXT_NOTES_CHARS, 'Additional context');
  if (tooLong) return { valid: false, reason: tooLong };
  return {
    valid: true,
    value: {
      subjectTract: truncateText(subjectTract, MAX_SUBJECT_TRACT_CHARS),
      contextNotes: truncateText(input.contextNotes, MAX_CONTEXT_NOTES_CHARS),
      totalDocuments,
    },
  };
}

export function validatePatchJobInput(input, existingJob) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, statusCode: 400, reason: 'Invalid job update body.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, statusCode: 400, reason: 'Phase 1 job updates must not include raw documents, abstracts, CSV text, base64 payloads, or title opinions.' };
  }

  const patch = {};
  if (input.status !== undefined) {
    if (!ALLOWED_STATUSES.has(input.status)) {
      return { valid: false, statusCode: 400, reason: 'Invalid job status.' };
    }
    if (input.status === 'canceled' && existingJob.status !== 'canceled') {
      return { valid: false, statusCode: 409, reason: 'Cancel a job with POST /api/jobs/:id/cancel.' };
    }
    if (!isValidStatusTransition(existingJob.status, input.status)) {
      return { valid: false, statusCode: 409, reason: `Invalid job status transition from ${existingJob.status} to ${input.status}.` };
    }
    patch.status = input.status;
  }

  for (const [field, max] of [
    ['completedDocuments', existingJob.totalDocuments],
    ['failedDocuments', existingJob.totalDocuments],
  ]) {
    if (input[field] !== undefined) {
      const value = toInteger(input[field]);
      if (!Number.isInteger(value) || value < 0 || value > max) {
        return { valid: false, statusCode: 400, reason: `${field} must be an integer from 0 to totalDocuments.` };
      }
      patch[field] = value;
    }
  }

  const completedDocuments = patch.completedDocuments ?? existingJob.completedDocuments;
  const failedDocuments = patch.failedDocuments ?? existingJob.failedDocuments;
  const writesCounts = patch.completedDocuments !== undefined || patch.failedDocuments !== undefined;
  if (writesCounts && completedDocuments + failedDocuments > existingJob.totalDocuments) {
    return { valid: false, statusCode: 400, reason: 'completedDocuments plus failedDocuments cannot exceed totalDocuments.' };
  }

  if (input.subjectTract !== undefined || input.tractDescription !== undefined) {
    return { valid: false, statusCode: 400, reason: 'The subject tract cannot change after a job starts. Send jobName to rename the job.' };
  }
  if (input.jobName !== undefined) {
    const tooLong = tooLongReason(input.jobName, MAX_JOB_NAME_CHARS, 'Job name');
    if (tooLong) return { valid: false, statusCode: 400, reason: tooLong };
    patch.jobName = truncateText(input.jobName, MAX_JOB_NAME_CHARS)?.replace(/[\r\n\u0085\u2028\u2029]+/g, ' ') ?? null;
  }
  const currentPhase = truncateText(input.currentPhase, 200);
  if (currentPhase) patch.currentPhase = currentPhase;
  if (input.errorMessage !== undefined) patch.errorMessage = truncateText(input.errorMessage, 1000);
  return { valid: true, patch };
}

function sanitizeResultWarning(value) {
  if (typeof value === 'string') return truncateText(value, 1000);
  if (value && typeof value === 'object') return truncateText(value.message || value.error || JSON.stringify(value), 1000);
  return null;
}

function sanitizeResultFailedDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const label = truncateText(String(value || ''), MAX_FILENAME_LENGTH);
    return label ? { name: label } : null;
  }
  return {
    id: truncateText(value.id, 200),
    documentId: truncateText(value.documentId || value.document_id, 200),
    originalFilename: truncateText(value.originalFilename || value.filename || value.name, MAX_FILENAME_LENGTH),
    errorMessage: truncateText(value.errorMessage || value.lastError || value.error, 1000),
    ...(value.partlyRead === true ? { partlyRead: true } : {}),
    ...(Number.isInteger(value.docNumber) && value.docNumber > 0 ? { docNumber: value.docNumber } : {}),
  };
}

export function inferSynthesisDriver(result) {
  if (!result) return null;
  if (result.synthesisDriver === 'browser' || result.synthesisDriver === 'server') return result.synthesisDriver;
  const warnings = (result.warnings || []).map(w => String(w));
  if (warnings.includes('synthesis_driver:browser')) return 'browser';
  if (warnings.includes('synthesis_driver:server')) return 'server';
  if (result.finalTitleOpinion) return 'server';
  return null;
}

export function validateSaveJobResultInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, statusCode: 400, reason: 'Invalid job result body.' };
  }
  const finalTitleOpinion = truncateText(
    input.finalTitleOpinion ?? input.titleOpinion ?? input.opinion,
    MAX_TITLE_OPINION_CHARS,
  );
  if (!finalTitleOpinion) {
    return { valid: false, statusCode: 400, reason: 'finalTitleOpinion is required.' };
  }
  const status = JOB_RESULT_STATUSES.has(input.status) ? input.status : 'complete';
  const warnings = Array.isArray(input.warnings)
    ? input.warnings.slice(0, MAX_RESULT_WARNINGS).map(sanitizeResultWarning).filter(w => w && !w.startsWith('synthesis_driver:'))
    : [];
  const failedDocuments = Array.isArray(input.failedDocuments)
    ? input.failedDocuments.slice(0, MAX_RESULT_FAILED_DOCUMENTS).map(sanitizeResultFailedDocument).filter(Boolean)
    : [];
  const inputTokens = toInteger(input.inputTokens, null);
  const outputTokens = toInteger(input.outputTokens, null);
  const payloadBytes = toInteger(input.payloadBytes, null);
  const synthesisDurationMs = toInteger(input.synthesisDurationMs, null);
  for (const [fieldName, fieldVal] of [
    ['inputTokens', inputTokens],
    ['outputTokens', outputTokens],
    ['payloadBytes', payloadBytes],
    ['synthesisDurationMs', synthesisDurationMs],
  ]) {
    if (Number.isInteger(fieldVal) && fieldVal > MAX_INT4) {
      return { valid: false, statusCode: 400, reason: `${fieldName} exceeds maximum supported integer value.` };
    }
  }
  const synthesisDriver = input.synthesisDriver === 'browser' ? 'browser' : null;
  if (synthesisDriver === 'browser') {
    warnings.unshift('synthesis_driver:browser');
  }
  return {
    valid: true,
    payload: {
      planId: truncateText(input.planId, 200),
      status,
      finalTitleOpinion,
      // Documents the browser read from the file itself. The server never receives those readings.
      readDocumentIds: synthesisDriver === 'browser' && Array.isArray(input.readDocumentIds)
        ? input.readDocumentIds.filter(id => typeof id === 'string' && id.startsWith('doc_') && id.length <= 200).slice(0, MAX_RESULT_READ_DOCUMENTS)
        : [],
      warnings,
      failedDocuments,
      modelUsed: truncateText(input.modelUsed, 100),
      inputTokens: Number.isInteger(inputTokens) && inputTokens >= 0 && inputTokens <= MAX_INT4 ? inputTokens : null,
      outputTokens: Number.isInteger(outputTokens) && outputTokens >= 0 && outputTokens <= MAX_INT4 ? outputTokens : null,
      payloadBytes: Number.isInteger(payloadBytes) && payloadBytes >= 0 && payloadBytes <= MAX_INT4 ? payloadBytes : null,
      synthesisDurationMs: Number.isInteger(synthesisDurationMs) && synthesisDurationMs >= 0 && synthesisDurationMs <= MAX_INT4 ? synthesisDurationMs : null,
      synthesisDriver,
    },
  };
}

export function validateCreateDocumentInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid document request body.' };
  }
  if (String(input.fingerprint || '').trim().startsWith('continuation:')) {
    return { valid: false, reason: 'fingerprint uses a reserved prefix.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Durable document metadata must not include raw document contents, base64 payloads, CSV text, abstracts, or title opinions.' };
  }
  if (!isSafeMetadataString(input.originalFilename, MAX_FILENAME_LENGTH)) {
    return { valid: false, reason: 'originalFilename is required.' };
  }
  const mediaType = normalizeMediaType(input.mediaType, input.originalFilename);
  if (!isAllowedMediaType(mediaType) || mediaType.length > MAX_MEDIA_TYPE_LENGTH) {
    return { valid: false, reason: 'mediaType must be application/pdf, text/csv, image/jpeg, image/png, image/gif, or image/webp.' };
  }
  const sizeBytes = toInteger(input.sizeBytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_INT4) {
    return { valid: false, reason: 'sizeBytes must be a non-negative integer.' };
  }
  const pageStart = toInteger(input.pageStart, null);
  const pageEnd = toInteger(input.pageEnd, null);
  if ((pageStart !== null || pageEnd !== null) && (!Number.isInteger(pageStart) || !Number.isInteger(pageEnd) || pageStart < 1 || pageEnd < pageStart || pageStart > MAX_INT4 || pageEnd > MAX_INT4)) {
    return { valid: false, reason: 'pageStart and pageEnd must be a valid 1-based range.' };
  }
  const checksumSha256 = normalizeChecksum(input.checksumSha256 ?? input.checksum);
  if (checksumSha256 === false) {
    return { valid: false, reason: 'checksumSha256 must be a hex checksum string.' };
  }
  return {
    valid: true,
    value: {
      originalFilename: truncateText(input.originalFilename, MAX_FILENAME_LENGTH),
      mediaType,
      sizeBytes,
      pageStart,
      pageEnd,
      splitFrom: truncateText(input.splitFrom, MAX_FILENAME_LENGTH),
      fingerprint: truncateText(input.fingerprint, MAX_FINGERPRINT_LENGTH),
      checksumSha256,
      uploadStatus: DOCUMENT_UPLOAD_STATUSES.has(input.uploadStatus) ? input.uploadStatus : 'pending',
    },
  };
}

export function validateCreateChunkInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid chunk request body.' };
  }
  if (String(input.fingerprint || '').trim().startsWith('continuation:')) {
    return { valid: false, reason: 'fingerprint uses a reserved prefix.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Durable chunk metadata must not include raw document contents, base64 payloads, CSV text, abstracts, or title opinions.' };
  }
  const chunkOrder = toInteger(input.chunkOrder ?? input.sequenceIndex, 0);
  if (!Number.isInteger(chunkOrder) || chunkOrder < 0 || chunkOrder >= MAX_TOTAL_DOCUMENTS * 20) {
    return { valid: false, reason: 'chunkOrder must be a non-negative integer.' };
  }
  if (!isSafeMetadataString(input.originalFilename, MAX_FILENAME_LENGTH)) {
    return { valid: false, reason: 'originalFilename is required.' };
  }
  const mediaType = normalizeMediaType(input.mediaType, input.originalFilename);
  if (!isAllowedMediaType(mediaType) || mediaType.length > MAX_MEDIA_TYPE_LENGTH) {
    return { valid: false, reason: 'mediaType must be application/pdf, text/csv, image/jpeg, image/png, image/gif, or image/webp.' };
  }
  const sizeBytes = toInteger(input.sizeBytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_INT4) {
    return { valid: false, reason: 'sizeBytes must be a positive integer; empty files cannot be uploaded.' };
  }
  const pageStart = toInteger(input.pageStart, null);
  const pageEnd = toInteger(input.pageEnd, null);
  if ((pageStart !== null || pageEnd !== null) && (!Number.isInteger(pageStart) || !Number.isInteger(pageEnd) || pageStart < 1 || pageEnd < pageStart || pageStart > MAX_INT4 || pageEnd > MAX_INT4)) {
    return { valid: false, reason: 'pageStart and pageEnd must be a valid 1-based range.' };
  }
  if (!isSafeMetadataString(input.fingerprint, MAX_FINGERPRINT_LENGTH)) {
    return { valid: false, reason: 'fingerprint is required.' };
  }
  const checksumSha256 = normalizeChecksum(input.checksumSha256 ?? input.checksum);
  if (checksumSha256 === false) {
    return { valid: false, reason: 'checksumSha256 must be a hex checksum string.' };
  }
  return {
    valid: true,
    value: {
      chunkOrder,
      originalFilename: truncateText(input.originalFilename, MAX_FILENAME_LENGTH),
      mediaType,
      sizeBytes,
      pageStart,
      pageEnd,
      splitFrom: truncateText(input.splitFrom, MAX_FILENAME_LENGTH),
      fingerprint: truncateText(input.fingerprint, MAX_FINGERPRINT_LENGTH),
      checksumSha256,
      uploadStatus: CHUNK_UPLOAD_STATUSES.has(input.uploadStatus) ? input.uploadStatus : 'pending',
    },
  };
}

export function validateImportContinuationInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid import-continuation request body.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Import-continuation must not include raw documents, abstracts, CSV text, base64 payloads, or title opinions.' };
  }
  const sourceJobId = truncateText(input.sourceJobId, 200);
  if (!sourceJobId || !/^job_[a-z0-9_-]+$/i.test(sourceJobId)) {
    return { valid: false, reason: 'sourceJobId must be a valid job id.' };
  }
  // How many documents the page is about to add. Older pages do not send it.
  const newDocuments = input.newDocuments ?? null;
  if (newDocuments !== null && (!Number.isInteger(newDocuments) || newDocuments < 0 || newDocuments > MAX_TOTAL_DOCUMENTS)) {
    return { valid: false, reason: `newDocuments must be an integer from 0 to ${MAX_TOTAL_DOCUMENTS}.` };
  }
  return { valid: true, value: { sourceJobId, newDocuments } };
}

export function validatePatchChunkInput(input, context = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid chunk update body.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Durable chunk updates must not include raw document contents, base64 payloads, CSV text, abstracts, or title opinions.' };
  }
  const patch = {};
  if (input.uploadStatus !== undefined) {
    if (!CHUNK_UPLOAD_STATUSES.has(input.uploadStatus)) {
      return { valid: false, reason: 'Invalid chunk uploadStatus.' };
    }
    if (input.uploadStatus === 'uploaded' && (!input.blobUrl || !input.blobKey)) {
      return { valid: false, reason: 'Uploaded chunks must include blobKey and blobUrl.' };
    }
    patch.uploadStatus = input.uploadStatus;
  }
  if (input.blobKey !== undefined) {
    if (!isSafeMetadataString(input.blobKey, MAX_BLOB_REF_LENGTH) || input.blobKey.includes('..')) {
      return { valid: false, reason: 'Invalid blobKey.' };
    }
    if (context.jobId && context.chunkId && !input.blobKey.startsWith(buildChunkBlobPrefix(context.jobId, context.chunkId))) {
      return { valid: false, reason: 'blobKey must match the job and chunk upload prefix.' };
    }
    patch.blobKey = input.blobKey;
  }
  if (input.blobUrl !== undefined) {
    if (!isSafeMetadataString(input.blobUrl, MAX_BLOB_REF_LENGTH) || !isAllowedBlobUrl(input.blobUrl)) {
      return { valid: false, reason: 'Invalid blobUrl.' };
    }
    patch.blobUrl = input.blobUrl;
  }
  if (patch.blobKey !== undefined || patch.blobUrl !== undefined) {
    const objectKey = patch.blobKey !== undefined ? patch.blobKey : context.existingBlobKey;
    const objectUrl = patch.blobUrl !== undefined ? patch.blobUrl : context.existingBlobUrl;
    if (patch.blobUrl !== undefined || objectUrl) {
      if (typeof objectKey !== 'string' || typeof objectUrl !== 'string' || !objectKey || !objectUrl) {
        return { valid: false, reason: 'blobKey and blobUrl must both refer to the same object.' };
      }
      if (context.jobId && context.chunkId && !objectKey.startsWith(buildChunkBlobPrefix(context.jobId, context.chunkId))) {
        return { valid: false, reason: 'blobKey must match the job and chunk upload prefix.' };
      }
      const storageRef = validateObjectRef({
        jobId: context.jobId,
        chunkId: context.chunkId,
        objectKey,
        objectUrl,
      });
      if (!storageRef.valid) return { valid: false, reason: storageRef.reason };
    }
  }
  const checksumSha256 = normalizeChecksum(input.checksumSha256 ?? input.checksum);
  if (checksumSha256 === false) {
    return { valid: false, reason: 'checksumSha256 must be a hex checksum string.' };
  }
  if (checksumSha256) patch.checksumSha256 = checksumSha256;
  if (input.lastErrorMessage !== undefined || input.errorMessage !== undefined) {
    patch.lastErrorMessage = truncateText(input.lastErrorMessage ?? input.errorMessage, 1000);
  }
  return { valid: true, patch };
}

export function validateFollowupRequestInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid follow-up request body.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Follow-up requests must not include raw documents, abstracts, CSV text, base64 payloads, or title opinions.' };
  }
  const question = typeof input.question === 'string' ? input.question.trim() : '';
  if (!question) return { valid: false, reason: 'question is required.' };
  if (question.length > MAX_FOLLOWUP_QUESTION_CHARS) {
    return { valid: false, reason: `question must be ${MAX_FOLLOWUP_QUESTION_CHARS} characters or fewer.` };
  }
  return { valid: true, value: { question } };
}

export function validateSynthesisRequestInput(input) {
  if (input === undefined || input === null || input === '') return { valid: true, value: { rebuild: false } };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid synthesis request body.' };
  }
  if (hasRawPayloadFields(input)) {
    return { valid: false, reason: 'Synthesis endpoints must not accept raw documents, abstracts, CSV text, base64 payloads, or title opinions. The server reads stored abstracts directly.' };
  }
  if (input.rebuild !== undefined && typeof input.rebuild !== 'boolean') {
    return { valid: false, reason: 'rebuild must be a boolean.' };
  }
  if (input.force !== undefined && typeof input.force !== 'boolean') {
    return { valid: false, reason: 'force must be a boolean.' };
  }
  return { valid: true, value: { rebuild: input.rebuild === true || input.force === true } };
}

export function isValidStatusTransition(fromStatus, toStatus) {
  return Boolean(VALID_TRANSITIONS[fromStatus]?.has(toStatus));
}

export function assertValidStatusTransition(fromStatus, toStatus) {
  if (!isValidStatusTransition(fromStatus, toStatus)) {
    const error = new JobApiError(`Invalid job status transition from ${fromStatus} to ${toStatus}.`, 409);
    error.code = 'invalid_job_status_transition';
    throw error;
  }
}

export function isInvalidJobStatusTransition(error) {
  return error instanceof JobApiError && error.statusCode === 409 && error.code === 'invalid_job_status_transition';
}
