import { randomUUID } from 'crypto';
import { neon } from '@neondatabase/serverless';
import { getClientIp } from './client-ip.js';
import {
  setJobSecurityHeaders,
  createRequestId,
  publicRequestId,
  secureCompare,
  requireJobPassword,
  enforceJobRateLimit,
  resetJobRateLimits,
} from './auth.js';
import {
  JobApiError,
  ALLOWED_STATUSES,
  TERMINAL_STATUSES,
  VALID_TRANSITIONS,
  JOB_RESULT_STATUSES,
  SYNTHESIS_SEGMENT_STATUSES,
  SYNTHESIS_WORK_STATUSES,
  ABSTRACTION_RUNNABLE_STATUSES,
  abstractionMaxAttempts,
  abstractionMaxReclaims,
  parseJsonBody,
  applyAbstractionClaim,
  deriveSynthesisProgress,
  hasRawPayloadFields,
  buildChunkBlobKey,
  validateCreateJobInput,
  validatePatchJobInput,
  inferSynthesisDriver,
  validateSaveJobResultInput,
  validateCreateDocumentInput,
  validateCreateChunkInput,
  validateImportContinuationInput,
  validatePatchChunkInput,
  validateFollowupRequestInput,
  validateSynthesisRequestInput,
  isValidStatusTransition,
  assertValidStatusTransition,
  isInvalidJobStatusTransition,
} from './validators.js';
import { createSchemaEnsurer } from './schema.js';
import {
  canCopyCarriedUnreadObjects,
  copyCarriedUnreadObject,
  isOriginalFileExpiredError,
  ORIGINAL_FILE_EXPIRED_MESSAGE,
  ORIGINAL_FILE_EXPIRED_TYPE,
  validateChunkFinalizationStorage,
} from './storage.js';

let cachedStore = null;

export {
  getClientIp,
  setJobSecurityHeaders,
  createRequestId,
  publicRequestId,
  secureCompare,
  requireJobPassword,
  enforceJobRateLimit,
  resetJobRateLimits,
  JobApiError,
  ALLOWED_STATUSES,
  TERMINAL_STATUSES,
  VALID_TRANSITIONS,
  JOB_RESULT_STATUSES,
  SYNTHESIS_SEGMENT_STATUSES,
  SYNTHESIS_WORK_STATUSES,
  ABSTRACTION_RUNNABLE_STATUSES,
  parseJsonBody,
  applyAbstractionClaim,
  deriveSynthesisProgress,
  hasRawPayloadFields,
  buildChunkBlobKey,
  validateCreateJobInput,
  validatePatchJobInput,
  inferSynthesisDriver,
  validateSaveJobResultInput,
  validateCreateDocumentInput,
  validateCreateChunkInput,
  validateImportContinuationInput,
  validatePatchChunkInput,
  validateFollowupRequestInput,
  validateSynthesisRequestInput,
  isValidStatusTransition,
  assertValidStatusTransition,
  isInvalidJobStatusTransition,
};

function rowToJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    subjectTract: row.subject_tract,
    jobName: row.job_name || null,
    uploadsFinalizedAt: row.uploads_finalized_at instanceof Date ? row.uploads_finalized_at.toISOString() : row.uploads_finalized_at,
    contextNotes: row.context_notes,
    totalDocuments: row.total_documents,
    totalChunks: row.total_chunks ?? 0,
    completedDocuments: row.completed_documents,
    failedDocuments: row.failed_documents,
    completedChunks: row.completed_chunks ?? 0,
    failedChunks: row.failed_chunks ?? 0,
    abstractChunkTotal: row.abstract_chunk_total ?? row.total_chunks ?? 0,
    abstractChunkCompleted: row.abstract_chunk_completed ?? 0,
    abstractChunkFailed: row.abstract_chunk_failed ?? 0,
    currentPhase: row.current_phase,
    errorMessage: row.error_message,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
    synthesisPlanId: row.synthesis_plan_id || null,
    synthesisMergeWorkerId: row.synthesis_merge_worker_id || null,
    synthesisMergeLeaseExpiresAt: row.synthesis_merge_lease_expires_at instanceof Date
      ? row.synthesis_merge_lease_expires_at.toISOString()
      : row.synthesis_merge_lease_expires_at,
    synthesisPreviewText: row.synthesis_preview_text || null,
    synthesisPreviewComplete: Boolean(row.synthesis_preview_complete),
    synthesisPreviewDegraded: Boolean(row.synthesis_preview_degraded),
    synthesisPreviewBytes: row.synthesis_preview_bytes ?? 0,
    synthesisPreviewUpdatedAt: row.synthesis_preview_updated_at instanceof Date
      ? row.synthesis_preview_updated_at.toISOString()
      : row.synthesis_preview_updated_at,
    synthesisPreviewModelUsed: row.synthesis_preview_model_used || null,
  };
}

function rowToDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    originalFilename: row.original_filename,
    mediaType: row.media_type,
    sizeBytes: row.size_bytes,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    splitFrom: row.split_from,
    fingerprint: row.fingerprint,
    checksumSha256: row.checksum_sha256,
    uploadStatus: row.upload_status,
    chunkCount: row.chunk_count,
    completedChunkCount: row.completed_chunk_count,
    failedChunkCount: row.failed_chunk_count,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function rowToChunk(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    documentId: row.document_id,
    chunkOrder: row.chunk_order,
    originalFilename: row.original_filename,
    blobKey: row.blob_key,
    blobUrl: row.blob_url,
    mediaType: row.media_type,
    sizeBytes: row.size_bytes,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    splitFrom: row.split_from,
    fingerprint: row.fingerprint,
    checksumSha256: row.checksum_sha256,
    uploadStatus: row.upload_status,
    uploadAttempts: row.upload_attempts,
    lastErrorMessage: row.last_error_message,
    abstractionStatus: row.abstraction_status || 'pending',
    abstractionAttempts: row.abstraction_attempts ?? 0,
    abstractionReclaims: row.abstraction_reclaims ?? 0,
    abstractionErrorType: row.abstraction_error_type,
    abstractionErrorMessage: row.abstraction_error_message,
    abstractionClaimedAt: row.abstraction_claimed_at instanceof Date ? row.abstraction_claimed_at.toISOString() : row.abstraction_claimed_at,
    abstractionLeaseExpiresAt: row.abstraction_lease_expires_at instanceof Date ? row.abstraction_lease_expires_at.toISOString() : row.abstraction_lease_expires_at,
    abstractionWorkerId: row.abstraction_worker_id,
    abstractionRetryAt: row.abstraction_retry_at instanceof Date ? row.abstraction_retry_at.toISOString() : row.abstraction_retry_at,
    abstractionEscalationStarted: row.abstraction_escalation_started === true,
    payloadBytes: row.payload_bytes,
    latencyMs: row.latency_ms,
    modelUsed: row.model_used,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    splitParentChunkId: row.split_parent_chunk_id,
    splitReason: row.split_reason,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
    abstractionCompletedAt: row.abstraction_completed_at instanceof Date ? row.abstraction_completed_at.toISOString() : row.abstraction_completed_at,
  };
}

function rowToAbstract(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    documentId: row.document_id,
    chunkId: row.chunk_id,
    chunkOrder: row.chunk_order,
    originalFilename: row.original_filename,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    splitFrom: row.split_from,
    sourceFilename: row.source_filename,
    blobKey: row.blob_key,
    blobUrl: row.blob_url,
    abstractText: row.abstract_text,
    modelUsed: row.model_used,
    payloadBytes: row.payload_bytes,
    latencyMs: row.latency_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    status: row.status,
    attemptCount: row.attempt_count,
    errorType: row.error_type,
    errorMessage: row.error_message,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function rowToSynthesisSegment(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    planId: row.plan_id,
    segmentIndex: row.segment_index,
    startSequenceIndex: row.start_sequence_index,
    endSequenceIndex: row.end_sequence_index,
    documentIds: Array.isArray(row.document_ids) ? row.document_ids : (row.document_ids ? JSON.parse(row.document_ids) : []),
    filenames: Array.isArray(row.filenames) ? row.filenames : (row.filenames ? JSON.parse(row.filenames) : []),
    estimatedBytes: row.estimated_bytes,
    status: row.status,
    attemptCount: row.attempt_count,
    summaryText: row.summary_text,
    modelUsed: row.model_used,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    payloadBytes: row.payload_bytes,
    latencyMs: row.latency_ms,
    errorType: row.error_type,
    errorMessage: row.error_message,
    warnings: Array.isArray(row.warnings) ? row.warnings : (row.warnings ? JSON.parse(row.warnings) : []),
    leaseExpiresAt: row.lease_expires_at instanceof Date ? row.lease_expires_at.toISOString() : row.lease_expires_at,
    claimedAt: row.claimed_at instanceof Date ? row.claimed_at.toISOString() : row.claimed_at,
    workerId: row.worker_id,
    retryAt: row.retry_at instanceof Date ? row.retry_at.toISOString() : row.retry_at,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at,
  };
}

function rowToJobResult(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    planId: row.plan_id,
    status: row.status,
    finalTitleOpinion: row.final_title_opinion,
    warnings: Array.isArray(row.warnings_json) ? row.warnings_json : (row.warnings_json ? JSON.parse(row.warnings_json) : []),
    failedDocuments: Array.isArray(row.failed_documents_json) ? row.failed_documents_json : (row.failed_documents_json ? JSON.parse(row.failed_documents_json) : []),
    modelUsed: row.model_used,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    payloadBytes: row.payload_bytes,
    synthesisDurationMs: row.synthesis_duration_ms,
    generatedAt: row.generated_at instanceof Date ? row.generated_at.toISOString() : row.generated_at,
  };
}

function rowToFollowupMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    question: row.question,
    answer: row.answer,
    modelUsed: row.model_used,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    payloadBytes: row.payload_bytes,
    retrievedDocumentIds: Array.isArray(row.retrieved_document_ids) ? row.retrieved_document_ids : (row.retrieved_document_ids ? JSON.parse(row.retrieved_document_ids) : []),
    truncationWarning: row.truncation_warning,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

// What String.trim() removes, so SQL and synthesis agree on which readings are empty.
const BLANK_CHARACTERS = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

export function getDatabaseUrl(env = process.env) {
  return env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_PRISMA_URL || '';
}

export function createSqlClient(databaseUrl) {
  return neon(databaseUrl);
}

