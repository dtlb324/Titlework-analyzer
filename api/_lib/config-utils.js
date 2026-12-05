const SECRET_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'APP_PASSWORD',
  'INTERNAL_DRAIN_TOKEN',
  'DATABASE_URL',
  'POSTGRES_URL',
  'POSTGRES_PRISMA_URL',
];

// Number('') and Number(null) are 0, so a blank setting would clamp to the minimum instead of using the default.
export function parseSetting(raw) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return NaN;
  return Number(raw);
}

export function clampInt(raw, fallback, min, max) {
  const value = parseSetting(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function clampNumber(raw, fallback, min, max) {
  const value = parseSetting(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

// 0 is a real listen port (the kernel picks one). Blank and whitespace are not.
export function listenPort(raw = process.env.PORT) {
  const value = parseSetting(raw);
  if (!Number.isFinite(value) || value < 0) return 8080;
  return Math.floor(value);
}

export function createTimeoutSignal(ms, externalSignal = null) {
  const timeoutMs = Number(ms);
  const effectiveMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 240_000;
  let timer = null;
  let timeoutSignal;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    timeoutSignal = AbortSignal.timeout(effectiveMs);
  } else {
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), effectiveMs);
    timeoutSignal = controller.signal;
  }
  let signal = timeoutSignal;
  let cleanupExternal = null;
  if (externalSignal) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      signal = AbortSignal.any([externalSignal, timeoutSignal]);
    } else {
      const combined = new AbortController();
      const abortCombined = () => combined.abort();
      if (externalSignal.aborted || timeoutSignal.aborted) {
        combined.abort();
      } else {
        externalSignal.addEventListener('abort', abortCombined, { once: true });
        timeoutSignal.addEventListener('abort', abortCombined, { once: true });
      }
      signal = combined.signal;
      cleanupExternal = () => {
        externalSignal.removeEventListener('abort', abortCombined);
        timeoutSignal.removeEventListener('abort', abortCombined);
      };
    }
  }
  return {
    signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (cleanupExternal) cleanupExternal();
    },
  };
}

export function redactSecrets(input, maxLen = 1000) {
  let message = String(input?.message ?? input ?? 'Unknown error');
  for (const key of SECRET_ENV_KEYS) {
    const secret = process.env[key];
    if (typeof secret === 'string' && secret.length >= 8) {
      message = message.split(secret).join('[REDACTED]');
    }
  }
  message = message
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/sk-or-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3');
  return maxLen > 0 ? message.slice(0, maxLen) : message;
}
