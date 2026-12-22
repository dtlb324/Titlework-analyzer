import { defaultClaudeEffort } from './anthropic-request.js';
import { HELIUM_ID, HELIUM_DEFAULT_LEVEL, resolveGeminiThinkingConfig } from './gemini-request.js';
import { createTimeoutSignal } from './config-utils.js';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

function openRouterApiKey() {
  return process.env.OPENROUTER_API_KEY || '';
}

export function openRouterApiKeyError() {
  if (openRouterApiKey()) return null;
  return 'OPENROUTER_API_KEY is required when the selected provider is OpenRouter. Set OPENROUTER_API_KEY and optionally MODEL_PROVIDER=openrouter.';
}

export function shouldUseOpenRouter(model) {
  const modelName = String(model || '').trim();
  if (modelName.includes('/')) return true;
  if (String(process.env.MODEL_PROVIDER || '').trim().toLowerCase() === 'openrouter') return true;
  return false;
}

// OpenRouter writes Claude minor versions with a dot: claude-sonnet-5-6 -> anthropic/claude-sonnet-5.6.
function mapModelName(model) {
  const modelName = String(model || '').trim();
  if (modelName.includes('/')) return modelName;
  const versioned = /^(claude-[a-z]+-\d+)-(\d+)$/i.exec(modelName);
  if (versioned) return `anthropic/${versioned[1]}.${versioned[2]}`;
  if (/^claude-/i.test(modelName)) return `anthropic/${modelName}`;
  if (/^gemini-/i.test(modelName)) return `google/${modelName}`;
  return modelName;
}

export const NON_STREAMING_MAX_TOKENS = 8192;

export function buildOpenRouterRequestBody({ model, maxTokens, system, messages, reasoningEffort, thinkingLevel, responseSchema }) {
  const openaiMessages = [];

  if (system != null) {
    const systemText = typeof system === 'string'
      ? system
      : Array.isArray(system)
        ? system.map(entry => entry?.text || '').join('\n')
        : '';
    if (systemText) {
      openaiMessages.push({ role: 'system', content: systemText });
    }
  }

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content = message.content;

    if (typeof content === 'string') {
      if (content) openaiMessages.push({ role, content });
      continue;
    }

    if (!Array.isArray(content)) continue;

    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;

      if (block.type === 'text') {
        const part = { type: 'text', text: String(block.text || '') };
        if (block.cache_control) {
          part.cache_control = block.cache_control;
        }
        parts.push(part);
        continue;
      }

      if (block.type === 'image' || block.type === 'document') {
        const source = block.source || {};

        if (source.type === 'file_uri') {
          const error = new Error(
            `OpenRouter does not support file_uri sources. ` +
            `Got source type 'file_uri' for ${block.type} block. ` +
            `Use base64-encoded sources instead.`
          );
          error.statusCode = 400;
          throw error;
        }

        if (source.type === 'base64' && source.data && source.media_type) {
          if (block.type === 'image') {
            parts.push({
              type: 'image_url',
              image_url: {
                url: `data:${source.media_type};base64,${source.data}`,
              },
            });
          } else {
            parts.push({
              type: 'file',
              file: {
                filename: source.filename || 'document.pdf',
                file_data: `data:${source.media_type};base64,${source.data}`,
              },
            });
          }
        }
        continue;
      }
    }

    if (parts.length) {
      openaiMessages.push({ role, content: parts });
    }
  }

  const target = mapModelName(model);
  const effort = target.toLowerCase() === `google/${HELIUM_ID}`
    ? resolveGeminiThinkingConfig(HELIUM_ID, { thinkingLevel: reasoningEffort ?? thinkingLevel })?.thinkingLevel ?? HELIUM_DEFAULT_LEVEL
    : reasoningEffort || defaultClaudeEffort(target);
  const isAnthropicTarget = target.startsWith('anthropic/');

  const sanitizedMessages = openaiMessages.map(msg => {
    if (typeof msg.content === 'string') return msg;
    if (!Array.isArray(msg.content)) return msg;
    const sanitized = msg.content.map(part => {
      if (!part || typeof part !== 'object') return part;
      const { cache_control, ...rest } = part;
      if (isAnthropicTarget && cache_control) {
        return { ...part };
      }
      return rest;
    });
    return { ...msg, content: sanitized };
  });

  return {
    model: target,
    max_tokens: maxTokens,
    messages: sanitizedMessages,
    ...(effort ? { reasoning: { effort } } : {}),
    ...(responseSchema
      ? { response_format: { type: 'json_schema', json_schema: { name: 'response', schema: responseSchema } } }
      : {}),
  };
}

