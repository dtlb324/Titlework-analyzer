import { isInvalidJobStatusTransition } from './jobs.js';
import { clampInt } from './config-utils.js';
import { ABSTRACTION_WAVE_RAW_BYTES, abstractionReadLimit, defaultBlobLoader, processChunkAbstraction } from './abstraction.js';
import {
  isAbstractionBatchingEnabled,
  planAbstractionWork,
  processMultiChunkAbstraction,
} from './abstraction-batch.js';
import { runWithConcurrency } from './concurrency.js';
import {
  createBlobReadCache,
  jobObjectIsMissing,
  ORIGINAL_FILE_EXPIRED_MESSAGE,
  ORIGINAL_FILE_EXPIRED_TYPE,
} from './storage.js';
import { processSynthesisJob, planJobSynthesis, resolveSynthesisBatchLimit } from './synthesis.js';

const DEFAULT_BATCH_LIMIT = clampInt(process.env.WORKFLOW_BATCH_LIMIT, 12, 1, 64);
const ABSTRACTION_FETCH_MULTIPLIER = clampInt(process.env.ABSTRACTION_BATCH_FETCH_MULTIPLIER, 4, 1, 16);
const DEFAULT_CONCURRENCY = clampInt(process.env.WORKFLOW_CONCURRENCY, 4, 1, 16);
const DEFAULT_BUDGET_MS = clampInt(process.env.WORKFLOW_BUDGET_MS, 20 * 60_000, 1_000, 55 * 60_000);
const DEFAULT_UPSTREAM_TIMEOUT_MS = clampInt(process.env.ABSTRACTION_UPSTREAM_TIMEOUT_MS || process.env.SYNTHESIS_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, 240_000, 10_000, 300_000);
const DEFAULT_LEASE_MS = clampInt(process.env.WORKFLOW_LEASE_MS, DEFAULT_UPSTREAM_TIMEOUT_MS + 60_000, 5_000, 600_000);
const DEFAULT_MAX_ATTEMPTS = clampInt(process.env.ABSTRACTION_MAX_ATTEMPTS, 5, 1, 12);
const DEFAULT_STALE_LEASE_MS = clampInt(process.env.WORKFLOW_STALE_LEASE_MS, DEFAULT_LEASE_MS + 60_000, 5_000, 600_000);
const DEFAULT_KICK_BUDGET_MS = clampInt(process.env.WORKFLOW_KICK_BUDGET_MS, 50_000, 5_000, 55_000);

export function getWorkflowConfig() {
  const upstreamTimeoutMs = clampInt(process.env.ABSTRACTION_UPSTREAM_TIMEOUT_MS || process.env.SYNTHESIS_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS, 10_000, 300_000);
  const leaseMs = clampInt(process.env.WORKFLOW_LEASE_MS, upstreamTimeoutMs + 60_000, 5_000, 600_000);
  return {
    driver: (process.env.WORKFLOW_DRIVER || 'inprocess').toLowerCase(),
    batchLimit: clampInt(process.env.WORKFLOW_BATCH_LIMIT, DEFAULT_BATCH_LIMIT, 1, 64),
    concurrency: clampInt(process.env.WORKFLOW_CONCURRENCY, DEFAULT_CONCURRENCY, 1, 16),
    budgetMs: clampInt(process.env.WORKFLOW_BUDGET_MS, DEFAULT_BUDGET_MS, 1_000, 55 * 60_000),
    leaseMs,
    maxAttempts: clampInt(process.env.ABSTRACTION_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 1, 12),
    staleLeaseMs: clampInt(process.env.WORKFLOW_STALE_LEASE_MS, leaseMs + 60_000, 5_000, 600_000),
  };
}

export function workflowSetupError() {
  const driver = (process.env.WORKFLOW_DRIVER || 'inprocess').toLowerCase();
  if (driver === 'inprocess') return null;
  return `WORKFLOW_DRIVER=${driver} is not supported. Use "inprocess" (default) to use the durable Postgres-backed queue.`;
}

