import { clampInt } from './config-utils.js';

const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const DEFAULT_SIGNED_URL_TTL_MS = 15 * 60 * 1000;
export const ALLOWED_CONTENT_TYPES = ['application/pdf', 'text/csv', 'image/jpeg', 'image/png', 'image/gif', 'image/webp'];

export function getStorageConfig() {
  const bucket = process.env.GCS_BUCKET || process.env.GOOGLE_CLOUD_STORAGE_BUCKET || process.env.STORAGE_BUCKET || '';
  return {
    provider: 'gcs',
    bucket,
    maxUploadBytes: clampInt(process.env.STORAGE_MAX_UPLOAD_BYTES || process.env.GCS_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES, 1, 1024 * 1024 * 1024),
    signedUrlTtlMs: clampInt(process.env.GCS_SIGNED_URL_TTL_MS, DEFAULT_SIGNED_URL_TTL_MS, 60_000, 60 * 60_000),
  };
}

export function storageIsConfigured() {
  return Boolean(getStorageConfig().bucket);
}

function sanitizeFilename(name) {
  const base = String(name || 'document')
    .normalize('NFKD')
    .replace(/[^\w.\- ()]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 120);
  return !base || base === '.' ? 'document' : base;
}

export function buildObjectKey(jobId, chunkId, originalFilename) {
  return `jobs/${jobId}/chunks/${chunkId}/${sanitizeFilename(originalFilename)}`;
}

export function buildObjectUrl(bucket, objectKey) {
  return `gs://${bucket}/${objectKey}`;
}

const GCS_VIRTUAL_HOST_SUFFIX = '.storage.googleapis.com';

function decodeStoragePath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function pathHasDotSegment(pathname) {
  const decoded = decodeStoragePath(pathname);
  if (decoded == null) return true;
  return decoded.split('/').some(segment => segment === '..' || segment === '.');
}

export function gcsVirtualHostedBucket(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host.endsWith(GCS_VIRTUAL_HOST_SUFFIX)) return '';
  const bucket = host.slice(0, -GCS_VIRTUAL_HOST_SUFFIX.length);
  if (!/^[a-z0-9][a-z0-9._-]{1,220}$/.test(bucket) || bucket.includes('..')) return '';
  return bucket;
}

function storageUrlParts(value) {
  const parsed = new URL(value);
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  const decodedPath = decodeStoragePath(parsed.pathname);
  if (decodedPath == null || pathHasDotSegment(parsed.pathname)) return null;
  if (parsed.protocol === 'gs:') {
    if (!parsed.hostname || !decodedPath.startsWith('/jobs/')) return null;
    return { bucket: parsed.hostname, objectKey: decodedPath.replace(/^\/+/, '') };
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host === 'storage.googleapis.com') {
    const [, bucket, ...parts] = decodedPath.split('/');
    if (!bucket || parts[0] !== 'jobs' || bucket.includes('..')) return null;
    return { bucket, objectKey: parts.join('/') };
  }
  const bucket = gcsVirtualHostedBucket(host);
  if (!bucket || !decodedPath.startsWith('/jobs/')) return null;
  return { bucket, objectKey: decodedPath.replace(/^\/+/, '') };
}

export function isAllowedStorageUrl(value) {
  try {
    return Boolean(storageUrlParts(value));
  } catch {
    return false;
  }
}

export function parseStorageUrl(objectUrl, fallbackBucket = '') {
  try {
    return storageUrlParts(objectUrl) || { bucket: fallbackBucket, objectKey: '' };
  } catch {
    return { bucket: fallbackBucket, objectKey: '' };
  }
}