export function createPostgresJobStore({ sql: sqlClient } = {}) {
  const databaseUrl = getDatabaseUrl();
  if (!sqlClient && !databaseUrl) {
    return null;
  }
  const sql = sqlClient || createSqlClient(databaseUrl);
  const ensureSchema = createSchemaEnsurer(sql);

  async function refreshUploadCounts(jobId) {
    const jobRows = await sql`
      WITH counts AS (
        SELECT
          COUNT(*)::integer AS total_chunks,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded')::integer AS completed_chunks,
          COUNT(*) FILTER (WHERE upload_status = 'failed')::integer AS failed_chunks
        FROM document_chunks
        WHERE job_id = ${jobId}
      )
      UPDATE analysis_jobs
      SET
        total_chunks = counts.total_chunks,
        completed_chunks = counts.completed_chunks,
        failed_chunks = counts.failed_chunks,
        updated_at = now()
      FROM counts
      WHERE id = ${jobId}
      RETURNING analysis_jobs.*
    `;
    return rowToJob(jobRows[0]);
  }

  async function refreshDocumentCountsBatch(jobId, documentIds, q = sql) {
    if (!documentIds.length) return;
    await q`
      WITH counts AS (
        SELECT
          document_id,
          COUNT(*)::integer AS total,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded')::integer AS uploaded,
          COUNT(*) FILTER (WHERE upload_status = 'failed')::integer AS failed
        FROM document_chunks
        WHERE job_id = ${jobId}
          AND document_id = ANY(${documentIds}::text[])
        GROUP BY document_id
      )
      UPDATE job_documents AS d
      SET
        chunk_count = counts.total,
        completed_chunk_count = counts.uploaded,
        failed_chunk_count = counts.failed,
        upload_status = CASE
          WHEN counts.total > 0 AND counts.uploaded = counts.total THEN 'uploaded'
          WHEN counts.failed > 0 THEN 'failed'
          WHEN counts.total > 0 THEN 'uploading'
          ELSE d.upload_status
        END,
        updated_at = now()
      FROM counts
      WHERE d.id = counts.document_id AND d.job_id = ${jobId}
    `;
  }

  async function refreshDocumentCounts(jobId, documentId) {
    const rows = await sql`
      WITH counts AS (
        SELECT
          COUNT(*)::integer AS total,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded')::integer AS uploaded,
          COUNT(*) FILTER (WHERE upload_status = 'failed')::integer AS failed
        FROM document_chunks
        WHERE document_id = ${documentId} AND job_id = ${jobId}
      )
      UPDATE job_documents
      SET
        chunk_count = counts.total,
        completed_chunk_count = counts.uploaded,
        failed_chunk_count = counts.failed,
        upload_status = CASE
          WHEN counts.total > 0 AND counts.uploaded = counts.total THEN 'uploaded'
          WHEN counts.failed > 0 THEN 'failed'
          WHEN counts.total > 0 THEN 'uploading'
          ELSE upload_status
        END,
        updated_at = now()
      FROM counts
      WHERE id = ${documentId} AND job_id = ${jobId}
      RETURNING job_documents.*
    `;
    return rowToDocument(rows[0]);
  }

  async function refreshAbstractionCounts(jobId) {
    const rollup = q => q`
      WITH counts AS (
        SELECT
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status <> 'split_superseded')::integer AS total,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'completed')::integer AS completed,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'failed')::integer AS failed,
          -- Failures carried from an earlier job are already known, so they must not hold up the opinion.
          COUNT(*) FILTER (
            WHERE upload_status = 'uploaded' AND abstraction_status = 'failed'
              AND NOT starts_with(COALESCE(fingerprint, ''), 'continuation:')
          )::integer AS new_failed,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'retry_wait')::integer AS retry_wait,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'processing')::integer AS processing,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'pending')::integer AS pending,
          COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'split_superseded')::integer AS superseded
        FROM document_chunks
        WHERE job_id = ${jobId}
      ),
      document_counts AS (
        SELECT
          COUNT(*) FILTER (
            WHERE chunk_count > 0
              AND completed_chunks = chunk_count
              AND failed_chunks = 0
          )::integer AS completed_documents,
          COUNT(*) FILTER (
            WHERE chunk_count > 0
              AND failed_chunks > 0
              AND completed_chunks + failed_chunks = chunk_count
          )::integer AS failed_documents
        FROM (
          SELECT
            document_id,
            COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status <> 'split_superseded')::integer AS chunk_count,
            COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'completed')::integer AS completed_chunks,
            COUNT(*) FILTER (WHERE upload_status = 'uploaded' AND abstraction_status = 'failed')::integer AS failed_chunks
          FROM document_chunks
          WHERE job_id = ${jobId}
          GROUP BY document_id
        ) per_document
      )
      UPDATE analysis_jobs
      SET
        abstract_chunk_total = counts.total,
        abstract_chunk_completed = counts.completed,
        abstract_chunk_failed = counts.failed,
        completed_documents = LEAST(document_counts.completed_documents, total_documents),
        failed_documents = LEAST(document_counts.failed_documents, total_documents),
        current_phase = CASE
          WHEN status = 'canceled' THEN current_phase
          WHEN status IN ('complete', 'synthesizing', 'failed', 'partial_failed')
            AND counts.processing + counts.pending + counts.retry_wait = 0
            THEN current_phase
          WHEN counts.total > 0 AND counts.completed + counts.failed = counts.total
            THEN 'Server abstraction finished: ' || counts.completed || ' completed, ' || counts.failed || ' failed'
          WHEN counts.superseded > 0 AND counts.processing + counts.pending + counts.retry_wait > 0
            THEN 'Re-segmenting oversized PDF for model limits: ' || counts.completed || '/' || counts.total || ' chunks'
          WHEN counts.total > 0 AND counts.processing + counts.pending + counts.retry_wait > 0
            THEN 'Server abstraction ' || counts.completed || '/' || counts.total || ' (' || counts.processing || ' running, ' || counts.retry_wait || ' awaiting retry)'
          ELSE 'Server abstraction ' || counts.completed || '/' || counts.total
        END,
        completed_at = CASE
          WHEN status IN ('canceled', 'complete') THEN completed_at
          WHEN status IN ('synthesizing', 'failed', 'partial_failed')
            AND counts.processing + counts.pending + counts.retry_wait = 0
            THEN completed_at
          WHEN counts.total > 0 AND counts.completed + counts.failed = counts.total AND (counts.new_failed > 0 OR counts.completed = 0)
            THEN COALESCE(completed_at, now())
          -- Every other branch leaves the job running (abstracting or synthesizing), so a finish time from an
          -- earlier failure must not survive a retry and become the final completion time.
          ELSE NULL
        END,
        status = CASE
          WHEN status IN ('canceled', 'complete') THEN status
          WHEN status IN ('synthesizing', 'failed', 'partial_failed')
            AND counts.processing + counts.pending + counts.retry_wait = 0
            THEN status
          WHEN counts.total > 0 AND counts.completed + counts.failed = counts.total AND counts.completed > 0 AND counts.new_failed > 0 THEN 'partial_failed'
          WHEN counts.total > 0 AND counts.completed + counts.failed = counts.total AND counts.completed > 0 THEN 'synthesizing'
          WHEN counts.total > 0 AND counts.completed + counts.failed = counts.total AND counts.completed = 0 THEN 'failed'
          ELSE 'abstracting'
        END,
        updated_at = now()
      FROM counts, document_counts
      WHERE id = ${jobId}
      RETURNING analysis_jobs.*
    `;
    let rows;
    if (typeof sql.transaction === 'function') {
      // READ COMMITTED snapshots per statement, so the rollup must run after this lock to see a concurrent rollup's commit.
      const results = await sql.transaction(txn => [
        txn`SELECT id FROM analysis_jobs WHERE id = ${jobId} FOR UPDATE`,
        rollup(txn),
      ]);
      rows = results[1];
    } else {
      rows = await rollup(sql);
    }
    return rowToJob(rows[0]);
  }

  async function resetChunksForRetry(jobId, chunkId = null) {
    const reset = q => q`
      WITH reset AS (
        UPDATE document_chunks
        SET abstraction_status = 'pending',
            abstraction_attempts = 0,
            abstraction_reclaims = 0,
            abstraction_error_type = NULL,
            abstraction_error_message = NULL,
            abstraction_retry_at = NULL,
            abstraction_claimed_at = NULL,
            abstraction_lease_expires_at = NULL,
            abstraction_worker_id = NULL,
            abstraction_escalation_started = false,
            updated_at = now()
        WHERE job_id = ${jobId}
          AND (${chunkId}::text IS NULL OR id = ${chunkId}::text)
          AND abstraction_status IN ('failed', 'retry_wait')
          AND COALESCE(blob_url, '') <> ''
          AND COALESCE(abstraction_error_type, '') <> 'original_file_expired'
          AND EXISTS (
            SELECT 1 FROM analysis_jobs j
            WHERE j.id = document_chunks.job_id
              AND j.uploads_finalized_at IS NOT NULL
              AND j.status NOT IN ('canceled', 'complete', 'synthesizing')
          )
        RETURNING *
      ), removed AS (
        DELETE FROM job_results WHERE job_id = ${jobId} AND EXISTS (SELECT 1 FROM reset)
      ), cleared AS (
        -- Same cleanup as clearJobResult and clearSynthesisPreview: a merge that still holds its lease keeps its flag.
        UPDATE analysis_jobs
        SET status = 'abstracting',
            current_phase = 'Retrying failed chunks',
            completed_at = NULL,
            synthesis_merge_started = CASE
              WHEN synthesis_merge_worker_id IS NULL
                OR synthesis_merge_lease_expires_at IS NULL
                OR synthesis_merge_lease_expires_at <= now()
              THEN false
              ELSE synthesis_merge_started
            END,
            synthesis_preview_text = NULL,
            synthesis_preview_complete = false,
            synthesis_preview_degraded = false,
            synthesis_preview_bytes = 0,
            synthesis_preview_updated_at = NULL,
            synthesis_preview_model_used = NULL,
            updated_at = now()
        WHERE id = ${jobId} AND EXISTS (SELECT 1 FROM reset)
      )
      SELECT * FROM reset
    `;
    let rows;
    if (typeof sql.transaction === 'function') {
      const results = await sql.transaction(txn => [
        txn`SELECT id FROM analysis_jobs WHERE id = ${jobId} FOR UPDATE`,
        reset(txn),
      ]);
      rows = results[1];
    } else {
      rows = await reset(sql);
    }
    if (rows.length) await refreshAbstractionCounts(jobId);
    return rows;
  }

  return {
    async createJob(input) {
      await ensureSchema();
      const id = `job_${randomUUID()}`;
      const rows = await sql`
        INSERT INTO analysis_jobs (
          id, status, subject_tract, context_notes, total_documents,
          completed_documents, failed_documents, current_phase
        )
        VALUES (
          ${id}, 'created', ${input.subjectTract}, ${input.contextNotes}, ${input.totalDocuments},
          0, 0, 'created'
        )
        RETURNING *
      `;
      return rowToJob(rows[0]);
    },

    async getJob(id, { includePreview = true } = {}) {
      await ensureSchema();
      const rows = includePreview
        ? await sql`SELECT * FROM analysis_jobs WHERE id = ${id} LIMIT 1`
        : await sql`
          SELECT
            id, status, subject_tract, job_name, context_notes,
            total_documents, total_chunks, completed_documents, failed_documents,
            completed_chunks, failed_chunks,
            abstract_chunk_total, abstract_chunk_completed, abstract_chunk_failed,
            current_phase, error_message,
            created_at, updated_at, started_at, completed_at,
            synthesis_plan_id, synthesis_merge_worker_id, synthesis_merge_lease_expires_at,
            synthesis_preview_complete, synthesis_preview_degraded, synthesis_preview_bytes,
            synthesis_preview_updated_at, synthesis_preview_model_used
          FROM analysis_jobs
          WHERE id = ${id}
          LIMIT 1
        `;
      return rowToJob(rows[0]);
    },

    async updateJob(id, patch, options = {}) {
      await ensureSchema();
      const existing = await this.getJob(id);
      if (!existing) return null;
      const nextStatus = patch.status ?? existing.status;
      if (options.expectedStatus && existing.status !== options.expectedStatus) {
        throw new JobApiError(`Job status changed concurrently from ${options.expectedStatus} to ${existing.status}.`, 409);
      }
      assertValidStatusTransition(existing.status, nextStatus);
      const writesCounts = patch.completedDocuments != null || patch.failedDocuments != null;
      const writePatch = async base => {
        const completedAt = TERMINAL_STATUSES.has(nextStatus)
          ? (base.completedAt || new Date().toISOString())
          : null;
        const startedAt = base.startedAt || (nextStatus !== 'created' ? new Date().toISOString() : null);
        // Write only the fields in the patch: another request may have changed the rest since the read.
        const rows = await sql`
          UPDATE analysis_jobs
          SET
            job_name = CASE WHEN ${patch.jobName !== undefined}::boolean THEN ${patch.jobName ?? null}::text ELSE job_name END,
            status = ${nextStatus},
            completed_documents = COALESCE(${patch.completedDocuments ?? null}::integer, completed_documents),
            failed_documents = COALESCE(${patch.failedDocuments ?? null}::integer, failed_documents),
            current_phase = COALESCE(${patch.currentPhase ?? null}::text, current_phase),
            error_message = CASE WHEN ${patch.errorMessage !== undefined}::boolean THEN ${patch.errorMessage ?? null}::text ELSE error_message END,
            started_at = ${startedAt},
            completed_at = ${completedAt},
            updated_at = now()
          WHERE id = ${id}
            AND status = ${base.status}
            AND (NOT ${writesCounts}::boolean OR
              COALESCE(${patch.completedDocuments ?? null}::integer, completed_documents)
              + COALESCE(${patch.failedDocuments ?? null}::integer, failed_documents) <= total_documents)
          RETURNING *
        `;
        return rows[0] || null;
      };
      let row = await writePatch(existing);
      if (!row) {
        const latest = await this.getJob(id);
        if (!latest) return null;
        if (!options.expectedStatus && latest.status === nextStatus) row = await writePatch(latest);
        if (!row) {
          if (!isValidStatusTransition(latest.status, nextStatus)) {
            assertValidStatusTransition(latest.status, nextStatus);
          }
          if (writesCounts) {
            throw new JobApiError('The job changed while this update was being saved, and its status or document counts no longer allow it. Reload the job and try again.', 409);
          }
          throw new JobApiError(`Job status changed concurrently from ${existing.status} to ${latest.status}.`, 409);
        }
      }
      return rowToJob(row);
    },

    async createDocument(jobId, input) {
      await ensureSchema();
      const id = `doc_${randomUUID()}`;
      const rows = await sql`
        WITH job_guard AS (
          SELECT id, status
          FROM analysis_jobs
          WHERE id = ${jobId}
            AND status NOT IN ('complete', 'partial_failed', 'failed', 'canceled')
          FOR UPDATE
        ),
        inserted AS (
          INSERT INTO job_documents (
            id, job_id, original_filename, media_type, size_bytes,
            page_start, page_end, split_from, fingerprint, checksum_sha256, upload_status
          )
          SELECT
            ${id}, ${jobId}, ${input.originalFilename}, ${input.mediaType}, ${input.sizeBytes},
            ${input.pageStart}, ${input.pageEnd}, ${input.splitFrom}, ${input.fingerprint}, ${input.checksumSha256}, ${input.uploadStatus}
          FROM job_guard
          RETURNING *
        ),
        promoted AS (
          UPDATE analysis_jobs
          SET status = 'uploading', current_phase = 'Uploading document chunks', updated_at = now()
          WHERE id = ${jobId}
            AND status = 'created'
            AND EXISTS (SELECT 1 FROM inserted)
        )
        SELECT * FROM inserted
      `;
      if (!rows[0]) {
        const latest = await this.getJob(jobId, { includePreview: false });
        if (!latest) return null;
        throw new JobApiError('Cannot add documents to a terminal job.', 409);
      }
      return rowToDocument(rows[0]);
    },

    async findDocumentByFingerprint(jobId, fingerprint) {
      await ensureSchema();
      if (!fingerprint) return null;
      const rows = await sql`
        SELECT * FROM job_documents
        WHERE job_id = ${jobId} AND fingerprint = ${fingerprint}
        ORDER BY created_at ASC
        LIMIT 1
      `;
      return rowToDocument(rows[0]);
    },

    async getDocument(jobId, documentId) {
      await ensureSchema();
      const rows = await sql`
        SELECT * FROM job_documents
        WHERE job_id = ${jobId} AND id = ${documentId}
        LIMIT 1
      `;
      return rowToDocument(rows[0]);
    },

    async createChunk(jobId, documentId, input) {
      await ensureSchema();
      const document = await this.getDocument(jobId, documentId);
      if (!document) return null;
      const job = await this.getJob(jobId);
      if (!job) return null;
      if (TERMINAL_STATUSES.has(job.status)) {
        throw new JobApiError('Cannot add chunks to a terminal job.', 409);
      }
      const id = `chk_${randomUUID()}`;
      const blobKey = buildChunkBlobKey(jobId, id, input.originalFilename);
      const rows = await sql`
        INSERT INTO document_chunks (
          id, job_id, document_id, chunk_order, original_filename, blob_key,
          media_type, size_bytes, page_start, page_end, split_from,
          fingerprint, checksum_sha256, upload_status
        )
        SELECT
          ${id}, ${jobId}, ${documentId}, ${input.chunkOrder}, ${input.originalFilename}, ${blobKey},
          ${input.mediaType}, ${input.sizeBytes}, ${input.pageStart}, ${input.pageEnd}, ${input.splitFrom},
          ${input.fingerprint}, ${input.checksumSha256}, ${input.uploadStatus}::text
        FROM analysis_jobs WHERE id = ${jobId} AND status IN ('created', 'uploading') FOR UPDATE
        RETURNING *
      `;
      if (!rows.length) throw new JobApiError('Uploads for this job are already finalized.', 409);
      await refreshDocumentCounts(jobId, documentId);
      await refreshUploadCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async findChunkByFingerprint(jobId, documentId, fingerprint, chunkOrder) {
      await ensureSchema();
      if (!fingerprint) return null;
      const rows = await sql`
        SELECT * FROM document_chunks
        WHERE job_id = ${jobId}
          AND document_id = ${documentId}
          AND fingerprint = ${fingerprint}
          AND chunk_order = ${chunkOrder}
        ORDER BY created_at ASC
        LIMIT 1
      `;
      return rowToChunk(rows[0]);
    },

    async updateChunk(jobId, chunkId, patch) {
      await ensureSchema();
      const existingRows = await sql`
        SELECT * FROM document_chunks
        WHERE job_id = ${jobId} AND id = ${chunkId}
        LIMIT 1
      `;
      const existing = rowToChunk(existingRows[0]);
      if (!existing) return null;
      const nextStatus = patch.uploadStatus ?? existing.uploadStatus;
      const nextAttempts = patch.uploadStatus && patch.uploadStatus !== existing.uploadStatus
        ? existing.uploadAttempts + 1
        : existing.uploadAttempts;
      const rows = await sql`
        -- Abstraction reads the stored object once uploads are finalized, so no chunk write lands after that.
        WITH editable AS MATERIALIZED (
          SELECT id FROM analysis_jobs WHERE id = ${jobId}
            AND status IN ('created', 'uploading')
          FOR UPDATE
        )
        UPDATE document_chunks
        SET
          upload_status = ${nextStatus},
          blob_key = ${patch.blobKey ?? existing.blobKey},
          blob_url = ${patch.blobUrl === undefined ? existing.blobUrl : patch.blobUrl},
          checksum_sha256 = ${patch.checksumSha256 === undefined ? existing.checksumSha256 : patch.checksumSha256},
          upload_attempts = ${nextAttempts},
          last_error_message = ${patch.lastErrorMessage === undefined ? existing.lastErrorMessage : patch.lastErrorMessage},
          completed_at = ${nextStatus === 'uploaded' ? (existing.completedAt || new Date().toISOString()) : null},
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId} AND job_id IN (SELECT id FROM editable)
        RETURNING *
      `;
      if (!rows.length) throw new JobApiError('Chunk is no longer editable.', 409);
      await refreshDocumentCounts(jobId, existing.documentId);
      await refreshUploadCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async listChunks(jobId) {
      await ensureSchema();
      const rows = await sql`
        SELECT * FROM document_chunks
        WHERE job_id = ${jobId}
        ORDER BY chunk_order ASC, created_at ASC
      `;
      return rows.map(rowToChunk);
    },

    async getChunk(jobId, chunkId) {
      await ensureSchema();
      const rows = await sql`
        SELECT * FROM document_chunks
        WHERE job_id = ${jobId} AND id = ${chunkId}
        LIMIT 1
      `;
      return rowToChunk(rows[0]);
    },

    async markChunkAbstractionProcessing(jobId, chunkId) {
      await ensureSchema();
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_status = 'processing',
          abstraction_attempts = abstraction_attempts + 1,
          abstraction_error_type = NULL,
          abstraction_error_message = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND upload_status = 'uploaded'
          AND abstraction_status = 'pending'
        RETURNING *
      `;
      return rowToChunk(rows[0]);
    },

    async claimChunkForAbstraction(jobId, chunkId, options = {}) {
      await ensureSchema();
      const workerId = options.workerId || `wkr_${Math.random().toString(36).slice(2, 10)}`;
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 90000) / 1000));
      const maxAttempts = abstractionMaxAttempts(options);
      const maxReclaims = abstractionMaxReclaims(options);
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_attempts = CASE
            WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
            ELSE abstraction_attempts + 1
          END,
          abstraction_reclaims = CASE
            WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
            ELSE 0
          END,
          abstraction_status = CASE
            WHEN (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
                ELSE abstraction_attempts + 1
              END
            ) > ${maxAttempts}
            OR (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
                ELSE 0
              END
            ) > ${maxReclaims}
            THEN 'failed'
            ELSE 'processing'
          END,
          abstraction_error_type = CASE
            WHEN (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
                ELSE abstraction_attempts + 1
              END
            ) > ${maxAttempts}
            OR (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
                ELSE 0
              END
            ) > ${maxReclaims}
            THEN 'max_attempts'
            ELSE NULL
          END,
          abstraction_error_message = CASE
            WHEN (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
                ELSE abstraction_attempts + 1
              END
            ) > ${maxAttempts}
            OR (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
                ELSE 0
              END
            ) > ${maxReclaims}
            THEN 'Abstraction attempt limit exceeded.'
            ELSE NULL
          END,
          abstraction_claimed_at = CASE
            WHEN (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
                ELSE abstraction_attempts + 1
              END
            ) > ${maxAttempts}
            OR (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
                ELSE 0
              END
            ) > ${maxReclaims}
            THEN NULL
            ELSE now()
          END,
          abstraction_lease_expires_at = CASE
            WHEN (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
                ELSE abstraction_attempts + 1
              END
            ) > ${maxAttempts}
            OR (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
                ELSE 0
              END
            ) > ${maxReclaims}
            THEN NULL
            ELSE now() + make_interval(secs => ${leaseSeconds})
          END,
          abstraction_worker_id = CASE
            WHEN (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_attempts
                ELSE abstraction_attempts + 1
              END
            ) > ${maxAttempts}
            OR (
              CASE
                WHEN abstraction_status = 'processing' AND abstraction_worker_id = ${workerId} THEN abstraction_reclaims + 1
                ELSE 0
              END
            ) > ${maxReclaims}
            THEN NULL
            ELSE ${workerId}
          END,
          abstraction_retry_at = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND upload_status = 'uploaded'
          AND EXISTS (
            SELECT 1 FROM analysis_jobs j
            WHERE j.id = document_chunks.job_id
              AND j.status NOT IN ('canceled', 'complete')
          )
          AND (
            abstraction_status = 'pending'
            OR (abstraction_status = 'retry_wait' AND (abstraction_retry_at IS NULL OR abstraction_retry_at <= now()))
            OR (abstraction_status = 'processing' AND (abstraction_lease_expires_at IS NULL OR abstraction_lease_expires_at <= now()))
            OR (abstraction_status = 'processing' AND abstraction_worker_id = ${workerId})
          )
        RETURNING *
      `;
      const chunk = rowToChunk(rows[0]);
      if (chunk?.abstractionStatus === 'failed') {
        await refreshAbstractionCounts(jobId);
      }
      return chunk;
    },

    async renewChunkAbstractionLease(jobId, chunkId, options = {}) {
      await ensureSchema();
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 90000) / 1000));
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_lease_expires_at = now() + make_interval(secs => ${leaseSeconds}),
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND abstraction_status = 'processing'
          AND abstraction_worker_id = ${options.workerId ?? null}::text
          AND EXISTS (
            SELECT 1 FROM analysis_jobs j
            WHERE j.id = document_chunks.job_id
              AND j.status NOT IN ('canceled', 'complete')
          )
        RETURNING *
      `;
      return rowToChunk(rows[0]);
    },

    async markChunkEscalationStarted(jobId, chunkId, options = {}) {
      await ensureSchema();
      const rows = await sql`
        UPDATE document_chunks
        SET abstraction_escalation_started = true, updated_at = now()
        FROM (
          SELECT id, abstraction_escalation_started AS was_started
          FROM document_chunks
          WHERE job_id = ${jobId}
            AND id = ${chunkId}
            AND abstraction_status = 'processing'
            AND abstraction_worker_id = ${options.workerId ?? null}::text
            AND abstraction_lease_expires_at > now()
          FOR UPDATE
        ) prev
        WHERE document_chunks.id = prev.id
        RETURNING prev.was_started
      `;
      if (!rows[0]) return 'lost';
      return rows[0].was_started ? 'already_started' : 'marked';
    },

    async renewChunkAbstractionLeases(jobId, chunkIds, options = {}) {
      const ids = Array.from(new Set((chunkIds || []).filter(Boolean))).sort();
      if (!ids.length) return [];
      await ensureSchema();
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 90000) / 1000));
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_lease_expires_at = now() + make_interval(secs => ${leaseSeconds}),
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ANY(${ids}::text[])
          AND abstraction_status = 'processing'
          AND abstraction_worker_id = ${options.workerId ?? null}::text
          AND EXISTS (
            SELECT 1 FROM analysis_jobs j
            WHERE j.id = document_chunks.job_id
              AND j.status NOT IN ('canceled', 'complete')
          )
        RETURNING *
      `;
      return rows.map(rowToChunk);
    },

    async markChunkAbstractionRetryWait(jobId, chunkId, failure) {
      await ensureSchema();
      const retryAt = failure?.retryAtIso ? new Date(failure.retryAtIso) : null;
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_status = 'retry_wait',
          abstraction_error_type = ${failure.errorType},
          abstraction_error_message = ${failure.errorMessage},
          abstraction_retry_at = ${retryAt},
          abstraction_claimed_at = NULL,
          abstraction_lease_expires_at = NULL,
          abstraction_worker_id = NULL,
          payload_bytes = ${failure.payloadBytes ?? null},
          latency_ms = ${failure.latencyMs ?? null},
          model_used = ${failure.modelUsed ?? null},
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND (${failure.workerId ?? null}::text IS NULL OR (abstraction_status = 'processing' AND abstraction_worker_id = ${failure.workerId}::text))
        RETURNING *
      `;
      if (!rows[0]) return null;
      await refreshAbstractionCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async listReadyAbstractionChunks(jobId, limit = 8) {
      await ensureSchema();
      const safeLimit = Math.max(1, Math.min(Number(limit) || 8, 64));
      const rows = await sql`
        SELECT * FROM document_chunks
        WHERE job_id = ${jobId}
          AND upload_status = 'uploaded'
          AND (
            abstraction_status = 'pending'
            OR (abstraction_status = 'retry_wait' AND (abstraction_retry_at IS NULL OR abstraction_retry_at <= now()))
            OR (abstraction_status = 'processing' AND (abstraction_lease_expires_at IS NULL OR abstraction_lease_expires_at <= now()))
          )
        ORDER BY chunk_order ASC, created_at ASC
        LIMIT ${safeLimit}
      `;
      return rows.map(rowToChunk);
    },

    async listRunnableAbstractionJobIds(limit = 20) {
      await ensureSchema();
      const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
      const rows = await sql`
        SELECT DISTINCT dc.job_id
        FROM document_chunks dc
        INNER JOIN analysis_jobs j ON j.id = dc.job_id
        WHERE j.status = ANY(${ABSTRACTION_RUNNABLE_STATUSES}::text[])
          AND j.uploads_finalized_at IS NOT NULL
          AND dc.upload_status = 'uploaded'
          AND (
            dc.abstraction_status = 'pending'
            OR (dc.abstraction_status = 'retry_wait' AND (dc.abstraction_retry_at IS NULL OR dc.abstraction_retry_at <= now()))
            OR (dc.abstraction_status = 'processing' AND (dc.abstraction_lease_expires_at IS NULL OR dc.abstraction_lease_expires_at <= now()))
          )
        ORDER BY dc.job_id ASC
        LIMIT ${safeLimit}
      `;
      return rows.map(row => row.job_id);
    },

    async refreshAbstractionRollup(jobId) {
      await ensureSchema();
      return await refreshAbstractionCounts(jobId);
    },

    async cancelJob(jobId, reason = null) {
      await ensureSchema();
      const cancelReason = reason || 'Job canceled by user.';
      const buildCancelQueries = q => [q`
        UPDATE analysis_jobs
        SET status = 'canceled',
            current_phase = 'canceled',
            error_message = ${cancelReason},
            synthesis_merge_worker_id = NULL,
            synthesis_merge_lease_expires_at = NULL,
            completed_at = COALESCE(completed_at, now()),
            updated_at = now()
        WHERE id = ${jobId}
          AND status <> 'complete'
        RETURNING *
      `, q`
        UPDATE document_chunks
        SET abstraction_status = 'failed',
            abstraction_error_type = 'canceled',
            abstraction_error_message = ${cancelReason},
            abstraction_retry_at = NULL,
            abstraction_claimed_at = NULL,
            abstraction_lease_expires_at = NULL,
            abstraction_worker_id = NULL,
            updated_at = now()
        WHERE job_id = ${jobId}
          AND abstraction_status IN ('pending', 'retry_wait', 'processing')
          AND EXISTS (SELECT 1 FROM analysis_jobs WHERE id = ${jobId} AND status = 'canceled')
      `, q`
        UPDATE synthesis_segments
        SET status = 'failed',
            error_type = 'canceled',
            error_message = ${cancelReason},
            retry_at = NULL,
            claimed_at = NULL,
            lease_expires_at = NULL,
            worker_id = NULL,
            updated_at = now()
        WHERE job_id = ${jobId}
          AND status IN ('pending', 'retry_wait', 'processing')
          AND EXISTS (SELECT 1 FROM analysis_jobs WHERE id = ${jobId} AND status = 'canceled')
      `];
      let results;
      if (typeof sql.transaction === 'function') {
        results = await sql.transaction(buildCancelQueries);
      } else {
        results = [];
        for (const stmt of buildCancelQueries(sql)) results.push(await stmt);
      }
      const rows = results[0] || [];
      if (!rows[0]) return null;
      await this.clearSynthesisPreview(jobId);
      return (await refreshAbstractionCounts(jobId)) || rowToJob(rows[0]);
    },

    retryResetsJobState: true,

    async retryFailedChunks(jobId) {
      await ensureSchema();
      const rows = await resetChunksForRetry(jobId);
      return rows.length;
    },

    async markFailedChunkExpired(jobId, chunkId) {
      await ensureSchema();
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_error_type = ${ORIGINAL_FILE_EXPIRED_TYPE},
          abstraction_error_message = ${ORIGINAL_FILE_EXPIRED_MESSAGE},
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND abstraction_status IN ('failed', 'retry_wait')
        RETURNING *
      `;
      if (!rows[0]) return null;
      return rowToChunk(rows[0]);
    },

    async markChunkAbstractionFailed(jobId, chunkId, failure) {
      await ensureSchema();
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_status = 'failed',
          abstraction_error_type = ${failure.errorType},
          abstraction_error_message = ${failure.errorMessage},
          payload_bytes = ${failure.payloadBytes ?? null},
          latency_ms = ${failure.latencyMs ?? null},
          model_used = ${failure.modelUsed ?? null},
          abstraction_claimed_at = NULL,
          abstraction_lease_expires_at = NULL,
          abstraction_worker_id = NULL,
          abstraction_retry_at = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND (${failure.workerId ?? null}::text IS NULL OR (abstraction_status = 'processing' AND abstraction_worker_id = ${failure.workerId}::text))
        RETURNING *
      `;
      if (!rows[0]) return null;
      await refreshAbstractionCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async discardSplitChunk(jobId, chunkId, { splitParentChunkId, workerId }) {
      await ensureSchema();
      const rows = await sql`
        DELETE FROM document_chunks
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND split_parent_chunk_id = ${splitParentChunkId ?? null}::text
          AND abstraction_status = 'pending'
          AND EXISTS (
            SELECT 1 FROM document_chunks parent
            WHERE parent.job_id = ${jobId}
              AND parent.id = ${splitParentChunkId ?? null}::text
              AND parent.abstraction_status = 'processing'
              AND parent.abstraction_worker_id = ${workerId ?? null}::text
          )
        RETURNING *
      `;
      if (!rows[0]) return null;
      await refreshDocumentCounts(jobId, rows[0].document_id);
      await refreshUploadCounts(jobId);
      await refreshAbstractionCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async markChunkAbstractionSplitSuperseded(jobId, chunkId, reason, workerId = null) {
      await ensureSchema();
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_status = 'split_superseded',
          abstraction_error_type = ${reason},
          abstraction_error_message = 'PDF chunk was split into smaller child chunks for retry.',
          abstraction_claimed_at = NULL,
          abstraction_lease_expires_at = NULL,
          abstraction_worker_id = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${chunkId}
          AND (${workerId ?? null}::text IS NULL OR (abstraction_status = 'processing' AND abstraction_worker_id = ${workerId}::text))
        RETURNING *
      `;
      if (!rows[0]) return null;
      await refreshAbstractionCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async createSplitChunk(jobId, documentId, input) {
      await ensureSchema();
      const id = `chk_${randomUUID()}`;
      const rows = await sql`
        INSERT INTO document_chunks (
          id, job_id, document_id, chunk_order, original_filename, blob_key,
          blob_url, media_type, size_bytes, page_start, page_end, split_from,
          fingerprint, checksum_sha256, upload_status, abstraction_status,
          split_parent_chunk_id, split_reason
        )
        SELECT
          ${id}, ${jobId}, ${documentId}, ${input.chunkOrder}, ${input.originalFilename}, ${input.blobKey},
          ${input.blobUrl}, ${input.mediaType}, ${input.sizeBytes}, ${input.pageStart}, ${input.pageEnd}, ${input.splitFrom},
          ${input.fingerprint}, ${input.checksumSha256}, 'uploaded', 'pending',
          ${input.splitParentChunkId}, ${input.splitReason}
        WHERE EXISTS (
          SELECT 1 FROM document_chunks parent
          WHERE parent.job_id = ${jobId}
            AND parent.id = ${input.splitParentChunkId}
            AND (${input.workerId ?? null}::text IS NULL OR (parent.abstraction_status = 'processing' AND parent.abstraction_worker_id = ${input.workerId}::text))
        )
        ON CONFLICT (job_id, split_parent_chunk_id, fingerprint)
        WHERE split_parent_chunk_id IS NOT NULL AND fingerprint IS NOT NULL
        DO UPDATE SET
          original_filename = CASE
            WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
              THEN document_chunks.original_filename
            ELSE EXCLUDED.original_filename
          END,
          blob_key = CASE
            WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
              THEN document_chunks.blob_key
            ELSE EXCLUDED.blob_key
          END,
          blob_url = CASE
            WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
              THEN document_chunks.blob_url
            ELSE EXCLUDED.blob_url
          END,
          media_type = EXCLUDED.media_type,
          size_bytes = CASE
            WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
              THEN document_chunks.size_bytes
            ELSE EXCLUDED.size_bytes
          END,
          page_start = EXCLUDED.page_start,
          page_end = EXCLUDED.page_end,
          split_from = EXCLUDED.split_from,
          checksum_sha256 = CASE
            WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
              THEN document_chunks.checksum_sha256
            ELSE EXCLUDED.checksum_sha256
          END,
          upload_status = 'uploaded',
          abstraction_status = CASE
            WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
              THEN document_chunks.abstraction_status
            ELSE 'pending'
          END,
          split_reason = EXCLUDED.split_reason,
          updated_at = now()
        RETURNING *
      `;
      if (!rows[0]) return null;
      await refreshDocumentCounts(jobId, documentId);
      await refreshUploadCounts(jobId);
      return rowToChunk(rows[0]);
    },

    async commitSplitPdfChunks(jobId, documentId, parentChunkId, children, { reason, workerId = null } = {}) {
      await ensureSchema();
      const childList = Array.isArray(children) ? children : [];
      if (!childList.length) return null;

      const buildChildUpsert = (q, input) => {
        const id = `chk_${randomUUID()}`;
        return q`
          INSERT INTO document_chunks (
            id, job_id, document_id, chunk_order, original_filename, blob_key,
            blob_url, media_type, size_bytes, page_start, page_end, split_from,
            fingerprint, checksum_sha256, upload_status, abstraction_status,
            split_parent_chunk_id, split_reason
          )
          SELECT
            ${id}, ${jobId}, ${documentId}, ${input.chunkOrder}, ${input.originalFilename}, ${input.blobKey},
            ${input.blobUrl}, ${input.mediaType}, ${input.sizeBytes}, ${input.pageStart}, ${input.pageEnd}, ${input.splitFrom},
            ${input.fingerprint}, ${input.checksumSha256}, 'uploaded', 'pending',
            ${parentChunkId}, ${reason}
          WHERE EXISTS (
            SELECT 1 FROM document_chunks parent
            WHERE parent.job_id = ${jobId}
              AND parent.id = ${parentChunkId}
              AND parent.abstraction_status = 'split_superseded'
              AND parent.updated_at = now()
          )
          ON CONFLICT (job_id, split_parent_chunk_id, fingerprint)
          WHERE split_parent_chunk_id IS NOT NULL AND fingerprint IS NOT NULL
          DO UPDATE SET
            original_filename = CASE
              WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
                THEN document_chunks.original_filename
              ELSE EXCLUDED.original_filename
            END,
            blob_key = CASE
              WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
                THEN document_chunks.blob_key
              ELSE EXCLUDED.blob_key
            END,
            blob_url = CASE
              WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
                THEN document_chunks.blob_url
              ELSE EXCLUDED.blob_url
            END,
            media_type = EXCLUDED.media_type,
            size_bytes = CASE
              WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
                THEN document_chunks.size_bytes
              ELSE EXCLUDED.size_bytes
            END,
            page_start = EXCLUDED.page_start,
            page_end = EXCLUDED.page_end,
            split_from = EXCLUDED.split_from,
            checksum_sha256 = CASE
              WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
                THEN document_chunks.checksum_sha256
              ELSE EXCLUDED.checksum_sha256
            END,
            upload_status = 'uploaded',
            abstraction_status = CASE
              WHEN document_chunks.abstraction_status IN ('split_superseded', 'processing', 'completed')
                THEN document_chunks.abstraction_status
              ELSE 'pending'
            END,
            split_reason = EXCLUDED.split_reason,
            updated_at = now()
          RETURNING *
        `;
      };

      const supersedeParent = q => q`
        WITH live_job AS (
          SELECT id FROM analysis_jobs
          WHERE id = ${jobId} AND status <> 'canceled'
          FOR SHARE
        )
        UPDATE document_chunks
        SET
          abstraction_status = 'split_superseded',
          abstraction_error_type = ${reason},
          abstraction_error_message = 'PDF chunk was split into smaller child chunks for retry.',
          abstraction_claimed_at = NULL,
          abstraction_lease_expires_at = NULL,
          abstraction_worker_id = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND id = ${parentChunkId}
          AND (${workerId ?? null}::text IS NULL OR (abstraction_status = 'processing' AND abstraction_worker_id = ${workerId}::text))
          AND EXISTS (SELECT 1 FROM live_job)
        RETURNING *
      `;

      let childRows;
      let parentRow;
      if (typeof sql.transaction === 'function') {
        const results = await sql.transaction(txn => [
          supersedeParent(txn),
          ...childList.map(child => buildChildUpsert(txn, child)),
        ]);
        parentRow = results[0]?.[0] || null;
        childRows = results.slice(1).map(rows => rows[0]).filter(Boolean);
        if (!parentRow || childRows.length !== childList.length) return null;
      } else {
        childRows = [];
        for (const child of childList) {
          const inserted = await this.createSplitChunk(jobId, documentId, {
            ...child,
            splitParentChunkId: parentChunkId,
            splitReason: reason,
            workerId,
          });
          if (!inserted) return null;
          childRows.push(inserted);
        }
        const superseded = await this.markChunkAbstractionSplitSuperseded(jobId, parentChunkId, reason, workerId);
        if (!superseded) return null;
        return { parent: superseded, children: childRows };
      }

      await refreshDocumentCounts(jobId, documentId);
      await refreshUploadCounts(jobId);
      await refreshAbstractionCounts(jobId);
      return { parent: rowToChunk(parentRow), children: childRows.map(rowToChunk) };
    },

    async saveDocumentAbstract(record, options = {}) {
      await ensureSchema();
      const existing = await this.getDocumentAbstractByChunkId(record.jobId, record.chunkId);
      const abstractChanged = !existing
        || String(existing.abstractText || '') !== String(record.abstractText || '');
      const id = `abs_${randomUUID()}`;
      const resetSynthesis = abstractChanged && !options.preserveSynthesisPlan;
      const rows = await sql`
        WITH job AS (
          SELECT id
          FROM analysis_jobs
          WHERE id = ${record.jobId}
            AND status NOT IN ('canceled', 'complete')
          FOR UPDATE
        ),
        claimed AS (
          UPDATE document_chunks
          SET
            abstraction_status = 'completed',
            abstraction_error_type = NULL,
            abstraction_error_message = NULL,
            payload_bytes = ${record.payloadBytes}::integer,
            latency_ms = ${record.latencyMs}::integer,
            model_used = ${record.modelUsed}::text,
            input_tokens = ${record.inputTokens}::integer,
            output_tokens = ${record.outputTokens}::integer,
            abstraction_completed_at = now(),
            abstraction_claimed_at = NULL,
            abstraction_lease_expires_at = NULL,
            abstraction_worker_id = NULL,
            abstraction_retry_at = NULL,
            updated_at = now()
          WHERE job_id = ${record.jobId}
            AND id = ${record.chunkId}
            AND (${record.workerId ?? null}::text IS NULL OR (abstraction_status = 'processing' AND abstraction_worker_id = ${record.workerId}::text))
            AND EXISTS (SELECT 1 FROM job)
          RETURNING id
        ),
        removed AS (
          DELETE FROM job_results
          WHERE ${resetSynthesis}::boolean
            AND job_id = ${record.jobId}
            AND EXISTS (SELECT 1 FROM claimed)
        ),
        reset AS (
          UPDATE analysis_jobs
          SET synthesis_plan_id = NULL, synthesis_merge_started = false,
              synthesis_merge_worker_id = NULL,
              synthesis_merge_lease_expires_at = NULL,
              synthesis_preview_text = NULL,
              synthesis_preview_complete = false,
              synthesis_preview_degraded = false,
              synthesis_preview_bytes = 0,
              synthesis_preview_updated_at = NULL,
              synthesis_preview_model_used = NULL,
              updated_at = now()
          WHERE ${resetSynthesis}::boolean
            AND id = (SELECT id FROM job)
            AND EXISTS (SELECT 1 FROM claimed)
        )
        INSERT INTO document_abstracts (
          id, job_id, document_id, chunk_id, abstract_text, model_used,
          payload_bytes, latency_ms, input_tokens, output_tokens,
          status, attempt_count, error_type, error_message
        )
        SELECT
          ${id}::text, ${record.jobId}::text, ${record.documentId}::text, ${record.chunkId}::text, ${record.abstractText}::text, ${record.modelUsed}::text,
          ${record.payloadBytes}::integer, ${record.latencyMs}::integer, ${record.inputTokens}::integer, ${record.outputTokens}::integer,
          ${record.status}::text, ${record.attemptCount}::integer, ${record.errorType ?? null}::text, ${record.errorMessage ?? null}::text
        FROM claimed
        ON CONFLICT (chunk_id) DO UPDATE
        SET
          abstract_text = EXCLUDED.abstract_text,
          model_used = EXCLUDED.model_used,
          payload_bytes = EXCLUDED.payload_bytes,
          latency_ms = EXCLUDED.latency_ms,
          input_tokens = EXCLUDED.input_tokens,
          output_tokens = EXCLUDED.output_tokens,
          status = EXCLUDED.status,
          attempt_count = EXCLUDED.attempt_count,
          error_type = EXCLUDED.error_type,
          error_message = EXCLUDED.error_message,
          updated_at = now()
        RETURNING *
      `;
      if (!rows[0]) return null;
      await refreshAbstractionCounts(record.jobId);
      return rowToAbstract(rows[0]);
    },

    async getDocumentAbstractByChunkId(jobId, chunkId) {
      await ensureSchema();
      const rows = await sql`
        SELECT * FROM document_abstracts
        WHERE job_id = ${jobId} AND chunk_id = ${chunkId}
        LIMIT 1
      `;
      return rowToAbstract(rows[0]);
    },

    async findReusableAbstractForChunk(jobId, chunk) {
      await ensureSchema();
      if (!chunk) return null;
      // The fingerprint samples only part of a file, so the full checksum has to match too.
      if (!chunk.fingerprint || !chunk.checksumSha256) return null;
      const byFingerprint = await sql`
        SELECT da.*, dc.id AS chunk_id_ref
        FROM document_abstracts da
        INNER JOIN document_chunks dc ON dc.id = da.chunk_id
        WHERE da.job_id = ${jobId}
          AND dc.fingerprint = ${chunk.fingerprint}
          AND dc.checksum_sha256 = ${chunk.checksumSha256}
          AND dc.id <> ${chunk.id}
          AND dc.abstraction_status = 'completed'
          AND COALESCE(length(da.abstract_text), 0) > 0
        ORDER BY da.updated_at DESC
        LIMIT 1
      `;
      return rowToAbstract(byFingerprint[0]);
    },

    async listDocumentAbstracts(jobId) {
      await ensureSchema();
      const rows = await sql`
        SELECT
          da.*,
          dc.document_id,
          dc.chunk_order,
          dc.page_start,
          dc.page_end,
          dc.split_from,
          dc.original_filename,
          dc.blob_key,
          dc.blob_url,
          COALESCE(jd.original_filename, dc.original_filename) AS source_filename
        FROM document_abstracts da
        JOIN document_chunks dc ON dc.id = da.chunk_id
        LEFT JOIN job_documents jd ON jd.id = dc.document_id
        WHERE da.job_id = ${jobId}
        ORDER BY dc.chunk_order ASC, dc.page_start ASC NULLS LAST, da.created_at ASC
      `;
      return rows.map(rowToAbstract);
    },

    async resetChunkAbstraction(jobId, chunkId) {
      if (chunkId == null) return null;
      await ensureSchema();
      const rows = await resetChunksForRetry(jobId, chunkId);
      return rowToChunk(rows[0]);
    },

    async getAbstractionStatus(jobId) {
      await ensureSchema();
      const [job, countRows, failedChunks] = await Promise.all([
        this.getJob(jobId, { includePreview: false }),
        sql`
          SELECT abstraction_status, COUNT(*)::integer AS count
          FROM document_chunks
          WHERE job_id = ${jobId}
            AND abstraction_status <> 'split_superseded'
          GROUP BY abstraction_status
        `,
        this.listFailedChunks(jobId),
      ]);
      const counts = countRows.reduce((acc, row) => {
        const status = row.abstraction_status || 'pending';
        acc[status] = (acc[status] || 0) + (Number(row.count) || 0);
        return acc;
      }, {});
      const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
      // While work is pending, a document without a reading is not unread yet.
      const settled = !(counts.pending || counts.processing || counts.retry_wait);
      const unreadDocuments = settled
        ? (await this.listUnreadDocuments(jobId)).map(row => ({ documentId: row.id, originalFilename: row.filename, sourceDocumentKey: row.fingerprint }))
        : [];
      return {
        total,
        unreadDocuments,
        pending: counts.pending || 0,
        processing: counts.processing || 0,
        completed: counts.completed || 0,
        failed: counts.failed || 0,
        retry_wait: counts.retry_wait || 0,
        failedChunks,
        job,
      };
    },

    async resetStaleProcessingChunks(jobId, staleMs = 120000) {
      await ensureSchema();
      const staleSeconds = Math.max(1, Math.ceil(Number(staleMs) / 1000));
      const rows = await sql`
        UPDATE document_chunks
        SET
          abstraction_status = 'pending',
          abstraction_error_type = 'stale_processing_recovered',
          abstraction_error_message = 'Previous server-side abstraction attempt was interrupted and has been requeued.',
          abstraction_claimed_at = NULL,
          abstraction_lease_expires_at = NULL,
          abstraction_worker_id = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND abstraction_status = 'processing'
          AND (
            (abstraction_lease_expires_at IS NOT NULL AND abstraction_lease_expires_at <= now())
            OR (abstraction_lease_expires_at IS NULL AND updated_at < now() - make_interval(secs => ${staleSeconds}))
          )
        RETURNING *
      `;
      if (rows.length) await refreshAbstractionCounts(jobId);
      return rows.map(rowToChunk);
    },

    async saveSynthesisPlan(jobId, planInput) {
      await ensureSchema();
      const job = await this.getJob(jobId);
      if (!job) return null;
      if (job.status === 'complete' || job.status === 'canceled') {
        throw new JobApiError(`Cannot plan synthesis for a ${job.status} job.`, 409);
      }
      const planId = String(planInput?.planId || '').slice(0, 128);
      if (!planId) throw new JobApiError('planId is required to save a synthesis plan.', 400);
      const segments = Array.isArray(planInput?.segments) ? planInput.segments : [];
      const records = segments.map(segment => ({
        id: `seg_${randomUUID()}`,
        segment_index: segment.segmentIndex,
        start_sequence_index: segment.startSequenceIndex,
        end_sequence_index: segment.endSequenceIndex,
        document_ids: Array.isArray(segment.documentIds) ? segment.documentIds : [],
        filenames: Array.isArray(segment.filenames) ? segment.filenames : [],
        estimated_bytes: segment.estimatedBytes ?? null,
      }));
      try {
        const rows = await sql`SELECT * FROM save_analysis_plan(${jobId}, ${planId}, ${JSON.stringify(records)}::jsonb) ORDER BY segment_index`;
        return { planId, segments: rows.map(rowToSynthesisSegment) };
      } catch (err) {
        if (err.code === '55000') throw new JobApiError(err.message, 409);
        throw err;
      }
    },

    async getCurrentSynthesisPlanId(jobId) {
      await ensureSchema();
      const rows = await sql`SELECT synthesis_plan_id FROM analysis_jobs WHERE id = ${jobId} LIMIT 1`;
      return rows[0]?.synthesis_plan_id || null;
    },

    async listSynthesisSegments(jobId, planId) {
      await ensureSchema();
      const effectivePlanId = planId || await this.getCurrentSynthesisPlanId(jobId);
      if (!effectivePlanId) return [];
      const rows = await sql`
        SELECT * FROM synthesis_segments
        WHERE job_id = ${jobId} AND plan_id = ${effectivePlanId}
        ORDER BY segment_index ASC
      `;
      return rows.map(rowToSynthesisSegment);
    },

    async summarizeSynthesisSegments(jobId, planId) {
      await ensureSchema();
      const effectivePlanId = planId || await this.getCurrentSynthesisPlanId(jobId);
      if (!effectivePlanId) {
        return { total: 0, pending: 0, processing: 0, complete: 0, failed: 0, retry_wait: 0 };
      }
      const rows = await sql`
        SELECT status, COUNT(*)::int AS count
        FROM synthesis_segments
        WHERE job_id = ${jobId} AND plan_id = ${effectivePlanId}
        GROUP BY status
      `;
      const counts = rows.reduce((acc, row) => {
        acc[row.status] = row.count;
        return acc;
      }, {});
      const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
      return {
        total,
        pending: counts.pending || 0,
        processing: counts.processing || 0,
        complete: counts.complete || 0,
        failed: counts.failed || 0,
        retry_wait: counts.retry_wait || 0,
      };
    },

    // Registered documents that nothing was read from and no failed chunk accounts for.
    async listUnreadDocuments(jobId) {
      await ensureSchema();
      return sql`
        SELECT d.id, d.original_filename AS filename, d.media_type, d.size_bytes, d.page_start, d.page_end, d.split_from, d.checksum_sha256, d.fingerprint
        FROM job_documents d
        WHERE d.job_id = ${jobId}
          AND NOT EXISTS (
            SELECT 1 FROM document_abstracts a
            JOIN document_chunks c ON c.id = a.chunk_id
            WHERE c.document_id = d.id AND btrim(a.abstract_text, ${BLANK_CHARACTERS}) <> ''
          )
          AND NOT EXISTS (
            SELECT 1 FROM document_chunks c WHERE c.document_id = d.id AND c.abstraction_status = 'failed'
          )
          -- The same bytes were uploaded as another document, whose own pages show whether they were read.
          -- A name and size are not enough, because two different deeds can share both.
          AND NOT (
            length(COALESCE(d.checksum_sha256, '')) = 64
            AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
            AND EXISTS (
              SELECT 1 FROM job_documents o
              JOIN document_chunks c ON c.document_id = o.id
              WHERE o.job_id = d.job_id AND o.checksum_sha256 = d.checksum_sha256
            )
          )
        ORDER BY d.created_at, d.id
      `;
    },

    async listFailedChunks(jobId) {
      await ensureSchema();
      const rows = await sql`
        SELECT
          id, document_id, chunk_order, original_filename, media_type,
          abstraction_attempts, page_start, page_end,
          abstraction_error_type, abstraction_error_message
        FROM document_chunks
        WHERE job_id = ${jobId}
          AND abstraction_status = 'failed'
        ORDER BY chunk_order ASC
      `;
      return rows.map(row => ({
        id: row.id,
        documentId: row.document_id,
        chunkOrder: row.chunk_order,
        originalFilename: row.original_filename,
        mediaType: row.media_type,
        abstractionAttempts: row.abstraction_attempts ?? 0,
        pageStart: row.page_start,
        pageEnd: row.page_end,
        abstractionErrorType: row.abstraction_error_type,
        abstractionErrorMessage: row.abstraction_error_message,
      }));
    },

    async listReadySynthesisSegments(jobId, planId, limit = 4) {
      await ensureSchema();
      const safeLimit = Math.max(1, Math.min(Number(limit) || 4, 32));
      const rows = await sql`
        SELECT * FROM synthesis_segments
        WHERE job_id = ${jobId}
          AND plan_id = ${planId}
          AND (
            status = 'pending'
            OR (status = 'retry_wait' AND (retry_at IS NULL OR retry_at <= now()))
            OR (status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= now()))
          )
        ORDER BY segment_index ASC
        LIMIT ${safeLimit}
      `;
      return rows.map(rowToSynthesisSegment);
    },

    async listRunnableSynthesisJobIds(limit = 20) {
      await ensureSchema();
      const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
      const rows = await sql`
        SELECT DISTINCT j.id
        FROM analysis_jobs j
        LEFT JOIN synthesis_segments s
          ON s.job_id = j.id
         AND s.plan_id = j.synthesis_plan_id
        LEFT JOIN job_results r
          ON r.job_id = j.id
        WHERE j.status = 'synthesizing'
          AND j.uploads_finalized_at IS NOT NULL
          AND r.job_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM document_chunks c
            WHERE c.job_id = j.id
              AND c.abstraction_status IN ('pending', 'processing', 'retry_wait')
          )
          AND (
            s.id IS NULL
            OR s.status = 'pending'
            OR (s.status = 'retry_wait' AND (s.retry_at IS NULL OR s.retry_at <= now()))
            OR (s.status = 'processing' AND (s.lease_expires_at IS NULL OR s.lease_expires_at <= now()))
            OR (
              NOT EXISTS (
                SELECT 1
                FROM synthesis_segments pending
                WHERE pending.job_id = j.id
                  AND pending.plan_id = j.synthesis_plan_id
                  AND pending.status IN ('pending', 'processing', 'retry_wait')
              )
              AND (
                j.synthesis_merge_worker_id IS NULL
                OR j.synthesis_merge_lease_expires_at IS NULL
                OR j.synthesis_merge_lease_expires_at <= now()
              )
            )
          )
        ORDER BY j.id ASC
        LIMIT ${safeLimit}
      `;
      return rows.map(row => row.id);
    },

    async claimSynthesisSegment(jobId, segmentId, options = {}) {
      await ensureSchema();
      const workerId = options.workerId || `wkr_${Math.random().toString(36).slice(2, 10)}`;
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 120000) / 1000));
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          status = 'processing',
          attempt_count = attempt_count + 1,
          claimed_at = now(),
          lease_expires_at = now() + make_interval(secs => ${leaseSeconds}),
          worker_id = ${workerId}::text,
          retry_at = NULL,
          error_type = NULL,
          error_message = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}::text
          AND id = ${segmentId}::text
          AND EXISTS (
            SELECT 1 FROM analysis_jobs j
            WHERE j.id = synthesis_segments.job_id
              AND j.status = ANY(${SYNTHESIS_WORK_STATUSES}::text[])
          )
          AND (
            status = 'pending'
            OR (status = 'retry_wait' AND (retry_at IS NULL OR retry_at <= now()))
            OR (status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= now()))
          )
        RETURNING *
      `;
      return rowToSynthesisSegment(rows[0]);
    },

    async renewSynthesisSegmentLease(jobId, segmentId, options = {}) {
      await ensureSchema();
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 120000) / 1000));
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          lease_expires_at = now() + make_interval(secs => ${leaseSeconds}),
          updated_at = now()
        WHERE job_id = ${jobId}::text
          AND id = ${segmentId}::text
          AND status = 'processing'
          AND worker_id = ${options.workerId ?? null}::text
          AND EXISTS (
            SELECT 1 FROM analysis_jobs j
            WHERE j.id = synthesis_segments.job_id
              AND j.status = ANY(${SYNTHESIS_WORK_STATUSES}::text[])
          )
        RETURNING *
      `;
      return rowToSynthesisSegment(rows[0]);
    },

    async completeSynthesisSegment(jobId, segmentId, payload) {
      await ensureSchema();
      const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          status = 'complete',
          summary_text = ${payload.summaryText}::text,
          model_used = ${payload.modelUsed}::text,
          input_tokens = ${payload.inputTokens ?? null}::integer,
          output_tokens = ${payload.outputTokens ?? null}::integer,
          payload_bytes = ${payload.payloadBytes ?? null}::integer,
          latency_ms = ${payload.latencyMs ?? null}::integer,
          error_type = NULL,
          error_message = NULL,
          warnings = ${JSON.stringify(warnings)}::jsonb,
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL,
          retry_at = NULL,
          completed_at = now(),
          updated_at = now()
        WHERE job_id = ${jobId}::text
          AND id = ${segmentId}::text
          AND (${payload.workerId ?? null}::text IS NULL OR (status = 'processing' AND worker_id = ${payload.workerId}::text))
        RETURNING *
      `;
      return rowToSynthesisSegment(rows[0]);
    },

    async markSynthesisSegmentFailed(jobId, segmentId, failure) {
      await ensureSchema();
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          status = 'failed',
          error_type = ${failure.errorType}::text,
          error_message = ${failure.errorMessage}::text,
          payload_bytes = ${failure.payloadBytes ?? null}::integer,
          latency_ms = ${failure.latencyMs ?? null}::integer,
          model_used = ${failure.modelUsed ?? null}::text,
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL,
          retry_at = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}::text
          AND id = ${segmentId}::text
          AND (${failure.workerId ?? null}::text IS NULL OR (status = 'processing' AND worker_id = ${failure.workerId}::text))
        RETURNING *
      `;
      return rowToSynthesisSegment(rows[0]);
    },

    async markSynthesisSegmentRetryWait(jobId, segmentId, failure) {
      await ensureSchema();
      const retryAt = failure?.retryAtIso ? new Date(failure.retryAtIso) : null;
      const extraAttempts = Math.max(0, Math.floor(Number(failure?.extraAttempts) || 0));
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          status = 'retry_wait',
          attempt_count = attempt_count + ${extraAttempts},
          error_type = ${failure.errorType}::text,
          error_message = ${failure.errorMessage}::text,
          payload_bytes = ${failure.payloadBytes ?? null}::integer,
          latency_ms = ${failure.latencyMs ?? null}::integer,
          model_used = ${failure.modelUsed ?? null}::text,
          retry_at = ${retryAt},
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}::text
          AND id = ${segmentId}::text
          AND (${failure.workerId ?? null}::text IS NULL OR (status = 'processing' AND worker_id = ${failure.workerId}::text))
        RETURNING *
      `;
      return rowToSynthesisSegment(rows[0]);
    },

    async resetStaleSynthesisSegments(jobId, staleMs = 180000) {
      await ensureSchema();
      const staleSeconds = Math.max(1, Math.ceil(Number(staleMs) / 1000));
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          status = 'pending',
          error_type = 'stale_processing_recovered',
          error_message = 'Previous synthesis attempt was interrupted and has been requeued.',
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND status = 'processing'
          AND (
            (lease_expires_at IS NOT NULL AND lease_expires_at <= now())
            OR (lease_expires_at IS NULL AND updated_at < now() - make_interval(secs => ${staleSeconds}))
          )
        RETURNING *
      `;
      return rows.map(rowToSynthesisSegment);
    },

    async resetFailedSynthesisSegments(jobId, planId, { rebuild = false } = {}) {
      await ensureSchema();
      const rows = await sql`
        UPDATE synthesis_segments
        SET
          status = 'pending',
          attempt_count = 0,
          summary_text = NULL,
          warnings = NULL,
          error_type = NULL,
          error_message = NULL,
          retry_at = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL,
          updated_at = now()
        WHERE job_id = ${jobId}
          AND plan_id = ${planId}
          AND (
            status IN ('failed', 'retry_wait')
            OR (
              ${Boolean(rebuild)}::boolean
              AND status = 'complete'
              AND (SELECT COUNT(*) FROM synthesis_segments WHERE job_id = ${jobId} AND plan_id = ${planId}) = 1
            )
          )
        RETURNING *
      `;
      return rows.map(rowToSynthesisSegment);
    },

    async setSynthesisPreview(jobId, patch = {}) {
      await ensureSchema();
      const text = typeof patch.text === 'string' ? patch.text : '';
      const complete = Boolean(patch.complete);
      const degraded = Boolean(patch.degraded);
      const bytesReceived = Number.isFinite(Number(patch.bytesReceived))
        ? Math.max(0, Math.floor(Number(patch.bytesReceived)))
        : text.length;
      const modelUsed = typeof patch.modelUsed === 'string' ? patch.modelUsed : null;
      const rows = await sql`
        UPDATE analysis_jobs
        SET
          synthesis_preview_text = ${text},
          synthesis_preview_complete = ${complete},
          synthesis_preview_degraded = ${degraded},
          synthesis_preview_bytes = ${bytesReceived},
          synthesis_preview_model_used = ${modelUsed ? modelUsed : null},
          synthesis_preview_updated_at = now(),
          updated_at = now()
        WHERE id = ${jobId}
          AND (${patch.mergeWorkerId ?? null}::text IS NULL OR (
            synthesis_plan_id = ${patch.planId ?? null}::text
            AND synthesis_merge_worker_id = ${patch.mergeWorkerId ?? null}::text
          ))
        RETURNING synthesis_preview_text, synthesis_preview_complete, synthesis_preview_degraded, synthesis_preview_bytes, synthesis_preview_model_used
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        text: row.synthesis_preview_text || '',
        complete: Boolean(row.synthesis_preview_complete),
        degraded: Boolean(row.synthesis_preview_degraded),
        bytesReceived: row.synthesis_preview_bytes ?? 0,
        modelUsed: row.synthesis_preview_model_used || null,
      };
    },

    async getSynthesisPreview(jobId) {
      await ensureSchema();
      const rows = await sql`
        SELECT
          synthesis_preview_text,
          synthesis_preview_complete,
          synthesis_preview_degraded,
          synthesis_preview_bytes,
          synthesis_preview_updated_at,
          synthesis_preview_model_used
        FROM analysis_jobs
        WHERE id = ${jobId}
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        text: row.synthesis_preview_text || '',
        complete: Boolean(row.synthesis_preview_complete),
        degraded: Boolean(row.synthesis_preview_degraded),
        bytesReceived: row.synthesis_preview_bytes || 0,
        updatedAt: row.synthesis_preview_updated_at instanceof Date
          ? row.synthesis_preview_updated_at.toISOString()
          : (row.synthesis_preview_updated_at || null),
        modelUsed: row.synthesis_preview_model_used || null,
      };
    },

    async clearSynthesisPreview(jobId, options = {}) {
      await ensureSchema();
      const rows = await sql`
        UPDATE analysis_jobs
        SET
          synthesis_preview_text = NULL,
          synthesis_preview_complete = false,
          synthesis_preview_degraded = false,
          synthesis_preview_bytes = 0,
          synthesis_preview_updated_at = NULL,
          synthesis_preview_model_used = NULL,
          updated_at = now()
        WHERE id = ${jobId}
          AND (${options.mergeWorkerId ?? null}::text IS NULL OR (
            synthesis_plan_id = ${options.planId ?? null}::text
            AND synthesis_merge_worker_id = ${options.mergeWorkerId ?? null}::text
          ))
        RETURNING id
      `;
      return rows.length > 0;
    },

    async claimSynthesisMerge(jobId, planId, options = {}) {
      await ensureSchema();
      const workerId = options.workerId || `wkr_${Math.random().toString(36).slice(2, 10)}`;
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 120000) / 1000));
      const rows = await sql`
        UPDATE analysis_jobs
        SET
          synthesis_merge_worker_id = ${workerId},
          synthesis_merge_lease_expires_at = now() + make_interval(secs => ${leaseSeconds}),
          updated_at = now()
        WHERE id = ${jobId}
          AND synthesis_plan_id = ${planId}
          AND status = ANY(${SYNTHESIS_WORK_STATUSES}::text[])
          AND NOT EXISTS (SELECT 1 FROM job_results r WHERE r.job_id = analysis_jobs.id AND r.plan_id = ${planId})
          AND (
            synthesis_merge_worker_id IS NULL
            OR synthesis_merge_lease_expires_at IS NULL
            OR synthesis_merge_lease_expires_at <= now()
          )
        RETURNING id, synthesis_plan_id, synthesis_merge_worker_id, synthesis_merge_lease_expires_at
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        jobId: row.id,
        planId: row.synthesis_plan_id,
        workerId: row.synthesis_merge_worker_id,
        leaseExpiresAt: row.synthesis_merge_lease_expires_at?.toISOString?.() || row.synthesis_merge_lease_expires_at || null,
      };
    },

    async beginPaidMerge(jobId, planId, workerId) {
      await ensureSchema();
      const rows = await sql`
        UPDATE analysis_jobs SET synthesis_merge_started = true
        WHERE id = ${jobId} AND synthesis_plan_id = ${planId} AND synthesis_merge_worker_id = ${workerId}
          AND status = ANY(${SYNTHESIS_WORK_STATUSES}::text[]) AND NOT synthesis_merge_started
        RETURNING id
      `;
      return rows.length > 0;
    },

    async renewSynthesisMergeLease(jobId, planId, options = {}) {
      await ensureSchema();
      const leaseSeconds = Math.max(1, Math.ceil(Number(options.leaseMs || 120000) / 1000));
      const rows = await sql`
        UPDATE analysis_jobs
        SET
          synthesis_merge_lease_expires_at = now() + make_interval(secs => ${leaseSeconds}),
          updated_at = now()
        WHERE id = ${jobId}
          AND synthesis_plan_id = ${planId}
          AND status = ANY(${SYNTHESIS_WORK_STATUSES}::text[])
          AND synthesis_merge_worker_id = ${options.workerId ?? null}::text
        RETURNING id, synthesis_plan_id, synthesis_merge_worker_id, synthesis_merge_lease_expires_at
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        jobId: row.id,
        planId: row.synthesis_plan_id,
        workerId: row.synthesis_merge_worker_id,
        leaseExpiresAt: row.synthesis_merge_lease_expires_at?.toISOString?.() || row.synthesis_merge_lease_expires_at || null,
      };
    },

    async saveJobResult(jobId, payload) {
      await ensureSchema();
      try {
        const job = await this.getJob(jobId);
        if (!job) return null;
        if (job.status === 'canceled' || job.status === 'complete') return null;
        const id = `res_${randomUUID()}`;
        const status = JOB_RESULT_STATUSES.has(payload.status) ? payload.status : 'complete';
        const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
        const failedDocuments = Array.isArray(payload.failedDocuments) ? payload.failedDocuments : [];
        const readDocumentIds = Array.isArray(payload.readDocumentIds) ? payload.readDocumentIds : [];
        const stillUnread = 'The server still had unread pages when this opinion was saved, so it is not marked complete.';
        // A browser can miss unread documents, so any the server knows of are added to the opinion's list.
        const checkUnread = status === 'complete' || payload.synthesisDriver === 'browser';
        if (!isValidStatusTransition(job.status, status)) return null;
        const rows = await sql`
          WITH unread_parts AS (
            SELECT document_id, id AS part_id, original_filename, chunk_order AS position
            FROM document_chunks
            WHERE job_id = ${jobId}::text
              AND ${checkUnread}::boolean
              AND COALESCE(abstraction_status, 'pending') NOT IN ('completed', 'split_superseded')
              AND (document_id = ANY(${readDocumentIds}::text[])) IS NOT TRUE
            UNION ALL
            SELECT d.id, NULL, d.original_filename, NULL
            FROM job_documents d
            WHERE d.job_id = ${jobId}::text
              AND ${checkUnread}::boolean
              AND NOT (d.id = ANY(${readDocumentIds}::text[]))
              AND (
                COALESCE(d.upload_status, '') NOT IN ('uploaded', 'skipped')
                OR (
                  NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
                  AND NOT (
                    length(COALESCE(d.checksum_sha256, '')) = 64
                    AND EXISTS (
                      SELECT 1 FROM job_documents o
                      JOIN document_chunks c ON c.document_id = o.id
                      WHERE o.job_id = d.job_id AND o.checksum_sha256 = d.checksum_sha256
                    )
                  )
                )
                OR (
                  EXISTS (
                    SELECT 1 FROM document_abstracts a
                    JOIN document_chunks c ON c.id = a.chunk_id
                    WHERE c.document_id = d.id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM document_abstracts a
                    JOIN document_chunks c ON c.id = a.chunk_id
                    WHERE c.document_id = d.id AND btrim(a.abstract_text, ${BLANK_CHARACTERS}) <> ''
                  )
                )
              )
          ), unread_documents AS (
            SELECT DISTINCT ON (COALESCE(u.document_id, u.part_id))
              u.position,
              jsonb_strip_nulls(jsonb_build_object(
                'id', CASE WHEN u.document_id IS NULL THEN u.part_id END,
                'documentId', u.document_id,
                'originalFilename', COALESCE(d.original_filename, u.original_filename),
                'partlyRead', CASE WHEN EXISTS (
                  SELECT 1 FROM document_chunks c
                  WHERE c.job_id = ${jobId}::text AND c.document_id = u.document_id AND c.abstraction_status = 'completed'
                ) THEN true END
              )) AS entry
            FROM unread_parts u
            LEFT JOIN job_documents d ON d.id = u.document_id
            WHERE NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(${JSON.stringify(failedDocuments)}::jsonb) listed
              WHERE listed->>'documentId' = u.document_id OR listed->>'id' = u.part_id
            )
            ORDER BY COALESCE(u.document_id, u.part_id), u.position
          ), unlisted AS (
            SELECT COALESCE(jsonb_agg(entry ORDER BY position), '[]'::jsonb) AS entries,
              LEAST(${job.totalDocuments}::integer, COUNT(*)::integer + ${failedDocuments.length}::integer) AS unread_count
            FROM unread_documents
          ), saved_job AS (
            UPDATE analysis_jobs
            SET status = CASE
                  WHEN ${status}::text = 'complete' AND EXISTS (SELECT 1 FROM unread_parts) THEN 'partial_failed'
                  ELSE ${status}::text
                END,
                current_phase = CASE
                  WHEN ${status}::text = 'complete' AND EXISTS (SELECT 1 FROM unread_parts) THEN 'complete with synthesis warnings'
                  WHEN status = ${status}::text THEN current_phase
                  WHEN ${status}::text = 'complete' THEN 'complete'
                  WHEN ${status}::text = 'partial_failed' THEN 'complete with synthesis warnings'
                  ELSE 'synthesis failed'
                END,
                failed_documents = CASE WHEN unlisted.entries = '[]'::jsonb THEN failed_documents
                  ELSE GREATEST(failed_documents, unlisted.unread_count) END,
                completed_documents = CASE WHEN unlisted.entries = '[]'::jsonb THEN completed_documents
                  ELSE LEAST(completed_documents, total_documents - GREATEST(failed_documents, unlisted.unread_count)) END,
                synthesis_preview_text = NULL,
                synthesis_preview_complete = false,
                synthesis_preview_degraded = false,
                synthesis_preview_bytes = 0,
                synthesis_preview_updated_at = NULL,
                synthesis_preview_model_used = NULL,
                synthesis_merge_worker_id = NULL,
                synthesis_merge_lease_expires_at = NULL,
                completed_at = COALESCE(completed_at, now()),
                updated_at = now()
            FROM unlisted
            WHERE id = ${jobId}::text
              AND status = ${job.status}::text
              AND (${payload.mergeWorkerId ?? null}::text IS NULL OR (
                synthesis_plan_id = ${payload.planId || null}::text
                AND synthesis_merge_worker_id = ${payload.mergeWorkerId ?? null}::text
              ))
            RETURNING id, status, unlisted.entries
          )
          INSERT INTO job_results (
            id, job_id, plan_id, status,
            final_title_opinion, warnings_json, failed_documents_json,
            model_used, input_tokens, output_tokens, payload_bytes,
            synthesis_duration_ms, generated_at
          )
          SELECT
            ${id}::text, saved_job.id, ${payload.planId || null}::text, saved_job.status,
            ${payload.finalTitleOpinion || ''},
            CASE WHEN saved_job.status = ${status}::text THEN ${JSON.stringify(warnings)}::jsonb ELSE ${JSON.stringify([...warnings, stillUnread])}::jsonb END,
            ${JSON.stringify(failedDocuments)}::jsonb || saved_job.entries,
            ${payload.modelUsed || null}::text, ${payload.inputTokens ?? null}::integer, ${payload.outputTokens ?? null}::integer, ${payload.payloadBytes ?? null}::integer,
            ${payload.synthesisDurationMs ?? null}::integer, now()
          FROM saved_job
          ON CONFLICT (job_id) DO UPDATE
          SET
            plan_id = EXCLUDED.plan_id,
            status = EXCLUDED.status,
            final_title_opinion = EXCLUDED.final_title_opinion,
            warnings_json = EXCLUDED.warnings_json,
            failed_documents_json = EXCLUDED.failed_documents_json,
            model_used = EXCLUDED.model_used,
            input_tokens = EXCLUDED.input_tokens,
            output_tokens = EXCLUDED.output_tokens,
            payload_bytes = EXCLUDED.payload_bytes,
            synthesis_duration_ms = EXCLUDED.synthesis_duration_ms,
            generated_at = now()
          RETURNING *
        `;
        if (!rows[0]) return null;
        return rowToJobResult(rows[0]);
      } finally {
        if (payload.mergeWorkerId) {
          await sql`
            UPDATE analysis_jobs
            SET synthesis_merge_worker_id = NULL,
                synthesis_merge_lease_expires_at = NULL,
                updated_at = now()
            WHERE id = ${jobId}
              AND synthesis_merge_worker_id = ${payload.mergeWorkerId}
          `;
        }
      }
    },

    async restartSynthesis(jobId, planId, expectedStatus, phase, { rebuild = false } = {}) {
      await ensureSchema();
      const rows = await sql`
        WITH restarted AS (
          UPDATE analysis_jobs SET status = 'synthesizing', current_phase = ${phase}, synthesis_merge_started = false,
            completed_at = NULL, synthesis_preview_text = NULL, synthesis_preview_complete = false,
            synthesis_preview_degraded = false, synthesis_preview_bytes = 0, synthesis_preview_updated_at = NULL,
            synthesis_preview_model_used = NULL, synthesis_merge_worker_id = NULL,
            synthesis_merge_lease_expires_at = NULL, updated_at = now()
          WHERE id = ${jobId} AND status = ${expectedStatus} AND status IN ('failed', 'partial_failed')
            AND synthesis_plan_id = ${planId}
          RETURNING id
        ), cleared AS (
          DELETE FROM job_results WHERE job_id IN (SELECT id FROM restarted)
        ), reset AS (
          UPDATE synthesis_segments SET status = 'pending', attempt_count = 0,
            summary_text = NULL, warnings = NULL,
            error_type = NULL, error_message = NULL, retry_at = NULL, claimed_at = NULL,
            lease_expires_at = NULL, worker_id = NULL, updated_at = now()
          WHERE job_id IN (SELECT id FROM restarted) AND plan_id = ${planId}
            AND (
              status IN ('failed', 'retry_wait')
              OR (
                ${Boolean(rebuild)}::boolean
                AND status = 'complete'
                AND (SELECT COUNT(*) FROM synthesis_segments WHERE job_id = ${jobId} AND plan_id = ${planId}) = 1
              )
            )
        )
        SELECT id FROM restarted
      `;
      if (!rows.length) throw new JobApiError('Job changed before synthesis could restart.', 409);
    },

    async clearJobResult(jobId) {
      await ensureSchema();
      const rows = await sql`
        WITH removed AS (
          DELETE FROM job_results WHERE job_id = ${jobId} RETURNING id
        ), reset AS (
          UPDATE analysis_jobs SET synthesis_merge_started = false, updated_at = now()
          WHERE id = ${jobId}
            AND synthesis_merge_started
            AND (synthesis_merge_worker_id IS NULL
              OR synthesis_merge_lease_expires_at IS NULL
              OR synthesis_merge_lease_expires_at <= now())
        )
        SELECT id FROM removed
      `;
      return rows.length > 0;
    },

    async getJobResult(jobId) {
      await ensureSchema();
      const rows = await sql`SELECT * FROM job_results WHERE job_id = ${jobId} LIMIT 1`;
      return rowToJobResult(rows[0]);
    },

    async getJobResultMeta(jobId) {
      await ensureSchema();
      const rows = await sql`
        SELECT
          job_id, plan_id, status, model_used, generated_at,
          (COALESCE(length(final_title_opinion), 0) > 0) AS has_opinion
        FROM job_results
        WHERE job_id = ${jobId}
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        jobId: row.job_id,
        planId: row.plan_id,
        status: row.status,
        modelUsed: row.model_used,
        generatedAt: row.generated_at instanceof Date ? row.generated_at.toISOString() : row.generated_at,
        hasOpinion: Boolean(row.has_opinion),
      };
    },

    async appendFollowupMessage(jobId, payload) {
      await ensureSchema();
      const id = `flw_${randomUUID()}`;
      const retrievedIds = Array.isArray(payload.retrievedDocumentIds) ? payload.retrievedDocumentIds : [];
      const rows = await sql`
        INSERT INTO followup_messages (
          id, job_id, question, answer,
          model_used, input_tokens, output_tokens, payload_bytes,
          retrieved_document_ids, truncation_warning
        )
        VALUES (
          ${id}, ${jobId}, ${payload.question}, ${payload.answer},
          ${payload.modelUsed || null}, ${payload.inputTokens ?? null}, ${payload.outputTokens ?? null}, ${payload.payloadBytes ?? null},
          ${JSON.stringify(retrievedIds)}::jsonb, ${payload.truncationWarning || null}
        )
        RETURNING *
      `;
      return rowToFollowupMessage(rows[0]);
    },

    async listFollowupMessages(jobId, limit = 50) {
      await ensureSchema();
      const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
      const rows = await sql`
        SELECT * FROM (
          SELECT * FROM followup_messages
          WHERE job_id = ${jobId}
          ORDER BY created_at DESC, id DESC
          LIMIT ${safeLimit}
        ) recent
        ORDER BY created_at ASC, id ASC
      `;
      return rows.map(rowToFollowupMessage);
    },

    async getSynthesisStatus(jobId, options = {}) {
      await ensureSchema();
      const job = await this.getJob(jobId, { includePreview: false });
      if (!job) return null;
      const planId = await this.getCurrentSynthesisPlanId(jobId);
      const lightweight = options.lightweight !== false;
      const includeSegments = options.includeSegments === true;
      const includeResult = options.includeResult === true;
      let counts;
      let segments = [];
      if (lightweight && !includeSegments) {
        counts = planId
          ? await this.summarizeSynthesisSegments(jobId, planId)
          : { total: 0, pending: 0, processing: 0, complete: 0, failed: 0, retry_wait: 0 };
      } else {
        segments = planId ? await this.listSynthesisSegments(jobId, planId) : [];
        const tallies = segments.reduce((acc, segment) => {
          acc[segment.status] = (acc[segment.status] || 0) + 1;
          return acc;
        }, {});
        counts = {
          total: segments.length,
          pending: tallies.pending || 0,
          processing: tallies.processing || 0,
          complete: tallies.complete || 0,
          failed: tallies.failed || 0,
          retry_wait: tallies.retry_wait || 0,
        };
      }
      const resultMeta = !includeResult
        ? await this.getJobResultMeta(jobId)
        : null;
      const result = includeResult
        ? await this.getJobResult(jobId)
        : null;
      const mergeLeaseExpiresAt = job.synthesisMergeLeaseExpiresAt ? Date.parse(job.synthesisMergeLeaseExpiresAt) : 0;
      const mergeLeaseHeld = Boolean(job.synthesisMergeWorkerId && mergeLeaseExpiresAt > Date.now());
      const hasResultRow = Boolean(result || resultMeta);
      const { hasResult, mergeInProgress } = deriveSynthesisProgress({
        job,
        counts,
        hasResultRow,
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
        segments: includeSegments ? segments : [],
        hasResult,
        result: includeResult ? result : null,
        resultMeta,
      };
    },

    async importContinuationAbstracts(targetJobId, sourceJobId, { newDocuments = null } = {}) {
      await ensureSchema();
      const [sourceJob, targetJob] = await Promise.all([
        this.getJob(sourceJobId, { includePreview: false }),
        this.getJob(targetJobId, { includePreview: false }),
      ]);
      if (!sourceJob) {
        throw new JobApiError('Source job not found.', 404);
      }
      if (!TERMINAL_STATUSES.has(sourceJob.status)) {
        throw new JobApiError('Source job must be complete before importing continuation abstracts.', 409);
      }
      if (!targetJob) {
        throw new JobApiError('Target job not found.', 404);
      }
      if (TERMINAL_STATUSES.has(targetJob.status)) {
        throw new JobApiError('Cannot import continuation abstracts into a terminal job.', 409);
      }
      if (!['created', 'uploading'].includes(targetJob.status)) {
        throw new JobApiError('Cannot import continuation abstracts after uploads are finalized.', 409);
      }
      const sourceRows = await this.listDocumentAbstracts(sourceJobId);
      const sourceDocuments = new Map((await sql`
        SELECT id, original_filename, size_bytes FROM job_documents WHERE job_id = ${sourceJobId}
      `).map(row => [row.id, row]));
      const failedRows = await sql`
        SELECT dc.*,
          COALESCE(jd.original_filename, dc.original_filename) AS source_filename,
          jd.size_bytes AS source_size_bytes
        FROM document_chunks dc
        LEFT JOIN job_documents jd ON jd.id = dc.document_id
        WHERE dc.job_id = ${sourceJobId}
          AND dc.abstraction_status = 'failed'
        ORDER BY dc.chunk_order ASC
      `;
      const completed = sourceRows.filter(row => String(row.abstractText || '').trim().length > 0);
      const unreadRows = await this.listUnreadDocuments(sourceJobId);
      if (!completed.length && !failedRows.length && !unreadRows.length) {
        return { imported: 0, carriedDocuments: 0, unreadDocuments: 0, sourceJobId, targetJobId };
      }
      const seenDocKeys = new Set();
      const docsToInsert = [];
      const seenChunkKeys = new Set();
      const chunksToInsert = [];
      const abstractsToInsert = [];

      for (const row of completed) {
        const sourceDocumentKey = `continuation:${sourceJobId}:${row.documentId || row.chunkId}`;
        if (!seenDocKeys.has(sourceDocumentKey)) {
          seenDocKeys.add(sourceDocumentKey);
          docsToInsert.push({
            id: `doc_${randomUUID()}`,
            original_filename: row.sourceFilename || row.originalFilename || row.chunkId,
            media_type: 'application/pdf',
            size_bytes: sourceDocuments.get(row.documentId)?.size_bytes ?? 0,
            page_start: row.pageStart ?? null,
            page_end: row.pageEnd ?? null,
            split_from: row.splitFrom ?? null,
            fingerprint: sourceDocumentKey,
            checksum_sha256: null,
            upload_status: 'uploaded',
          });
        }
        const importFingerprint = `continuation:${sourceJobId}:${row.chunkId}`;
        const dedupKey = `${sourceDocumentKey}::${importFingerprint}`;
        if (seenChunkKeys.has(dedupKey)) continue;
        seenChunkKeys.add(dedupKey);

        const chunkId = `chk_${randomUUID()}`;
        const chunkFilename = row.originalFilename || row.sourceFilename || row.chunkId;
        const blobKey = buildChunkBlobKey(targetJobId, chunkId, chunkFilename);
        chunksToInsert.push({
          seq: row.chunkOrder,
          id: chunkId,
          source_doc_fingerprint: sourceDocumentKey,
          original_filename: chunkFilename,
          blob_key: blobKey,
          blob_url: row.blobUrl || null,
          page_start: row.pageStart ?? null,
          page_end: row.pageEnd ?? null,
          split_from: row.splitFrom ?? null,
          fingerprint: importFingerprint,
          model_used: row.modelUsed || null,
          media_type: 'application/pdf',
          size_bytes: 0,
          abstraction_status: 'completed',
          error_type: null,
          error_message: null,
        });
        abstractsToInsert.push({
          id: `abs_${randomUUID()}`,
          chunk_id: chunkId,
          abstract_text: row.abstractText,
          model_used: row.modelUsed || null,
          payload_bytes: row.payloadBytes ?? 0,
          latency_ms: row.latencyMs ?? 0,
          input_tokens: row.inputTokens ?? null,
          output_tokens: row.outputTokens ?? null,
          attempt_count: row.attemptCount || 1,
        });
      }

      // seq is the chunk's place in the source job, so pages read later still land in page order.
      const readDocumentKeys = new Set(seenDocKeys);
      const copyCarriedBlobs = canCopyCarriedUnreadObjects();
      const existingCarriedFingerprints = copyCarriedBlobs && failedRows.length
        ? new Set((await sql`
            SELECT fingerprint FROM document_chunks
            WHERE job_id = ${targetJobId}
              AND fingerprint = ANY(${failedRows.map(row => `continuation:${sourceJobId}:${row.id}`)}::text[])
          `).map(r => r.fingerprint))
        : new Set();
      for (const row of failedRows) {
        const sourceDocumentKey = `continuation:${sourceJobId}:${row.document_id || row.id}`;
        const chunkFingerprint = `continuation:${sourceJobId}:${row.id}`;
        if (!seenDocKeys.has(sourceDocumentKey)) {
          seenDocKeys.add(sourceDocumentKey);
          docsToInsert.push({
            id: `doc_${randomUUID()}`,
            original_filename: row.source_filename,
            media_type: row.media_type,
            size_bytes: row.source_size_bytes ?? row.size_bytes ?? 0,
            page_start: row.page_start ?? null,
            page_end: row.page_end ?? null,
            split_from: row.split_from ?? null,
            fingerprint: sourceDocumentKey,
            checksum_sha256: null,
            upload_status: 'uploaded',
          });
        }
        const chunkId = `chk_${randomUUID()}`;
        const chunkFilename = row.original_filename || row.source_filename || row.id;
        let blobKey = row.blob_key;
        let blobUrl = row.blob_url || null;
        let errorType = row.abstraction_error_type || 'unread_in_earlier_run';
        let errorMessage = row.abstraction_error_message || 'This document was not read in the earlier run.';
        if (copyCarriedBlobs && !existingCarriedFingerprints.has(chunkFingerprint)) {
          const destKey = buildChunkBlobKey(targetJobId, chunkId, chunkFilename);
          try {
            const copied = await copyCarriedUnreadObject({
              sourceKey: row.blob_key,
              sourceUrl: row.blob_url,
              destKey,
              mediaType: row.media_type,
            });
            if (copied?.blobKey) {
              blobKey = copied.blobKey;
              blobUrl = copied.blobUrl || blobUrl;
            }
          } catch (err) {
            // After any other storage error the chunk keeps pointing at the earlier job's file, which a retry can still read.
            if (isOriginalFileExpiredError(err)) {
              errorType = ORIGINAL_FILE_EXPIRED_TYPE;
              errorMessage = ORIGINAL_FILE_EXPIRED_MESSAGE;
            }
          }
        }
        chunksToInsert.push({
          seq: row.chunk_order,
          id: chunkId,
          source_doc_fingerprint: sourceDocumentKey,
          original_filename: row.original_filename,
          blob_key: blobKey,
          blob_url: blobUrl,
          page_start: row.page_start ?? null,
          page_end: row.page_end ?? null,
          split_from: row.split_from ?? null,
          fingerprint: chunkFingerprint,
          model_used: null,
          media_type: row.media_type,
          size_bytes: row.size_bytes ?? 0,
          abstraction_status: 'failed',
          error_type: errorType,
          error_message: errorMessage,
        });
      }
      // Nothing was read from these and no part of them failed, so the document alone is carried and stays listed as unread.
      for (const row of unreadRows) {
        const fingerprint = `continuation:${sourceJobId}:${row.id}`;
        if (seenDocKeys.has(fingerprint)) continue;
        seenDocKeys.add(fingerprint);
        docsToInsert.push({
          id: `doc_${randomUUID()}`,
          original_filename: row.filename,
          media_type: row.media_type,
          size_bytes: row.size_bytes ?? 0,
          page_start: row.page_start ?? null,
          page_end: row.page_end ?? null,
          split_from: row.split_from ?? null,
          fingerprint,
          checksum_sha256: row.checksum_sha256 ?? null,
          upload_status: 'uploaded',
        });
      }
      const carriedDocumentIds = docsToInsert.filter(doc => !readDocumentKeys.has(doc.fingerprint)).map(doc => doc.id);
      const carriedDocuments = carriedDocumentIds.length;
      const unreadDocuments = new Set([...failedRows.map(row => row.document_id || row.id), ...unreadRows.map(row => row.id)]).size;

      const sourceDocumentKeys = [...seenDocKeys];

      const buildWriteQueries = q => [
        q`
          SELECT id, status
          FROM analysis_jobs
          WHERE id = ${targetJobId}
          FOR UPDATE
        `,
        q`
          INSERT INTO job_documents (
            id, job_id, original_filename, media_type, size_bytes,
            page_start, page_end, split_from, fingerprint, checksum_sha256, upload_status
          )
          SELECT
            d.id, ${targetJobId}, d.original_filename, d.media_type, d.size_bytes,
            d.page_start, d.page_end, d.split_from, d.fingerprint, d.checksum_sha256, d.upload_status
          FROM jsonb_to_recordset(${JSON.stringify(docsToInsert)}::jsonb) AS d(
            id text, original_filename text, media_type text, size_bytes integer,
            page_start integer, page_end integer, split_from text,
            fingerprint text, checksum_sha256 text, upload_status text
          )
          WHERE EXISTS (
            SELECT 1 FROM analysis_jobs
            WHERE id = ${targetJobId}
              AND status IN ('created', 'uploading')
          )
          AND NOT EXISTS (
            SELECT 1 FROM job_documents jd
            WHERE jd.job_id = ${targetJobId}
              AND jd.fingerprint = d.fingerprint
          )
        `,
        q`
          UPDATE analysis_jobs
          SET status = 'uploading', current_phase = 'Uploading document chunks', updated_at = now()
          WHERE id = ${targetJobId}
            AND status = 'created'
            AND EXISTS (SELECT 1 FROM job_documents WHERE job_id = ${targetJobId})
        `,
        q`
          WITH resolved_docs AS (
            SELECT DISTINCT ON (fingerprint) id, fingerprint
            FROM job_documents
            WHERE job_id = ${targetJobId}
              AND fingerprint = ANY(${sourceDocumentKeys}::text[])
            ORDER BY fingerprint, created_at ASC, id ASC
          ),
          base_order AS (
            SELECT COALESCE(MAX(chunk_order), -1)::integer AS max_order
            FROM document_chunks
            WHERE job_id = ${targetJobId}
          ),
          candidates AS (
            SELECT
              c.seq, c.id, rd.id AS document_id, c.original_filename, c.blob_key, c.blob_url,
              c.page_start, c.page_end, c.split_from, c.fingerprint, c.model_used,
              c.media_type, c.size_bytes, c.abstraction_status, c.error_type, c.error_message
            FROM jsonb_to_recordset(${JSON.stringify(chunksToInsert)}::jsonb) AS c(
              seq integer, id text, source_doc_fingerprint text, original_filename text,
              blob_key text, blob_url text, page_start integer, page_end integer,
              split_from text, fingerprint text, model_used text, media_type text, size_bytes integer,
              abstraction_status text, error_type text, error_message text
            )
            JOIN resolved_docs rd ON rd.fingerprint = c.source_doc_fingerprint
            WHERE EXISTS (
              SELECT 1 FROM analysis_jobs
              WHERE id = ${targetJobId}
                AND status IN ('created', 'uploading')
            )
            AND NOT EXISTS (
              SELECT 1 FROM document_chunks dc
              WHERE dc.job_id = ${targetJobId}
                AND dc.document_id = rd.id
                AND dc.fingerprint = c.fingerprint
            )
          )
          INSERT INTO document_chunks (
            id, job_id, document_id, chunk_order, original_filename, blob_key,
            blob_url, media_type, size_bytes, page_start, page_end, split_from,
            fingerprint, checksum_sha256, upload_status, abstraction_status,
            abstraction_completed_at, model_used, abstraction_error_type, abstraction_error_message
          )
          SELECT
            cand.id, ${targetJobId}, cand.document_id,
            (SELECT max_order FROM base_order) + (ROW_NUMBER() OVER (ORDER BY cand.seq, cand.page_start NULLS LAST, cand.fingerprint))::integer,
            cand.original_filename, cand.blob_key, cand.blob_url, cand.media_type, cand.size_bytes,
            cand.page_start, cand.page_end, cand.split_from,
            cand.fingerprint, NULL, 'uploaded', cand.abstraction_status,
            CASE WHEN cand.abstraction_status = 'completed' THEN now() END,
            cand.model_used, cand.error_type, cand.error_message
          FROM candidates cand
          RETURNING id, document_id, chunk_order
        `,
        q`
          INSERT INTO document_abstracts (
            id, job_id, document_id, chunk_id, abstract_text, model_used,
            payload_bytes, latency_ms, input_tokens, output_tokens,
            status, attempt_count, error_type, error_message
          )
          SELECT
            a.id, ${targetJobId}, dc.document_id, a.chunk_id, a.abstract_text, a.model_used,
            a.payload_bytes, a.latency_ms, a.input_tokens, a.output_tokens,
            'completed', a.attempt_count, NULL, NULL
          FROM jsonb_to_recordset(${JSON.stringify(abstractsToInsert)}::jsonb) AS a(
            id text, chunk_id text, abstract_text text, model_used text,
            payload_bytes integer, latency_ms integer, input_tokens integer, output_tokens integer,
            attempt_count integer
          )
          JOIN document_chunks dc ON dc.id = a.chunk_id AND dc.job_id = ${targetJobId}
          ON CONFLICT (chunk_id) DO UPDATE
          SET
            abstract_text = EXCLUDED.abstract_text,
            model_used = EXCLUDED.model_used,
            status = 'completed',
            updated_at = now()
        `,
        q`
          SELECT COALESCE(MAX(chunk_order), -1)::integer AS max_order
          FROM document_chunks
          WHERE job_id = ${targetJobId}
        `,
        // The total is what was copied plus the documents being added. A page that does not say how many it adds
        // left the unread ones out, so only those inserted by this import are added to its total.
        q`
          UPDATE analysis_jobs
          SET total_documents = CASE
                WHEN ${newDocuments}::integer IS NULL THEN total_documents + (
                  SELECT COUNT(*)::integer FROM job_documents
                  WHERE job_id = ${targetJobId} AND id = ANY(${carriedDocumentIds}::text[])
                )
                ELSE ${newDocuments}::integer + (
                  SELECT COUNT(*)::integer FROM job_documents
                  WHERE job_id = ${targetJobId} AND starts_with(COALESCE(fingerprint, ''), 'continuation:')
                )
              END,
              updated_at = now()
          WHERE id = ${targetJobId} AND status IN ('created', 'uploading')
          RETURNING total_documents
        `,
        q`
          SELECT id, fingerprint FROM job_documents
          WHERE job_id = ${targetJobId} AND fingerprint = ANY(${sourceDocumentKeys}::text[])
        `,
      ];

      let results;
      if (typeof sql.transaction === 'function') {
        results = await sql.transaction(buildWriteQueries);
      } else {
        results = [];
        for (const stmt of buildWriteQueries(sql)) {
          results.push(await stmt);
        }
      }

      const lockedJob = results[0]?.[0];
      if (!lockedJob) {
        throw new JobApiError('Target job not found.', 404);
      }
      if (TERMINAL_STATUSES.has(lockedJob.status)) {
        throw new JobApiError('Cannot import continuation abstracts into a terminal job.', 409);
      }
      if (!['created', 'uploading'].includes(lockedJob.status)) {
        throw new JobApiError('Cannot import continuation abstracts after uploads are finalized.', 409);
      }

      const insertedChunks = results[3] || [];
      const imported = insertedChunks.length;
      const touchedDocumentIds = [...new Set(insertedChunks.map(row => row.document_id).filter(Boolean))];
      const nextChunkOrder = Number(results[5]?.[0]?.max_order ?? -1) + 1;

      if (touchedDocumentIds.length) {
        await refreshDocumentCountsBatch(targetJobId, touchedDocumentIds);
      }
      if (imported > 0) {
        await refreshUploadCounts(targetJobId);
      }
      const totalDocuments = results[6]?.[0]?.total_documents;
      // Copied documents get new IDs. A page still holding their files needs them to match a later re-read.
      const documentIds = Object.fromEntries((results[7] || []).map(row => [row.fingerprint.slice(`continuation:${sourceJobId}:`.length), row.id]));
      return { imported, carriedDocuments, unreadDocuments, totalDocuments, sourceJobId, targetJobId, nextChunkOrder, documentIds };
    },

    async finalizeUploads(jobId) {
      await ensureSchema();
      const existing = await this.getJob(jobId);
      if (!existing) return null;
      const chunks = await this.listChunks(jobId);
      const invalidUploaded = chunks.filter(chunk => !validateChunkFinalizationStorage(chunk).valid);
      if (invalidUploaded.length) {
        throw new JobApiError('Uploaded chunks must include valid durable storage metadata before finalization.', 409);
      }
      const pendingChunks = chunks.filter(chunk => chunk.uploadStatus !== 'uploaded').length;
      if (!chunks.length || pendingChunks > 0) {
        return { ready: false, job: await refreshUploadCounts(jobId), pendingChunks: pendingChunks || 1 };
      }
      if (existing.status !== 'ready') {
        assertValidStatusTransition(existing.status, 'ready');
      }
      // Closing uploads locks the job, so no import or new file can race the second step, and both happen or neither does.
      // The deleted rows hold no pages, and listUnreadDocuments already ignores them.
      const buildCloseQueries = q => [
        q`SELECT * FROM finalize_analysis_uploads(${jobId}, ${existing.status})`,
        q`
          WITH replaced AS (
            DELETE FROM job_documents d
            WHERE d.job_id = ${jobId}
              AND EXISTS (SELECT 1 FROM analysis_jobs j WHERE j.id = d.job_id AND j.status = 'ready')
              AND starts_with(COALESCE(d.fingerprint, ''), 'continuation:')
              AND length(d.checksum_sha256) = 64
              AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
              AND EXISTS (
                SELECT 1 FROM job_documents o
                JOIN document_chunks c ON c.document_id = o.id
                WHERE o.job_id = d.job_id AND o.checksum_sha256 = d.checksum_sha256
              )
            RETURNING d.id
          )
          UPDATE analysis_jobs
          SET total_documents = GREATEST(total_documents - (SELECT COUNT(*)::integer FROM replaced), completed_documents + failed_documents)
          WHERE id = ${jobId} AND EXISTS (SELECT 1 FROM replaced)
          RETURNING *
        `,
      ];
      let results;
      if (typeof sql.transaction === 'function') {
        results = await sql.transaction(buildCloseQueries);
      } else {
        results = [];
        for (const stmt of buildCloseQueries(sql)) results.push(await stmt);
      }
      const [rows, counted] = results;
      if (!rows[0]) {
        const latest = await this.getJob(jobId);
        if (!latest) return null;
        if (latest.status === existing.status) throw new JobApiError('Chunk uploads changed during finalization.', 409);
        if (latest.status === 'ready') return { ready: true, job: latest, pendingChunks: 0 };
        assertValidStatusTransition(latest.status, 'ready');
        throw new JobApiError(`Job status changed concurrently from ${existing.status} to ${latest.status}.`, 409);
      }
      return { ready: true, job: rowToJob(counted[0] || rows[0]), pendingChunks: 0 };
    },
  };
}

export function getJobStore() {
  if (globalThis.__TITLE_ANALYZER_JOB_STORE__) {
    return globalThis.__TITLE_ANALYZER_JOB_STORE__;
  }
  if (!cachedStore) cachedStore = createPostgresJobStore();
  return cachedStore;
}

export function sendStorageNotConfigured(res, requestId) {
  return res.status(503).json({
    error: 'DATABASE_URL or POSTGRES_URL is required for durable job metadata.',
    requestId,
  });
}
