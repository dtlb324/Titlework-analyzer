import { createHash } from 'crypto';
import { neon } from '@neondatabase/serverless';
import { readOpsJson, storageIsConfigured, writeOpsJson } from './storage.js';
import { SCHEMA_ADVISORY_LOCK_ID, createRateLimitsTable } from './schema.js';

export const AUTH_FAIL_DELAY_MS = 500;
export const RATE_LIMIT_READ_TTL_MS = 1000;
const MAX_CACHE_ENTRIES = 10_000;
const MAX_PENDING_ENTRIES = MAX_CACHE_ENTRIES / 2;
const PRUNE_INTERVAL_MS = 10_000;
const RATE_LIMIT_SCOPES = new Set(['jobs', 'analyze']);
const memoryMaps = new Map();
// Entries with no unflushed count: plain LRU, evicted from the oldest end in O(1).
const readCache = new Map();
// Entries holding an unflushed count. Kept apart so eviction and pruning of readCache never walk past them.
// Capped at MAX_PENDING_ENTRIES, and readCache shrinks to make room, so the two together stay near MAX_CACHE_ENTRIES. The oldest is persisted before it is dropped, so no count is lost.
const pendingCache = new Map();
const inflight = new Map();
let lastMemoryPruneAt = 0;
let lastReadCachePruneAt = 0;
let cachedRateLimitSql = null;
let cachedRateLimitUrl = '';
const rateLimitTableReadyBySql = new WeakMap();

export class SharedRateLimitError extends Error {
  constructor(message = 'Rate limiter unavailable.') {
    super(message);
    this.name = 'SharedRateLimitError';
    this.code = 'SHARED_RATE_LIMIT_UNAVAILABLE';
    this.statusCode = 503;
  }
}

export function delayAuthFailure() {
  return new Promise(resolve => setTimeout(resolve, AUTH_FAIL_DELAY_MS));
}

function lruSet(map, key, value, maxEntries = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  // Entries holding an unflushed count are never evicted: dropping one loses that count.
  // Pending entries leave the cache when they flush or when their window ends (pruneReadCache).
  while (map.size > maxEntries) {
    const oldKey = map.keys().next().value;
    if (oldKey === key) break;
    map.delete(oldKey);
  }
}

export function rateLimitCacheStats() {
  return { read: readCache.size, pending: pendingCache.size };
}

function getCached(key) {
  return pendingCache.get(key) || readCache.get(key);
}

// A record lives in pendingCache while it holds an unflushed count, and in readCache otherwise.
function storeCached(key, record) {
  if (record.pendingCount > 0) {
    readCache.delete(key);
    if (pendingCache.has(key)) pendingCache.delete(key);
    pendingCache.set(key, record);
  } else {
    pendingCache.delete(key);
    lruSet(readCache, key, record, MAX_CACHE_ENTRIES - pendingCache.size);
  }
}

function scopeMap(scope) {
  if (!memoryMaps.has(scope)) memoryMaps.set(scope, new Map());
  return memoryMaps.get(scope);
}

export function resetSharedRateLimits(scope = null) {
  if (scope) {
    memoryMaps.delete(scope);
    for (const cache of [readCache, pendingCache]) {
      for (const key of [...cache.keys()]) {
        if (key.startsWith(`${scope}:`)) cache.delete(key);
      }
    }
    return;
  }
  memoryMaps.clear();
  readCache.clear();
  pendingCache.clear();
  lastMemoryPruneAt = 0;
  lastReadCachePruneAt = 0;
}

function ipHash(scope, ip) {
  return createHash('sha256').update(`${scope}:${ip}`).digest('hex');
}

function hashedObjectKey(scope, ip) {
  return `ops/rate-limits/${scope}/${ipHash(scope, ip)}.json`;
}

function cacheKey(scope, ip) {
  return `${scope}:${ip}`;
}

function freshEntry(now) {
  return { count: 0, failedAuth: 0, windowStart: now };
}

function cloneEntry(entry) {
  return {
    count: entry.count,
    failedAuth: entry.failedAuth,
    windowStart: entry.windowStart,
  };
}

