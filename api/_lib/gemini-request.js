
import { createTimeoutSignal } from './config-utils.js';
import { deleteGeminiFiles } from './gemini-files.js';

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

function geminiApiKey() {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
}

export function isGeminiModel(model) {
  return /^gemini-/i.test(String(model || '').trim());
}

// Helium uses a non-numbered model ID and accepts levels, never a token budget.
export const HELIUM_ID = 'gemini-helium';
export const HELIUM_DEFAULT_LEVEL = 'low';
export const HELIUM_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']);
const GEMINI_3_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high']);
const GEMINI_4_THINKING_LEVELS = new Set(['low', 'medium', 'high']);
const GEMINI_4_HYDROGEN_THINKING_LEVELS = new Set([...GEMINI_4_THINKING_LEVELS, 'xhigh']);
const GEMINI_MEDIA_RESOLUTIONS = new Map([
  ['low', 'MEDIA_RESOLUTION_LOW'],
  ['media_resolution_low', 'MEDIA_RESOLUTION_LOW'],
  ['medium', 'MEDIA_RESOLUTION_MEDIUM'],
  ['media_resolution_medium', 'MEDIA_RESOLUTION_MEDIUM'],
  ['high', 'MEDIA_RESOLUTION_HIGH'],
  ['media_resolution_high', 'MEDIA_RESOLUTION_HIGH'],
]);

export function normalizeGeminiMediaResolution(raw) {
  const value = String(raw || '').trim().toLowerCase();
  return GEMINI_MEDIA_RESOLUTIONS.get(value) || null;
}

export function resolveGeminiMediaResolution(override) {
  const raw = override !== undefined ? override : process.env.GEMINI_PDF_MEDIA_RESOLUTION;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 'MEDIA_RESOLUTION_HIGH';
  }
  return normalizeGeminiMediaResolution(raw);
}

