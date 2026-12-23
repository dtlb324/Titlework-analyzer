
import { parseSetting } from './config-utils.js';

const DEFAULT_MERGE_USER_CACHE_MIN_TOKENS = 1024;

function promptCacheEnabled() {
  return process.env.ANTHROPIC_PROMPT_CACHE !== 'false';
}

export function estimateTextTokens(text) {
  const value = String(text || '');
  if (!value) return 0;
  return Math.ceil(value.length / 4);
}

export function mergeUserCacheMinTokens() {
  const value = parseSetting(process.env.SYNTHESIS_MERGE_CACHE_MIN_TOKENS);
  if (!Number.isFinite(value)) return DEFAULT_MERGE_USER_CACHE_MIN_TOKENS;
  return Math.max(256, Math.floor(value));
}

export function buildSystemParam(prompt, options = {}) {
  if (Array.isArray(prompt)) {
    const blocks = prompt
      .filter(block => block && typeof block === 'object')
      .map(block => ({ ...block }));
    if (!blocks.length) return '';
    const totalLength = blocks.reduce((sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0), 0);
    const hasCacheControl = blocks.some(block => Boolean(block.cache_control));
    if (!hasCacheControl && options.cache !== false && promptCacheEnabled() && totalLength >= 256) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (blocks[i].type === 'text' && typeof blocks[i].text === 'string') {
          blocks[i] = { ...blocks[i], cache_control: { type: 'ephemeral' } };
          break;
        }
      }
    }
    return blocks;
  }
  const text = String(prompt || '');
  const useCache = options.cache !== false && promptCacheEnabled() && text.length >= 256;
  if (!useCache) return text;
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}

export function buildCachedTextBlock(text, options = {}) {
  const body = String(text || '');
  const minTokens = options.minTokens ?? mergeUserCacheMinTokens();
  const useCache = options.cache !== false && promptCacheEnabled() && estimateTextTokens(body) >= minTokens;
  if (!useCache) {
    return [{ type: 'text', text: body }];
  }
  return [{ type: 'text', text: body, cache_control: { type: 'ephemeral' } }];
}

export function buildMergeUserMessageContent({ preamble, tract, contextNotes, segmentBlock, cacheSegments = true }) {
  let header = String(preamble || '');
  if (tract) header += `\n\n**Subject Tract:** ${tract}`;
  if (contextNotes) header += `\n\n**Additional Context:** ${contextNotes}`;
  header += '\n\n---\n\n';
  const segments = String(segmentBlock || '');
  if (!cacheSegments || !promptCacheEnabled()) {
    return `${header}${segments}`;
  }
  if (estimateTextTokens(segments) < mergeUserCacheMinTokens()) {
    return `${header}${segments}`;
  }
  return [
    { type: 'text', text: header },
    ...buildCachedTextBlock(segments, { minTokens: mergeUserCacheMinTokens() }),
  ];
}

// Pinned so a provider default cannot change how hard the model works.
export function defaultClaudeEffort(model) {
  return /^(anthropic\/)?claude-sonnet-5[-.]6$/.test(String(model || '')) ? 'medium' : undefined;
}

export function buildMessagesRequestBody({ model, maxTokens, system, messages, effort }) {
  const level = effort || defaultClaudeEffort(model);
  return {
    model,
    max_tokens: maxTokens,
    system: buildSystemParam(system),
    messages,
    ...(level ? { output_config: { effort: level } } : {}),
  };
}