function normalizeEntry(data, now, windowMs) {
  const entry = {
    count: Math.max(0, Number(data?.count) || 0),
    failedAuth: Math.max(0, Number(data?.failedAuth ?? data?.failed_auth) || 0),
    windowStart: Number(data?.windowStart ?? data?.window_start) || now,
  };
  if (now - entry.windowStart > windowMs) return freshEntry(now);
  return entry;
}

function isPreconditionFailure(err) {
  const code = Number(err?.code || err?.statusCode || 0);
  return code === 412 || /precondition/i.test(String(err?.message || ''));
}

function isRateLimitRetryable(err) {
  const code = Number(err?.code || err?.statusCode || 0);
  return code === 429;
}

function getRateLimitDatabaseUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL || '';
}

function getRateLimitSql() {
  if (globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__) {
    return globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__;
  }
  const url = getRateLimitDatabaseUrl();
  if (!url) return null;
  if (!cachedRateLimitSql || cachedRateLimitUrl !== url) {
    cachedRateLimitSql = neon(url);
    cachedRateLimitUrl = url;
  }
  return cachedRateLimitSql;
}

function backendMode() {
  if (globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__) return 'injected';
  if (globalThis.__TITLE_ANALYZER_RATE_LIMIT_SQL__) return 'postgres';
  const explicit = String(process.env.RATE_LIMIT_BACKEND || '').trim().toLowerCase();
  if (explicit === 'gcs') return storageIsConfigured() ? 'gcs' : 'memory';
  if (getRateLimitDatabaseUrl()) return 'postgres';
  if (storageIsConfigured()) return 'gcs';
  return 'memory';
}

async function readBackend(scope, ip) {
  const injected = globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__;
  if (injected?.read) return await injected.read(hashedObjectKey(scope, ip));
  if (!storageIsConfigured()) return null;
  return await readOpsJson(hashedObjectKey(scope, ip));
}

async function writeBackend(scope, ip, entry, generation) {
  const injected = globalThis.__TITLE_ANALYZER_RATE_LIMIT_BACKEND__;
  if (injected?.write) {
    await injected.write(hashedObjectKey(scope, ip), entry, generation);
    return;
  }
  if (!storageIsConfigured()) {
    throw new SharedRateLimitError('Google Cloud Storage is not configured.');
  }
  await writeOpsJson(hashedObjectKey(scope, ip), entry, { generation });
}

function rememberCache(scope, ip, entry, now, extra = {}) {
  const key = cacheKey(scope, ip);
  const prev = getCached(key) || {};
  const pendingCount = extra.pendingCount ?? 0;
  storeCached(key, {
    entry: cloneEntry(entry),
    at: now,
    flushedAt: extra.flushedAt ?? prev.flushedAt ?? 0,
    pendingCount,
    pendingWindowStart: pendingCount > 0
      ? (extra.pendingWindowStart ?? prev.pendingWindowStart ?? entry.windowStart)
      : null,
  });
}

function pruneReadCache(now, windowMs) {
  if (now - lastReadCachePruneAt < PRUNE_INTERVAL_MS) return;
  lastReadCachePruneAt = now;
  const maxAge = Math.max(windowMs * 2, RATE_LIMIT_READ_TTL_MS * 2);
  for (const [storedKey, cached] of readCache.entries()) {
    if ((now - cached.at) > maxAge) readCache.delete(storedKey);
  }
  // A pending entry stays until its window ends; after that its count no longer applies.
  for (const [storedKey, cached] of pendingCache.entries()) {
    if ((now - (cached.pendingWindowStart ?? cached.entry.windowStart)) > windowMs && (now - cached.at) > maxAge) {
      pendingCache.delete(storedKey);
    }
  }
}

