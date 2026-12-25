import { buildMessagesRequestBody } from './anthropic-request.js';
import { consumeAnthropicMessageStream } from './anthropic-stream.js';
import { createTimeoutSignal, redactSecrets } from './config-utils.js';
import { geminiApiKeyError, invokeGeminiGenerateContent, isGeminiModel } from './gemini-request.js';
import {
  invokeOpenRouterModel,
  openRouterApiKeyError,
  shouldUseOpenRouter,
  NON_STREAMING_MAX_TOKENS,
  buildOpenRouterRequestBody,
  buildOpenRouterHeaders,
} from './openrouter-request.js';
import { consumeOpenRouterMessageStream } from './openrouter-stream.js';

export { isGeminiModel, geminiApiKeyError, shouldUseOpenRouter, openRouterApiKeyError, NON_STREAMING_MAX_TOKENS };

function anthropicApiKey() {
  return process.env.ANTHROPIC_API_KEY || '';
}

export function isAnthropicModel(model) {
  return /^claude-/i.test(String(model || '').trim());
}

export function modelApiKeyError(model) {
  if (shouldUseOpenRouter(model)) {
    return openRouterApiKeyError();
  }
  if (isGeminiModel(model)) return geminiApiKeyError();

  if (isAnthropicModel(model)) {
    if (!anthropicApiKey()) {
      return 'ANTHROPIC_API_KEY is required for Claude models.';
    }
    return null;
  }

  return null;
}

export function abstractionApiKeyError(model) {
  return modelApiKeyError(model);
}

function sanitizeProviderErrorMessage(err) {
  return redactSecrets(err, 1000);
}

function extractProviderErrorMessage(errorField, fallback) {
  if (typeof errorField === 'string' && errorField.trim()) return errorField;
  if (errorField && typeof errorField === 'object') {
    if (typeof errorField.message === 'string' && errorField.message.trim()) return errorField.message;
    if (typeof errorField.type === 'string' && errorField.type.trim()) return errorField.type;
    if (errorField.code != null) return `${fallback} (${errorField.code})`;
    try {
      const serialized = JSON.stringify(errorField);
      if (serialized && serialized !== '{}') return `${fallback}: ${serialized}`;
    } catch {}
  }
  return fallback;
}

export async function invokeAnthropicModelStream(request, options = {}) {
  const keyError = options.direct
    ? (anthropicApiKey() ? null : 'ANTHROPIC_API_KEY is required for Claude models.')
    : modelApiKeyError(request.model);
  if (keyError) {
    const error = new Error(keyError);
    error.statusCode = 503;
    error.code = 'missing_api_key';
    throw error;
  }

  const started = Date.now();
  const body = JSON.stringify({
    ...buildMessagesRequestBody({
      model: request.model,
      maxTokens: request.maxTokens,
      system: request.system,
      messages: request.messages,
      effort: request.effort,
    }),
    stream: true,
  });
  const timeoutMs = Number(options.timeoutMs) || 240_000;
  const timeout = options.createTimeoutSignal
    ? options.createTimeoutSignal(timeoutMs)
    : createTimeoutSignal(timeoutMs);
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': anthropicApiKey(),
        'anthropic-version': '2026-10-21',
      },
      body,
      signal: timeout.signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(extractProviderErrorMessage(data?.error, `Anthropic request failed (HTTP ${response.status}).`));
      error.status = response.status;
      error.retryAfter = response.headers?.get?.('retry-after') ?? null;
      throw error;
    }
    const streamResult = await consumeAnthropicMessageStream(response.body, {
      model: request.model,
      onDelta: options.onDelta,
      onEvent: options.onEvent,
    });
    return {
      text: streamResult.text || '',
      model: streamResult.model || request.model,
      usage: streamResult.usage || {},
      stopReason: streamResult.stopReason || null,
      firstDeltaAt: streamResult.firstDeltaAt,
      latencyMs: Date.now() - started,
      timeToFirstDeltaMs: streamResult.firstDeltaAt != null ? streamResult.firstDeltaAt - started : null,
    };
  } finally {
    timeout.cleanup?.();
  }
}

export async function invokeAnthropicModel(request, options = {}) {
  const keyError = options.direct
    ? (anthropicApiKey() ? null : 'ANTHROPIC_API_KEY is required for Claude models.')
    : modelApiKeyError(request.model);
  if (keyError) {
    const error = new Error(keyError);
    error.statusCode = 503;
    error.code = 'missing_api_key';
    throw error;
  }
  const body = JSON.stringify(buildMessagesRequestBody({
    model: request.model,
    maxTokens: request.maxTokens,
    system: request.system,
    messages: request.messages,
    effort: request.effort,
  }));
  const timeoutMs = Number(options.timeoutMs) || 240_000;
  const timeout = options.createTimeoutSignal
    ? options.createTimeoutSignal(timeoutMs)
    : createTimeoutSignal(timeoutMs);
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': anthropicApiKey(),
        'anthropic-version': '2026-10-21',
      },
      body,
      signal: timeout.signal,
    });
    const data = await response.json().catch(err => {
      if (response.ok) throw err;
      return {};
    });
    if (!response.ok) {
      const error = new Error(extractProviderErrorMessage(data?.error, `Anthropic request failed (HTTP ${response.status}).`));
      error.status = response.status;
      error.retryAfter = response.headers?.get?.('retry-after') ?? null;
      throw error;
    }
    return {
      text: data.content?.map(block => block.text || '').join('') || '',
      model: data.model || request.model,
      usage: data.usage || {},
      stopReason: data.stop_reason || null,
      raw: data,
    };
  } finally {
    timeout.cleanup?.();
  }
}