export function messagesHaveVisualMedia(messages = []) {
  for (const message of messages || []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'image' || block.type === 'document') {
        const source = block.source || {};
        if (
          (source.type === 'base64' && source.data && source.media_type)
          || (source.type === 'file_uri' && source.uri && source.media_type)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function geminiContentsHasVisualMedia(contents = []) {
  for (const entry of contents) {
    for (const part of entry?.parts || []) {
      if (part?.inline_data || part?.file_data) return true;
    }
  }
  return false;
}

export function isGemini3SeriesModel(model) {
  return /^gemini-3/i.test(String(model || '').trim());
}

export function isGeminiHeliumModel(model) {
  return String(model || '').trim().toLowerCase() === HELIUM_ID;
}

export function isGemini4SeriesModel(model) {
  return isGeminiHeliumModel(model) || /^gemini-4/i.test(String(model || '').trim());
}

export function isGemini4HydrogenModel(model) {
  return /^gemini-4-hydrogen(?:-|$)/i.test(String(model || '').trim());
}

function normalizeThinkingLevel(model, raw) {
  const level = String(raw || '').trim().toLowerCase();
  if (isGeminiHeliumModel(model)) {
    if (!level) return HELIUM_DEFAULT_LEVEL;
    return HELIUM_LEVELS.includes(level) ? level : null;
  }
  const allowed = isGemini4HydrogenModel(model)
    ? GEMINI_4_HYDROGEN_THINKING_LEVELS
    : isGemini4SeriesModel(model) ? GEMINI_4_THINKING_LEVELS : GEMINI_3_THINKING_LEVELS;
  return allowed.has(level) ? level : null;
}

export function resolveGeminiThinkingConfig(model, overrides = {}) {
  if (!isGeminiModel(model)) return null;

  if (isGemini3SeriesModel(model) || isGemini4SeriesModel(model)) {
    const level = normalizeThinkingLevel(
      model,
      overrides.thinkingLevel ?? process.env.GEMINI_THINKING_LEVEL,
    );
    if (!level) return null;
    const config = { thinkingLevel: level };
    if (overrides.includeThoughts === true || process.env.GEMINI_INCLUDE_THOUGHTS === 'true') {
      config.includeThoughts = true;
    }
    return config;
  }

  // Gemini 2.0 and earlier have no thinking mode and reject a thinkingConfig.
  if (!supportsThinkingBudget(model)) return null;
  const budget = explicitThinkingBudget(overrides.thinkingBudget ?? process.env.GEMINI_THINKING_BUDGET);
  if (budget !== null) return { thinkingBudget: budget };
  // 2.5 Pro cannot turn thinking off (it rejects a budget of 0), so it keeps its own default.
  if (/^gemini-2\.5-pro/i.test(String(model).trim())) return null;
  return { thinkingBudget: 0 };
}

function supportsThinkingBudget(model) {
  return !/^gemini-(?:1\.|2\.0)/i.test(String(model || '').trim());
}

// null, undefined, and blank strings mean "not set"; Number() would turn each into 0.
function explicitThinkingBudget(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function anthropicMessagesToGeminiContents(messages = []) {
  const contents = [];
  for (const message of messages) {
    const role = message?.role === 'assistant' ? 'model' : 'user';
    const parts = [];
    const content = message?.content;
    if (typeof content === 'string') {
      if (content) parts.push({ text: content });
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') {
          if (block.text) parts.push({ text: String(block.text) });
          continue;
        }
        if (block.type === 'image' || block.type === 'document') {
          const source = block.source || {};
          if (source.type === 'file_uri' && source.uri && source.media_type) {
            parts.push({
              file_data: {
                mime_type: source.media_type,
                file_uri: source.uri,
              },
            });
            continue;
          }
          if (source.type === 'base64' && source.data && source.media_type) {
            parts.push({
              inline_data: {
                mime_type: source.media_type,
                data: source.data,
              },
            });
          }
        }
      }
    }
    if (parts.length) contents.push({ role, parts });
  }
  return contents;
}

export function buildGeminiGenerateContentBody({
  model,
  maxTokens,
  system,
  messages,
  thinkingConfig = null,
  thinkingBudget,
  thinkingLevel,
  responseSchema = null,
  mediaResolution = null,
}) {
  const contents = anthropicMessagesToGeminiContents(messages);
  const body = {
    contents,
    generationConfig: {
      maxOutputTokens: maxTokens,
    },
  };
  const systemText = typeof system === 'string'
    ? system
    : Array.isArray(system)
      ? system.map(entry => entry?.text || '').join('\n')
      : '';
  if (systemText.trim()) {
    body.systemInstruction = { parts: [{ text: systemText }] };
  }
  // Even a prebuilt legacy config must not leak a budget or select a higher provider default.
  const resolvedThinking = isGeminiHeliumModel(model)
    ? resolveGeminiThinkingConfig(model, {
      thinkingLevel: thinkingConfig?.thinkingLevel ?? thinkingLevel,
      includeThoughts: thinkingConfig?.includeThoughts,
    }) ?? { thinkingLevel: HELIUM_DEFAULT_LEVEL }
    : thinkingConfig ?? resolveGeminiThinkingConfig(model, { thinkingBudget, thinkingLevel });
  if (resolvedThinking && Object.keys(resolvedThinking).length) {
    body.generationConfig.thinkingConfig = resolvedThinking;
  } else if (!isGemini4SeriesModel(model) && supportsThinkingBudget(model) && explicitThinkingBudget(thinkingBudget) !== null) {
    body.generationConfig.thinkingConfig = { thinkingBudget: explicitThinkingBudget(thinkingBudget) };
  }
  const resolvedMediaResolution = normalizeGeminiMediaResolution(mediaResolution);
  if (resolvedMediaResolution && geminiContentsHasVisualMedia(contents)) {
    body.generationConfig.mediaResolution = resolvedMediaResolution;
  }
  if (responseSchema) {
    body.generationConfig.responseMimeType = 'application/json';
    body.generationConfig.responseSchema = responseSchema;
  }
  return body;
}

export function normalizeGeminiUsage(usageMetadata = {}) {
  const input = Number(usageMetadata.promptTokenCount);
  const output = Number(usageMetadata.candidatesTokenCount);
  const thinking = Number(usageMetadata.thoughtsTokenCount);
  return {
    input_tokens: Number.isFinite(input) ? input : null,
    output_tokens: Number.isFinite(output) ? output : null,
    thinking_tokens: Number.isFinite(thinking) ? thinking : null,
  };
}

export function extractGeminiText(data = {}) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter(part => !part.thought)
    .map(part => part.text || '')
    .join('');
}

export function extractGeminiThoughtSummaries(data = {}) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.filter(part => part.thought && part.text).map(part => String(part.text));
}

