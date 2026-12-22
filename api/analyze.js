
import { getClientIp } from './_lib/client-ip.js';
import { clampInt, createTimeoutSignal, parseSetting } from './_lib/config-utils.js';
import { publicRequestId, requireJobPassword, setJobSecurityHeaders } from './_lib/auth.js';
import { mutateSharedRateLimit } from './_lib/shared-rate-limit.js';
import { HELIUM_ID, messagesHaveVisualMedia, resolveGeminiMediaResolution } from './_lib/gemini-request.js';
import {
  invokeModel,
  isGeminiModel,
  mapModelResponseToAnalyzeProxy,
  modelApiKeyError,
  sanitizeModelClientError,
  shouldUseOpenRouter,
} from './_lib/model-client.js';

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
function analyzeRateLimitMax() {
  const value = parseSetting(process.env.ANALYZE_RATE_LIMIT_MAX);
  const chosen = Number.isFinite(value) && value > 0 ? Math.floor(value) : 300;
  return Math.min(600, Math.max(10, chosen));
}
const RATE_LIMIT_MAX_REQUESTS = analyzeRateLimitMax();
const DEFAULT_MAX_REQUEST_BYTES = 20_000_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 240_000;
const MAX_SYSTEM_PROMPT_CHARS = 65_536;

const BASE_ALLOWED_MODELS = [
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-sonnet-5-6',
  HELIUM_ID,
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
];

function getAllowedAnalyzeModels() {
  const allowed = new Set(BASE_ALLOWED_MODELS);
  for (const envKey of ['ABSTRACT_MODEL', 'ABSTRACT_ESCALATION_MODEL', 'SYNTHESIS_MODEL', 'SYNTHESIS_PARTIAL_MODEL']) {
    const configured = String(process.env[envKey] || '').trim();
    if (configured && /^[A-Za-z0-9._-]{1,80}$/.test(configured) && !/^claude-haiku/i.test(configured)) {
      allowed.add(configured);
    }
  }
  return allowed;
}

function getAnalyzeConfig() {
  return {
    maxRequestBytes: clampInt(process.env.ANALYZE_MAX_REQUEST_BYTES || process.env.CLOUD_RUN_MAX_REQUEST_BYTES, DEFAULT_MAX_REQUEST_BYTES, 1, 32_000_000),
    upstreamTimeoutMs: clampInt(process.env.ANALYZE_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS, 10_000, 300_000),
  };
}

function logRequestEvent(event, fields = {}) {
  console.log(JSON.stringify({
    event,
    timestamp: new Date().toISOString(),
    ...fields,
  }));
}

function isAbortError(err) {
  const name = String(err?.name || '');
  const message = String(err?.message || '');
  return name.includes('Abort')
    || name.includes('Timeout')
    || message.includes('aborted')
    || message.includes('timeout')
    || message.includes('Timeout');
}

function mutateAnalyzeRateLimit(ip, update) {
  return mutateSharedRateLimit({
    scope: 'analyze',
    ip,
    windowMs: RATE_LIMIT_WINDOW_MS,
    update,
  });
}

function validateSystemPrompt(system) {
  if (system === undefined || system === null || system === '') return true;
  if (typeof system === 'string') {
    return system.length <= MAX_SYSTEM_PROMPT_CHARS;
  }
  if (!Array.isArray(system)) return false;
  let totalChars = 0;
  for (const block of system) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
    if (block.type !== 'text' || typeof block.text !== 'string') return false;
    totalChars += block.text.length;
    if (totalChars > MAX_SYSTEM_PROMPT_CHARS) return false;
  }
  return true;
}

