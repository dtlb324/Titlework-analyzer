import { createHash } from 'crypto';
import { computeRetryBackoff, extractRetryAfterMs } from './abstraction.js';
import { HELIUM_ID } from './gemini-request.js';
import { classifyProviderError } from './provider-error.js';
import { clampInt, createTimeoutSignal } from './config-utils.js';
import { invokeModel, isAnthropicModel, isGeminiModel, geminiApiKeyError, modelApiKeyError, shouldUseOpenRouter, sanitizeModelClientError } from './model-client.js';
import { buildMergeUserMessageContent } from './anthropic-request.js';
import { runWithConcurrency } from './concurrency.js';

const DEFAULT_FINAL_SYNTHESIS_MODEL = 'claude-sonnet-5-6';

export function resolveFinalSynthesisModel() {
  const configured = String(process.env.SYNTHESIS_MODEL || DEFAULT_FINAL_SYNTHESIS_MODEL).trim();
  if (isGeminiModel(configured) || /^google\/gemini-/i.test(configured) || /(?:^|\/)claude-haiku/i.test(configured)) {
    return DEFAULT_FINAL_SYNTHESIS_MODEL;
  }
  return configured || DEFAULT_FINAL_SYNTHESIS_MODEL;
}

const DEFAULT_PARTIAL_SYNTHESIS_MODEL_ID = HELIUM_ID;
const REMOVED_PARTIAL_SYNTHESIS_MODELS = new Set([
  'claude-haiku-4-5',
  'claude-3-5-haiku-20241022',
  'claude-3-5-haiku-latest',
]);

export function resolvePartialSynthesisModel() {
  const configured = String(process.env.SYNTHESIS_PARTIAL_MODEL || DEFAULT_PARTIAL_SYNTHESIS_MODEL_ID).trim();
  if (REMOVED_PARTIAL_SYNTHESIS_MODELS.has(configured) || /(?:^|\/)claude-haiku/i.test(configured)) {
    return DEFAULT_PARTIAL_SYNTHESIS_MODEL_ID;
  }
  if (!isGeminiModel(configured) && !/^google\/gemini-/i.test(configured)) {
    return DEFAULT_PARTIAL_SYNTHESIS_MODEL_ID;
  }
  return configured;
}

function defaultSynthesisBatchLimit() {
  const workflowBatch = clampInt(process.env.WORKFLOW_BATCH_LIMIT, 12, 1, 64);
  return clampInt(process.env.SYNTHESIS_BATCH_LIMIT, Math.min(4, workflowBatch), 1, 16);
}

export function resolveSynthesisBatchLimit(options = {}) {
  if (options.batchLimit != null) {
    return clampInt(options.batchLimit, defaultSynthesisBatchLimit(), 1, 16);
  }
  return defaultSynthesisBatchLimit();
}

const DEFAULT_SYNTHESIS_MAX_TOKENS = clampInt(process.env.SYNTHESIS_MAX_TOKENS, 8000, 256, 32000);
const DEFAULT_PARTIAL_MAX_TOKENS = clampInt(process.env.SYNTHESIS_PARTIAL_MAX_TOKENS, 5000, 512, 32000);
const DEFAULT_SYNTHESIS_CHUNK_SIZE = clampInt(process.env.SYNTHESIS_CHUNK_SIZE, 120, 1, 250);
const DEFAULT_BULK_SYNTHESIS_CHUNK_SIZE = 200;
const DEFAULT_BULK_JOB_MIN_ABSTRACTS = 100;
const SYNTHESIS_REPAIR_ENABLED = process.env.SYNTHESIS_REPAIR_ENABLED !== 'false';
const DEFAULT_REQUEST_ENVELOPE_SAFE_BYTES = clampInt(process.env.REQUEST_ENVELOPE_SAFE_BYTES, 12_000_000, 100_000, 20_000_000);
const DEFAULT_REQUEST_OVERHEAD_BYTES = clampInt(process.env.REQUEST_OVERHEAD_BYTES, 350_000, 0, 1_000_000);
const DEFAULT_MAX_ATTEMPTS = clampInt(process.env.SYNTHESIS_MAX_ATTEMPTS, 3, 1, 10);
const DEFAULT_FOLLOWUP_HISTORY_TURNS = clampInt(process.env.SYNTHESIS_FOLLOWUP_HISTORY_TURNS, 4, 0, 20);
const DEFAULT_UPSTREAM_TIMEOUT_MS = clampInt(process.env.SYNTHESIS_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, 240_000, 10_000, 300_000);
const DEFAULT_MERGE_LEASE_MS = clampInt(process.env.SYNTHESIS_MERGE_LEASE_MS || process.env.WORKFLOW_LEASE_MS, DEFAULT_UPSTREAM_TIMEOUT_MS + 60_000, 5_000, 600_000);
const DEFAULT_STALE_SYNTHESIS_LEASE_MS = clampInt(process.env.SYNTHESIS_STALE_LEASE_MS || process.env.WORKFLOW_STALE_LEASE_MS, DEFAULT_MERGE_LEASE_MS + 60_000, 5_000, 600_000);
const DEFAULT_SYNTHESIS_CONCURRENCY = clampInt(process.env.SYNTHESIS_CONCURRENCY || process.env.WORKFLOW_CONCURRENCY, 4, 1, 16);
const DEFAULT_MERGE_CONCURRENCY = clampInt(process.env.SYNTHESIS_MERGE_CONCURRENCY || process.env.WORKFLOW_CONCURRENCY, 4, 1, 8);
const DEFAULT_COMPACTION_MIN_SEGMENTS = 6;
const DEFAULT_COMPACTION_MIN_MERGE_TOKENS = 40_000;
const MIN_FINAL_OPINION_CHARS = 500;
const MIN_SEGMENT_SUMMARY_CHARS = 200;

export function summarizeSynthesisWarningFlags(warnings = []) {
  const text = (warnings || []).map(w => String(w)).join('\n');
  const flags = [];
  if (/repair_retry/i.test(text)) flags.push('repair_retry');
  if (/merge_tree_applied/i.test(text)) flags.push('merge_tree_applied');
  if (/merge_compaction_applied/i.test(text)) flags.push('merge_compaction_applied');
  if (/final_validation_failed/i.test(text)) flags.push('final_validation_failed');
  if (/segment_split|retry_wait/i.test(text)) flags.push('segment_split_or_retry');
  return flags;
}

export function buildSynthesisMetricsEvent(fields) {
  return { ...fields, ts: new Date().toISOString() };
}

export function synthesisStreamEnabled(options = {}) {
  if (options.streamFinalOpinion === true) return true;
  if (options.streamFinalOpinion === false) return false;
  return process.env.SYNTHESIS_STREAM_ENABLED === 'true';
}

export function synthesisCompactionEnabled(options = {}) {
  if (options.compactionEnabled === true) return true;
  if (options.compactionEnabled === false) return false;
  return process.env.SYNTHESIS_COMPACTION_ENABLED !== 'false';
}

export function resolveCompactionMinSegments() {
  return clampInt(process.env.SYNTHESIS_COMPACTION_MIN_SEGMENTS, DEFAULT_COMPACTION_MIN_SEGMENTS, 2, 64);
}

export function resolveCompactionMinMergeTokens() {
  return clampInt(process.env.SYNTHESIS_COMPACTION_MIN_MERGE_TOKENS, DEFAULT_COMPACTION_MIN_MERGE_TOKENS, 1024, 500_000);
}

export function shouldForceMultiSegmentPlanning(abstractCount) {
  if (process.env.SYNTHESIS_FORCE_SINGLE_PASS === 'true') return false;
  if (process.env.SYNTHESIS_LARGE_JOB_MULTI_SEGMENT !== 'true') return false;
  const bulkMin = clampInt(process.env.BULK_JOB_MIN_ABSTRACTS, DEFAULT_BULK_JOB_MIN_ABSTRACTS, 2, 400);
  return abstractCount >= bulkMin;
}

export function shouldCompactBeforeMerge({ segmentCount, mergeInputBytes, mergeInputTokens, compactionEnabled } = {}) {
  if (!synthesisCompactionEnabled({ compactionEnabled })) return false;
  if ((segmentCount || 0) >= resolveCompactionMinSegments()) return true;
  const tokens = Number.isFinite(Number(mergeInputTokens))
    ? Number(mergeInputTokens)
    : Math.ceil((mergeInputBytes || 0) / 4);
  return tokens >= resolveCompactionMinMergeTokens();
}

function createPreviewWriter(store, jobId, model, { planId, mergeWorkerId, degraded = false } = {}) {
  if (!store?.setSynthesisPreview || !jobId) {
    return {
      async begin() {},
      async flush() {},
      async complete() {},
      async discard() {},
    };
  }
  let buffer = '';
  let lastFlushAt = 0;
  const minFlushMs = 250;
  const isDegraded = Boolean(degraded);
  function warnPreviewError(stage, err) {
    logSynthesisMetrics({
      event: 'synthesis_preview_write_failed',
      jobId,
      stage,
      errorMessage: sanitizeErrorMessage(err),
    });
  }
  async function flush(force = false) {
    const now = Date.now();
    if (!force && now - lastFlushAt < minFlushMs) return;
    lastFlushAt = now;
    try {
      await store.setSynthesisPreview(jobId, {
        text: buffer,
        complete: false,
        degraded: isDegraded,
        bytesReceived: buffer.length,
        modelUsed: model,
        planId,
        mergeWorkerId,
      });
    } catch (err) {
      warnPreviewError('flush', err);
    }
  }
  return {
    async begin() {
      buffer = '';
      lastFlushAt = 0;
      try {
        if (store.clearSynthesisPreview) await store.clearSynthesisPreview(jobId, { planId, mergeWorkerId });
        await store.setSynthesisPreview(jobId, { text: '', complete: false, degraded: isDegraded, bytesReceived: 0, modelUsed: model, planId, mergeWorkerId });
      } catch (err) {
        warnPreviewError('begin', err);
      }
    },
    async onDelta(_delta, fullText) {
      buffer = fullText;
      await flush(false);
    },
    async complete(finalText = buffer) {
      try {
        buffer = finalText;
        const saved = await store.setSynthesisPreview(jobId, {
          text: buffer,
          complete: true,
          degraded: isDegraded,
          bytesReceived: buffer.length,
          modelUsed: model,
          planId,
          mergeWorkerId,
        });
        return saved?.complete && saved.text === buffer;
      } catch (err) {
        warnPreviewError('complete', err);
        return false;
      }
    },
    async discard() {
      try {
        if (store.clearSynthesisPreview) await store.clearSynthesisPreview(jobId, { planId, mergeWorkerId });
      } catch (err) {
        warnPreviewError('discard', err);
      }
    },
    get text() {
      return buffer;
    },
  };
}

export function logSynthesisMetrics(fields) {
  console.log(JSON.stringify(buildSynthesisMetricsEvent(fields)));
}

export const SYNTHESIS_PROMPT = `You are a Texas-licensed oil and gas title attorney with 30+ years of experience rendering Drilling Title Opinions and Division Order Title Opinions.

STRICT EXAMINER CONSTRAINT (do not deviate):
You are a strict title examiner. Do NOT infer that a legal obligation has been satisfied, released, or transferred unless you can cite the exact document title, recording date, and book/page number of the release or assignment. If a chain of events is missing a link (e.g. a mortgage with no recorded satisfaction), flag it as an UNRESOLVED TITLE GAP. Do NOT assume a resolution exists.

Synthesize the provided document abstracts into a complete title opinion analysis.

CRITICAL RULES:
1. Only use facts from the abstracts. Do NOT invent dates, parties, fractions, or recording references.
2. If an abstract flagged something as illegible or unclear, treat it as a curative item — do not guess.
3. Show fractional math terse-in-cell (e.g. "1/2 × 1/4 = 1/8"). No multi-paragraph derivations.
4. If the chain has gaps you cannot bridge, say so explicitly — do not fill gaps with assumptions.
5. Liens, mortgages, leases, and other encumbrances remain UNRELEASED until you can cite the release/satisfaction/assignment document in the abstracts. No exceptions.

READABILITY RULES (non-negotiable — the reader scans, doesn't read):
- Each table cell ≤ 80 characters. Move longer explanations to TITLE DEFECTS & CURATIVE REQUIREMENTS.
- Flags column = short uppercase code(s) only, comma-separated: GAP, OVERGRANT, AMBIG, ILLEGIBLE, CURATIVE-NEEDED, PARTIAL, UNRELEASED, or NONE. No prose.
- Running Balance cell = math result only (e.g. "Owner X: 1/8; Owner Y: 1/16"). No reasoning prose.
- Each defect's description ≤ 1 sentence. The reasoning belongs in the abstract — link by Source Doc.
- Cite source documents by the number in their heading, written "Doc 12". Put it at the end of the Recording Ref cell, e.g. "Vol 12, Pg 34 (Doc 12)", and in every Source Doc cell. Write each number out; never use a range.
- Do NOT repeat the same finding across multiple sections. Each finding has ONE authoritative location (Defects table); other sections reference it by defect number.

OUTPUT FORMAT (strict — tables where indicated, no narrative between sections):

## EXECUTIVE SUMMARY
- One sentence stating the reconciled mineral position at the top (e.g. "Mineral title to subject tract is X% reconciled; the remaining Y% is subject to Z material defects.").
- Bullet the 3-5 most material findings (overgrants, sovereign conflicts, missing roots), each in one line referencing a defect number.

## CHAIN OF TITLE
| # | Date | Doc Type | Recording Ref | Grantor | Grantee | Interest Conveyed | Running Balance | Flags |
One row per instrument, chronological. Running Balance = math only. Flags = short codes only.

## TITLE DEFECTS & CURATIVE REQUIREMENTS
| # | Defect | Curative Needed | Source Doc |
ENUMERATION RULE: one row per affected instrument, numbered (D1, D2, ...). Do NOT consolidate multiple instruments under a single defect category — even when several instruments share the same defect type (e.g. overgrants), list each one separately so the reader can match it to the specific document. Defect column ≤ 1 sentence. Curative column names the instrument type (Affidavit of Heirship, Stipulation of Interest, Release, Quitclaim, Correction Deed, etc.).

## FINAL OWNERSHIP DETERMINATION
| Owner | Reconciled Interest | Royalty/NPRI | Subject To |

ENUMERATION RULE: one row per named party in the chain. Do NOT use catch-all rows like "All other parties" — every grantor and grantee that appears in CHAIN OF TITLE must appear here with their reconciled position (which may be 0). Reconciled Interest applies Texas law (nemo dat, void-root, time-bar, statutes of limitations). Subject To = comma-separated defect numbers (e.g. "D2, D7"). Make a definitive call where the law is clear; don't hedge when the answer is knowable.

## OPINION QUALIFICATIONS
- Assumptions: list every assumption that affected your reasoning, one bullet per assumption.
- Illegible/unclear documents: list every illegible or unclear document individually, one bullet each, with Source Doc reference.
- Documents not in the chain: one bullet for every document that has no CHAIN OF TITLE row, e.g. "Doc 12: surface plat, no effect on minerals."
- Include verbatim: "This is an AI-assisted analytical aid. It is not a formal title opinion and should not be relied upon for drilling, leasing, division order, or any other action without verification by a licensed attorney in the state where the land lies."`;