function isSafeObjectKey(objectKey) {
  if (typeof objectKey !== 'string' || !objectKey || objectKey.length > 2048) return false;
  if (objectKey.startsWith('/') || objectKey.includes('\\') || objectKey.includes('\0')) return false;
  return objectKey.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function isCarriedChunk(chunk) {
  return String(chunk?.fingerprint || '').startsWith('continuation:');
}

export function resolveReadableObject(chunk, config = getStorageConfig()) {
  const objectUrl = chunk?.objectUrl || chunk?.blobUrl;
  if (typeof objectUrl !== 'string' || !isAllowedStorageUrl(objectUrl)) {
    const error = new Error('Chunk storage URL must be a Google Cloud Storage object URL.');
    error.statusCode = 400;
    throw error;
  }
  const ref = parseStorageUrl(objectUrl, config.bucket);
  const objectKey = chunk?.objectKey || chunk?.blobKey || ref.objectKey;
  // A failure carried over from an earlier job keeps its file in that job's folder. Only the server writes that key.
  const inJobFolder = isCarriedChunk(chunk)
    ? /^jobs\/[^/]+\/chunks\//.test(objectKey)
    : objectKey.startsWith(`jobs/${chunk?.jobId}/`);
  if (!isSafeObjectKey(objectKey) || !chunk?.jobId || !inJobFolder) {
    const error = new Error('Chunk storage key must stay inside the job prefix.');
    error.statusCode = 400;
    throw error;
  }
  if (ref.objectKey !== objectKey) {
    const error = new Error('Chunk storage URL does not match the object key.');
    error.statusCode = 400;
    throw error;
  }
  if (config.bucket && ref.bucket !== config.bucket) {
    const error = new Error('Chunk storage URL must point to the configured GCS bucket.');
    error.statusCode = 400;
    throw error;
  }
  return { bucket: ref.bucket || config.bucket, objectKey };
}

const RATE_LIMIT_OBJECT_PATTERN = /^ops\/rate-limits\/(jobs|analyze)\/[a-f0-9]{32,64}\.json$/;

export function isAllowedRateLimitObjectKey(objectKey) {
  return RATE_LIMIT_OBJECT_PATTERN.test(String(objectKey || ''));
}

export function requireBoundUploadSize(sizeBytes, maxUploadBytes) {
  const size = Number(sizeBytes);
  if (!Number.isInteger(size) || size <= 0) {
    const error = new Error('sizeBytes is required for signed uploads.');
    error.statusCode = 400;
    throw error;
  }
  const maxBytes = Number(maxUploadBytes);
  if (Number.isFinite(maxBytes) && size > maxBytes) {
    const error = new Error(`Upload is too large. Maximum object size is ${maxBytes} bytes.`);
    error.statusCode = 413;
    throw error;
  }
  return size;
}

export function validateChunkFinalizationStorage(chunk) {
  if (!chunk || chunk.uploadStatus !== 'uploaded') return { kind: 'not_uploaded', valid: true };
  if (chunk.splitParentChunkId) return { kind: 'split_child', valid: true };
  if (chunk.abstractionStatus === 'completed') return { kind: 'completed_abstract', valid: true };
  if (chunk.abstractionStatus === 'failed' && isCarriedChunk(chunk)) {
    return { kind: 'carried_failure', valid: true };
  }
  const objectRef = { jobId: chunk.jobId, chunkId: chunk.id, objectKey: chunk.blobKey, objectUrl: chunk.blobUrl };
  const valid = Boolean(chunk.blobUrl && typeof chunk.blobKey === 'string'
    && chunk.blobKey.startsWith(`jobs/${chunk.jobId}/chunks/${chunk.id}/`));
  return { kind: 'uploaded_object', valid, objectRef };
}

export function validateObjectRef({ jobId, chunkId, objectKey, objectUrl }, config = getStorageConfig()) {
  const expectedPrefix = `jobs/${jobId}/chunks/${chunkId}/`;
  if (typeof objectKey !== 'string' || !objectKey.startsWith(expectedPrefix) || !isSafeObjectKey(objectKey)) {
    return { valid: false, reason: 'objectKey must match the job and chunk upload prefix.' };
  }
  if (typeof objectUrl !== 'string' || !isAllowedStorageUrl(objectUrl)) {
    return { valid: false, reason: 'objectUrl must be a Google Cloud Storage object URL.' };
  }
  const parsed = parseStorageUrl(objectUrl, config.bucket);
  if (parsed.objectKey !== objectKey) {
    return { valid: false, reason: 'objectUrl must point to the same objectKey.' };
  }
  if (config.bucket && parsed.bucket !== config.bucket) {
    return { valid: false, reason: 'objectUrl must point to the configured GCS bucket.' };
  }
  return { valid: true };
}

let storageClientPromise = null;

function getStorageClient() {
  storageClientPromise ||= import('@google-cloud/storage')
    .then(({ Storage }) => new Storage())
    .catch(err => {
      storageClientPromise = null;
      throw err;
    });
  return storageClientPromise;
}

async function getBucket(config = getStorageConfig()) {
  if (!config.bucket) {
    const error = new Error('Google Cloud Storage is not configured. Set GCS_BUCKET to enable durable file storage.');
    error.statusCode = 503;
    throw error;
  }
  const client = await getStorageClient();
  return client.bucket(config.bucket);
}

export async function createSignedUpload({ jobId, chunkId, originalFilename, objectKey, contentType, sizeBytes }, options = {}) {
  const config = options.config || getStorageConfig();
  if (!config.bucket) {
    const error = new Error('Google Cloud Storage is not configured. Set GCS_BUCKET to enable durable file uploads.');
    error.statusCode = 503;
    throw error;
  }
  if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
    const error = new Error('Unsupported upload content type.');
    error.statusCode = 400;
    throw error;
  }
  const size = requireBoundUploadSize(sizeBytes, config.maxUploadBytes);
  const key = objectKey || buildObjectKey(jobId, chunkId, originalFilename);
  const validation = validateObjectRef({
    jobId,
    chunkId,
    objectKey: key,
    objectUrl: buildObjectUrl(config.bucket, key),
  }, config);
  if (!validation.valid) {
    const error = new Error(validation.reason);
    error.statusCode = 400;
    throw error;
  }

  const expiresAt = Date.now() + config.signedUrlTtlMs;
  const bucket = options.bucket || await getBucket(config);
  const file = bucket.file(key);
  const signOptions = {
    version: 'v4',
    action: 'write',
    expires: expiresAt,
    contentType,
    extensionHeaders: { 'content-length': String(size) },
  };
  const [uploadUrl] = await file.getSignedUrl(signOptions);
  const headers = {
    'content-type': contentType,
    'content-length': String(size),
  };
  return {
    provider: 'gcs',
    method: 'PUT',
    uploadUrl,
    headers,
    objectKey: key,
    objectUrl: buildObjectUrl(config.bucket, key),
    blobKey: key,
    blobUrl: buildObjectUrl(config.bucket, key),
    maxUploadBytes: config.maxUploadBytes,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

function blobCacheKey(chunk) {
  return chunk?.blobUrl || chunk?.objectUrl || `${chunk?.jobId || ''}:${chunk?.blobKey || chunk?.objectKey || chunk?.id || ''}`;
}

export function createBlobReadCache(options = {}) {
  const pending = new Map();
  const load = async chunk => {
    if (options.blobLoader) return await options.blobLoader(chunk);
    if (options.objectReader || globalThis.__TITLE_ANALYZER_OBJECT_READER__) {
      return await (options.objectReader || globalThis.__TITLE_ANALYZER_OBJECT_READER__)(chunk);
    }
    if (globalThis.__TITLE_ANALYZER_BLOB_LOADER__) {
      return await globalThis.__TITLE_ANALYZER_BLOB_LOADER__(chunk);
    }
    return await readObject(chunk, options);
  };
  return async chunk => {
    const key = options.cacheKey ? options.cacheKey(chunk) : blobCacheKey(chunk);
    if (!key) return await load(chunk);
    if (pending.has(key)) return await pending.get(key);
    const promise = load(chunk);
    pending.set(key, promise);
    try {
      return await promise;
    } catch (err) {
      pending.delete(key);
      throw err;
    }
  };
}

export async function readObject(chunk, options = {}) {
  if (options.objectReader || globalThis.__TITLE_ANALYZER_OBJECT_READER__) {
    return await (options.objectReader || globalThis.__TITLE_ANALYZER_OBJECT_READER__)(chunk);
  }
  if (!chunk?.blobUrl && !chunk?.objectUrl) {
    const error = new Error(`Chunk ${chunk?.id || ''} is missing a storage URL.`);
    error.statusCode = 500;
    throw error;
  }
  const config = options.config || getStorageConfig();
  const location = resolveReadableObject(chunk, config);
  const bucket = options.bucket || await getBucket({ ...config, bucket: location.bucket });
  const file = bucket.file(location.objectKey);
  const maxBytes = options.maxBytes ?? config.maxUploadBytes;
  const parts = [];
  let total = 0;
  try {
    for await (const part of file.createReadStream()) {
      total += part.byteLength;
      if (total > maxBytes) {
        const error = new Error('Chunk storage bytes exceed the admitted raw byte limit.');
        error.status = 413;
        throw error;
      }
      parts.push(part);
    }
  } catch (err) {
    if (isMissingObjectError(err)) throw expiredFileError(err);
    throw err;
  }
  const [metadata] = await file.getMetadata().catch(() => [{}]);
  return {
    bytes: Buffer.concat(parts, total),
    mediaType: metadata.contentType || chunk.mediaType,
  };
}

export async function objectExists(chunk, options = {}) {
  const objectUrl = chunk.objectUrl || chunk.blobUrl;
  const objectKey = chunk.objectKey || chunk.blobKey;
  if (!objectUrl || !objectKey || !isAllowedStorageUrl(objectUrl)) return false;
  const config = options.config || getStorageConfig();
  const validation = validateObjectRef({
    jobId: chunk.jobId,
    chunkId: chunk.id,
    objectKey,
    objectUrl,
  }, config);
  if (!validation.valid) return false;
  const ref = parseStorageUrl(objectUrl, config.bucket);
  const bucket = options.bucket || await getBucket({ ...config, bucket: ref.bucket || config.bucket });
  const [exists] = await bucket.file(objectKey).exists();
  return Boolean(exists);
}

export const ORIGINAL_FILE_EXPIRED_TYPE = 'original_file_expired';
export const ORIGINAL_FILE_EXPIRED_MESSAGE = 'The original file expired and is no longer available.';

export function isOriginalFileExpiredError(err) {
  if (!err) return false;
  if (err.code === ORIGINAL_FILE_EXPIRED_TYPE) return true;
  const message = String(err.message || err || '');
  return /no such object|original file expired/i.test(message);
}

function isMissingObjectError(err) {
  if (isOriginalFileExpiredError(err)) return true;
  const status = Number(err?.code ?? err?.statusCode ?? err?.status ?? err?.response?.status);
  return status === 404;
}

export function canCopyCarriedUnreadObjects() {
  return Boolean(globalThis.__TITLE_ANALYZER_OBJECT_COPIER__ || storageIsConfigured());
}

function expiredFileError(cause) {
  const error = new Error(ORIGINAL_FILE_EXPIRED_MESSAGE);
  error.code = ORIGINAL_FILE_EXPIRED_TYPE;
  error.statusCode = 404;
  if (cause) error.cause = cause;
  return error;
}

export async function copyCarriedUnreadObject({ sourceKey, sourceUrl, destKey, mediaType } = {}, options = {}) {
  if (!sourceKey) throw expiredFileError();
  const copier = options.objectCopier || globalThis.__TITLE_ANALYZER_OBJECT_COPIER__;
  if (copier) {
    try {
      const copied = await copier({ sourceKey, sourceUrl, destKey, mediaType });
      return {
        blobKey: copied?.blobKey || destKey,
        blobUrl: copied?.blobUrl || sourceUrl || null,
      };
    } catch (err) {
      if (isMissingObjectError(err)) throw expiredFileError(err);
      throw err;
    }
  }
  const config = options.config || getStorageConfig();
  if (!config.bucket) return null;
  const bucket = options.bucket || await getBucket(config);
  try {
    const [exists] = await bucket.file(sourceKey).exists();
    if (!exists) throw expiredFileError();
    await bucket.file(sourceKey).copy(bucket.file(destKey));
  } catch (err) {
    if (err?.code === ORIGINAL_FILE_EXPIRED_TYPE) throw err;
    if (isMissingObjectError(err)) throw expiredFileError(err);
    throw err;
  }
  return {
    blobKey: destKey,
    blobUrl: buildObjectUrl(config.bucket, destKey),
  };
}

export async function jobObjectIsMissing(chunk, options = {}) {
  const existsHook = options.objectExists || globalThis.__TITLE_ANALYZER_OBJECT_EXISTS__;
  if (existsHook) return !(await existsHook(chunk));
  if (!storageIsConfigured() && !options.bucket) return false;
  const objectKey = chunk?.objectKey || chunk?.blobKey;
  if (!objectKey) return true;
  try {
    const config = options.config || getStorageConfig();
    const location = chunk?.blobUrl || chunk?.objectUrl
      ? resolveReadableObject(chunk, config)
      : { bucket: config.bucket, objectKey };
    if (!location.bucket || !location.objectKey) return true;
    const bucket = options.bucket || await getBucket({ ...config, bucket: location.bucket });
    const [exists] = await bucket.file(location.objectKey).exists();
    return !exists;
  } catch (err) {
    if (isMissingObjectError(err)) return true;
    throw err;
  }
}

export async function writeObject(parentChunk, childName, bytes, options = {}) {
  const config = options.config || getStorageConfig();
  if (!config.bucket) {
    const error = new Error('Google Cloud Storage is not configured. Set GCS_BUCKET to enable PDF split uploads.');
    error.statusCode = 503;
    throw error;
  }
  const suffix = `${parentChunk.id}-split-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const objectKey = buildObjectKey(parentChunk.jobId, suffix, childName);
  const bucket = options.bucket || await getBucket(config);
  await bucket.file(objectKey).save(bytes, { contentType: 'application/pdf', resumable: false });
  const objectUrl = buildObjectUrl(config.bucket, objectKey);
  return { blobKey: objectKey, blobUrl: objectUrl, objectKey, objectUrl };
}

export async function readOpsJson(objectKey, options = {}) {
  if (!isAllowedRateLimitObjectKey(objectKey)) {
    const error = new Error('Invalid rate-limit object key.');
    error.statusCode = 400;
    throw error;
  }
  const config = options.config || getStorageConfig();
  const bucket = options.bucket || await getBucket(config);
  for (let attempt = 0; attempt < 4; attempt++) {
    let metadata;
    try {
      [metadata] = await bucket.file(objectKey).getMetadata();
    } catch (err) {
      if (Number(err?.code) === 404 || err?.statusCode === 404) {
        return { data: null, generation: 0 };
      }
      throw err;
    }
    const generation = Number(metadata?.generation);
    if (!Number.isSafeInteger(generation) || generation <= 0) {
      throw new Error('Rate-limit object metadata is missing a valid generation.');
    }
    try {
      const [bytes] = await bucket.file(objectKey, { generation }).download();
      let data = null;
      try {
        data = JSON.parse(Buffer.from(bytes).toString('utf8'));
      } catch {
        data = null;
      }
      return { data, generation };
    } catch (err) {
      if (Number(err?.code) === 404 || err?.statusCode === 404) {
        continue;
      }
      throw err;
    }
  }
  const conflict = new Error('Precondition failed while reading rate-limit object.');
  conflict.code = 412;
  throw conflict;
}

export async function writeOpsJson(objectKey, data, options = {}) {
  if (!isAllowedRateLimitObjectKey(objectKey)) {
    const error = new Error('Invalid rate-limit object key.');
    error.statusCode = 400;
    throw error;
  }
  const config = options.config || getStorageConfig();
  const bucket = options.bucket || await getBucket(config);
  const generation = Number(options.generation) || 0;
  await bucket.file(objectKey).save(JSON.stringify(data), {
    resumable: false,
    contentType: 'application/json',
    metadata: { cacheControl: 'no-store' },
    preconditionOpts: { ifGenerationMatch: generation },
  });
}