function validateRequestBody(body) {
  if (body && body.ping === true) return { valid: true, isPing: true };
  if (!body || !Array.isArray(body.messages)) {
    return { valid: false, reason: 'Invalid request structure.' };
  }
  if (typeof body.model !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(body.model)) {
    return { valid: false, reason: 'Invalid or disallowed model.' };
  }
  if (/^claude-haiku/i.test(body.model)) {
    return { valid: false, reason: 'Invalid or disallowed model.' };
  }
  if (!getAllowedAnalyzeModels().has(body.model)) {
    return { valid: false, reason: 'Invalid or disallowed model.' };
  }
  if (!validateSystemPrompt(body.system)) {
    return { valid: false, reason: 'Invalid system prompt.' };
  }
  if (body.max_tokens && (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens) || body.max_tokens > 8000 || body.max_tokens < 1)) {
    return { valid: false, reason: 'Invalid max_tokens value.' };
  }
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { valid: false, reason: 'Invalid message object.' };
    }
    if (!msg.role || !['user', 'assistant'].includes(msg.role)) {
      return { valid: false, reason: 'Invalid message role.' };
    }
    if (!msg.content) {
      return { valid: false, reason: 'Message missing content.' };
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object' || Array.isArray(block)) {
          return { valid: false, reason: 'Invalid content block.' };
        }
        if (!block.type || !['text', 'image', 'document'].includes(block.type)) {
          return { valid: false, reason: 'Invalid content block type.' };
        }
        if (block.type === 'text') {
          if (Object.hasOwn(block, 'source')) {
            return { valid: false, reason: 'Text blocks cannot include a source.' };
          }
          if (typeof block.text !== 'string') {
            return { valid: false, reason: 'Text blocks must contain string text.' };
          }
        }
        if (block.type === 'image') {
          if (!block.source || block.source.type !== 'base64' || typeof block.source.data !== 'string' || !block.source.data || !/^[A-Za-z0-9+/=\s]+$/.test(block.source.data)) {
            return { valid: false, reason: 'Invalid image block.' };
          }
          const allowedImageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
          if (!allowedImageTypes.includes(block.source.media_type)) {
            return { valid: false, reason: 'Invalid image type.' };
          }
        }
        if (block.type === 'document') {
          if (!block.source || block.source.type !== 'base64' || block.source.media_type !== 'application/pdf' || typeof block.source.data !== 'string' || !block.source.data || !/^[A-Za-z0-9+/=\s]+$/.test(block.source.data)) {
            return { valid: false, reason: 'Invalid document block.' };
          }
        }
      }
    } else if (typeof msg.content !== 'string') {
      return { valid: false, reason: 'Invalid message content.' };
    }
  }
  return { valid: true, isPing: false };
}