export const PARTIAL_SYNTHESIS_PROMPT = `You are a Texas-licensed oil and gas title attorney synthesizing one segment of a larger chain of title.

STRICT EXAMINER CONSTRAINT: Do NOT infer that a lien, mortgage, lease, or other obligation has been satisfied, released, or transferred unless an explicit release/satisfaction/assignment document is in this batch — cite its title, recording date, and book/page in the Flags column. Otherwise mark the originating instrument with Flag "UNRESOLVED TITLE GAP" and record it in DEFECTS. Do NOT assume a resolution exists.

You will receive abstracts for a subset of documents from a full run. Produce a partial chain-of-title segment summary only.

OUTPUT FORMAT (strict — no preamble, intro, or prose between sections):

## CHAIN ROWS
| Date | Doc Type | Recording Ref | Grantor | Grantee | Interest Conveyed | Running Balance | Flags |
(one row per instrument; show fractional math in Interest Conveyed or Running Balance)

## DEFECTS
| Issue | Curative Needed | Source Doc |
(list every defect, gap, illegible flag, or manual-verify item; write "none" if empty)

## RUNNING BALANCE
| Owner/Interest | Mineral Balance | Notes |

Rules:
- Only use facts from the abstracts provided.
- Liens, mortgages, leases, and other encumbrances remain UNRELEASED until the release/satisfaction/assignment is cited from the abstracts. No exceptions.
- Do NOT produce a final ownership determination table — a later pass merges all segments.
- Cite source documents by the number in their heading, written "Doc 12". Put it at the end of the Recording Ref cell, e.g. "Vol 12, Pg 34 (Doc 12)", and in every Source Doc cell. Write each number out; never use a range.
- Give every document in this batch a CHAIN ROWS row, even when it has no effect on title.
- Do NOT add narrative paragraphs between table rows.
- Flag gaps explicitly instead of inventing links.`;

export const COMPACTION_SYNTHESIS_PROMPT = `You are compressing multiple partial chain-of-title segment summaries into one dense scaffold for a final title opinion merge.

You will receive N partial segment summaries. Merge them into a single compact scaffold preserving every chain row, defect, gap, fractional balance, and manual-verify flag.

OUTPUT FORMAT (strict — tables only, no preamble prose):

## CHAIN ROWS
| Date | Doc Type | Recording Ref | Grantor | Grantee | Interest Conveyed | Running Balance | Flags |

## DEFECTS
| Issue | Curative Needed | Source Doc |

## RUNNING BALANCE
| Owner/Interest | Mineral Balance | Notes |

Rules:
- Preserve all material facts from every segment, including every "Doc N" citation.
- Do NOT produce final ownership determination prose — Sonnet expands this scaffold later.
- Do NOT add narrative between rows.
- Flag unresolved gaps explicitly.`;

export const FOLLOWUP_PROMPT = SYNTHESIS_PROMPT;

export function getSynthesisConfig(overrides = {}) {
  const upstreamTimeoutMs = clampInt(process.env.SYNTHESIS_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS, 10_000, 300_000);
  const requestEnvelopeSafeBytes = clampInt(process.env.REQUEST_ENVELOPE_SAFE_BYTES, DEFAULT_REQUEST_ENVELOPE_SAFE_BYTES, 100_000, 20_000_000);
  const requestOverheadBytes = clampInt(process.env.REQUEST_OVERHEAD_BYTES, DEFAULT_REQUEST_OVERHEAD_BYTES, 0, 1_000_000);
  const concurrency = clampInt(process.env.SYNTHESIS_CONCURRENCY || process.env.WORKFLOW_CONCURRENCY, DEFAULT_SYNTHESIS_CONCURRENCY, 1, 16);
  const mergeConcurrency = clampInt(process.env.SYNTHESIS_MERGE_CONCURRENCY || process.env.WORKFLOW_CONCURRENCY, DEFAULT_MERGE_CONCURRENCY, 1, 8);
  return {
    model: overrides.model || resolveFinalSynthesisModel(),
    maxTokens: overrides.maxTokens || clampInt(process.env.SYNTHESIS_MAX_TOKENS, DEFAULT_SYNTHESIS_MAX_TOKENS, 256, 32000),
    chunkSize: overrides.chunkSize || clampInt(process.env.SYNTHESIS_CHUNK_SIZE, DEFAULT_SYNTHESIS_CHUNK_SIZE, 1, 250),
    partialModel: overrides.partialModel || resolvePartialSynthesisModel(),
    partialMaxTokens: overrides.partialMaxTokens || clampInt(process.env.SYNTHESIS_PARTIAL_MAX_TOKENS, DEFAULT_PARTIAL_MAX_TOKENS, 512, 32000),
    requestEnvelopeSafeBytes: overrides.requestEnvelopeSafeBytes || requestEnvelopeSafeBytes,
    requestOverheadBytes: overrides.requestOverheadBytes || requestOverheadBytes,
    maxAttempts: overrides.maxAttempts || clampInt(process.env.SYNTHESIS_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 1, 10),
    followupHistoryTurns: overrides.followupHistoryTurns !== undefined && Number.isFinite(Number(overrides.followupHistoryTurns))
      ? Math.max(0, Math.floor(Number(overrides.followupHistoryTurns)))
      : clampInt(process.env.SYNTHESIS_FOLLOWUP_HISTORY_TURNS, DEFAULT_FOLLOWUP_HISTORY_TURNS, 0, 20),
    upstreamTimeoutMs: overrides.upstreamTimeoutMs || upstreamTimeoutMs,
    concurrency: overrides.concurrency || concurrency,
    mergeConcurrency: overrides.mergeConcurrency || mergeConcurrency,
  };
}

export function getPartialSynthesisConfig(overrides = {}) {
  const base = getSynthesisConfig(overrides);
  return {
    ...base,
    model: overrides.partialModel || base.partialModel,
    maxTokens: overrides.partialMaxTokens || base.partialMaxTokens,
  };
}

export function effectiveSynthesisChunkSize(abstractCount, config = {}) {
  const resolved = getSynthesisConfig(config);

  const TARGET_OUTPUT_TOKENS_PER_DOC = 1000;
  const dynamicChunkSize = Math.max(1, Math.floor(resolved.maxTokens / TARGET_OUTPUT_TOKENS_PER_DOC));

  const explicitlySet = config.chunkSize != null || process.env.SYNTHESIS_CHUNK_SIZE;
  const baseChunkSize = explicitlySet ? resolved.chunkSize : dynamicChunkSize;

  const bulkMin = clampInt(process.env.BULK_JOB_MIN_ABSTRACTS, DEFAULT_BULK_JOB_MIN_ABSTRACTS, 2, 400);
  const bulkSize = clampInt(process.env.BULK_SYNTHESIS_CHUNK_SIZE, DEFAULT_BULK_SYNTHESIS_CHUNK_SIZE, 10, 250);
  if (abstractCount >= bulkMin) {
    return Math.max(baseChunkSize, bulkSize);
  }
  return baseChunkSize;
}

function utf8ByteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

export function totalAbstractsFromSegments(segments) {
  let total = 0;
  for (const seg of segments) {
    total += Math.max(0, (seg.endSequenceIndex ?? -1) - (seg.startSequenceIndex ?? 0) + 1);
  }
  return total || 0;
}

export function estimateRequestBytes(model, maxTokens, system, messages) {
  return utf8ByteLength(JSON.stringify({ model, max_tokens: maxTokens, system, messages }));
}