function mutateMemory(scope, ip, windowMs, update) {
  const now = Date.now();
  const map = scopeMap(scope);
  const entry = normalizeEntry(map.get(ip), now, windowMs);
  const result = update(entry, now);
  lruSet(map, ip, entry);
  if (now - lastMemoryPruneAt >= PRUNE_INTERVAL_MS) {
    lastMemoryPruneAt = now;
    for (const [storedIp, storedEntry] of map.entries()) {
      if (now - storedEntry.windowStart > windowMs * 2) map.delete(storedIp);
    }
  }
  return result;
}

function previewUpdate(entry, now, windowMs, update) {
  const windowReset = (now - (Number(entry.windowStart) || now)) > windowMs;
  const copy = normalizeEntry(entry, now, windowMs);
  const before = cloneEntry(copy);
  const result = update(copy, now);
  return {
    result,
    next: copy,
    strikeChanged: copy.failedAuth !== before.failedAuth,
    windowChanged: windowReset || copy.windowStart !== before.windowStart,
    countDelta: copy.count - before.count,
    strikeDelta: copy.failedAuth - before.failedAuth,
  };
}

function failSharedRateLimit(scope, err) {
  console.warn(JSON.stringify({
    event: 'shared_rate_limit_unavailable',
    scope,
    message: String(err?.message || err).slice(0, 300),
  }));
  throw err instanceof SharedRateLimitError ? err : new SharedRateLimitError();
}

async function rmwShared(scope, ip, windowMs, update) {
  const key = cacheKey(scope, ip);
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const record = await readBackend(scope, ip);
      const generation = Number(record?.generation) || 0;
      const now = Date.now();
      const cached = getCached(key);
      const entry = normalizeEntry(record?.data, now, windowMs);
      if (
        cached?.pendingCount > 0
        && (now - (cached.pendingWindowStart ?? cached.entry.windowStart)) <= windowMs
      ) {
        entry.count += cached.pendingCount;
      }
      const result = update(entry, now);
      await writeBackend(scope, ip, entry, generation);
      rememberCache(scope, ip, entry, now, { flushedAt: now, pendingCount: 0 });
      pruneReadCache(now, windowMs);
      return result;
    } catch (err) {
      if (isPreconditionFailure(err)) continue;
      if (isRateLimitRetryable(err) && attempt < 7) {
        const delayMs = Math.min(500, 25 * (2 ** Math.min(attempt, 4))) + Math.floor(Math.random() * 25);
        await new Promise(resolve => setTimeout(resolve, delayMs));
        continue;
      }
      failSharedRateLimit(scope, err);
    }
  }
  throw new SharedRateLimitError();
}

function isMissingRateLimitsTableError(err) {
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return code === '42P01' || /relation\s+"?rate_limits"?\s+does not exist/i.test(message);
}

function isConcurrentTableCreateError(err) {
  return String(err?.code || '') === '23505';
}

async function ensureRateLimitTable(sql) {
  let ready = rateLimitTableReadyBySql.get(sql);
  if (!ready) {
    ready = (async () => {
      try {
        if (typeof sql.transaction === 'function') {
          await sql.transaction(txn => [
            txn`SELECT pg_advisory_xact_lock(${SCHEMA_ADVISORY_LOCK_ID})`,
            createRateLimitsTable(txn),
          ]);
        } else {
          await createRateLimitsTable(sql);
        }
      } catch (err) {
        if (!isConcurrentTableCreateError(err)) throw err;
      }
    })().catch(err => {
      rateLimitTableReadyBySql.delete(sql);
      throw err;
    });
    rateLimitTableReadyBySql.set(sql, ready);
  }
  await ready;
}

async function withRateLimitTable(sql, fn) {
  if (rateLimitTableReadyBySql.has(sql)) {
    await rateLimitTableReadyBySql.get(sql);
    return await fn();
  }
  try {
    const result = await fn();
    rateLimitTableReadyBySql.set(sql, Promise.resolve());
    return result;
  } catch (err) {
    if (!isMissingRateLimitsTableError(err)) throw err;
    await ensureRateLimitTable(sql);
    return await fn();
  }
}