function createWorkerId() {
  return `wkr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function chunkIsClaimable(chunk, now) {
  const status = chunk.abstractionStatus || 'pending';
  if (status === 'pending') return true;
  if (status === 'retry_wait') {
    const retryAt = chunk.abstractionRetryAt ? Date.parse(chunk.abstractionRetryAt) : 0;
    return !retryAt || retryAt <= now;
  }
  if (status === 'processing') {
    const expires = chunk.abstractionLeaseExpiresAt ? Date.parse(chunk.abstractionLeaseExpiresAt) : 0;
    return !expires || expires <= now;
  }
  return false;
}

async function getJobOrThrow(store, jobId) {
  const job = await store.getJob(jobId);
  if (!job) {
    const error = new Error('Job not found.');
    error.statusCode = 404;
    throw error;
  }
  return job;
}

function isJobCanceled(job) {
  return job?.status === 'canceled';
}

async function refreshAbstractionRollup(store, jobId) {
  if (store.refreshAbstractionRollup) {
    return await store.refreshAbstractionRollup(jobId);
  }
  if (store.getAbstractionStatus) {
    const status = await store.getAbstractionStatus(jobId);
    return status?.job || (await store.getJob(jobId));
  }
  return await store.getJob(jobId);
}

// A job the browser runs can reach a later status without its uploads ever being finalized.
function uploadsStillOpen(job) {
  return ['created', 'uploading'].includes(job.status) || job.uploadsFinalizedAt === null;
}

export async function enqueueAbstractionJob(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to enqueue abstraction.');
  const job = await getJobOrThrow(store, jobId);
  if (isJobCanceled(job) || job.status === 'complete') {
    const error = new Error(isJobCanceled(job) ? 'Job has been canceled.' : 'Job is already complete.');
    error.statusCode = 409;
    throw error;
  }
  if (store.resetStaleProcessingChunks) {
    await store.resetStaleProcessingChunks(jobId, options.staleLeaseMs || DEFAULT_STALE_LEASE_MS);
  }
  if (uploadsStillOpen(job)) {
    const error = new Error('Uploads must be finalized before starting server-side abstraction.');
    error.statusCode = 409;
    throw error;
  }
  const enqueueable = ['ready', 'queued', 'planning', 'partial_failed', 'failed'];
  if (store.updateJob && enqueueable.includes(job.status)) {
    if (['partial_failed', 'failed'].includes(job.status) && store.getAbstractionStatus) {
      const current = await getAbstractionSnapshot(store, jobId);
      if ((current.pending + current.processing + current.retry_wait) === 0) return current;
    }
    try {
      await store.updateJob(jobId, { status: 'abstracting', currentPhase: 'Queued for server-side abstraction' });
    } catch (error) {
      if (!isInvalidJobStatusTransition(error)) throw error;
    }
    await refreshAbstractionRollup(store, jobId);
  }
  return await getAbstractionSnapshot(store, jobId);
}

async function getAbstractionSnapshot(store, jobId) {
  const status = store.getAbstractionStatus ? await store.getAbstractionStatus(jobId) : null;
  if (!status) {
    return { total: 0, pending: 0, processing: 0, completed: 0, failed: 0, retry_wait: 0, failedChunks: [], job: await store.getJob(jobId) };
  }
  return {
    total: status.total ?? 0,
    pending: status.pending ?? 0,
    processing: status.processing ?? 0,
    completed: status.completed ?? 0,
    failed: status.failed ?? 0,
    retry_wait: status.retry_wait ?? 0,
    failedChunks: status.failedChunks || [],
    unreadDocuments: status.unreadDocuments || [],
    job: status.job || (await store.getJob(jobId)),
  };
}

async function listReadyChunks(store, jobId, limit, now) {
  if (store.listReadyAbstractionChunks) {
    return await store.listReadyAbstractionChunks(jobId, limit);
  }
  const chunks = await store.listChunks(jobId);
  return chunks
    .filter(chunk => chunk.uploadStatus === 'uploaded' && chunkIsClaimable(chunk, now))
    .slice(0, limit);
}

function planAbstractionWave(chunks) {
  const wave = [];
  let bytes = 0;
  for (const chunk of chunks) {
    const limit = abstractionReadLimit(chunk);
    if (bytes + limit > ABSTRACTION_WAVE_RAW_BYTES) break;
    wave.push(chunk);
    bytes += limit;
  }
  return wave;
}

export async function processAbstractionBatch(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to process abstraction.');
  const config = {
    batchLimit: options.batchLimit ?? DEFAULT_BATCH_LIMIT,
    concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
    budgetMs: options.budgetMs ?? DEFAULT_BUDGET_MS,
    leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    staleLeaseMs: options.staleLeaseMs ?? DEFAULT_STALE_LEASE_MS,
  };
  const workerId = options.workerId || createWorkerId();
  const startedAt = Date.now();
  const deadline = startedAt + config.budgetMs;

  const initialJob = await getJobOrThrow(store, jobId);
  if (initialJob.status === 'complete') {
    const error = new Error('Job is already complete.');
    error.statusCode = 409;
    throw error;
  }
  if (uploadsStillOpen(initialJob)) {
    const error = new Error('Uploads must be finalized before processing abstraction.');
    error.statusCode = 409;
    throw error;
  }

  if (store.resetStaleProcessingChunks) {
    await store.resetStaleProcessingChunks(jobId, config.staleLeaseMs);
  }

  let completed = 0;
  let failed = 0;
  let retryScheduled = 0;
  let splits = 0;
  let lastError = null;

  while (Date.now() < deadline && !options.signal?.aborted) {
    let job = await getJobOrThrow(store, jobId);
    if (isJobCanceled(job)) break;
    const now = Date.now();
    const fetchLimit = isAbstractionBatchingEnabled()
      ? Math.min(64, config.batchLimit * ABSTRACTION_FETCH_MULTIPLIER)
      : config.batchLimit;
    const ready = planAbstractionWave(await listReadyChunks(store, jobId, fetchLimit, now));
    if (!ready.length) break;
    const blobLoader = createBlobReadCache({
      blobLoader: chunk => defaultBlobLoader(chunk, options),
      cacheKey: chunk => JSON.stringify([chunk.jobId, chunk.blobUrl || chunk.objectUrl, chunk.sizeBytes, abstractionReadLimit(chunk), chunk.mediaType, chunk.originalFilename, chunk.pageStart, chunk.pageEnd]),
    });

    let results = [];
    if (isAbstractionBatchingEnabled()) {
      const { batches, singles } = planAbstractionWork(ready);
      const tasks = [
        ...batches.map(batch => async () => {
          if (!job || isJobCanceled(job)) {
            return batch.chunks.map(chunk => ({ status: 'skipped', chunkId: chunk.id, reason: 'canceled' }));
          }
          if (options.signal?.aborted) {
            return batch.chunks.map(chunk => ({ status: 'skipped', chunkId: chunk.id, reason: 'aborted' }));
          }
          if (Date.now() >= deadline) {
            return batch.chunks.map(chunk => ({ status: 'skipped', chunkId: chunk.id, reason: 'budget_exceeded' }));
          }
          return await processMultiChunkAbstraction(batch.chunks, {
            ...options,
            store,
            blobLoader,
            workerId,
            leaseMs: config.leaseMs,
            maxAttempts: config.maxAttempts,
            globalStart: batch.globalStart,
          });
        }),
        ...singles.map(chunk => async () => {
          if (!job || isJobCanceled(job)) {
            return [{ status: 'skipped', chunkId: chunk.id, reason: 'canceled' }];
          }
          if (options.signal?.aborted) {
            return [{ status: 'skipped', chunkId: chunk.id, reason: 'aborted' }];
          }
          if (Date.now() >= deadline) {
            return [{ status: 'skipped', chunkId: chunk.id, reason: 'budget_exceeded' }];
          }
          return [await processChunkAbstraction(chunk, {
            ...options,
            store,
            blobLoader,
            workerId,
            leaseMs: config.leaseMs,
            maxAttempts: config.maxAttempts,
            sequenceIndex: chunk.chunkOrder || 0,
          })];
        }),
      ];
      const nested = await runWithConcurrency(tasks, config.concurrency, async task => task());
      results = nested.flat(2);
    } else {
      results = await runWithConcurrency(ready, config.concurrency, async chunk => {
        if (!job || isJobCanceled(job)) {
          return { status: 'skipped', chunkId: chunk.id, reason: 'canceled' };
        }
        if (options.signal?.aborted) {
          return { status: 'skipped', chunkId: chunk.id, reason: 'aborted' };
        }
        if (Date.now() >= deadline) {
          return { status: 'skipped', chunkId: chunk.id, reason: 'budget_exceeded' };
        }
        return await processChunkAbstraction(chunk, {
          ...options,
          store,
          blobLoader,
          workerId,
          leaseMs: config.leaseMs,
          maxAttempts: config.maxAttempts,
          sequenceIndex: chunk.chunkOrder || 0,
        });
      });
    }

    let anyClaimed = false;
    for (const result of results) {
      if (!result) continue;
      if (result.status === 'completed') {
        anyClaimed = true;
        completed += 1;
      } else if (result.status === 'failed') {
        anyClaimed = true;
        failed += 1;
        lastError = result.failure || lastError;
      } else if (result.status === 'retry_wait') {
        anyClaimed = true;
        retryScheduled += 1;
        lastError = result.failure || lastError;
      } else if (result.status === 'split_superseded') {
        anyClaimed = true;
        splits += 1;
      } else if (result.status === 'error') {
        lastError = result.error;
      }
    }
    if (!anyClaimed) break;
    job = await store.getJob(jobId);
  }

  await refreshAbstractionRollup(store, jobId);
  const finalSnapshot = await getAbstractionSnapshot(store, jobId);
  return {
    ...finalSnapshot,
    workerId,
    completedInBatch: completed,
    failedInBatch: failed,
    retryScheduledInBatch: retryScheduled,
    splitsInBatch: splits,
    elapsedMs: Date.now() - startedAt,
    hasMore: finalSnapshot.pending > 0 || finalSnapshot.processing > 0 || finalSnapshot.retry_wait > 0,
    lastError: lastError ? sanitize(lastError) : null,
    snapshot: finalSnapshot,
  };
}

function sanitize(err) {
  if (!err) return null;
  if (err.errorType || err.errorMessage) {
    return { errorType: err.errorType, errorMessage: err.errorMessage };
  }
  return { errorType: 'unknown', errorMessage: String(err.message || err).slice(0, 500) };
}

const backgroundPromises = new Map();
const synthesisBackgroundPromises = new Map();

export function getBackgroundPromise(jobId) {
  return backgroundPromises.get(jobId) || null;
}

export function getSynthesisBackgroundPromise(jobId) {
  return synthesisBackgroundPromises.get(jobId) || null;
}

export function isWorkflowKickOnStartEnabled() {
  return process.env.WORKFLOW_KICK_ON_START !== 'false';
}

export function kickWorkflowOnStart(jobId, phase, options = {}) {
  if (!isWorkflowKickOnStartEnabled()) return null;
  const budgetMs = options.budgetMs ?? DEFAULT_KICK_BUDGET_MS;
  const kickOptions = { ...options, budgetMs };
  if (phase === 'synthesis') {
    return scheduleBackgroundSynthesis(jobId, kickOptions);
  }
  return scheduleBackgroundProcessing(jobId, kickOptions);
}

export function scheduleBackgroundProcessing(jobId, options = {}) {
  const waitUntil = options.waitUntil || globalThis.__TITLE_ANALYZER_WAIT_UNTIL__;
  const existing = backgroundPromises.get(jobId);
  if (existing) return existing;
  const promise = (async () => {
    try {
      return await processAbstractionBatch(jobId, {
        ...options,
        budgetMs: options.budgetMs ?? options.batchBudgetMs,
      });
    } catch (err) {
      console.error(JSON.stringify({
        event: 'workflow_background_error',
        jobId,
        reason: err?.message || String(err),
      }));
      return null;
    } finally {
      backgroundPromises.delete(jobId);
    }
  })();
  backgroundPromises.set(jobId, promise);
  if (typeof waitUntil === 'function') {
    try {
      waitUntil(promise);
    } catch (error) {
      console.error(JSON.stringify({ event: 'workflow_wait_until_error', jobId, reason: error?.message || String(error) }));
    }
  }
  return promise;
}

function publicSynthesisStatus(status) {
  if (!status) return null;
  return {
    total: status.total || 0,
    pending: status.pending || 0,
    processing: status.processing || 0,
    complete: status.complete || 0,
    failed: status.failed || 0,
    retry_wait: status.retry_wait || 0,
    planId: status.planId || null,
    hasResult: Boolean(status.hasResult),
    mergeInProgress: Boolean(status.mergeInProgress),
    mergeLeaseHeld: Boolean(status.mergeLeaseHeld),
  };
}

export async function enqueueSynthesisJob(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to enqueue synthesis.');
  const job = await getJobOrThrow(store, jobId);
  if (isJobCanceled(job)) {
    const error = new Error('Job has been canceled.');
    error.statusCode = 409;
    throw error;
  }
  if (job.status === 'complete') {
    const error = new Error('Job is already complete.');
    error.statusCode = 409;
    throw error;
  }
  if (uploadsStillOpen(job)) {
    const error = new Error('Uploads must be finalized before starting server-side synthesis.');
    error.statusCode = 409;
    throw error;
  }
  if (store.resetStaleSynthesisSegments) {
    await store.resetStaleSynthesisSegments(jobId, options.staleLeaseMs || 180_000);
  }
  const planResult = await planJobSynthesis(jobId, options);
  const planId = planResult?.plan?.planId;
  const rebuild = Boolean(options.rebuild || options.force);
  const restarting = job.status === 'failed' || (job.status === 'partial_failed' && rebuild);
  const atomicRestart = restarting && store.restartSynthesis;
  if (atomicRestart) {
    const phase = job.status === 'failed' ? 'Resuming synthesis after failure' : 'Rebuilding opinion without failed documents';
    await store.restartSynthesis(jobId, planId, job.status, phase, { rebuild });
  } else if (restarting) {
    if (planId && store.resetFailedSynthesisSegments) {
      await store.resetFailedSynthesisSegments(jobId, planId, { rebuild });
    }
    if (store.clearJobResult) {
      await store.clearJobResult(jobId);
    }
    if (store.clearSynthesisPreview) {
      await store.clearSynthesisPreview(jobId);
    }
  }
  const existingPartialResult = job.status === 'partial_failed' && !rebuild && typeof store.getJobResult === 'function'
    ? await store.getJobResult(jobId)
    : null;
  const resumeFromPartialFailed = job.status === 'partial_failed' && (rebuild || !existingPartialResult);
  if (store.updateJob && !['synthesizing', 'complete', 'partial_failed', 'failed'].includes(job.status)) {
    try {
      await store.updateJob(jobId, { status: 'synthesizing', currentPhase: 'Queued for server-side synthesis' });
    } catch (error) {
      if (!isInvalidJobStatusTransition(error)) throw error;
    }
  } else if (!atomicRestart && store.updateJob && (job.status === 'failed' || resumeFromPartialFailed)) {
    try {
      await store.updateJob(jobId, {
        status: 'synthesizing',
        currentPhase: job.status === 'failed'
          ? 'Resuming synthesis after failure'
          : rebuild
            ? 'Rebuilding opinion without failed documents'
            : 'Queued for server-side synthesis with warnings',
      }, { expectedStatus: job.status });
    } catch (error) {
      if (!isInvalidJobStatusTransition(error)) throw error;
    }
  }
  const status = await store.getSynthesisStatus(jobId, { lightweight: true });
  return {
    job: status?.job || (await store.getJob(jobId)),
    status: publicSynthesisStatus(status),
    raw: status,
  };
}

export async function synthesisSnapshot(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to read synthesis status.');
  await getJobOrThrow(store, jobId);
  if (store.resetStaleSynthesisSegments) {
    await store.resetStaleSynthesisSegments(jobId, options.staleLeaseMs ?? DEFAULT_STALE_LEASE_MS);
  }
  const status = await store.getSynthesisStatus(jobId, {
    lightweight: options.lightweight !== false,
    includeSegments: options.includeSegments === true,
    includeResult: options.includeResult === true,
  });
  return {
    job: status?.job || (await store.getJob(jobId)),
    status: publicSynthesisStatus(status),
    raw: status,
  };
}

export async function processSynthesisBatch(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to process synthesis.');
  if (store.getJob && (await store.getJob(jobId))?.uploadsFinalizedAt === null) {
    const error = new Error('Uploads must be finalized before processing synthesis.');
    error.statusCode = 409;
    throw error;
  }
  const config = {
    batchLimit: resolveSynthesisBatchLimit(options),
    budgetMs: options.budgetMs ?? DEFAULT_BUDGET_MS,
    leaseMs: options.leaseMs ?? Math.max(60_000, DEFAULT_LEASE_MS),
    staleLeaseMs: options.staleLeaseMs ?? DEFAULT_STALE_LEASE_MS,
  };
  const result = await processSynthesisJob(jobId, {
    ...options,
    store,
    budgetMs: config.budgetMs,
    leaseMs: config.leaseMs,
    mergeLeaseMs: options.mergeLeaseMs ?? config.leaseMs,
    staleLeaseMs: config.staleLeaseMs,
    batchLimit: config.batchLimit,
  });
  return {
    ...result,
    status: publicSynthesisStatus(result.status),
    rawStatus: result.status,
  };
}

export function scheduleBackgroundSynthesis(jobId, options = {}) {
  const waitUntil = options.waitUntil || globalThis.__TITLE_ANALYZER_WAIT_UNTIL__;
  const existing = synthesisBackgroundPromises.get(jobId);
  if (existing) return existing;
  const promise = (async () => {
    try {
      return await processSynthesisBatch(jobId, {
        ...options,
        budgetMs: options.budgetMs ?? options.batchBudgetMs,
      });
    } catch (err) {
      console.error(JSON.stringify({
        event: 'workflow_synthesis_background_error',
        jobId,
        reason: err?.message || String(err),
      }));
      return null;
    } finally {
      synthesisBackgroundPromises.delete(jobId);
    }
  })();
  synthesisBackgroundPromises.set(jobId, promise);
  if (typeof waitUntil === 'function') {
    try {
      waitUntil(promise);
    } catch (error) {
      console.error(JSON.stringify({ event: 'workflow_wait_until_error', jobId, reason: error?.message || String(error) }));
    }
  }
  return promise;
}

export async function cancelAbstractionJob(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to cancel a job.');
  const job = await getJobOrThrow(store, jobId);
  if (isJobCanceled(job)) {
    return { job, alreadyCanceled: true };
  }
  if (job.status === 'complete') {
    const error = new Error('Job is already complete.');
    error.statusCode = 409;
    throw error;
  }
  if (store.cancelJob) {
    const canceledJob = await store.cancelJob(jobId, options.reason || 'User canceled job.');
    if (!canceledJob && (await store.getJob(jobId))?.status === 'complete') {
      const error = new Error('Job is already complete.');
      error.statusCode = 409;
      throw error;
    }
    return { job: canceledJob || job, alreadyCanceled: false };
  }
  if (store.updateJob) {
    const canceledJob = await store.updateJob(jobId, {
      status: 'canceled',
      currentPhase: 'canceled',
      errorMessage: options.reason || 'User canceled job.',
    });
    return { job: canceledJob || job, alreadyCanceled: false };
  }
  return { job, alreadyCanceled: false };
}

async function markExpiredFailedChunks(store, jobId, chunkId = null) {
  if (!store.listChunks) return [];
  const chunks = (await store.listChunks(jobId)).filter(chunk => (
    (!chunkId || chunk.id === chunkId)
    && ['failed', 'retry_wait'].includes(chunk.abstractionStatus)
  ));
  const expired = [];
  for (const chunk of chunks) {
    const alreadyExpired = chunk.abstractionErrorType === ORIGINAL_FILE_EXPIRED_TYPE;
    if (!alreadyExpired && !(await jobObjectIsMissing(chunk))) continue;
    if (!alreadyExpired && store.markFailedChunkExpired) {
      await store.markFailedChunkExpired(jobId, chunk.id);
    }
    expired.push(chunk);
  }
  return expired;
}

export async function retryFailedAbstractionChunks(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to retry failed chunks.');
  const job = await getJobOrThrow(store, jobId);
  if (isJobCanceled(job) || job.status === 'complete') {
    const error = new Error(isJobCanceled(job) ? 'Job has been canceled.' : 'Job is already complete.');
    error.statusCode = 409;
    throw error;
  }
  if (job.status === 'synthesizing') {
    const error = new Error('Failed chunks cannot be retried while synthesis is running.');
    error.statusCode = 409;
    throw error;
  }
  const expired = await markExpiredFailedChunks(store, jobId);
  let reset = 0;
  if (store.retryFailedChunks) {
    reset = await store.retryFailedChunks(jobId);
  } else if (store.listChunks && store.resetChunkAbstraction) {
    const chunks = await store.listChunks(jobId);
    for (const chunk of chunks) {
      if (chunk.abstractionStatus === 'failed' || chunk.abstractionStatus === 'retry_wait') {
        if (chunk.abstractionErrorType === ORIGINAL_FILE_EXPIRED_TYPE) continue;
        const updated = await store.resetChunkAbstraction(jobId, chunk.id);
        if (updated) reset += 1;
      }
    }
  }
  if (reset === 0) {
    const latest = await store.getJob(jobId);
    if (latest && (isJobCanceled(latest) || ['complete', 'synthesizing'].includes(latest.status))) {
      const error = new Error('Job changed before failed chunks could be retried.');
      error.statusCode = 409;
      throw error;
    }
    const remaining = store.listFailedChunks ? await store.listFailedChunks(jobId) : [];
    if (expired.length || remaining.some(chunk => chunk.abstractionErrorType === ORIGINAL_FILE_EXPIRED_TYPE)) {
      const error = new Error(ORIGINAL_FILE_EXPIRED_MESSAGE);
      error.statusCode = 409;
      throw error;
    }
  }
  if (reset > 0 && !store.retryResetsJobState && store.updateJob) {
    if (store.clearJobResult) {
      await store.clearJobResult(jobId);
    }
    if (store.clearSynthesisPreview) {
      await store.clearSynthesisPreview(jobId);
    }
    const refreshed = await store.getJob(jobId);
    if (refreshed && ['failed', 'partial_failed'].includes(refreshed.status)) {
      try {
        await store.updateJob(jobId, { status: 'abstracting', currentPhase: 'Retrying failed chunks' });
      } catch (error) {
        if (!isInvalidJobStatusTransition(error)) throw error;
      }
    }
  }
  const snapshot = await getAbstractionSnapshot(store, jobId);
  return { reset, snapshot, requeuedAt: nowIso() };
}

export async function abstractionSnapshot(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to read abstraction status.');
  await getJobOrThrow(store, jobId);
  if (store.resetStaleProcessingChunks) {
    await store.resetStaleProcessingChunks(jobId, options.staleLeaseMs || DEFAULT_STALE_LEASE_MS);
  }
  return await getAbstractionSnapshot(store, jobId);
}

export async function drainBackgroundWork({ timeoutMs = 20_000 } = {}) {
  const pending = [...backgroundPromises.values(), ...synthesisBackgroundPromises.values()];
  if (!pending.length) return;
  let timer = null;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise(resolve => {
        timer = setTimeout(resolve, Math.max(100, Number(timeoutMs) || 20_000));
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export { DEFAULT_LEASE_MS, DEFAULT_MAX_ATTEMPTS, DEFAULT_BATCH_LIMIT, DEFAULT_CONCURRENCY, DEFAULT_BUDGET_MS, DEFAULT_STALE_LEASE_MS };
export { resolveSynthesisBatchLimit } from './synthesis.js';
