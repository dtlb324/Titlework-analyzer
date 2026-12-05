import { redactSecrets } from '../_lib/config-utils.js';
import {
  publicRequestId,
  enforceJobRateLimit,
  getJobStore,
  parseJsonBody,
  requireJobPassword,
  setJobSecurityHeaders,
} from '../_lib/jobs.js';
import { normalizeMediaType } from '../_lib/validators.js';
import {
  ALLOWED_CONTENT_TYPES,
  createSignedUpload,
  getStorageConfig,
  storageIsConfigured,
} from '../_lib/storage.js';

export default async function handler(req, res) {
  setJobSecurityHeaders(res);
  const requestId = publicRequestId(req.headers['x-request-id']);
  res.setHeader('X-Request-Id', requestId);

  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed.', requestId });
  }
  if (!(await enforceJobRateLimit(req, res, requestId))) return;
  if (!(await requireJobPassword(req, res, requestId))) return;

  if (req.method === 'GET') {
    const config = getStorageConfig();
    return res.status(200).json({
      available: storageIsConfigured(),
      provider: 'gcs',
      maxUploadBytes: config.maxUploadBytes,
      access: 'private',
      requestId,
    });
  }

  let body;
  try {
    body = parseJsonBody(req.body);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON in upload request.', requestId });
  }

  if (!storageIsConfigured()) {
    return res.status(503).json({
      error: 'Google Cloud Storage is not configured. Set GCS_BUCKET to enable durable file uploads.',
      available: false,
      requestId,
    });
  }

  const store = getJobStore();
  if (!store) {
    return res.status(503).json({
      error: 'DATABASE_URL or POSTGRES_URL is required for durable upload metadata.',
      requestId,
    });
  }

  try {
    const jobId = body?.jobId;
    const chunkId = body?.chunkId;
    const rawMediaType = body?.mediaType || body?.contentType;
    if (typeof jobId !== 'string' || typeof chunkId !== 'string' || !jobId.startsWith('job_') || !chunkId.startsWith('chk_')) {
      return res.status(400).json({ error: 'Invalid upload payload.', requestId });
    }
    if (typeof rawMediaType !== 'string' || !rawMediaType.trim()) {
      return res.status(400).json({ error: 'Unsupported upload content type.', requestId });
    }
    const job = await store.getJob(jobId, { includePreview: false });
    const chunk = job && store.getChunk
      ? await store.getChunk(jobId, chunkId)
      : (job ? (await store.listChunks(jobId)).find(item => item.id === chunkId) : null);
    if (!job || !chunk) {
      return res.status(404).json({ error: 'Upload chunk not found.', requestId });
    }
    // Normalized the way chunk creation stored it (validateCreateChunkInput), including the filename fallback.
    const mediaType = normalizeMediaType(rawMediaType, chunk.originalFilename);
    if (!ALLOWED_CONTENT_TYPES.includes(mediaType)) {
      return res.status(400).json({ error: 'Unsupported upload content type.', requestId });
    }
    if (['complete', 'partial_failed', 'failed', 'canceled'].includes(job.status)) {
      return res.status(409).json({ error: 'Cannot sign uploads for a terminal job.', requestId });
    }
    // After finalize, abstraction reads the object; a new upload URL would let it be overwritten mid-run.
    if (!['created', 'uploading'].includes(job.status)) {
      return res.status(409).json({ error: 'Uploads for this job are already finalized.', requestId });
    }
    if (mediaType !== chunk.mediaType) {
      return res.status(400).json({ error: 'Upload media type does not match chunk metadata.', requestId });
    }
    const signedUpload = await createSignedUpload({
      jobId,
      chunkId,
      originalFilename: chunk.originalFilename,
      objectKey: chunk.blobKey,
      contentType: mediaType,
      sizeBytes: chunk.sizeBytes,
    });
    return res.status(200).json({ upload: signedUpload, requestId });
  } catch (err) {
    console.error(JSON.stringify({
      event: 'gcs_upload_sign_error',
      requestId,
      reason: redactSecrets(err),
    }));
    return res.status(err?.statusCode || 400).json({ error: 'Could not prepare durable upload.', requestId });
  }
}