async function readPostgresRecord(sql, scope, hash) {
  return await withRateLimitTable(sql, async () => {
    const rows = await sql`
      SELECT count, failed_auth, window_start
      FROM rate_limits
      WHERE scope = ${scope} AND ip_hash = ${hash}
      LIMIT 1
    `;
    return rows?.[0] || null;
  });
}

async function upsertPostgresDelta(sql, scope, hash, { countDelta, strikeDelta, windowMs, now }) {
  const safeCountDelta = Math.max(0, Math.floor(Number(countDelta) || 0));
  const safeStrikeDelta = Math.max(0, Math.floor(Number(strikeDelta) || 0));
  return await withRateLimitTable(sql, async () => {
    const rows = await sql`
      INSERT INTO rate_limits (scope, ip_hash, count, failed_auth, window_start, updated_at)
      VALUES (${scope}, ${hash}, ${safeCountDelta}, ${safeStrikeDelta}, ${now}, now())
      ON CONFLICT (scope, ip_hash) DO UPDATE
      SET
        count = CASE
          WHEN (${now}::bigint - rate_limits.window_start) > ${windowMs}::bigint THEN ${safeCountDelta}
          ELSE rate_limits.count + ${safeCountDelta}
        END,
        failed_auth = CASE
          WHEN (${now}::bigint - rate_limits.window_start) > ${windowMs}::bigint THEN ${safeStrikeDelta}
          ELSE rate_limits.failed_auth + ${safeStrikeDelta}
        END,
        window_start = CASE
          WHEN (${now}::bigint - rate_limits.window_start) > ${windowMs}::bigint THEN ${now}::bigint
          ELSE rate_limits.window_start
        END,
        updated_at = now()
      RETURNING count, failed_auth, window_start
    `;
    return rows?.[0] || null;
  });
}

async function refreshShared(scope, ip, windowMs, mode) {
  try {
    const now = Date.now();
    const recordData = mode === 'postgres'
      ? await readPostgresRecord(getRateLimitSql(), scope, ipHash(scope, ip))
      : (await readBackend(scope, ip))?.data;
    const entry = normalizeEntry(recordData, now, windowMs);
    rememberCache(scope, ip, entry, now, { flushedAt: 0, pendingCount: 0 });
    pruneReadCache(now, windowMs);
    return entry;
  } catch (err) {
    failSharedRateLimit(scope, err);
  }
}

async function flushPostgres(scope, ip, windowMs, update) {
  const sql = getRateLimitSql();
  const hash = ipHash(scope, ip);
  const key = cacheKey(scope, ip);
  try {
    const now = Date.now();
    let cached = getCached(key);
    let baseEntry;
    if (cached && (now - cached.at) <= RATE_LIMIT_READ_TTL_MS) {
      baseEntry = cloneEntry(cached.entry);
    } else {
      const record = await readPostgresRecord(sql, scope, hash);
      baseEntry = normalizeEntry(record, now, windowMs);
      if (
        cached?.pendingCount > 0
        && (now - (cached.pendingWindowStart ?? cached.entry.windowStart)) <= windowMs
      ) {
        baseEntry.count += cached.pendingCount;
      }
    }
    const preview = previewUpdate(baseEntry, now, windowMs, update);
    const pendingInWindow = (
      cached?.pendingCount > 0
      && (now - (cached.pendingWindowStart ?? cached.entry.windowStart)) <= windowMs
    ) ? cached.pendingCount : 0;
    const countDelta = Math.max(0, preview.countDelta) + pendingInWindow;
    const strikeDelta = Math.max(0, preview.strikeDelta);
    if (countDelta === 0 && strikeDelta === 0 && !preview.windowChanged) {
      rememberCache(scope, ip, preview.next, now, { flushedAt: now, pendingCount: 0 });
      pruneReadCache(now, windowMs);
      return preview.result;
    }
    const row = await upsertPostgresDelta(sql, scope, hash, {
      countDelta,
      strikeDelta,
      windowMs,
      now,
    });
    const persisted = normalizeEntry(row, now, windowMs);
    rememberCache(scope, ip, persisted, now, { flushedAt: now, pendingCount: 0 });
    pruneReadCache(now, windowMs);
    // Re-evaluate against persisted totals so concurrent instances agree on both lockout and count thresholds.
    if (strikeDelta > 0) {
      const checkEntry = cloneEntry(persisted);
      checkEntry.failedAuth = Math.max(0, persisted.failedAuth - strikeDelta);
      return update(checkEntry, now);
    }
    if (countDelta > 0) {
      const checkEntry = cloneEntry(persisted);
      checkEntry.count = Math.max(0, persisted.count - Math.max(0, preview.countDelta));
      return update(checkEntry, now);
    }
    return preview.result;
  } catch (err) {
    failSharedRateLimit(scope, err);
  }
}

