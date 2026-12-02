import { timingSafeEqual } from 'crypto';
import { getClientIp } from './client-ip.js';
import { isProductionRuntime } from './runtime-info.js';
import { delayAuthFailure, mutateSharedRateLimit, resetSharedRateLimits } from './shared-rate-limit.js';

export const JOB_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const JOB_RATE_LIMIT_MAX_REQUESTS = 1500;
export const JOB_PASSWORD_FAILURE_LIMIT = 5;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

export function setJobSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

export function createRequestId() {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function publicRequestId(headerValue) {
  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof value === 'string' && REQUEST_ID_PATTERN.test(value)) return value;
  return createRequestId();
}

export function secureCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

async function mutateJobRateLimit(ip, update) {
  return mutateSharedRateLimit({
    scope: 'jobs',
    ip,
    windowMs: JOB_RATE_LIMIT_WINDOW_MS,
    update,
  });
}

export function denyLimiterUnavailable(res, requestId) {
  res.setHeader('Retry-After', '5');
  res.status(503).json({ error: 'Rate limiter unavailable. Try again.', requestId });
}

export async function requireJobPassword(req, res, requestId) {
  const requiredPassword = process.env.APP_PASSWORD;
  if (!requiredPassword) {
    if (isProductionRuntime()) {
      res.status(401).json({ error: 'APP_PASSWORD is required.', requestId });
      return false;
    }
    return true;
  }
  if (req?._authenticated === true) {
    return true;
  }
  const ip = getClientIp(req);
  const rawProvided = req?.headers?.['x-app-password'];
  const providedPassword = Array.isArray(rawProvided) ? rawProvided[0] : rawProvided;
  if (!providedPassword) {
    res.status(401).json({ error: 'Password required.', requestId });
    return false;
  }
  let outcome;
  try {
    outcome = await mutateJobRateLimit(ip, entry => {
      if (entry.failedAuth >= JOB_PASSWORD_FAILURE_LIMIT) return 'locked';
      if (secureCompare(providedPassword, requiredPassword)) return 'ok';
      entry.failedAuth += 1;
      return 'invalid';
    });
  } catch {
    await delayAuthFailure();
    denyLimiterUnavailable(res, requestId);
    return false;
  }
  if (outcome === 'ok') return true;
  await delayAuthFailure();
  if (outcome === 'locked') {
    res.setHeader('Retry-After', '60');
    res.status(429).json({ error: 'Too many failed attempts. Wait 60 seconds and try again.', requestId });
    return false;
  }
  res.status(401).json({ error: 'Invalid password.', requestId });
  return false;
}

export async function enforceJobRateLimit(req, res, requestId) {
  let over;
  try {
    over = await mutateJobRateLimit(getClientIp(req), entry => {
      entry.count += 1;
      return entry.count > JOB_RATE_LIMIT_MAX_REQUESTS;
    });
  } catch {
    denyLimiterUnavailable(res, requestId);
    return false;
  }
  if (!over) return true;
  res.setHeader('Retry-After', '60');
  res.status(429).json({ error: 'Job metadata rate limit exceeded. Wait 60 seconds and try again.', requestId });
  return false;
}

export function resetJobRateLimits() {
  resetSharedRateLimits();
}