async function invokeOpenRouterModelStream(request, options = {}) {
  const keyError = modelApiKeyError(request.model);
  if (keyError) {
    const error = new Error(keyError);
    error.statusCode = 503;
    error.code = 'missing_api_key';
    throw error;
  }

  const started = Date.now();
  const body = JSON.stringify({
    ...buildOpenRouterRequestBody({
      model: request.model,
      maxTokens: request.maxTokens,
      system: request.system,
      messages: request.messages,
      thinkingLevel: request.thinkingLevel,
      reasoningEffort: request.reasoningEffort,
      responseSchema: request.responseSchema,
    }),
    stream: true,
  });
  const headers = buildOpenRouterHeaders();
  const timeoutMs = Number(options.timeoutMs) || 240_000;
  const timeout = options.createTimeoutSignal
    ? options.createTimeoutSignal(timeoutMs)
    : createTimeoutSignal(timeoutMs);
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers,
      body,
      signal: timeout.signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(extractProviderErrorMessage(data?.error, `OpenRouter request failed (HTTP ${response.status}).`));
      error.status = response.status;
      error.retryAfter = response.headers?.get?.('retry-after') ?? null;
      throw error;
    }
    const streamResult = await consumeOpenRouterMessageStream(response.body, {
      onDelta: options.onDelta,
      onEvent: options.onEvent,
    });
    return {
      text: streamResult.text || '',
      model: streamResult.model || request.model,
      usage: streamResult.usage || {},
      stopReason: streamResult.stopReason || null,
      firstDeltaAt: streamResult.firstDeltaAt,
      latencyMs: Date.now() - started,
      timeToFirstDeltaMs: streamResult.firstDeltaAt != null ? streamResult.firstDeltaAt - started : null,
    };
  } finally {
    timeout.cleanup?.();
  }
}

const FINISHED_STOP_REASONS = new Set([
  'end_turn', 'stop', 'stop_sequence', 'max_tokens', 'length', 'model_context_window_exceeded',
]);

export async function invokeModel(request, options = {}) {
  const result = await invokeProviderModel(request, options);
  const stopReason = result?.stopReason;
  if (stopReason && !FINISHED_STOP_REASONS.has(String(stopReason).toLowerCase())) {
    const error = new Error(`The model stopped before finishing (${stopReason}).`);
    error.status = 502;
    // The same request would be refused again, so it is not retried.
    if (/refus|safety|recitation|blocklist|prohibited|spii|content_filter/i.test(stopReason)) error.code = 'model_refused';
    throw error;
  }
  return result;
}

async function invokeProviderModel(request, options = {}) {
  const model = request?.model;
  if (!model) {
    const error = new Error('Model is required.');
    error.statusCode = 400;
    throw error;
  }

  const stream = Boolean(options.stream || request.stream);
  const streamOptions = {
    ...options,
    onDelta: options.onDelta || request.onDelta,
    onEvent: options.onEvent || request.onEvent,
  };

  if (shouldUseOpenRouter(model)) {
    if (stream || Number(request.maxTokens) > NON_STREAMING_MAX_TOKENS) {
      return await invokeOpenRouterModelStream(request, streamOptions);
    }
    return await invokeOpenRouterModel(request, options);
  }

  if (isGeminiModel(model)) {
    const result = await invokeGeminiGenerateContent(request, options);
    return result.stopReason === 'MAX_TOKENS' ? { ...result, stopReason: 'max_tokens' } : result;
  }

  if (isAnthropicModel(model)) {
    if (stream || Number(request.maxTokens) > NON_STREAMING_MAX_TOKENS) {
      return await invokeAnthropicModelStream(request, streamOptions);
    }
    return await invokeAnthropicModel(request, options);
  }

  const error = new Error(`Unsupported model: ${model}`);
  error.statusCode = 400;
  throw error;
}

export function mapModelResponseToAnalyzeProxy(result = {}) {
  return {
    content: [{ type: 'text', text: result.text || '' }],
    model: result.model,
    stop_reason: result.stopReason || 'end_turn',
    usage: result.usage || {},
  };
}

export function sanitizeModelClientError(err) {
  return sanitizeProviderErrorMessage(err);
}