export default async function handler(req, res) {
  setJobSecurityHeaders(res);
  const requestId = publicRequestId(req.headers['x-request-id']);
  const startedAt = Date.now();
  res.setHeader('X-Request-Id', requestId);

  if (req.method !== 'POST') {
    logRequestEvent('api_reject', { requestId, status: 405, reason: 'method_not_allowed', latencyMs: Date.now() - startedAt });
    return res.status(405).json({ error: 'Method not allowed.', requestId });
  }

  const ip = getClientIp(req);

  if (!(await requireJobPassword(req, res, requestId))) {
    logRequestEvent('api_reject', { requestId, status: res.statusCode || 401, reason: 'auth_rejected', ip, latencyMs: Date.now() - startedAt });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); }
    catch {
      logRequestEvent('api_reject', { requestId, status: 400, reason: 'invalid_json', latencyMs: Date.now() - startedAt });
      return res.status(400).json({ error: 'Invalid JSON in request body.', requestId });
    }
  }

  const validation = validateRequestBody(body);
  if (!validation.valid) {
    logRequestEvent('api_reject', { requestId, status: 400, reason: validation.reason, latencyMs: Date.now() - startedAt });
    return res.status(400).json({ error: validation.reason, requestId });
  }

  if (validation.isPing) {
    return res.status(200).json({ ok: true });
  }

  let overLimit;
  try {
    overLimit = await mutateAnalyzeRateLimit(ip, entry => {
      entry.count += 1;
      return entry.count > RATE_LIMIT_MAX_REQUESTS;
    });
  } catch {
    res.setHeader('Retry-After', '5');
    logRequestEvent('api_reject', { requestId, status: 503, reason: 'rate_limiter_unavailable', ip, latencyMs: Date.now() - startedAt });
    return res.status(503).json({ error: 'Rate limiter unavailable. Try again.', requestId });
  }
  if (overLimit) {
    res.setHeader('Retry-After', '60');
    logRequestEvent('api_reject', { requestId, status: 429, reason: 'rate_limit', ip, latencyMs: Date.now() - startedAt });
    return res.status(429).json({ error: 'Rate limit exceeded. Wait 60 seconds and try again.', requestId });
  }

  const apiKeyError = modelApiKeyError(body.model);
  if (apiKeyError) {
    logRequestEvent('api_error', { requestId, status: 500, reason: 'missing_api_key', model: body.model, latencyMs: Date.now() - startedAt });
    return res.status(500).json({ error: apiKeyError, requestId });
  }

  const safeBody = {
    model: body.model,
    max_tokens: body.max_tokens || 4000,
    messages: body.messages,
  };
  if (body.system) safeBody.system = body.system;

  const serializedBody = JSON.stringify(safeBody);
  const payloadSize = Buffer.byteLength(serializedBody, 'utf8');
  const analyzeConfig = getAnalyzeConfig();
  if (payloadSize > analyzeConfig.maxRequestBytes) {
    logRequestEvent('api_reject', {
      requestId,
      status: 413,
      reason: 'payload_too_large',
      model: safeBody.model,
      payloadBytes: payloadSize,
      latencyMs: Date.now() - startedAt,
    });
    return res.status(413).json({
      error: `Request too large (${(payloadSize / 1024 / 1024).toFixed(1)} MB). This exceeds the configured server request limit of ${(analyzeConfig.maxRequestBytes / 1024 / 1024).toFixed(1)} MB. Split very large PDFs or reduce scan resolution before retrying.`,
      requestId,
    });
  }

  try {
    logRequestEvent('api_request', {
      requestId,
      model: safeBody.model,
      payloadBytes: payloadSize,
      messageCount: safeBody.messages.length,
    });
    const timeout = createTimeoutSignal(analyzeConfig.upstreamTimeoutMs);
    let status = 200;
    let safeResponse;
    try {
      const mediaResolution = isGeminiModel(safeBody.model)
        && !shouldUseOpenRouter(safeBody.model)
        && messagesHaveVisualMedia(safeBody.messages)
        ? resolveGeminiMediaResolution()
        : null;
      const result = await invokeModel({
        model: safeBody.model,
        maxTokens: safeBody.max_tokens,
        system: safeBody.system,
        messages: safeBody.messages,
        ...(mediaResolution ? { mediaResolution } : {}),
      }, {
        timeoutMs: analyzeConfig.upstreamTimeoutMs,
        createTimeoutSignal: () => timeout,
      });
      safeResponse = {
        ...mapModelResponseToAnalyzeProxy(result),
        requestId,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      status = Number(err?.status) || 500;
      safeResponse = {
        content: [],
        model: safeBody.model,
        stop_reason: null,
        usage: {},
        error: { message: sanitizeModelClientError(err) },
        requestId,
      };
    } finally {
      timeout.cleanup();
    }

    logRequestEvent('api_response', {
      requestId,
      model: safeBody.model,
      status,
      payloadBytes: payloadSize,
      latencyMs: Date.now() - startedAt,
      errorType: safeResponse.error?.type || null,
    });
    return res.status(status).json(safeResponse);
  } catch (err) {
    const status = isAbortError(err) ? 504 : 500;
    const reason = isAbortError(err) ? 'upstream_timeout' : 'internal_error';
    logRequestEvent('api_error', {
      requestId,
      status,
      reason,
      model: safeBody.model,
      payloadBytes: payloadSize,
      latencyMs: Date.now() - startedAt,
      errorType: err.name || 'Error',
    });
    if (status === 504) {
      return res.status(504).json({
        error: `Timeout error: The model provider did not respond within ${Math.round(analyzeConfig.upstreamTimeoutMs / 1000)} seconds. The app will retry smaller batches when possible.`,
        requestId,
      });
    }
    return res.status(500).json({ error: 'Internal server error. Please try again.', requestId });
  }
}