export function geminiApiKeyError() {
  if (geminiApiKey()) return null;
  return 'GEMINI_API_KEY is required for Gemini models. Create a key at https://aistudio.google.com/apikey and set GEMINI_API_KEY on Cloud Run.';
}

function extractGeminiErrorMessage(errorField, fallback) {
  if (typeof errorField === 'string' && errorField.trim()) return errorField;
  if (errorField && typeof errorField === 'object') {
    if (typeof errorField.message === 'string' && errorField.message.trim()) return errorField.message;
    if (typeof errorField.status === 'string' && errorField.status.trim()) return errorField.status;
    if (errorField.code != null) return `${fallback} (${errorField.code})`;
    try {
      const serialized = JSON.stringify(errorField);
      if (serialized && serialized !== '{}') return `${fallback}: ${serialized}`;
    } catch {}
  }
  return fallback;
}

export async function invokeGeminiGenerateContent(request, options = {}) {
  const apiKeyError = geminiApiKeyError();
  if (apiKeyError) {
    const error = new Error(apiKeyError);
    error.statusCode = 503;
    error.code = 'missing_api_key';
    throw error;
  }

  const model = request.model;
  const maxTokens = request.maxTokens;
  const thinkingConfig = resolveGeminiThinkingConfig(model, {
    thinkingLevel: request.thinkingLevel,
    thinkingBudget: request.thinkingBudget,
    includeThoughts: request.includeThoughts,
  });
  const body = buildGeminiGenerateContentBody({
    model,
    maxTokens,
    system: request.system,
    messages: request.messages,
    thinkingConfig,
    thinkingBudget: request.thinkingBudget,
    thinkingLevel: request.thinkingLevel,
    responseSchema: request.responseSchema ?? null,
    mediaResolution: request.mediaResolution ?? null,
  });
  const baseUrl = String(process.env.GEMINI_API_BASE_URL || DEFAULT_GEMINI_BASE_URL).replace(/\/$/, '');
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const timeoutMs = Number(options.timeoutMs) || 240_000;
  const timeout = options.createTimeoutSignal
    ? options.createTimeoutSignal(timeoutMs)
    : createTimeoutSignal(timeoutMs);

  const cleanupFileNames = collectGeminiFileNamesFromMessages(request.messages);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': geminiApiKey(),
      },
      body: JSON.stringify(body),
      signal: timeout?.signal,
    });
    const data = await response.json().catch(err => {
      // A 200 whose body cannot be read is a failed call, not an empty reply.
      if (response.ok) throw err;
      return {};
    });
    if (!response.ok) {
      const message = extractGeminiErrorMessage(data?.error, `Gemini request failed (HTTP ${response.status}).`);
      const error = new Error(message);
      error.status = response.status;
      // Read by the abstraction and synthesis retry backoff (seconds or an HTTP date).
      error.retryAfter = response.headers?.get?.('retry-after') ?? null;
      throw error;
    }
    const text = extractGeminiText(data);
    const thoughtSummaries = extractGeminiThoughtSummaries(data);
    return {
      text,
      model: data.modelVersion || model,
      usage: normalizeGeminiUsage(data.usageMetadata),
      stopReason: data?.candidates?.[0]?.finishReason || null,
      thoughtSummaries: thoughtSummaries.length ? thoughtSummaries : undefined,
      thinkingConfig: thinkingConfig || (isGeminiHeliumModel(model) ? body.generationConfig.thinkingConfig : undefined),
      raw: data,
    };
  } finally {
    timeout?.cleanup?.();
    if (cleanupFileNames.length) {
      await deleteGeminiFiles(cleanupFileNames);
    }
  }
}

function collectGeminiFileNamesFromMessages(messages = []) {
  const names = new Set();
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const source = block?.source;
      if ((block.type === 'document' || block.type === 'image') && source?.type === 'file_uri' && source.geminiFileName) {
        names.add(source.geminiFileName);
      }
    }
  }
  return [...names];
}