const SEGMENT_HEADING = /^(?:Segment \d+|Merged) \(Documents /;

function documentHeading(item, index) {
  if (!item.docNumber && SEGMENT_HEADING.test(item.filename)) return `### ${item.filename}`;
  return `### Document ${item.docNumber || index + 1}: ${item.filename}`;
}

export function buildAbstractInput(abstracts, tract, ctx, preamble) {
  let input = `${preamble}\n\n`;
  if (tract) input += `**Subject Tract:** ${tract}\n\n`;
  if (ctx) input += `**Additional Context:** ${ctx}\n\n`;
  input += '---\n\n';
  abstracts.forEach((d, i) => {
    input += `${documentHeading(d, i)}\n\n${d.abstract}\n\n---\n\n`;
  });
  return input;
}

function compareNullableNumber(a, b) {
  const aMissing = a == null;
  const bMissing = b == null;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return a - b;
}

export function groupAbstractsByDocument(abstracts) {
  const orderedGroups = [];
  const byId = new Map();

  for (const abstract of abstracts || []) {
    const key = abstract.documentId || abstract.chunkId || abstract.id;
    if (!key) continue;

    let group = byId.get(key);
    if (!group) {
      group = {
        id: key,
        documentId: abstract.documentId || null,
        filename: abstract.sourceFilename || abstract.filename || abstract.originalFilename || abstract.chunkId || key,
        chunks: [],
      };
      byId.set(key, group);
      orderedGroups.push(group);
    }

    group.chunks.push(abstract);
  }

  return orderedGroups.map(group => {
    const chunks = [...group.chunks].sort((a, b) => {
      const byOrder = compareNullableNumber(a.chunkOrder, b.chunkOrder);
      if (byOrder !== 0) return byOrder;
      const byPage = compareNullableNumber(a.pageStart, b.pageStart);
      if (byPage !== 0) return byPage;
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });

    if (chunks.length === 1) {
      return {
        id: group.id,
        documentId: group.documentId,
        filename: group.filename,
        abstract: chunks[0].abstract || chunks[0].abstractText || '',
        chunkIds: chunks.map(chunk => chunk.chunkId).filter(Boolean),
      };
    }

    const abstract = chunks
      .map((chunk, index) => {
        const text = chunk.abstract || chunk.abstractText || '';
        const range = chunk.pageStart != null && chunk.pageEnd != null
          ? `Pages ${chunk.pageStart}-${chunk.pageEnd}`
          : `Chunk ${chunk.chunkOrder != null ? chunk.chunkOrder + 1 : index + 1}`;
        return `**${range}:**\n\n${text}`;
      })
      .join('\n\n');

    return {
      id: group.id,
      documentId: group.documentId,
      filename: group.filename,
      abstract,
      chunkIds: chunks.map(chunk => chunk.chunkId).filter(Boolean),
    };
  });
}

export function buildSynthesisChunks(abstracts, tract, ctx, preamble, systemPrompt, configOverrides = {}) {
  const baseConfig = getSynthesisConfig(configOverrides);
  const config = {
    ...baseConfig,
    chunkSize: configOverrides.forceChunkSize != null
      ? clampInt(configOverrides.forceChunkSize, baseConfig.chunkSize, 1, 250)
      : effectiveSynthesisChunkSize(abstracts.length, configOverrides),
  };
  const estimateModel = systemPrompt === SYNTHESIS_PROMPT ? config.model : config.partialModel;
  const effectivePrompt = systemPrompt || SYNTHESIS_PROMPT;
  const baseInput = buildAbstractInput([], tract, ctx, preamble);
  const baseRequestBytes = estimateRequestBytes(
    estimateModel,
    config.maxTokens,
    effectivePrompt,
    [{ role: 'user', content: baseInput }],
  );
  const chunks = [];
  let current = [];
  let currentBytes = baseRequestBytes;
  for (const abstract of abstracts) {
    const entryText = `${documentHeading(abstract, current.length)}\n\n${abstract.abstract}\n\n---\n\n`;
    const entryBytes = utf8ByteLength(JSON.stringify(entryText)) - 2;
    const candidateBytes = currentBytes + entryBytes;
    if (current.length && (current.length >= config.chunkSize || candidateBytes > config.requestEnvelopeSafeBytes)) {
      chunks.push(current);
      current = [abstract];
      const firstEntry = `${documentHeading(abstract, 0)}\n\n${abstract.abstract}\n\n---\n\n`;
      currentBytes = baseRequestBytes + utf8ByteLength(JSON.stringify(firstEntry)) - 2;
    } else {
      current.push(abstract);
      currentBytes = candidateBytes;
    }
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function computePlanId({ jobId, tract, contextNotes, documentIds, abstractDigests }) {
  const hash = createHash('sha256');
  hash.update(String(jobId || ''));
  hash.update('|');
  hash.update(String(tract || ''));
  hash.update('|');
  hash.update(String(contextNotes || ''));
  hash.update('|');
  hash.update((documentIds || []).join(','));
  hash.update('|');
  hash.update((abstractDigests || []).join(','));
  return hash.digest('hex').slice(0, 32);
}

function computeAbstractDigest(item) {
  const hash = createHash('sha256');
  hash.update(String(item.documentId || item.chunkId || item.id || ''));
  hash.update('|');
  hash.update(String(item.abstract || item.abstractText || ''));
  return hash.digest('hex').slice(0, 16);
}

export function planSynthesisSegments(abstracts, tract, contextNotes, configOverrides = {}) {
  const preamble = `Below are ${abstracts.length} document abstracts. Synthesize into a complete title opinion.`;
  const baseConfig = getSynthesisConfig(configOverrides);
  const forceMultiSegment = shouldForceMultiSegmentPlanning(abstracts.length);
  const chunkLists = buildSynthesisChunks(
    abstracts,
    tract,
    contextNotes,
    preamble,
    SYNTHESIS_PROMPT,
    forceMultiSegment ? { ...configOverrides, forceChunkSize: baseConfig.chunkSize } : configOverrides,
  );
  let cursor = 0;
  const segments = chunkLists.map((chunk, index) => {
    const start = cursor;
    const end = cursor + chunk.length - 1;
    cursor = end + 1;
    const segmentInput = buildAbstractInput(
      chunk,
      tract,
      contextNotes,
      `Below are document abstracts ${start + 1}-${end + 1} of ${abstracts.length}. Produce a partial chain-of-title segment.`,
    );
    const segmentModel = chunkLists.length === 1 ? baseConfig.model : baseConfig.partialModel;
    const segmentMaxTokens = chunkLists.length === 1 ? baseConfig.maxTokens : baseConfig.partialMaxTokens;
    const segmentPrompt = chunkLists.length === 1 ? SYNTHESIS_PROMPT : PARTIAL_SYNTHESIS_PROMPT;
    const estimatedBytes = estimateRequestBytes(
      segmentModel,
      segmentMaxTokens,
      segmentPrompt,
      [{ role: 'user', content: segmentInput }],
    );
    return {
      segmentIndex: index,
      startSequenceIndex: start,
      endSequenceIndex: end,
      documentIds: chunk.map(item => item.documentId || item.chunkId || item.id),
      filenames: chunk.map(item => item.filename),
      estimatedBytes,
    };
  });
  return { segments, totalSegments: segments.length };
}

export function classifySynthesisError(err) {
  if (err?.code === 'recombine_retry_failed') return 'recombine_retry_failed';
  if (err?.code === 'paid_split_failed') return 'paid_split_failed';
  if (err?.code === 'lease_lost') return 'lease_lost';
  return classifyProviderError(err) || 'provider_error';
}

function sanitizeErrorMessage(err) {
  return sanitizeModelClientError(err);
}

function extractUsage(usage = {}) {
  return {
    inputTokens: Number.isInteger(usage.input_tokens) ? usage.input_tokens : Number.isInteger(usage.inputTokens) ? usage.inputTokens : null,
    outputTokens: Number.isInteger(usage.output_tokens) ? usage.output_tokens : Number.isInteger(usage.outputTokens) ? usage.outputTokens : null,
    cacheCreationInputTokens: Number.isInteger(usage.cache_creation_input_tokens)
      ? usage.cache_creation_input_tokens
      : Number.isInteger(usage.cacheCreationInputTokens) ? usage.cacheCreationInputTokens : null,
    cacheReadInputTokens: Number.isInteger(usage.cache_read_input_tokens)
      ? usage.cache_read_input_tokens
      : Number.isInteger(usage.cacheReadInputTokens) ? usage.cacheReadInputTokens : null,
  };
}

async function defaultModelClient(request) {
  const timeoutMs = request.upstreamTimeoutMs || DEFAULT_UPSTREAM_TIMEOUT_MS;
  const timeout = createTimeoutSignal(timeoutMs);
  try {
    return await invokeModel(request, {
      timeoutMs,
      createTimeoutSignal: () => timeout,
      stream: request.stream,
      onDelta: request.onDelta,
      onEvent: request.onEvent,
    });
  } finally {
    timeout.cleanup();
  }
}

function getModelClient(options) {
  return options.modelClient || globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ || globalThis.__TITLE_ANALYZER_MODEL_CLIENT__ || defaultModelClient;
}

function validateFinalOpinion(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'Final opinion is not a string.' };
  const trimmed = text.trim();
  if (trimmed.length < MIN_FINAL_OPINION_CHARS) return { ok: false, reason: 'Final opinion is too short.' };
  const lower = trimmed.toLowerCase();
  const requiredGroups = [
    ['chain of title', 'title chain'],
    ['final ownership', 'ownership determination', 'ownership conclusion', 'final mineral ownership'],
    ['opinion qualifications', 'qualifications', 'limitations and qualifications', 'assumptions and qualifications'],
  ];
  for (const group of requiredGroups) {
    if (!group.some(h => lower.includes(h))) {
      return { ok: false, reason: `Missing required section: ${group[0]}.` };
    }
  }
  return { ok: true };
}

function validateSegmentSummary(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'Segment summary is not a string.' };
  const trimmed = text.trim();
  if (trimmed.length < MIN_SEGMENT_SUMMARY_CHARS) return { ok: false, reason: 'Segment summary is too short.' };
  const lower = trimmed.toLowerCase();
  const hasChainContent = lower.includes('chain') || lower.includes('ownership') || lower.includes('grantor');
  const hasTableShape = trimmed.includes('|') && (lower.includes('running balance') || lower.includes('chain rows'));
  if (!hasChainContent && !hasTableShape) {
    return { ok: false, reason: 'Segment summary missing chain/ownership content.' };
  }
  return { ok: true };
}

function buildSegmentSummaryBlock(abstracts) {
  let block = '';
  abstracts.forEach((d, i) => {
    block += `${documentHeading(d, i)}\n\n${d.abstract}\n\n---\n\n`;
  });
  return block;
}

function buildSegmentMessages(abstracts, tract, ctx, preamble, options = {}) {
  if (options.cacheMergeSegments) {
    const content = buildMergeUserMessageContent({
      preamble,
      tract,
      contextNotes: ctx,
      segmentBlock: buildSegmentSummaryBlock(abstracts),
      cacheSegments: true,
    });
    return [{ role: 'user', content }];
  }
  return [{ role: 'user', content: buildAbstractInput(abstracts, tract, ctx, preamble) }];
}

function isTruncatedStopReason(stopReason) {
  return stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded';
}

function isContextWindowStop(err) {
  return err?.stopReason === 'model_context_window_exceeded';
}

async function callSynthesisModel({
  abstracts,
  tract,
  contextNotes,
  preamble,
  systemPrompt,
  config,
  options,
}) {
  const leaseGuard = options.leaseGuard || options.segmentLeaseGuard;
  if (leaseGuard) await leaseGuard();
  const messages = buildSegmentMessages(abstracts, tract, contextNotes, preamble, {
    cacheMergeSegments: Boolean(options.cacheMergeSegments),
  });
  const payloadBytes = estimateRequestBytes(config.model, config.maxTokens, systemPrompt, messages);
  if (payloadBytes > config.requestEnvelopeSafeBytes) {
    const err = new Error(`Synthesis request too large (${(payloadBytes / 1024 / 1024).toFixed(1)} MB).`);
    err.status = 413;
    throw err;
  }
  const shouldStream = Boolean(options.enableFinalStream)
    && synthesisStreamEnabled(options)
    && systemPrompt === SYNTHESIS_PROMPT
    && (isAnthropicModel(config.model) || shouldUseOpenRouter(config.model));
  const previewWriter = shouldStream
    ? (options.previewWriter || createPreviewWriter(options.store, options.jobId, config.model, options))
    : null;
  if (previewWriter?.begin) await previewWriter.begin();
  const started = Date.now();
  try {
    const response = await getModelClient(options)({
      model: config.model,
      maxTokens: config.maxTokens,
      system: systemPrompt,
      messages,
      payloadBytes,
      upstreamTimeoutMs: config.upstreamTimeoutMs,
      stream: shouldStream,
      onDelta: previewWriter ? (delta, fullText) => previewWriter.onDelta(delta, fullText) : undefined,
    });
    if (isTruncatedStopReason(response.stopReason)) {
      const err = new Error(`Model output was truncated (${response.stopReason}).`);
      err.code = 'output_truncated';
      err.stopReason = response.stopReason;
      err.usage = extractUsage(response.usage);
      throw err;
    }
    const previewSaved = await previewWriter?.complete?.(response.text || '');
    if (shouldStream && response.timeToFirstDeltaMs != null) {
      logSynthesisMetrics({
        event: 'synthesis_merge_stream_delta',
        jobId: options.jobId || null,
        timeToFirstDeltaMs: response.timeToFirstDeltaMs,
        outputBytes: (response.text || '').length,
      });
    }
    const usage = extractUsage(response.usage);
    if ((usage.cacheReadInputTokens || 0) > 0 || (usage.cacheCreationInputTokens || 0) > 0) {
      logSynthesisMetrics({
        event: 'synthesis_prompt_cache_usage',
        jobId: options.jobId || null,
        model: response.model || config.model,
        cacheReadInputTokens: usage.cacheReadInputTokens,
        cacheCreationInputTokens: usage.cacheCreationInputTokens,
        mergeCached: Boolean(options.cacheMergeSegments),
      });
    }
    return {
      text: response.text || '',
      model: response.model || config.model,
      usage,
      payloadBytes,
      latencyMs: Date.now() - started,
      streamed: shouldStream,
      previewSaved,
      timeToFirstDeltaMs: response.timeToFirstDeltaMs ?? null,
      stopReason: response.stopReason || null,
    };
  } catch (err) {
    if (previewWriter?.discard) {
      try { await previewWriter.discard(); } catch {}
    }
    throw err;
  }
}

async function synthesizeWithBinarySplit({
  abstracts,
  tract,
  contextNotes,
  preamble,
  systemPrompt,
  config,
  options,
  reason,
  truncationDepth = 0,
  recombineRecovery = null,
  priorUsage = {},
}) {
  if (abstracts.length <= 1) {
    return await callSynthesisModel({
      abstracts,
      tract,
      contextNotes,
      preamble,
      systemPrompt,
      config,
      options,
    });
  }
  const mid = Math.ceil(abstracts.length / 2);
  const left = abstracts.slice(0, mid);
  const right = abstracts.slice(mid);
  const splitPreamble = `${preamble}\n\nThis subset was split automatically because the original synthesis hit ${reason}. Produce a faithful partial chain-of-title segment.`;
  const halfRecovery = recombineRecovery?.mode === 'keep_halves' ? recombineRecovery : null;
  const halfConfig = (systemPrompt === SYNTHESIS_PROMPT && options.partialConfig)
    ? options.partialConfig
    : config;
  const halfOptions = { ...options, enableFinalStream: false, cacheMergeSegments: false };
  const failClosed = systemPrompt === SYNTHESIS_PROMPT && (reason === 'max_tokens' || reason === 'timeout');
  const closeIfPaid = err => {
    if (!failClosed || ['output_truncated', 'lease_lost'].includes(classifySynthesisError(err))) return err;
    const failed = new Error(`Split after a billed truncated opinion failed: ${sanitizeErrorMessage(err)}`);
    failed.code = 'paid_split_failed';
    return failed;
  };
  let leftResult;
  let rightResult;
  try {
    leftResult = await tryRecursiveSegment(left, tract, contextNotes, splitPreamble, PARTIAL_SYNTHESIS_PROMPT, halfConfig, halfOptions, truncationDepth, halfRecovery);
    rightResult = await tryRecursiveSegment(right, tract, contextNotes, splitPreamble, PARTIAL_SYNTHESIS_PROMPT, halfConfig, halfOptions, truncationDepth, halfRecovery);
  } catch (err) {
    throw closeIfPaid(err);
  }
  const splitLabel = (docs, offset) => docs[0].docNumber
    ? `Merged (Documents ${docs[0].docNumber}-${docs[docs.length - 1].docNumber})`
    : `Documents ${offset + 1}-${offset + docs.length} partial synthesis`;
  const mergeAbstracts = [
    { filename: splitLabel(left, 0), abstract: leftResult.text },
    { filename: splitLabel(right, left.length), abstract: rightResult.text },
  ];
  const recombineGoal = systemPrompt === SYNTHESIS_PROMPT
    ? 'one complete title opinion'
    : 'one coherent segment summary';
  const recombineRequest = {
    abstracts: mergeAbstracts,
    tract,
    contextNotes,
    preamble: `Merge these partial chain-of-title syntheses into ${recombineGoal}. Preserve all caveats, gaps, curative requirements, and fractional calculations.`,
    systemPrompt,
    config,
    options,
  };
  let merged;
  let truncatedUsage = {};
  let recoveryWarning = null;
  try {
    merged = await callSynthesisModel(recombineRequest);
  } catch (err) {
    if (classifySynthesisError(err) !== 'output_truncated' || !recombineRecovery || isContextWindowStop(err)) throw closeIfPaid(err);
    truncatedUsage = err.usage || {};
    if (recombineRecovery.mode === 'keep_halves') {
      if (![leftResult, rightResult].every(half => validateSegmentSummary(half.text).ok)) throw err;
      const label = docs => `${docs[0].filename} to ${docs[docs.length - 1].filename}`;
      const stitched = [[left, leftResult], [right, rightResult]]
        .map(([docs, half]) => `## Partial synthesis: ${label(docs)}\n\n${half.text}`)
        .join('\n\n');
      merged = {
        text: stitched,
        model: rightResult.model,
        usage: {},
        payloadBytes: Math.max(leftResult.payloadBytes || 0, rightResult.payloadBytes || 0),
        latencyMs: 0,
        stopReason: null,
      };
      recoveryWarning = 'segment_split_halves_kept';
    } else if (recombineRecovery.mode === 'retry_larger' && recombineRecovery.maxTokens > config.maxTokens) {
      try {
        merged = await callSynthesisModel({ ...recombineRequest, config: { ...config, maxTokens: recombineRecovery.maxTokens } });
      } catch (retryErr) {
        if (['output_truncated', 'lease_lost'].includes(classifySynthesisError(retryErr))) throw retryErr;
        const failed = new Error(`Recombine retry failed: ${sanitizeErrorMessage(retryErr)}`);
        failed.code = 'recombine_retry_failed';
        throw failed;
      }
      recoveryWarning = 'segment_split_recombine_retry';
    } else {
      throw err;
    }
  }
  const parts = [priorUsage, merged.usage, leftResult.usage, rightResult.usage, truncatedUsage];
  return {
    ...merged,
    usage: {
      inputTokens: parts.reduce((sum, usage) => sum + (usage.inputTokens || 0), 0),
      outputTokens: parts.reduce((sum, usage) => sum + (usage.outputTokens || 0), 0),
    },
    payloadBytes: merged.payloadBytes,
    latencyMs: merged.latencyMs + leftResult.latencyMs + rightResult.latencyMs,
    splitApplied: true,
    recoveryWarning,
  };
}

const MAX_TRUNCATION_SPLIT_DEPTH = 1;

export function finalMergeMaxTokens() {
  return clampInt(process.env.SYNTHESIS_MERGE_MAX_TOKENS, 16000, 1024, 32000);
}

async function tryRecursiveSegment(abstracts, tract, contextNotes, preamble, systemPrompt, config, options, truncationDepth = 0, recombineRecovery = null) {
  try {
    const result = await callSynthesisModel({
      abstracts,
      tract,
      contextNotes,
      preamble,
      systemPrompt,
      config,
      options,
    });
    return result;
  } catch (err) {
    const type = classifySynthesisError(err);
    if (abstracts.length > 1 && type === 'output_truncated' && !isContextWindowStop(err) && truncationDepth < MAX_TRUNCATION_SPLIT_DEPTH) {
      logSynthesisMetrics({
        event: 'synthesis_max_tokens_split',
        jobId: options.jobId || null,
        abstractCount: abstracts.length,
        maxTokens: config.maxTokens,
        outputTokens: err.usage?.outputTokens ?? null,
      });
      return await synthesizeWithBinarySplit({
        abstracts,
        tract,
        contextNotes,
        preamble,
        systemPrompt,
        config,
        options,
        reason: 'max_tokens',
        truncationDepth: truncationDepth + 1,
        recombineRecovery,
        priorUsage: err.usage || {},
      });
    }
    if (abstracts.length > 1 && (type === 'payload_too_large' || type === 'upstream_timeout')) {
      return await synthesizeWithBinarySplit({
        abstracts,
        tract,
        contextNotes,
        preamble,
        systemPrompt,
        config,
        options,
        reason: type === 'payload_too_large' ? 'request size' : 'timeout',
        truncationDepth,
        recombineRecovery,
      });
    }
    if (type === 'upstream_timeout' && systemPrompt === SYNTHESIS_PROMPT) err.paidOpinionTimeout = true;
    throw err;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function processSynthesisSegment(jobId, segment, abstracts, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to process synthesis segments.');
  const config = getSynthesisConfig(options.config || {});
  const isSinglePass = options.singlePass === true;
  const activeConfig = isSinglePass ? config : getPartialSynthesisConfig(options.config || {});
  const workerId = options.workerId || `wkr_${Math.random().toString(36).slice(2, 10)}`;
  const leaseMs = options.leaseMs || 120_000;
  const tract = options.tract || '';
  const contextNotes = options.contextNotes || '';

  const claimed = await store.claimSynthesisSegment(jobId, segment.id, { workerId, leaseMs });
  if (!claimed) {
    return { status: 'skipped', segmentId: segment.id };
  }
  const firstAttempt = Math.max(1, Number(claimed.attemptCount) || 1);
  if (firstAttempt > config.maxAttempts) {
    const failure = { errorType: 'max_attempts', errorMessage: 'Synthesis attempt limit exceeded.' };
    const updated = await store.markSynthesisSegmentFailed(jobId, segment.id, { ...failure, workerId });
    if (!updated) return { status: 'stale', segmentId: segment.id };
    return { status: 'failed', segmentId: segment.id, failure };
  }
  const callLeaseMs = Math.max(leaseMs, activeConfig.upstreamTimeoutMs + 60_000);
  const baseSegmentOptions = isSinglePass
    ? { ...options, partialConfig: getPartialSynthesisConfig(options.config || {}) }
    : options;
  const segmentOptions = store.renewSynthesisSegmentLease
    ? {
      ...baseSegmentOptions,
      async segmentLeaseGuard() {
        let renewed;
        try {
          renewed = await store.renewSynthesisSegmentLease(jobId, segment.id, { workerId, leaseMs: callLeaseMs });
        } catch (err) {
          logSynthesisMetrics({ event: 'synthesis_segment_lease_renew_failed', jobId, segmentId: segment.id, errorMessage: sanitizeErrorMessage(err) });
          return;
        }
        if (!renewed) {
          const lost = new Error('Synthesis segment lease was taken by another worker.');
          lost.code = 'lease_lost';
          throw lost;
        }
      },
    }
    : baseSegmentOptions;

  const byDocumentId = new Map(
    abstracts
      .filter(item => item.documentId)
      .map(item => [item.documentId, item]),
  );
  const byChunkId = new Map();
  for (const item of abstracts) {
    if (item.chunkId) byChunkId.set(item.chunkId, item);
    for (const chunkId of item.chunkIds || []) {
      byChunkId.set(chunkId, item);
    }
  }
  const seenAbstractKeys = new Set();
  const segmentAbstracts = [];
  for (const id of segment.documentIds || []) {
    const record = byDocumentId.get(id) || byChunkId.get(id);
    if (!record) continue;
    const recordKey = record.documentId || record.id || record.chunkId || (record.chunkIds || []).join('|') || id;
    if (seenAbstractKeys.has(recordKey)) continue;
    seenAbstractKeys.add(recordKey);
    const item = {
      filename: record.filename || record.originalFilename || record.documentId || record.chunkId,
      abstract: record.abstract || record.abstractText || '',
      docNumber: record.docNumber,
      documentId: record.documentId,
      chunkId: record.chunkId,
      chunkIds: record.chunkIds || (record.chunkId ? [record.chunkId] : []),
    };
    if (item.abstract.trim().length > 0) segmentAbstracts.push(item);
  }

  if (!segmentAbstracts.length) {
    const updated = await store.markSynthesisSegmentFailed(jobId, segment.id, {
      errorType: 'missing_abstracts',
      errorMessage: 'Segment has no abstracts available for synthesis.',
      workerId,
    });
    if (!updated) return { status: 'stale', segmentId: segment.id };
    return { status: 'failed', segmentId: segment.id, failure: { errorType: 'missing_abstracts' } };
  }

  const totalDocs = abstracts.length;
  const start = segment.startSequenceIndex + 1;
  const end = segment.endSequenceIndex + 1;
  const systemPrompt = isSinglePass ? SYNTHESIS_PROMPT : PARTIAL_SYNTHESIS_PROMPT;
  const preamble = isSinglePass
    ? `Below are ${totalDocs} document abstracts. Synthesize into a complete title opinion.`
    : `Below are document abstracts ${start}-${end} of ${totalDocs}. Produce a partial chain-of-title segment.`;

  const startedAt = Date.now();
  let lastError = null;
  for (let attempt = firstAttempt; attempt <= config.maxAttempts; attempt++) {
    let attemptsUsed = attempt;
    let repairAttempted = false;
    try {
      const recombineRecovery = isSinglePass
        ? { mode: 'retry_larger', maxTokens: finalMergeMaxTokens() }
        : { mode: 'keep_halves' };
      const result = await tryRecursiveSegment(segmentAbstracts, tract, contextNotes, preamble, systemPrompt, activeConfig, segmentOptions, 0, recombineRecovery);
      const validation = isSinglePass ? validateFinalOpinion(result.text) : validateSegmentSummary(result.text);
      const warnings = [];
      if (result.splitApplied) warnings.push('segment_split');
      if (result.recoveryWarning) warnings.push(result.recoveryWarning);
      if (!validation.ok && !result.splitApplied && attemptsUsed < config.maxAttempts && SYNTHESIS_REPAIR_ENABLED) {
        attemptsUsed += 1;
        attempt = attemptsUsed;
        repairAttempted = true;
        const repairAbstracts = segmentAbstracts;
        const repairPreamble = `${preamble}\n\nPrevious response was incomplete or missing required sections: ${validation.reason} Produce a complete response that includes every required section.`;
        const retry = await callSynthesisModel({
          abstracts: repairAbstracts,
          tract,
          contextNotes,
          preamble: repairPreamble,
          systemPrompt,
          config: activeConfig,
          options: segmentOptions,
        });
        const repairValidation = isSinglePass ? validateFinalOpinion(retry.text) : validateSegmentSummary(retry.text);
        if (repairValidation.ok) {
          const updated = await store.completeSynthesisSegment(jobId, segment.id, {
            summaryText: retry.text,
            modelUsed: retry.model,
            inputTokens: (result.usage.inputTokens || 0) + (retry.usage.inputTokens || 0),
            outputTokens: (result.usage.outputTokens || 0) + (retry.usage.outputTokens || 0),
            payloadBytes: retry.payloadBytes,
            latencyMs: (Date.now() - startedAt),
            warnings: [...warnings, 'repair_retry'],
            workerId,
          });
          if (!updated) return { status: 'stale', segmentId: segment.id };
          return { status: 'complete', segmentId: segment.id };
        }
      }
      if (!validation.ok) {
        const failure = {
          errorType: 'validation_failed',
          errorMessage: validation.reason,
          modelUsed: result.model || activeConfig.model,
          payloadBytes: result.payloadBytes,
          latencyMs: Date.now() - startedAt,
          workerId,
        };
        const paidRetryBlocked = isSinglePass && (result.splitApplied || repairAttempted || !SYNTHESIS_REPAIR_ENABLED);
        if (attemptsUsed < config.maxAttempts && !paidRetryBlocked && store.markSynthesisSegmentRetryWait) {
          const retryAtMs = Date.now() + computeRetryBackoff(attemptsUsed, 0);
          const updated = await store.markSynthesisSegmentRetryWait(jobId, segment.id, {
            ...failure,
            retryAtIso: new Date(retryAtMs).toISOString(),
            ...(repairAttempted ? { extraAttempts: 1 } : {}),
          });
          if (!updated) return { status: 'stale', segmentId: segment.id };
          return { status: 'retry_wait', segmentId: segment.id, failure };
        }
        const updated = await store.markSynthesisSegmentFailed(jobId, segment.id, failure);
        if (!updated) return { status: 'stale', segmentId: segment.id };
        return { status: 'failed', segmentId: segment.id, failure };
      }
      const updated = await store.completeSynthesisSegment(jobId, segment.id, {
        summaryText: result.text,
        modelUsed: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        payloadBytes: result.payloadBytes,
        latencyMs: Date.now() - startedAt,
        warnings,
        workerId,
      });
      if (!updated) return { status: 'stale', segmentId: segment.id };
      return { status: 'complete', segmentId: segment.id };
    } catch (err) {
      if (classifySynthesisError(err) === 'lease_lost') return { status: 'stale', segmentId: segment.id };
      lastError = err;
      const errorType = classifySynthesisError(err);
      const paidRetryBlocked = isSinglePass && (repairAttempted || err?.paidOpinionTimeout === true);
      const isRetryable = !paidRetryBlocked && ['rate_limit', 'upstream_timeout', 'provider_error'].includes(errorType);
      const failure = {
        errorType,
        errorMessage: sanitizeErrorMessage(err),
        modelUsed: activeConfig.model,
        latencyMs: Date.now() - startedAt,
      };
      if (isRetryable && attemptsUsed < config.maxAttempts && store.markSynthesisSegmentRetryWait) {
        const retryAtMs = Date.now() + computeRetryBackoff(attemptsUsed, extractRetryAfterMs(err));
        const updated = await store.markSynthesisSegmentRetryWait(jobId, segment.id, {
          ...failure,
          retryAtIso: new Date(retryAtMs).toISOString(),
          workerId,
          ...(repairAttempted ? { extraAttempts: 1 } : {}),
        });
        if (!updated) return { status: 'stale', segmentId: segment.id };
        return { status: 'retry_wait', segmentId: segment.id, failure };
      }
      if (!isRetryable || attemptsUsed >= config.maxAttempts) {
        const updated = await store.markSynthesisSegmentFailed(jobId, segment.id, { ...failure, workerId });
        if (!updated) return { status: 'stale', segmentId: segment.id };
        return { status: 'failed', segmentId: segment.id, failure };
      }
      await sleep(computeRetryBackoff(attemptsUsed, extractRetryAfterMs(err)));
    }
  }
  return { status: 'failed', segmentId: segment.id, failure: { errorType: 'unknown', errorMessage: sanitizeErrorMessage(lastError) } };
}

function fitsRequestBudget(abstracts, tract, contextNotes, preamble, systemPrompt, config, options = {}) {
  const messages = buildSegmentMessages(abstracts, tract, contextNotes, preamble, {
    cacheMergeSegments: Boolean(options.cacheMergeSegments),
  });
  const bytes = estimateRequestBytes(config.model, config.maxTokens, systemPrompt, messages);
  return { fits: bytes <= config.requestEnvelopeSafeBytes, bytes };
}

async function compactSegmentSummariesForMerge({
  segmentSummaries,
  totalAbstracts,
  tract,
  contextNotes,
  partialConfig,
  finalConfig,
  options,
  tokensAccum,
}) {
  const mergeAbstracts = segmentSummaries.map(summary => ({
    filename: `Segment ${summary.segmentIndex + 1} (Documents ${summary.startSequenceIndex + 1}-${summary.endSequenceIndex + 1})`,
    abstract: summary.summaryText,
  }));
  const preamble = `Below are ${segmentSummaries.length} partial chain-of-title segments covering all ${totalAbstracts} documents. Compact them into one dense scaffold for final title opinion merge.`;
  const result = await callSynthesisModel({
    abstracts: mergeAbstracts,
    tract,
    contextNotes,
    preamble,
    systemPrompt: COMPACTION_SYNTHESIS_PROMPT,
    config: { ...partialConfig, maxTokens: Math.max(partialConfig.maxTokens, finalConfig?.maxTokens || 0) },
    options: {
      ...options,
      enableFinalStream: false,
      cacheMergeSegments: false,
    },
  });
  tokensAccum.inputTokens += result.usage.inputTokens || 0;
  tokensAccum.outputTokens += result.usage.outputTokens || 0;
  const first = segmentSummaries[0];
  const last = segmentSummaries[segmentSummaries.length - 1];
  return [{
    segmentIndex: 0,
    startSequenceIndex: first?.startSequenceIndex ?? 0,
    endSequenceIndex: last?.endSequenceIndex ?? Math.max(0, totalAbstracts - 1),
    summaryText: result.text,
  }];
}

async function mergeSegmentsIntoOpinion({
  segmentSummaries,
  totalAbstracts,
  tract,
  contextNotes,
  config,
  partialConfig,
  options,
  warningsAccum,
  tokensAccum,
}) {
  const partial = partialConfig || getPartialSynthesisConfig(config || {});
  const finalConfig = {
    ...(config || getSynthesisConfig()),
    maxTokens: finalMergeMaxTokens(),
  };
  let workingSummaries = segmentSummaries;
  const mergeAbstractsPreview = workingSummaries.map(summary => ({
    filename: `Segment ${summary.segmentIndex + 1} (Documents ${summary.startSequenceIndex + 1}-${summary.endSequenceIndex + 1})`,
    abstract: summary.summaryText,
  }));
  const preamble = `Below are ${workingSummaries.length} partial chain-of-title segments covering all ${totalAbstracts} documents. Merge them into one complete title opinion.`;
  let fit = fitsRequestBudget(mergeAbstractsPreview, tract, contextNotes, preamble, SYNTHESIS_PROMPT, finalConfig, {
    cacheMergeSegments: true,
  });
  const compactionConfig = {
    ...partial,
    maxTokens: Math.max(partial.maxTokens, finalConfig.maxTokens),
  };
  const compactionPreamble = `Below are ${workingSummaries.length} partial chain-of-title segments covering all ${totalAbstracts} documents. Compact them into one dense scaffold for final title opinion merge.`;
  const compactionFits = fit.fits && fitsRequestBudget(
    mergeAbstractsPreview,
    tract,
    contextNotes,
    compactionPreamble,
    COMPACTION_SYNTHESIS_PROMPT,
    compactionConfig,
    { cacheMergeSegments: false },
  ).fits;
  if (compactionFits && shouldCompactBeforeMerge({
    segmentCount: workingSummaries.length,
    mergeInputBytes: fit.bytes,
    compactionEnabled: options?.compactionEnabled,
  })) {
    logSynthesisMetrics({
      event: 'synthesis_merge_compaction_start',
      jobId: options.jobId || null,
      segmentCount: workingSummaries.length,
      mergeInputBytes: fit.bytes,
    });
    let compacted = null;
    let skipReason = null;
    try {
      compacted = await compactSegmentSummariesForMerge({
        segmentSummaries: workingSummaries,
        totalAbstracts,
        tract,
        contextNotes,
        partialConfig: partial,
        finalConfig,
        options,
        tokensAccum,
      });
      const validation = validateSegmentSummary(compacted[0]?.summaryText);
      if (!validation.ok) skipReason = `invalid_output: ${validation.reason}`;
    } catch (err) {
      if (classifySynthesisError(err) === 'lease_lost') throw err;
      skipReason = classifySynthesisError(err);
    }
    if (skipReason) {
      warningsAccum.push(`merge_compaction_skipped: ${skipReason}`);
      logSynthesisMetrics({ event: 'synthesis_merge_compaction_skipped', jobId: options.jobId || null, reason: skipReason });
    } else {
      warningsAccum.push('merge_compaction_applied');
      workingSummaries = compacted;
      fit = fitsRequestBudget(
        workingSummaries.map(summary => ({
          filename: `Segment ${summary.segmentIndex + 1} (Documents ${summary.startSequenceIndex + 1}-${summary.endSequenceIndex + 1})`,
          abstract: summary.summaryText,
        })),
        tract,
        contextNotes,
        `Below are ${workingSummaries.length} compacted partial chain-of-title segment(s) covering all ${totalAbstracts} documents. Merge them into one complete title opinion.`,
        SYNTHESIS_PROMPT,
        finalConfig,
        { cacheMergeSegments: true },
      );
    }
  }
  const mergeAbstracts = workingSummaries.map(summary => ({
    filename: `Segment ${summary.segmentIndex + 1} (Documents ${summary.startSequenceIndex + 1}-${summary.endSequenceIndex + 1})`,
    abstract: summary.summaryText,
  }));
  const mergePreamble = workingSummaries.length === segmentSummaries.length
    ? preamble
    : `Below are ${workingSummaries.length} compacted partial chain-of-title segment(s) covering all ${totalAbstracts} documents. Merge them into one complete title opinion.`;
  if (!fit.fits && mergeAbstracts.length > 2) {
    warningsAccum.push('merge_tree_applied');
    let working = workingSummaries.map((summary, idx) => ({
      filename: `Segment ${summary.segmentIndex + 1} (Documents ${summary.startSequenceIndex + 1}-${summary.endSequenceIndex + 1})`,
      abstract: summary.summaryText,
      segmentRange: [summary.startSequenceIndex, summary.endSequenceIndex],
      index: idx,
    }));
    while (working.length > 2) {
      const pairSlots = [];
      for (let i = 0; i < working.length; i += 2) {
        pairSlots.push({
          slot: i / 2,
          left: working[i],
          right: working[i + 1] || null,
        });
      }
      const next = new Array(pairSlots.length);
      const mergePairs = pairSlots.filter(slot => slot.right);
      const mergedNodes = await runWithConcurrency(mergePairs, finalConfig.mergeConcurrency, async slot => {
        const { left, right } = slot;
        const pair = [
          { filename: left.filename, abstract: left.abstract },
          { filename: right.filename, abstract: right.abstract },
        ];
        const partialPreamble = `Merge these two adjacent partial chain-of-title segments into one consolidated segment summary. Preserve every defect, gap, and fractional balance.`;
        const result = await tryRecursiveSegment(
          pair,
          tract,
          contextNotes,
          partialPreamble,
          PARTIAL_SYNTHESIS_PROMPT,
          partial,
          options,
        );
        tokensAccum.inputTokens += result.usage.inputTokens || 0;
        tokensAccum.outputTokens += result.usage.outputTokens || 0;
        return {
          slot: slot.slot,
          node: {
            filename: `Merged (Documents ${left.segmentRange[0] + 1}-${right.segmentRange[1] + 1})`,
            abstract: result.text,
            segmentRange: [left.segmentRange[0], right.segmentRange[1]],
          },
        };
      });
      for (const slot of pairSlots) {
        if (!slot.right) next[slot.slot] = slot.left;
      }
      for (const result of mergedNodes) {
        if (result?.status === 'error') throw result.error;
        next[result.slot] = result.node;
      }
      working = next;
    }
    const mergedPair = working.map(item => ({ filename: item.filename, abstract: item.abstract }));
    const merged = await tryRecursiveSegment(
      mergedPair,
      tract,
      contextNotes,
      mergePreamble,
      SYNTHESIS_PROMPT,
      finalConfig,
      {
        ...options,
        partialConfig: partial,
        enableFinalStream: true,
        cacheMergeSegments: true,
        jobId: options.jobId,
      },
    );
    tokensAccum.inputTokens += merged.usage.inputTokens || 0;
    tokensAccum.outputTokens += merged.usage.outputTokens || 0;
    return {
      text: merged.text,
      model: merged.model,
      payloadBytes: merged.payloadBytes,
      latencyMs: merged.latencyMs,
      previewSaved: merged.previewSaved,
      streamed: Boolean(merged.streamed),
      timeToFirstDeltaMs: merged.timeToFirstDeltaMs ?? null,
    };
  }
  const result = await tryRecursiveSegment(
    mergeAbstracts,
    tract,
    contextNotes,
    mergePreamble,
    SYNTHESIS_PROMPT,
    finalConfig,
    {
      ...options,
      partialConfig: partial,
      enableFinalStream: true,
      cacheMergeSegments: true,
      jobId: options.jobId,
    },
  );
  tokensAccum.inputTokens += result.usage.inputTokens || 0;
  tokensAccum.outputTokens += result.usage.outputTokens || 0;
  return {
    text: result.text,
    model: result.model,
    payloadBytes: result.payloadBytes,
    latencyMs: result.latencyMs,
    previewSaved: result.previewSaved,
    streamed: Boolean(result.streamed),
    timeToFirstDeltaMs: result.timeToFirstDeltaMs ?? null,
  };
}

export async function planJobSynthesis(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to plan synthesis.');
  const job = await store.getJob(jobId);
  if (!job) {
    const err = new Error('Job not found.');
    err.statusCode = 404;
    throw err;
  }
  if (job.status === 'canceled' || job.status === 'complete') {
    const err = new Error(job.status === 'canceled' ? 'Job has been canceled.' : 'Job is already complete.');
    err.statusCode = 409;
    throw err;
  }
  if (store.getAbstractionStatus) {
    const abstractionStatus = await store.getAbstractionStatus(jobId);
    const blockers = (abstractionStatus?.pending || 0) + (abstractionStatus?.processing || 0) + (abstractionStatus?.retry_wait || 0);
    if (blockers > 0) {
      const err = new Error('Synthesis cannot start until all abstraction chunks are completed or failed.');
      err.statusCode = 409;
      throw err;
    }
  } else if (store.listChunks) {
    const chunks = await store.listChunks(jobId);
    const blockers = chunks.filter(chunk => ['pending', 'processing', 'retry_wait'].includes(chunk.abstractionStatus || 'pending'));
    if (blockers.length) {
      const err = new Error('Synthesis cannot start until all abstraction chunks are completed or failed.');
      err.statusCode = 409;
      throw err;
    }
  }
  const abstracts = await store.listDocumentAbstracts(jobId);
  const normalizedAbstracts = abstracts
    .filter(item => (item.abstractText || item.abstract || '').trim().length > 0)
    .map(item => ({
      id: item.id,
      chunkId: item.chunkId,
      documentId: item.documentId,
      chunkOrder: item.chunkOrder,
      pageStart: item.pageStart,
      pageEnd: item.pageEnd,
      createdAt: item.createdAt,
      filename: item.sourceFilename || item.originalFilename || item.filename || item.chunkId,
      originalFilename: item.originalFilename,
      sourceFilename: item.sourceFilename,
      abstract: item.abstractText || item.abstract || '',
    }));
  const orderedAbstracts = groupAbstractsByDocument(normalizedAbstracts)
    .map((item, index) => ({ ...item, docNumber: index + 1 }));
  if (!orderedAbstracts.length) {
    const err = new Error('No abstracts available for synthesis.');
    err.statusCode = 409;
    throw err;
  }
  const planId = computePlanId({
    jobId,
    tract: job.subjectTract || options.tract || '',
    contextNotes: job.contextNotes || options.contextNotes || '',
    documentIds: orderedAbstracts.map(item => item.documentId || item.id),
    abstractDigests: orderedAbstracts.map(computeAbstractDigest),
  });

  const existingPlanId = await store.getCurrentSynthesisPlanId(jobId);
  let plan = null;
  if (existingPlanId === planId) {
    const existingSegments = await store.listSynthesisSegments(jobId, planId);
    if (existingSegments.length) {
      plan = { planId, segments: existingSegments };
    }
  }
  if (!plan) {
    const { segments } = planSynthesisSegments(
      orderedAbstracts,
      job.subjectTract || options.tract || '',
      job.contextNotes || options.contextNotes || '',
      options.config || {},
    );
    plan = await store.saveSynthesisPlan(jobId, { planId, segments });
  }
  return { plan, abstracts: orderedAbstracts, job };
}

export async function tryRecoverMergePreview(store, jobId, config, { allowDegraded = false } = {}) {
  if (!store?.getSynthesisPreview || !jobId) return null;
  const preview = await store.getSynthesisPreview(jobId);
  if (!preview?.complete) return null;
  if (preview.degraded && !allowDegraded) return null;
  const text = preview.text || '';
  if (!validateFinalOpinion(text).ok) return null;
  return {
    text,
    model: preview.modelUsed || config.model,
    payloadBytes: Buffer.byteLength(text, 'utf8'),
    streamed: false,
    timeToFirstDeltaMs: null,
    recovered: true,
  };
}

async function runOrRecoverMerge(mergeArgs) {
  const store = mergeArgs.options?.store;
  const jobId = mergeArgs.options?.jobId;
  const recovered = await tryRecoverMergePreview(store, jobId, mergeArgs.config, {
    allowDegraded: Boolean(mergeArgs.options?.degraded),
  });
  if (recovered) {
    if (Array.isArray(mergeArgs.warningsAccum)) {
      mergeArgs.warningsAccum.push('merge_recovered: reused completed merge preview from an interrupted attempt');
    }
    logSynthesisMetrics({ event: 'synthesis_merge_recovered', jobId, payloadBytes: recovered.payloadBytes });
    return recovered;
  }
  if (store?.beginPaidMerge && !await store.beginPaidMerge(jobId, mergeArgs.options.planId, mergeArgs.options.mergeWorkerId)) {
    throw new Error('Merge already attempted or ownership changed. No complete preview is available to recover.');
  }
  return mergeSegmentsIntoOpinion(mergeArgs);
}

export async function processSynthesisJob(jobId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required to process synthesis.');
  const config = getSynthesisConfig(options.config || {});
  const startedAt = Date.now();
  const budgetMs = options.budgetMs || 45_000;
  const deadline = startedAt + budgetMs;
  const mergeWorkerId = options.workerId || `wkr_merge_${Math.random().toString(36).slice(2, 10)}`;

  if (store.resetStaleSynthesisSegments) {
    await store.resetStaleSynthesisSegments(jobId, options.staleLeaseMs || DEFAULT_STALE_SYNTHESIS_LEASE_MS);
  }

  const planResult = await planJobSynthesis(jobId, options);
  const { plan, abstracts, job } = planResult;
  const planId = plan.planId;
  const singlePass = plan.segments.length === 1;
  let completedInBatch = 0;
  let failedInBatch = 0;
  let retryInBatch = 0;
  let lastError = null;

  while (Date.now() < deadline && !options.signal?.aborted) {
    let currentJob = await store.getJob(jobId);
    if (currentJob?.status === 'canceled') break;
    const ready = await store.listReadySynthesisSegments(
      jobId,
      planId,
      resolveSynthesisBatchLimit(options),
    );
    if (!ready.length) break;
    const segmentResults = await runWithConcurrency(ready, config.concurrency, async segment => {
      if (options.signal?.aborted) {
        return { status: 'skipped', segmentId: segment.id, reason: 'aborted' };
      }
      if (Date.now() >= deadline) {
        return { status: 'skipped', segmentId: segment.id, reason: 'deadline' };
      }
      const admissionJob = await store.getJob(jobId);
      if (!admissionJob || admissionJob.status === 'canceled') {
        return { status: 'skipped', segmentId: segment.id, reason: 'canceled' };
      }
      return await processSynthesisSegment(jobId, segment, abstracts, {
        ...options,
        store,
        config,
        tract: job.subjectTract || options.tract || '',
        contextNotes: job.contextNotes || options.contextNotes || '',
        singlePass,
      });
    });
    currentJob = await store.getJob(jobId);
    let anyClaimed = false;
    let hadError = false;
    for (const result of segmentResults) {
      if (!result || result.status === 'skipped' || result.status === 'stale') continue;
      if (result.status === 'error') {
        hadError = true;
        lastError = { errorType: classifySynthesisError(result.error), errorMessage: sanitizeErrorMessage(result.error) };
        continue;
      }
      anyClaimed = true;
      if (result.status === 'complete') completedInBatch += 1;
      else if (result.status === 'failed') { failedInBatch += 1; lastError = result.failure; }
      else if (result.status === 'retry_wait') { retryInBatch += 1; lastError = result.failure; }
    }
    if (currentJob?.status === 'canceled') break;
    if (!anyClaimed || hadError) break;
  }

  const refreshedSegments = await store.listSynthesisSegments(jobId, planId);
  const completedSegments = refreshedSegments.filter(s => s.status === 'complete');
  const failedSegments = refreshedSegments.filter(s => s.status === 'failed');
  const stillPending = refreshedSegments.filter(s => ['pending', 'processing', 'retry_wait'].includes(s.status));

  const storedResult = store.getJobResult ? await store.getJobResult(jobId) : null;
  const existingResult = storedResult?.planId === planId ? storedResult : null;
  const tract = job.subjectTract || options.tract || '';
  const contextNotes = job.contextNotes || options.contextNotes || '';

  let result = existingResult || null;
  const reviewWarnings = abstractReviewWarnings(abstracts);
  let failedDocumentRefs = null;
  async function failedDocumentsForMerge() {
    if (!failedDocumentRefs) failedDocumentRefs = await collectFailedDocuments(store, jobId);
    return failedDocumentRefs;
  }
  let splitDegradationWarningRefs = null;
  async function splitDegradationWarningsForMerge() {
    if (!splitDegradationWarningRefs) splitDegradationWarningRefs = await collectSplitDegradationWarnings(store, jobId);
    return splitDegradationWarningRefs;
  }
  async function appendResultWarnings(warnings) {
    const splitWarnings = await splitDegradationWarningsForMerge();
    for (const warning of [...reviewWarnings, ...splitWarnings]) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
    return warnings;
  }
  let mergeRanInThisBatch = false;
  let mergeClaimBlocked = false;
  let lastMergeStreamMeta = null;
  async function claimFinalWriter() {
    if (!store.claimSynthesisMerge) return { workerId: null };
    const claim = await store.claimSynthesisMerge(jobId, planId, { workerId: mergeWorkerId, leaseMs: options.mergeLeaseMs || DEFAULT_MERGE_LEASE_MS });
    if (!claim) {
      mergeClaimBlocked = true;
      return null;
    }
    return claim;
  }
  const mergeCallLeaseMs = Math.max(options.mergeLeaseMs || DEFAULT_MERGE_LEASE_MS, config.upstreamTimeoutMs + 60_000);
  function buildMergeLeaseGuard(mergeClaim) {
    if (!store.renewSynthesisMergeLease || !mergeClaim?.workerId) return undefined;
    return async function mergeLeaseGuard() {
      let renewed;
      try {
        renewed = await store.renewSynthesisMergeLease(jobId, planId, {
          workerId: mergeClaim.workerId,
          leaseMs: mergeCallLeaseMs,
        });
      } catch (err) {
        logSynthesisMetrics({
          event: 'synthesis_merge_lease_renew_failed',
          jobId,
          errorMessage: sanitizeErrorMessage(err),
        });
        return;
      }
      if (!renewed) {
        const lost = new Error('Synthesis merge lease was taken by another worker or job was canceled.');
        lost.code = 'lease_lost';
        throw lost;
      }
    };
  }
  const mergeGateJob = await store.getJob(jobId);
  const mergeCanceled = mergeGateJob?.status === 'canceled' || Boolean(options.signal?.aborted);
  if (!mergeCanceled && !existingResult && completedSegments.length === refreshedSegments.length && refreshedSegments.length > 0) {
    await failedDocumentsForMerge();
    const mergeClaim = await claimFinalWriter();
    if (!mergeClaim) {
    } else if (singlePass) {
      const onlySummary = completedSegments[0];
      const validation = validateFinalOpinion(onlySummary.summaryText || '');
      const opinionWarnings = segmentResultWarnings(onlySummary);
      if (!validation.ok) opinionWarnings.push(`final_validation_failed: ${validation.reason}`);
      const failedDocs = await failedDocumentsForMerge();
      if (failedDocs.length) opinionWarnings.push(`${failedDocs.length} document abstract(s) excluded due to abstraction failure.`);
      const uncited = validation.ok ? documentCoverageWarnings(abstracts, onlySummary.summaryText) : [];
      opinionWarnings.push(...uncited);
      if (validation.ok) opinionWarnings.push(...opinionConflictWarnings(abstracts, onlySummary.summaryText));
      await appendResultWarnings(opinionWarnings);
      const status = !validation.ok ? 'failed' : failedDocs.length || uncited.length ? 'partial_failed' : 'complete';
      const resultPayload = {
        planId,
        status,
        finalTitleOpinion: validation.ok ? (onlySummary.summaryText || '') : '',
        warnings: opinionWarnings,
        failedDocuments: failedDocs,
        modelUsed: onlySummary.modelUsed || config.model,
        inputTokens: onlySummary.inputTokens || 0,
        outputTokens: onlySummary.outputTokens || 0,
        payloadBytes: onlySummary.payloadBytes || 0,
        synthesisDurationMs: Date.now() - startedAt,
        mergeWorkerId: mergeClaim.workerId,
      };
      result = await store.saveJobResult(jobId, resultPayload);
      mergeRanInThisBatch = Boolean(result);
    } else {
      const warningsAccum = [];
      const tokensAccum = { inputTokens: 0, outputTokens: 0 };
      completedSegments.forEach(segment => {
        tokensAccum.inputTokens += segment.inputTokens || 0;
        tokensAccum.outputTokens += segment.outputTokens || 0;
        warningsAccum.push(...segmentResultWarnings(segment));
      });
      let recoverablePreview = false;
      try {
        const merged = await runOrRecoverMerge({
          segmentSummaries: completedSegments.sort((a, b) => a.segmentIndex - b.segmentIndex),
          totalAbstracts: abstracts.length,
          tract,
          contextNotes,
          config,
          partialConfig: getPartialSynthesisConfig(options.config || {}),
          options: {
            ...options,
            store,
            jobId,
            planId,
            mergeWorkerId: mergeClaim.workerId,
            degraded: false,
            leaseGuard: buildMergeLeaseGuard(mergeClaim),
          },
          warningsAccum,
          tokensAccum,
        });
        const validation = validateFinalOpinion(merged.text);
        if (!validation.ok) {
          warningsAccum.push(`final_validation_failed: ${validation.reason}`);
          if (store.clearSynthesisPreview) await store.clearSynthesisPreview(jobId, { planId, mergeWorkerId: mergeClaim.workerId });
        }
        recoverablePreview = validation.ok && Boolean(merged.previewSaved || merged.recovered);
        lastMergeStreamMeta = { streamed: merged.streamed, timeToFirstDeltaMs: merged.timeToFirstDeltaMs };
        const failedDocs = await failedDocumentsForMerge();
        if (failedDocs.length) warningsAccum.push(`${failedDocs.length} document abstract(s) excluded due to abstraction failure.`);
        const uncited = validation.ok ? documentCoverageWarnings(abstracts, merged.text) : [];
        warningsAccum.push(...uncited);
        if (validation.ok) warningsAccum.push(...opinionConflictWarnings(abstracts, merged.text));
        await appendResultWarnings(warningsAccum);
        const status = !validation.ok ? 'failed' : failedDocs.length || uncited.length ? 'partial_failed' : 'complete';
        const resultPayload = {
          planId,
          status,
          finalTitleOpinion: validation.ok ? merged.text : '',
          warnings: warningsAccum,
          failedDocuments: failedDocs,
          modelUsed: merged.model,
          inputTokens: tokensAccum.inputTokens,
          outputTokens: tokensAccum.outputTokens,
          payloadBytes: merged.payloadBytes,
          synthesisDurationMs: Date.now() - startedAt,
          mergeWorkerId: mergeClaim.workerId,
        };
        result = await store.saveJobResult(jobId, resultPayload);
        mergeRanInThisBatch = Boolean(result);
      } catch (err) {
        if (recoverablePreview) throw err;
        if (classifySynthesisError(err) === 'lease_lost') {
          mergeClaimBlocked = true;
        } else {
          lastError = { errorType: classifySynthesisError(err), errorMessage: sanitizeErrorMessage(err) };
          const finalWarnings = await appendResultWarnings([...warningsAccum, `final_merge_failed: ${lastError.errorType}`]);
          result = await store.saveJobResult(jobId, {
            planId,
            status: 'failed',
            finalTitleOpinion: '',
            warnings: finalWarnings,
            failedDocuments: await failedDocumentsForMerge(),
            modelUsed: config.model,
            inputTokens: tokensAccum.inputTokens,
            outputTokens: tokensAccum.outputTokens,
            payloadBytes: 0,
            synthesisDurationMs: Date.now() - startedAt,
            mergeWorkerId: mergeClaim.workerId,
          });
          mergeRanInThisBatch = Boolean(result);
        }
      }
    }
  } else if (!mergeCanceled && !existingResult && failedSegments.length && !stillPending.length) {
    await failedDocumentsForMerge();
    const mergeClaim = await claimFinalWriter();
    if (!mergeClaim) {
    } else {
      const failureWarnings = failedSegments.map(s => `segment_${s.segmentIndex + 1}_failed: ${s.errorType || 'unknown'}`);
      if (completedSegments.length) {
        const warningsAccum = [...failureWarnings];
        const tokensAccum = { inputTokens: 0, outputTokens: 0 };
        completedSegments.forEach(segment => {
          tokensAccum.inputTokens += segment.inputTokens || 0;
          tokensAccum.outputTokens += segment.outputTokens || 0;
          warningsAccum.push(...segmentResultWarnings(segment));
        });
        let recoverablePreview = false;
        try {
          const merged = await runOrRecoverMerge({
            segmentSummaries: completedSegments.sort((a, b) => a.segmentIndex - b.segmentIndex),
            totalAbstracts: totalAbstractsFromSegments(completedSegments),
            tract,
            contextNotes,
            config,
            partialConfig: getPartialSynthesisConfig(options.config || {}),
            options: {
              ...options,
              store,
              jobId,
              planId,
              mergeWorkerId: mergeClaim.workerId,
              degraded: true,
              leaseGuard: buildMergeLeaseGuard(mergeClaim),
            },
            warningsAccum,
            tokensAccum,
          });
          const validation = validateFinalOpinion(merged.text);
          if (!validation.ok) {
            warningsAccum.push(`final_validation_failed: ${validation.reason}`);
            if (store.clearSynthesisPreview) await store.clearSynthesisPreview(jobId, { planId, mergeWorkerId: mergeClaim.workerId });
          }
          recoverablePreview = validation.ok && Boolean(merged.previewSaved || merged.recovered);
          lastMergeStreamMeta = { streamed: merged.streamed, timeToFirstDeltaMs: merged.timeToFirstDeltaMs };
          const failedDocs = await failedDocumentsForMerge();
          if (failedDocs.length) warningsAccum.push(`${failedDocs.length} document abstract(s) excluded due to abstraction failure.`);
          const lostIds = new Set(failedSegments.flatMap(segment => segment.documentIds || []));
          const mergedDocs = abstracts.filter(item => !lostIds.has(item.documentId || item.id));
          if (validation.ok) warningsAccum.push(...documentCoverageWarnings(mergedDocs, merged.text), ...opinionConflictWarnings(abstracts, merged.text));
          await appendResultWarnings(warningsAccum);
          const resultStatus = validation.ok ? 'partial_failed' : 'failed';
          const resultPayload = {
            planId,
            status: resultStatus,
            finalTitleOpinion: validation.ok ? merged.text : '',
            warnings: warningsAccum,
            failedDocuments: withDocumentsLostWithSegments(failedDocs, failedSegments),
            modelUsed: merged.model,
            inputTokens: tokensAccum.inputTokens,
            outputTokens: tokensAccum.outputTokens,
            payloadBytes: merged.payloadBytes,
            synthesisDurationMs: Date.now() - startedAt,
            mergeWorkerId: mergeClaim.workerId,
          };
          result = await store.saveJobResult(jobId, resultPayload);
          mergeRanInThisBatch = Boolean(result);
        } catch (err) {
          if (recoverablePreview) throw err;
          if (classifySynthesisError(err) === 'lease_lost') {
            mergeClaimBlocked = true;
          } else {
            lastError = { errorType: classifySynthesisError(err), errorMessage: sanitizeErrorMessage(err) };
            await appendResultWarnings(warningsAccum);
            result = await store.saveJobResult(jobId, {
              planId,
              status: 'failed',
              finalTitleOpinion: '',
              warnings: [...warningsAccum, `final_merge_failed: ${lastError.errorType}`],
              failedDocuments: withDocumentsLostWithSegments(await failedDocumentsForMerge(), failedSegments),
              modelUsed: config.model,
              inputTokens: tokensAccum.inputTokens,
              outputTokens: tokensAccum.outputTokens,
              payloadBytes: 0,
              synthesisDurationMs: Date.now() - startedAt,
              mergeWorkerId: mergeClaim.workerId,
            });
            mergeRanInThisBatch = Boolean(result);
          }
        }
      } else {
        const failureWarnings = [
          'all_segments_failed',
          ...failedSegments.map(s => `segment_${s.segmentIndex + 1}_failed: ${s.errorType || 'unknown'}`),
        ];
        await appendResultWarnings(failureWarnings);
        result = await store.saveJobResult(jobId, {
          planId,
          status: 'failed',
          finalTitleOpinion: '',
          warnings: failureWarnings,
          failedDocuments: withDocumentsLostWithSegments(await failedDocumentsForMerge(), failedSegments),
          modelUsed: config.model,
          inputTokens: 0,
          outputTokens: 0,
          payloadBytes: 0,
          synthesisDurationMs: Date.now() - startedAt,
          mergeWorkerId: mergeClaim.workerId,
        });
        mergeRanInThisBatch = Boolean(result);
      }
    }
  }

  const status = await store.getSynthesisStatus(jobId, { lightweight: true });
  if (mergeRanInThisBatch && result) {
    logSynthesisMetrics({
      event: 'synthesis_merge_complete',
      jobId,
      planId: result.planId || planId,
      segmentCount: plan.segments.length,
      singlePass,
      status: result.status,
      synthesisDurationMs: result.synthesisDurationMs ?? null,
      inputTokens: result.inputTokens ?? null,
      outputTokens: result.outputTokens ?? null,
      payloadBytes: result.payloadBytes ?? null,
      modelUsed: result.modelUsed || null,
      warningFlags: summarizeSynthesisWarningFlags(result.warnings),
      synthesisDriver: 'server',
      streamed: Boolean(lastMergeStreamMeta?.streamed),
      timeToFirstDeltaMs: lastMergeStreamMeta?.timeToFirstDeltaMs ?? null,
    });
  }
  logSynthesisMetrics({
    event: 'synthesis_batch_complete',
    jobId,
    planId,
    segmentCount: plan.segments.length,
    singlePass,
    completedInBatch,
    failedInBatch,
    retryScheduledInBatch: retryInBatch,
    mergeRan: mergeRanInThisBatch,
    elapsedMs: Date.now() - startedAt,
    pendingSegments: (status?.pending || 0) + (status?.processing || 0) + (status?.retry_wait || 0),
    mergeInProgress: Boolean(status?.mergeInProgress),
    synthesisDriver: 'server',
  });
  return {
    planId,
    plan,
    segments: [],
    completedInBatch,
    failedInBatch,
    retryScheduledInBatch: retryInBatch,
    mergeRan: mergeRanInThisBatch,
    elapsedMs: Date.now() - startedAt,
    result,
    status,
    lastError: lastError ? { errorType: lastError.errorType, errorMessage: lastError.errorMessage } : null,
    hasMore: status?.job?.status !== 'canceled' && (mergeClaimBlocked
      || Boolean(status?.mergeInProgress)
      || ((status?.pending || 0) + (status?.processing || 0) + (status?.retry_wait || 0) > 0)),
  };
}

async function collectFailedDocuments(store, jobId) {
  const chunks = store.listFailedChunks
    ? await store.listFailedChunks(jobId)
    : (store.listChunks ? (await store.listChunks(jobId)).filter(chunk => chunk.abstractionStatus === 'failed') : []);
  return chunks.map(chunk => ({
    chunkId: chunk.id,
    documentId: chunk.documentId,
    chunkOrder: chunk.chunkOrder,
    filename: chunk.originalFilename,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    errorType: chunk.abstractionErrorType,
    errorMessage: chunk.abstractionErrorMessage,
  }));
}

const LOST_SEGMENT_ERROR = 'synthesis_segment_failed';

function withDocumentsLostWithSegments(failedDocs, failedSegments) {
  const alreadyListed = new Set(failedDocs.map(doc => doc.documentId));
  const lost = failedSegments.flatMap(segment => (segment.documentIds || []).map((id, i) => ({
    documentId: id,
    filename: segment.filenames?.[i] || id,
    errorType: LOST_SEGMENT_ERROR,
    errorMessage: `Read, but left out of the opinion because part ${segment.segmentIndex + 1} of the synthesis failed.`,
  })));
  return [...failedDocs, ...lost.filter(doc => !alreadyListed.has(doc.documentId))];
}

export function citedDocumentNumbers(text) {
  const cited = new Set();
  for (const match of String(text || '').matchAll(/\bDocs?\.?\s*#?\s*(\d+(?![\d/])(?:\s*(?:,|&|and)\s*(?:and\s*)?(?:Docs?\.?\s*#?\s*)?\d+(?![\d/]))*)/gi)) {
    for (const number of match[1].match(/\d+/g)) cited.add(Number(number));
  }
  return cited;
}

export function documentCoverageWarnings(abstracts, opinion) {
  const cited = citedDocumentNumbers(opinion);
  const missing = abstracts.map((item, index) => ({ number: item.docNumber || index + 1, filename: item.filename }))
    .filter(item => !cited.has(item.number));
  if (!missing.length) return [];
  if (missing.length === abstracts.length) {
    return ['The opinion does not cite its source documents by number, so check that every document was considered.'];
  }
  return [`The opinion never cites these documents, so check them by hand: ${missing.map(item => `${item.filename} (Doc ${item.number})`).join(', ')}.`];
}

const REVIEW_REASONS = {
  fraction_mismatch: 'fraction conveyed',
  reservation_fraction_mismatch: 'reserved fraction',
  minerals_without_fraction: 'fraction conveyed',
  legal_desc_mismatch: 'legal description',
  low_text_match: 'details',
  inverted_dates: 'dates',
};

function numericInterests(text) {
  const values = [];
  for (const [, top, bottom] of String(text).matchAll(/(\d[\d,]*)\s*\/\s*(\d[\d,]*)/g)) {
    const value = Number(top.replace(/,/g, '')) / Number(bottom.replace(/,/g, ''));
    if (value > 0 && value < 1) values.push(value);
  }
  for (const [, percent] of String(text).matchAll(/(\d+(?:\.\d+)?)\s*%/g)) {
    if (percent > 0 && percent < 100) values.push(percent / 100);
  }
  return values;
}

function calendarDays(text) {
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const days = new Set();
  const add = (year, month, day) => days.add(`${Number(year)}-${Number(month)}-${Number(day)}`);
  for (const m of String(text).matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) add(m[1], m[2], m[3]);
  for (const m of String(text).matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/g)) add(m[3], m[1], m[2]);
  for (const m of String(text).matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)) add(m[3], months.indexOf(m[1].toLowerCase()) + 1, m[2]);
  for (const m of String(text).matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:day of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/gi)) add(m[3], months.indexOf(m[2].toLowerCase()) + 1, m[1]);
  return days;
}

// Compares one chain row with the abstract it cites. Anything unreadable or not comparable is left alone.
function rowConflicts(cell, abstract) {
  const field = name => [...abstract.matchAll(new RegExp(`^${name}:(.*)$`, 'gim'))].map(m => m[1]).join(' ');
  const unreadable = text => !text.trim() || /illegible|unclear|not stated|not visible|unrecorded|not applicable|unknown/i.test(text);
  const conflicts = [];

  const rowDays = calendarDays(cell.date);
  const sourceDates = `${field('DATE EXECUTED')} ${field('DATE RECORDED')}`;
  const sourceDays = calendarDays(sourceDates);
  if (rowDays.size && sourceDays.size && !/illegible/i.test(sourceDates) && ![...rowDays].some(day => sourceDays.has(day))) conflicts.push('date');

  const digits = text => (text.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+/g) || []).map(n => n.replace(/^0+(?=\d)/, ''));
  const rowRef = digits(cell.recording.replace(/\bDocs?\.?\s*#?\s*\d+/gi, '')).slice(0, 2);
  const sourceRef = field('RECORDING REF');
  const sourceNumbers = digits(sourceRef);
  if (rowRef.length && sourceNumbers.length && !unreadable(sourceRef)
    && !rowRef.every(n => sourceNumbers.includes(n)) && !sourceNumbers.join('').includes(rowRef.join(''))) conflicts.push('recording reference');

  const words = text => (text.toLowerCase().match(/[\p{L}]{3,}/gu) || []).filter(w => !/^(?:the|and|et|ux|vir|als?|inc|llc|ltd|company|corp|trust|trustee|estate|heirs?|husband|wife|jr|sr|iii)$/.test(w));
  for (const party of ['grantor', 'grantee']) {
    const source = field(party.toUpperCase());
    const rowWords = words(cell[party]);
    const sourceWords = words(source);
    if (rowWords.length && sourceWords.length && !unreadable(cell[party]) && !unreadable(source)
      && !rowWords.some(w => sourceWords.includes(w))) conflicts.push(party);
  }

  const terms = abstract.replace(/^LEGAL DESC:[\s\S]*?(?=^[A-Z][A-Z/ -]+:|(?![\s\S]))/gm, '');
  const source = numericInterests(terms);
  const worded = /\b(?:half|halves|thirds?|fourths?|quarters?|fifths?|sixths?|sevenths?|eighths?|ninths?|tenths?|\w+(?:teen|tie)ths?|(?:twenty|thirty|forty|fifty|sixty)-\w+ths?|thirty-seconds?)\b/i.test(terms);
  const interests = numericInterests(cell.interest);
  if (interests.length && source.length && !worded && !/illegible/i.test(field('FRACTION CONVEYED'))) {
    // A row may show a product or what is left after a reservation instead of the stated fraction.
    const base = [...source, ...source.map(v => 1 - v)];
    const accepted = [...base, ...source.flatMap((a, i) => source.flatMap((b, j) => (i === j ? [] : [a * b, a * (1 - b)])))];
    if (!interests.some(v => accepted.some(a => Math.abs(a - v) < 1e-4))) conflicts.push('interest conveyed');
  }
  return conflicts;
}

function chainRows(opinion) {
  const section = String(opinion || '').split(/^##\s+/m).find(part => /^CHAIN OF TITLE/i.test(part)) || '';
  const rows = section.split('\n').filter(line => line.trim().startsWith('|'))
    .map(line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(value => value.trim()));
  const header = (rows[0] || []).map(name => name.toLowerCase());
  const at = (row, pattern) => row[header.findIndex(name => pattern.test(name))] || '';
  return rows.slice(1).filter(row => !row.every(value => /^:?-*:?$/.test(value))).map(row => ({
    text: row.join(' | '),
    date: at(row, /^date/),
    recording: at(row, /^recording/),
    grantor: at(row, /^grantor/),
    grantee: at(row, /^grantee/),
    interest: at(row, /^interest/),
  }));
}

export function opinionConflictWarnings(abstracts, opinion) {
  const byNumber = new Map(abstracts.map((item, index) => [item.docNumber || index + 1, item]));
  const conflicts = new Map();
  for (const row of chainRows(opinion)) {
    const numbers = [...citedDocumentNumbers(row.text)];
    const item = numbers.length === 1 ? byNumber.get(numbers[0]) : null;
    if (!item) continue;
    const found = conflicts.get(numbers[0]) || new Set();
    rowConflicts(row, String(item.abstract || '')).forEach(name => found.add(name));
    conflicts.set(numbers[0], found);
  }
  const warnings = [...conflicts].filter(([, found]) => found.size).map(([number, found]) => (
    `The opinion may contradict ${byNumber.get(number).filename} (Doc ${number}): the ${[...found].join(' and ')} ${found.size === 1 ? 'does' : 'do'} not match. Check it against the document.`
  ));
  const unknown = [...citedDocumentNumbers(opinion)].filter(number => !byNumber.has(number));
  if (unknown.length) warnings.push(`The opinion cites documents that are not in this job: ${unknown.map(n => `Doc ${n}`).join(', ')}.`);
  return warnings;
}

function abstractReviewWarnings(abstracts) {
  return abstracts.flatMap(item => {
    const reasons = [...String(item.abstract || '').matchAll(/^REVIEW REQUIRED: .*?\(([^)]*)\)/gm)].map(match => match[1]);
    const names = reasons.flatMap(reason => reason.split(', ')).map(reason => (
      REVIEW_REASONS[reason] || reason.replace(/^identity_field_mismatch:/, '').replace(/_/g, ' ')
    ));
    return names.length ? [`Check ${item.filename} against the source: its summary may have the wrong ${[...new Set(names)].join(', ')}.`] : [];
  });
}

function segmentResultWarnings(segment) {
  return (segment.warnings || []).map(w => `segment_${segment.segmentIndex + 1}:${w}`);
}

async function collectSplitDegradationWarnings(store, jobId) {
  if (!store.listChunks) return [];
  try {
    const chunks = await store.listChunks(jobId);
    const splitChildren = chunks.filter(chunk => chunk.splitParentChunkId && chunk.abstractionStatus !== 'split_superseded');
    const byDocument = new Map();
    for (const chunk of splitChildren) {
      const key = chunk.documentId || chunk.splitFrom || chunk.originalFilename || chunk.splitParentChunkId;
      const existing = byDocument.get(key) || {
        filename: chunk.splitFrom || chunk.originalFilename || 'A PDF',
        reason: chunk.splitReason || chunk.abstractionErrorType || 'model_request_limit',
        ranges: [],
      };
      if (chunk.splitFrom) existing.filename = chunk.splitFrom;
      if (chunk.pageStart && chunk.pageEnd) existing.ranges.push([chunk.pageStart, chunk.pageEnd]);
      byDocument.set(key, existing);
    }
    return [...byDocument.values()].map(item => {
      const orderedRanges = item.ranges
        .sort((a, b) => a[0] - b[0])
        .map(([start, end]) => `pp ${start}${end === start ? '' : `-${end}`}`)
        .join(', ');
      const rangeText = orderedRanges ? ` (${orderedRanges})` : '';
      return `${item.filename}${rangeText} exceeded model request limits and was abstracted in page-range segments. Verify clause continuity, legal descriptions, exceptions, exhibits, and cross-page context manually.`;
    });
  } catch {
    return [];
  }
}

function truncateForBudget(text, maxBytes) {
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

function followupLimitations(result) {
  const names = [...new Set((result?.failedDocuments || []).map(d => d?.filename || d?.originalFilename || d?.name).filter(Boolean))];
  const lines = [
    ...(names.length ? [`Documents not reflected in this opinion: ${names.join(', ')}.`] : []),
    ...(result?.warnings || []).map(String).filter(w => !w.startsWith('synthesis_driver:')),
  ];
  return lines.length
    ? `## Known Limits Of This Opinion\n\n${lines.map(line => `- ${line}`).join('\n')}\n\nSay so when one of these limits affects the answer.\n\n`
    : '';
}

export function buildFollowupMessages({
  question,
  finalTitleOpinion,
  recentTurns = [],
  retrievedAbstracts = [],
  result = null,
  configOverrides = {},
}) {
  const limitations = followupLimitations(result);
  const config = getSynthesisConfig(configOverrides);
  const safeOpinion = String(finalTitleOpinion || '');
  let truncationWarning = null;

  function build(historyTurns, opinion, abstractBlock = '') {
    const recentText = historyTurns
      .map(turn => `User: ${turn.question}\n\nAssistant: ${turn.answer}`)
      .join('\n\n');
    const content =
      `Use the completed title opinion below to answer the landman's follow-up question. Do not rely on the original raw document abstracts unless they are quoted in the title opinion. If the answer requires checking source documents, say so clearly.\n\n` +
      `## Completed Title Opinion\n\n${opinion}\n\n` +
      (recentText ? `## Recent Follow-up Context\n\n${recentText}\n\n` : '') +
      (abstractBlock ? `## Source Excerpts (verification only)\n\n${abstractBlock}\n\n` : '') +
      `${limitations}## Follow-up Question\n\n${question}`;
    return [{ role: 'user', content }];
  }

  function fits(messages) {
    return estimateRequestBytes(config.model, config.maxTokens, FOLLOWUP_PROMPT, messages) <= config.requestEnvelopeSafeBytes;
  }

  const abstractBlock = retrievedAbstracts.length
    ? retrievedAbstracts
        .map(item => `### ${item.filename}\n\n${item.abstract}`)
        .join('\n\n---\n\n')
    : '';

  for (let turns = config.followupHistoryTurns; turns >= 0; turns--) {
    const subset = turns === 0 ? [] : recentTurns.slice(-turns);
    const messages = build(subset, safeOpinion, abstractBlock);
    if (fits(messages)) return { messages, truncationWarning };
  }
  const envelopeReserve = Math.min(100_000, Math.floor(config.requestEnvelopeSafeBytes / 2));
  let keepBytes = Math.min(utf8ByteLength(safeOpinion), Math.max(0, config.requestEnvelopeSafeBytes - envelopeReserve));
  while (keepBytes > 0) {
    const trimmed = truncateForBudget(safeOpinion, keepBytes);
    const messages = build([], trimmed, abstractBlock);
    if (fits(messages)) {
      truncationWarning = `Title opinion truncated to ${(keepBytes / 1024).toFixed(1)} KB to fit follow-up request budget; some details may be missing.`;
      return { messages, truncationWarning };
    }
    keepBytes = Math.floor(keepBytes * 0.75);
  }
  truncationWarning = 'Title opinion is too large to include in follow-up request. Narrow the question or rerun a smaller analysis.';
  return {
    messages: [{
      role: 'user',
      content: `${truncationWarning}\n\n${limitations}## Follow-up Question\n\n${question}`,
    }],
    truncationWarning,
  };
}

export async function answerFollowupQuestion(jobId, question, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required for follow-ups.');
  const job = store.getJob ? await store.getJob(jobId) : null;
  if (job?.status === 'canceled') {
    const err = new Error('Cannot ask follow-up questions on a canceled job.');
    err.statusCode = 409;
    throw err;
  }
  const result = await store.getJobResult(jobId);
  if (!result || !result.finalTitleOpinion) {
    const err = new Error('Final title opinion not available for this job. Run synthesis first.');
    err.statusCode = 409;
    throw err;
  }
  const config = getSynthesisConfig(options.config || {});
  const opinionSince = Date.parse(result.generatedAt || '');
  const priorMessages = (store.listFollowupMessages && config.followupHistoryTurns > 0
    ? await store.listFollowupMessages(jobId, 50)
    : []).filter(m => !Number.isFinite(opinionSince) || !(Date.parse(m.createdAt || '') < opinionSince));
  const { messages, truncationWarning } = buildFollowupMessages({
    question,
    finalTitleOpinion: result.finalTitleOpinion,
    recentTurns: config.followupHistoryTurns > 0
      ? priorMessages.slice(-config.followupHistoryTurns).map(m => ({ question: m.question, answer: m.answer }))
      : [],
    retrievedAbstracts: [],
    result,
    configOverrides: options.config || {},
  });
  const payloadBytes = estimateRequestBytes(config.model, config.maxTokens, FOLLOWUP_PROMPT, messages);
  const started = Date.now();
  let response;
  try {
    response = await getModelClient(options)({
      model: config.model,
      maxTokens: config.maxTokens,
      system: FOLLOWUP_PROMPT,
      messages,
      payloadBytes,
      upstreamTimeoutMs: config.upstreamTimeoutMs,
    });
  } catch (err) {
    const wrapped = new Error(sanitizeErrorMessage(err));
    wrapped.statusCode = err?.statusCode || err?.status || 502;
    wrapped.errorType = classifySynthesisError(err);
    wrapped.expose = true;
    throw wrapped;
  }
  if (isTruncatedStopReason(response.stopReason)) {
    const err = new Error(`Model output was truncated (${response.stopReason}).`);
    err.code = 'output_truncated';
    err.statusCode = 502;
    err.expose = true;
    throw err;
  }
  const usage = extractUsage(response.usage);
  const answer = response.text || '';
  const saved = await store.appendFollowupMessage(jobId, {
    question,
    answer,
    modelUsed: response.model || config.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    payloadBytes,
    retrievedDocumentIds: [],
    truncationWarning,
  });
  return {
    followup: saved,
    truncationWarning,
    latencyMs: Date.now() - started,
  };
}

export function synthesisSetupError() {
  if (globalThis.__TITLE_ANALYZER_SYNTHESIS_MODEL_CLIENT__ || globalThis.__TITLE_ANALYZER_MODEL_CLIENT__) {
    return null;
  }
  const missing = [];
  for (const model of [resolvePartialSynthesisModel(), resolveFinalSynthesisModel()]) {
    const err = modelApiKeyError(model);
    if (err && !missing.includes(err)) missing.push(err);
  }
  return missing.length ? missing.join(' ') : null;
}