/**
 * Shared IP limiter. Postgres (when DATABASE_URL is configured) or GCS (or a test backend)
 * is the source of truth for strikes and flushed counts. Fresh in-process cache avoids remote
 * calls on unchanged auth/rate reads. Non-retryable store errors fail closed.
 */
export async function mutateSharedRateLimit({ scope, ip, windowMs, update }) {
  if (!RATE_LIMIT_SCOPES.has(scope)) {
    throw new Error(`Unknown rate-limit scope: ${scope}`);
  }
  const keyIp = String(ip || 'unknown');
  const mode = backendMode();
  if (mode === 'memory') {
    return mutateMemory(scope, keyIp, windowMs, update);
  }

  const key = cacheKey(scope, keyIp);
  return await serialized(key, async () => {
    const now = Date.now();
    let cached = getCached(key);
    const fresh = cached && (now - cached.at) <= RATE_LIMIT_READ_TTL_MS;
    if (!fresh) {
      if (cached?.pendingCount > 0) return await flushEntry(mode, scope, keyIp, windowMs, update);
      await refreshShared(scope, keyIp, windowMs, mode);
      cached = getCached(key);
    }
    const preview = previewUpdate(cached.entry, Date.now(), windowMs, update);
    if (!preview.strikeChanged && !preview.windowChanged && preview.countDelta === 0) {
      return preview.result;
    }
    if (!preview.strikeChanged && !preview.windowChanged && preview.countDelta > 0
      && cached.flushedAt > 0
      && (Date.now() - cached.flushedAt) <= RATE_LIMIT_READ_TTL_MS) {
      // Holding a new pending delta: persist the oldest one first if the pending cache is full.
      // The room check and the insert below run with no await between them, so concurrent
      // admissions cannot all pass the check and then all insert.
      while (!pendingCache.has(key) && pendingCache.size >= MAX_PENDING_ENTRIES) {
        await flushOldestPending(mode);
      }
      cached.entry = preview.next;
      cached.pendingCount = (cached.pendingCount || 0) + preview.countDelta;
      cached.pendingWindowStart = cached.pendingWindowStart ?? preview.next.windowStart;
      cached.scope = scope;
      cached.ip = keyIp;
      cached.windowMs = windowMs;
      cached.at = Date.now();
      storeCached(key, cached);
      return preview.result;
    }
    return await flushEntry(mode, scope, keyIp, windowMs, update);
  });
}

function flushEntry(mode, scope, ip, windowMs, update) {
  return mode === 'postgres'
    ? flushPostgres(scope, ip, windowMs, update)
    : rmwShared(scope, ip, windowMs, update);
}

// Calls for one key run one after another, so a flush never races a new pending delta for the same key.
async function serialized(key, run) {
  const previous = inflight.get(key);
  const pending = previous ? previous.then(run, run) : run();
  inflight.set(key, pending);
  try {
    return await pending;
  } finally {
    if (inflight.get(key) === pending) inflight.delete(key);
  }
}

// Persist the oldest pending delta and move it out of pendingCache. A store error fails the call closed
// and leaves the delta in place.
async function flushOldestPending(mode) {
  const oldKey = pendingCache.keys().next().value;
  await serialized(oldKey, async () => {
    const current = pendingCache.get(oldKey);
    if (!current) return;
    await flushEntry(mode, current.scope, current.ip, current.windowMs, entry => entry.count);
  });
}