export function buildOpenRouterHeaders() {
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${openRouterApiKey()}`,
    'X-Title': process.env.OPENROUTER_TITLE || 'Titlework Analyzer',
  };
  if (process.env.OPENROUTER_REFERER) {
    headers['HTTP-Referer'] = process.env.OPENROUTER_REFERER;
  }
  return headers;
}

export function normalizeOpenRouterFinishReason(reason) {
  return reason === 'length' ? 'max_tokens' : reason;
}

export function normalizeOpenRouterResponse(data = {}, requestedModel) {
  const choices = data?.choices || [];
  const firstChoice = choices[0] || {};
  const message = firstChoice.message || {};
  const finishReason = normalizeOpenRouterFinishReason(firstChoice.finish_reason) || null;

  const textParts = [];
  if (typeof message.content === 'string') {
    textParts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === 'text') textParts.push(part.text || '');
    }
  }

  const usage = data?.usage || {};
  return {
    text: textParts.join(''),
    model: data.model || requestedModel,
    usage: {
      input_tokens: Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null,
      output_tokens: Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : null,
    },
    stopReason: finishReason,
  };
}

export function openRouterErrorText(error) {
  if (typeof error === 'string') return error.trim();
  if (!error || typeof error !== 'object') return '';
  if (typeof error.message === 'string' && error.message.trim()) return error.message;
  const code = error.code ?? error.status;
  return typeof code === 'string' || typeof code === 'number' ? `OpenRouter error ${code}` : '';
}

export async function postOpenRouterChat(request, options = {}) {
  const keyError = openRouterApiKeyError();
  if (keyError) {
    const error = new Error(keyError);
    error.statusCode = 503;
    error.code = 'missing_api_key';
    throw error;
  }

  const body = buildOpenRouterRequestBody({
    model: request.model,
    maxTokens: request.maxTokens,
    system: request.system,
    messages: request.messages,
    thinkingLevel: request.thinkingLevel,
    reasoningEffort: request.reasoningEffort,
    responseSchema: request.responseSchema,
  });

  const headers = buildOpenRouterHeaders();
  const url = `${OPENROUTER_BASE_URL}/chat/completions`;

  const timeoutMs = Number(options.timeoutMs) || 240_000;
  const timeout = options.createTimeoutSignal
    ? options.createTimeoutSignal(timeoutMs)
    : createTimeoutSignal(timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: timeout?.signal,
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const message = openRouterErrorText(data?.error) || `OpenRouter request failed (HTTP ${response.status}).`;
      const error = new Error(message);
      error.status = response.status;
      error.retryAfter = response.headers?.get?.('retry-after') ?? null;
      throw error;
    }

    const noCompletion = detail => {
      const err = new Error(openRouterErrorText(detail) || 'OpenRouter returned no completion (HTTP 200)');
      const code = Number(detail?.code ?? detail?.status);
      if (Number.isInteger(code) && code >= 400 && code < 600) err.status = code;
      return err;
    };
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw noCompletion();
    if (data.error) throw noCompletion(data.error);
    const choice = data.choices?.[0];
    if (!choice || typeof choice !== 'object') throw noCompletion();
    if (choice.finish_reason === 'error') throw noCompletion(choice.error);

    return data;
  } finally {
    timeout?.cleanup?.();
  }
}

export async function invokeOpenRouterModel(request, options = {}) {
  return normalizeOpenRouterResponse(await postOpenRouterChat(request, options), request.model);
}
