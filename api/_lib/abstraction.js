import { createHash } from 'crypto';
import { hasKeyIllegibleMarker, validateAbstractQuality } from '../../public/ocr-accuracy.js';
import { clampInt, createTimeoutSignal, parseSetting } from './config-utils.js';
import { classifyProviderError } from './provider-error.js';
import { abstractionApiKeyError, invokeModel, isGeminiModel, sanitizeModelClientError, shouldUseOpenRouter } from './model-client.js';
import { callLeaseMs, chunkLeaseLostError, isChunkLeaseLostError, renewChunkLease } from './abstraction-lease.js';
import { deleteGeminiFile, getGeminiFileApiConfig, shouldUseGeminiFileApi, uploadGeminiFile } from './gemini-files.js';
import { HELIUM_ID, messagesHaveVisualMedia, resolveGeminiMediaResolution } from './gemini-request.js';
import { estimatePdfPlanningPayloadBytes, resolvePdfTextDelivery } from './pdf-text.js';
import {
  getStorageConfig,
  isAllowedStorageUrl,
  isOriginalFileExpiredError,
  ORIGINAL_FILE_EXPIRED_MESSAGE,
  ORIGINAL_FILE_EXPIRED_TYPE,
  readObject,
  storageIsConfigured,
  writeObject,
  jobObjectIsMissing,
} from './storage.js';

const REQUEST_ENVELOPE_SAFE_BYTES = clampInt(process.env.REQUEST_ENVELOPE_SAFE_BYTES, 18_000_000, 100_000, 20_000_000);
const REQUEST_OVERHEAD_BYTES = 350_000;
const DEFAULT_ABSTRACT_MODEL = HELIUM_ID;
const DEFAULT_ESCALATION_MODEL = 'claude-sonnet-5-6';
const REMOVED_ABSTRACT_MODELS = new Set(['claude-haiku-4-5', 'claude-3-5-haiku-20241022', 'claude-3-5-haiku-latest']);

export function resolveAbstractModel() {
  const configured = String(process.env.ABSTRACT_MODEL || DEFAULT_ABSTRACT_MODEL).trim();
  if (REMOVED_ABSTRACT_MODELS.has(configured) || /^claude-haiku/i.test(configured)) {
    return DEFAULT_ABSTRACT_MODEL;
  }
  return configured;
}

export function resolveEscalationModel() {
  return String(process.env.ABSTRACT_ESCALATION_MODEL || DEFAULT_ESCALATION_MODEL).trim() || DEFAULT_ESCALATION_MODEL;
}

export function resolveEscalationMaxTokens() {
  return clampInt(process.env.ABSTRACT_ESCALATION_MAX_TOKENS, 4096, 512, 8192);
}

const ABSTRACT_MODEL = resolveAbstractModel();
const ABSTRACT_MAX_TOKENS = clampInt(process.env.ABSTRACT_MAX_TOKENS, 2000, 512, 4096);
const UPSTREAM_TIMEOUT_MS = clampInt(process.env.ABSTRACTION_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, 240_000, 10_000, 300_000);
const SPLITTABLE_PDF_FETCH_MAX_BYTES = clampInt(process.env.ABSTRACTION_SPLITTABLE_PDF_MAX_BYTES, 25_000_000, 1_000_000, 100_000_000);
export const ABSTRACTION_WAVE_RAW_BYTES = 128_000_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const STALE_PROCESSING_MS = 2 * 60 * 1000;
const DEFAULT_LEASE_MS = 90_000;
const MAX_RETRY_WAIT_MS = 5 * 60_000;
const RAW_PERSISTENCE_KEYS = new Set([
  'data',
  'base64',
  'rawBase64',
  'rawPdfBase64',
  'rawImageBase64',
  'pdfBase64',
  'imageBase64',
  'documentData',
  'rawDocument',
  'csvText',
  'sourceBytes',
]);

export const BATCH_ABSTRACT_RESPONSE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      docIndex: { type: 'integer' },
      abstract: { type: 'string' },
    },
    required: ['docIndex', 'abstract'],
  },
};

const SOLO_ABSTRACT_FIELD_MAP = [
  ['docType', 'DOC TYPE'],
  ['dateExecuted', 'DATE EXECUTED'],
  ['dateRecorded', 'DATE RECORDED'],
  ['recordingRef', 'RECORDING REF'],
  ['grantor', 'GRANTOR'],
  ['grantee', 'GRANTEE'],
  ['legalDesc', 'LEGAL DESC'],
  ['surface', 'SURFACE'],
  ['minerals', 'MINERALS'],
  ['royaltyNpri', 'ROYALTY/NPRI'],
  ['term', 'TERM'],
  ['afterAcquiredTitle', 'AFTER-ACQUIRED TITLE'],
  ['fractionConveyed', 'FRACTION CONVEYED'],
  ['reservations', 'RESERVATIONS'],
  ['warranty', 'WARRANTY'],
  ['acknowledgment', 'ACKNOWLEDGMENT'],
  ['issues', 'ISSUES'],
  ['confidence', 'CONFIDENCE'],
];

export const SOLO_ABSTRACT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(SOLO_ABSTRACT_FIELD_MAP.map(([key]) => [key, { type: 'string' }])),
  required: SOLO_ABSTRACT_FIELD_MAP.map(([key]) => key),
};

export function formatSoloStructuredAbstract(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return rawText;
  const cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!cleaned.startsWith('{')) return rawText;
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return rawText;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawText;
  if (!SOLO_ABSTRACT_FIELD_MAP.some(([key]) => Object.hasOwn(parsed, key))) return rawText;
  return SOLO_ABSTRACT_FIELD_MAP
    .map(([key, label]) => {
      const value = parsed[key] == null ? '' : String(parsed[key]).replace(/\r\n?/g, '\n').trim();
      return `${label}: ${value}`;
    })
    .join('\n');
}

export const ABSTRACTION_PROMPT = `You are an expert oil and gas title attorney abstracting a single courthouse instrument. Be accurate, concise, and cautious. Extract only what is clearly visible.

Respond in this exact format - no extra commentary:

DOC TYPE: [type]
DATE EXECUTED: [date, "not stated", or ILLEGIBLE - VERIFY MANUALLY]
DATE RECORDED: [date, "unrecorded", "not stated", or ILLEGIBLE - VERIFY MANUALLY]
RECORDING REF: [Vol/Page or instrument number, "unrecorded", "not stated", or ILLEGIBLE - VERIFY MANUALLY]
GRANTOR: [exact name(s) as written, "not stated", or ILLEGIBLE - VERIFY MANUALLY]
GRANTEE: [exact name(s) as written, "not applicable" if this instrument type has no grantee, "not stated", or ILLEGIBLE - VERIFY MANUALLY]
LEGAL DESC: [full description quoted word for word, including every call, exception, reservation and "save and except" clause - never abbreviate - note survey type]
SURFACE: [yes/no/unclear]
MINERALS: [yes/no/unclear - fraction if stated]
ROYALTY/NPRI: [yes/no - fraction if stated]
TERM: [perpetual/term - specify if term]
AFTER-ACQUIRED TITLE: [yes/no]
FRACTION CONVEYED: [exact wording]
RESERVATIONS: [quote verbatim - if none, write "none stated"]
WARRANTY: [full/special/quitclaim]
ACKNOWLEDGMENT: [yes/no/unclear]
ISSUES: [list any illegible text, marital property concerns, execution defects, ambiguities - or "none noted"]
CONFIDENCE: [one sentence]

Write ILLEGIBLE - VERIFY MANUALLY only for text that is present (or clipped/obscured) on the document but cannot be read clearly. Never write "not visible", "N/A", or leave a field blank as a substitute for unreadable text — use ILLEGIBLE - VERIFY MANUALLY. When the document is legible and a field is genuinely omitted, write "not stated" (or "unrecorded" for an unrecorded instrument's recording date/reference, or "not applicable" when a field genuinely does not exist for this instrument type). DO NOT GUESS or fill in missing information.`;

export function getAbstractionConfig() {
  return {
    requestEnvelopeSafeBytes: clampInt(process.env.REQUEST_ENVELOPE_SAFE_BYTES, REQUEST_ENVELOPE_SAFE_BYTES, 100_000, 20_000_000),
    model: resolveAbstractModel(),
    maxTokens: clampInt(process.env.ABSTRACT_MAX_TOKENS, ABSTRACT_MAX_TOKENS, 512, 4096),
    escalationModel: resolveEscalationModel(),
    escalationMaxTokens: resolveEscalationMaxTokens(),
    maxAttempts: clampInt(process.env.ABSTRACTION_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 1, 12),
    upstreamTimeoutMs: clampInt(process.env.ABSTRACTION_UPSTREAM_TIMEOUT_MS || process.env.CLOUD_RUN_UPSTREAM_TIMEOUT_MS, UPSTREAM_TIMEOUT_MS, 10_000, 300_000),
  };
}

function utf8ByteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function safeJsonStringify(value) {
  return JSON.stringify(value);
}

export function estimateRequestBytes(model, maxTokens, system, messages) {
  return utf8ByteLength(safeJsonStringify({ model, max_tokens: maxTokens, system, messages }));
}

function normalizeBytes(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload);
  if (payload instanceof ArrayBuffer) return Buffer.from(payload);
  return Buffer.from(String(payload || ''), 'utf8');
}

const ALLOWED_RENDERED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export function getRenderedImagePages(chunk, delivery = null) {
  if (Array.isArray(delivery?.pages) && delivery.pages.length) return delivery.pages;
  if (Array.isArray(chunk?.renderedImages) && chunk.renderedImages.length) return chunk.renderedImages;
  return null;
}

export function buildRenderedImageBlocks(pages) {
  return pages.map((page, index) => {
    const mediaType = String(page?.mediaType || '').toLowerCase();
    if (!ALLOWED_RENDERED_IMAGE_TYPES.has(mediaType)) {
      const error = new Error(`Unsupported rendered page image type at page ${index + 1}: ${page?.mediaType || 'unknown'}`);
      error.status = 400;
      throw error;
    }
    let data = '';
    if (typeof page?.data === 'string' && page.data.trim()) {
      data = page.data.trim();
    } else if (page?.bytes != null) {
      data = normalizeBytes(page.bytes).toString('base64');
    }
    if (!data) {
      const error = new Error(`Rendered page ${index + 1} is missing image data.`);
      error.status = 400;
      throw error;
    }
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: mediaType,
        data,
      },
    };
  });
}

export function isPdfChunk(chunk) {
  return !chunk?.renderedImages && (chunk?.mediaType === 'application/pdf' || /\.pdf$/i.test(chunk?.originalFilename || ''));
}

function isPotentiallySplittablePdfChunk(chunk) {
  return isPdfChunk(chunk) && (!chunk.pageStart || !chunk.pageEnd || chunk.pageEnd > chunk.pageStart);
}

export function isImageChunk(chunk) {
  return /^image\/[-+.a-z0-9]+$/i.test(chunk?.mediaType || '');
}

export function isCsvChunk(chunk) {
  return !chunk?.renderedImages && (chunk?.mediaType === 'text/csv' || /\.csv$/i.test(chunk?.originalFilename || ''));
}

function inlineRawBytesLimit() {
  return Math.floor(Math.max(1, REQUEST_ENVELOPE_SAFE_BYTES - REQUEST_OVERHEAD_BYTES) * 0.70);
}

function geminiFilesCanCarryAbstraction() {
  return getGeminiFileApiConfig().enabled && isGeminiModel(ABSTRACT_MODEL) && !shouldUseOpenRouter(ABSTRACT_MODEL);
}

function maxRawBlobBytesForChunk(chunk) {
  if (isPotentiallySplittablePdfChunk(chunk)) {
    return Math.max(inlineRawBytesLimit(), SPLITTABLE_PDF_FETCH_MAX_BYTES, Math.min(getStorageConfig().maxUploadBytes, ABSTRACTION_WAVE_RAW_BYTES));
  }
  if (isCsvChunk(chunk)) return Math.max(1, REQUEST_ENVELOPE_SAFE_BYTES - REQUEST_OVERHEAD_BYTES);
  if (geminiFilesCanCarryAbstraction()) return Math.max(inlineRawBytesLimit(), getGeminiFileApiConfig().maxBytes);
  return inlineRawBytesLimit();
}

function assertInlineVisualCanFit(chunk, payloadBytes, delivery) {
  const renderedPages = getRenderedImagePages(chunk, delivery);
  if (renderedPages) {
    const base64Bytes = renderedPages.reduce((sum, page) => {
      if (typeof page?.data === 'string') return sum + page.data.length;
      if (page?.bytes != null) return sum + Math.ceil(normalizeBytes(page.bytes).byteLength / 3) * 4;
      return sum;
    }, 0);
    if (base64Bytes > REQUEST_ENVELOPE_SAFE_BYTES) {
      const error = new Error(`Rendered page images are too large to send inline (${(base64Bytes / 1024 / 1024).toFixed(1)} MB).`);
      error.status = 413;
      throw error;
    }
    return;
  }
  if (!(isPdfChunk(chunk) || isImageChunk(chunk)) || delivery.fileUri) return;
  if (delivery.mode !== 'visual' && delivery.mode !== 'hybrid') return;
  const visual = delivery.mode === 'hybrid' && delivery.visualBytes ? delivery.visualBytes : payloadBytes;
  const base64Bytes = Math.ceil(visual.byteLength / 3) * 4;
  if (base64Bytes > REQUEST_ENVELOPE_SAFE_BYTES) {
    const error = new Error(`Chunk is too large to send inline (${(visual.byteLength / 1024 / 1024).toFixed(1)} MB).`);
    error.status = 413;
    throw error;
  }
}

function assertBlobSizeWithinBudget(chunk, sizeBytes) {
  const size = Number(sizeBytes);
  if (!Number.isFinite(size) || size < 0) return;
  const maxBytes = maxRawBlobBytesForChunk(chunk);
  if (size > maxBytes) {
    const error = new Error(`Chunk Blob is too large for abstraction request budget (${(size / 1024 / 1024).toFixed(1)} MB).`);
    error.status = 413;
    throw error;
  }
}

function chunkDisplayName(chunk) {
  if (chunk.renderedImages) return `${chunk.originalFilename || chunk.id} (rendered pages)`;
  if (chunk.pageStart && chunk.pageEnd && !/\(pp\s+\d+/i.test(chunk.originalFilename || '')) {
    return `${chunk.originalFilename} (pp ${chunk.pageStart}${chunk.pageEnd === chunk.pageStart ? '' : `-${chunk.pageEnd}`})`;
  }
  return chunk.originalFilename || chunk.id;
}

export function buildAbstractMessagesForChunk(chunk, payloadBytes, sequenceIndex = 0, delivery = null) {
  const bytes = normalizeBytes(payloadBytes);
  const docNum = sequenceIndex + 1;
  const name = chunkDisplayName(chunk);
  const content = [];
  let textPrompt = `Abstract the following document as DOCUMENT #${docNum} (${name}). Label the section clearly as DOCUMENT #${docNum}:. Extract every relevant fact. Do not guess at anything illegible.`;

  if (chunk.splitFrom || (chunk.pageStart && chunk.pageEnd)) {
    textPrompt += ' This file is a page range from a larger PDF. Abstract this part fully and note the source document/page range.';
  }

  const renderedPages = getRenderedImagePages(chunk, delivery);
  if (renderedPages) {
    content.push(...buildRenderedImageBlocks(renderedPages));
    if (renderedPages.length > 1) {
      textPrompt += ' This document is provided as high-DPI rendered page images in page order.';
    }
  } else if (isCsvChunk(chunk)) {
    const csvText = bytes.toString('utf8');
    textPrompt += `\n\nDOCUMENT #${docNum} (${name}) - CSV DATA:\n${csvText}\n\nAbstract this CSV as a structured ownership or lease record. Identify all owners, interests, fractions, and any other relevant title information.`;
  } else if (isPdfChunk(chunk)) {
    const pdf = pdfDeliveryParts(bytes, delivery, docNum, name);
    textPrompt += pdf.promptSuffix;
    if (pdf.documentBlock) content.push(pdf.documentBlock);
  } else if (isImageChunk(chunk) && delivery?.mode === 'gemini_file' && delivery.fileUri) {
    content.push({
      type: 'image',
      source: {
        type: 'file_uri',
        media_type: delivery.mimeType || chunk.mediaType,
        uri: delivery.fileUri,
        geminiFileName: delivery.geminiFileName || null,
      },
    });
  } else if (isImageChunk(chunk)) {
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: chunk.mediaType,
        data: bytes.toString('base64'),
      },
    });
  } else {
    throw new Error(`Unsupported chunk media type: ${chunk.mediaType || 'unknown'}`);
  }

  content.push({ type: 'text', text: textPrompt });
  return [{ role: 'user', content }];
}

function visualPdfDocumentBlock(delivery, bytes) {
  if (delivery?.fileUri) {
    return {
      type: 'document',
      source: {
        type: 'file_uri',
        media_type: delivery.mimeType || 'application/pdf',
        uri: delivery.fileUri,
        geminiFileName: delivery.geminiFileName || null,
      },
    };
  }
  const visual = delivery?.visualBytes ? normalizeBytes(delivery.visualBytes) : bytes;
  return {
    type: 'document',
    source: {
      type: 'base64',
      media_type: 'application/pdf',
      data: visual.toString('base64'),
    },
  };
}

function pdfDeliveryParts(bytes, delivery, docNum, name) {
  if (delivery?.mode === 'text' && delivery.extractedText) {
    return {
      promptSuffix: `\n\nDOCUMENT #${docNum} (${name}) - EXTRACTED PDF TEXT:\n${delivery.extractedText}\n\nAbstract from this extracted text. If extraction omitted visible content, note gaps under ISSUES and write ILLEGIBLE - VERIFY MANUALLY where needed.`,
      documentBlock: null,
    };
  }
  if (delivery?.mode === 'hybrid' && delivery.extractedText) {
    const visualPageList = Array.isArray(delivery.visualPages) && delivery.visualPages.length
      ? delivery.visualPages
      : (Array.isArray(delivery.sparsePages) && delivery.sparsePages.length ? delivery.sparsePages : null);
    const pagesLabel = visualPageList ? visualPageList.join(', ') : 'scanned, stamped, or sparse pages';
    return {
      promptSuffix: `\n\nDOCUMENT #${docNum} (${name}) - HYBRID PDF:\nText-extracted pages:\n${delivery.extractedText}\n\nPages (${pagesLabel}) contain visual content (scans, stamps, signatures, or sparse/noisy text) and are attached as a visual PDF in that original page order. Abstract those pages — including any recording stamps, handwritten notes, signatures, or marginalia — from the attached PDF. Stay coverage-complete across extracted text and attached pages.`,
      documentBlock: visualPdfDocumentBlock(delivery, bytes),
    };
  }
  if (delivery?.mode === 'gemini_file' && delivery.fileUri) {
    return { promptSuffix: '', documentBlock: visualPdfDocumentBlock(delivery, bytes) };
  }
  return { promptSuffix: '', documentBlock: visualPdfDocumentBlock(delivery, bytes) };
}

export function buildAbstractMessagesForChunks(items, globalStartIdx = 0) {
  const labels = items.map((item, index) => {
    const docNum = globalStartIdx + index + 1;
    return `Document #${docNum} (${chunkDisplayName(item.chunk)})`;
  });
  const docNums = items.map((_, index) => globalStartIdx + index + 1);
  let instructionsPrompt = `Abstract each of the following ${items.length} document${items.length === 1 ? '' : 's'} in order: ${labels.join(', ')}.

Return a JSON array of exactly ${items.length} object${items.length === 1 ? '' : 's'}, each with {"docIndex": <number>, "abstract": "<string>"}, matching the exact document numbers above (${docNums.join(', ')}). Each "abstract" must follow the output format from your instructions. If a document has no abstractable content, use the string "No abstractable content."

Extract every relevant fact. Do not guess at anything illegible.`;
  if (items.some(item => item.chunk.splitFrom || (item.chunk.pageStart && item.chunk.pageEnd))) {
    instructionsPrompt += ' Some files are page ranges from a larger PDF. Abstract each part fully and note the source document/page range.';
  }

  let hasVisualBlock = false;
  const interleavedContent = [];
  const textSections = [];

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const docNum = globalStartIdx + index + 1;
    const name = chunkDisplayName(item.chunk);
    const startMarker = `--- START DOCUMENT #${docNum} (${name}) ---`;
    const endMarker = `--- END DOCUMENT #${docNum} (${name}) ---`;
    const bytes = normalizeBytes(item.payloadBytes);
    const delivery = item.delivery || null;
    const renderedPages = getRenderedImagePages(item.chunk, delivery);

    if (renderedPages) {
      hasVisualBlock = true;
      const pageNote = renderedPages.length > 1
        ? `\nDOCUMENT #${docNum} (${name}) is provided as ${renderedPages.length} high-DPI rendered page images in page order.`
        : '';
      interleavedContent.push({ type: 'text', text: `${startMarker}${pageNote}` });
      interleavedContent.push(...buildRenderedImageBlocks(renderedPages));
      interleavedContent.push({ type: 'text', text: endMarker });
    } else if (isCsvChunk(item.chunk)) {
      const csvText = bytes.toString('utf8');
      const sectionText = `${startMarker}\nDOCUMENT #${docNum} (${name}) - CSV DATA:\n${csvText}\n\nAbstract this CSV as a structured ownership or lease record. Identify all owners, interests, fractions, and any other relevant title information.\n${endMarker}`;
      textSections.push(`\n\n${sectionText}`);
      interleavedContent.push({ type: 'text', text: sectionText });
    } else if (isPdfChunk(item.chunk)) {
      const pdf = pdfDeliveryParts(bytes, delivery, docNum, name);
      if (pdf.documentBlock) {
        hasVisualBlock = true;
        interleavedContent.push({ type: 'text', text: `${startMarker}${pdf.promptSuffix}` });
        interleavedContent.push(pdf.documentBlock);
        interleavedContent.push({ type: 'text', text: endMarker });
      } else {
        const sectionText = `${startMarker}${pdf.promptSuffix}\n${endMarker}`;
        textSections.push(`\n\n${sectionText}`);
        interleavedContent.push({ type: 'text', text: sectionText });
      }
    } else if (isImageChunk(item.chunk) && delivery?.mode === 'gemini_file' && delivery.fileUri) {
      hasVisualBlock = true;
      interleavedContent.push({ type: 'text', text: startMarker });
      interleavedContent.push({
        type: 'image',
        source: {
          type: 'file_uri',
          media_type: delivery.mimeType || item.chunk.mediaType,
          uri: delivery.fileUri,
          geminiFileName: delivery.geminiFileName || null,
        },
      });
      interleavedContent.push({ type: 'text', text: endMarker });
    } else if (isImageChunk(item.chunk)) {
      hasVisualBlock = true;
      interleavedContent.push({ type: 'text', text: startMarker });
      interleavedContent.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: item.chunk.mediaType,
          data: bytes.toString('base64'),
        },
      });
      interleavedContent.push({ type: 'text', text: endMarker });
    } else {
      throw new Error(`Unsupported chunk media type: ${item.chunk.mediaType || 'unknown'}`);
    }
  }

  const content = hasVisualBlock
    ? [...interleavedContent, { type: 'text', text: instructionsPrompt }]
    : [{ type: 'text', text: `${instructionsPrompt}${textSections.join('')}` }];
  return [{ role: 'user', content }];
}

export function parseBatchAbstracts(result, items, globalStartIdx = 0) {
  const trimmed = String(result || '').trim();
  const cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch (_) {
  }

  const expectedDocNums = new Set(items.map((_, index) => globalStartIdx + index + 1));
  const byDocIndex = new Map();
  let valid = Array.isArray(parsed) && parsed.length === items.length;
  if (valid) {
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        valid = false;
        break;
      }
      if (!Number.isInteger(entry.docIndex) || !expectedDocNums.has(entry.docIndex) || byDocIndex.has(entry.docIndex)) {
        valid = false;
        break;
      }
      if (typeof entry.abstract !== 'string') {
        valid = false;
        break;
      }
      const abstractText = entry.abstract.trim();
      const headerMatch = abstractText.match(/^DOCUMENT\s*#(\d+)\s*:?/i);
      if (headerMatch && Number(headerMatch[1]) !== entry.docIndex) {
        valid = false;
        break;
      }
      byDocIndex.set(entry.docIndex, abstractText);
    }
  }
  if (byDocIndex.size !== items.length) {
    valid = false;
  }

  return items.map((item, index) => ({
    chunk: item.chunk,
    abstractText: valid ? (byDocIndex.get(globalStartIdx + index + 1) ?? '') : '',
    sequenceIndex: globalStartIdx + index,
  }));
}

export function validateAbstractPersistenceInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, reason: 'Invalid abstract persistence payload.' };
  }
  const stack = [input];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, value] of Object.entries(current)) {
      if (RAW_PERSISTENCE_KEYS.has(key)) {
        return { valid: false, reason: 'Stored abstract records must not include raw document bytes, CSV text, or base64 payloads.' };
      }
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  if (typeof input.abstractText !== 'string' || !input.abstractText.trim()) {
    return { valid: false, reason: 'abstractText is required.' };
  }
  return { valid: true };
}

export function classifyAbstractionError(err) {
  if (isOriginalFileExpiredError(err)) return ORIGINAL_FILE_EXPIRED_TYPE;
  const shared = classifyProviderError(err);
  if (shared) return shared;
  const message = String(err?.message || err || '');
  if (/blob|storage|fetch/i.test(message)) return 'storage_error';
  return 'provider_error';
}

const classifyError = classifyAbstractionError;

export function sanitizeErrorMessage(err) {
  return sanitizeModelClientError(err);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function logChunkStage(stage, chunk, details = {}, enabled = false) {
  if (!enabled) return;
  try {
    console.log(JSON.stringify({
      event: 'chunk_abstraction_stage',
      stage,
      jobId: chunk?.jobId,
      chunkId: chunk?.id,
      documentId: chunk?.documentId,
      mediaType: chunk?.mediaType,
      sizeBytes: chunk?.sizeBytes ?? null,
      ...details,
    }));
  } catch {
  }
}

export function assertSafeBlobUrl(blobUrl) {
  let parsed;
  try {
    parsed = new URL(blobUrl);
  } catch {
    const error = new Error('Invalid storage URL.');
    error.statusCode = 400;
    throw error;
  }
  if (!isAllowedStorageUrl(blobUrl)) {
    const error = new Error('Chunk storage URL must be a Google Cloud Storage object URL.');
    error.statusCode = 400;
    throw error;
  }
  return parsed;
}

export function abstractionReadLimit(chunk) {
  const declared = Number(chunk.sizeBytes);
  const maximum = maxRawBlobBytesForChunk(chunk);
  return Number.isFinite(declared) && declared > 0 ? Math.min(Math.ceil(declared), maximum) : maximum;
}

export async function defaultBlobLoader(chunk, options = {}) {
  if (!chunk.blobUrl) {
    const error = new Error(`Chunk ${chunk.id} is missing a storage URL.`);
    error.statusCode = 500;
    throw error;
  }
  assertSafeBlobUrl(chunk.blobUrl);
  assertBlobSizeWithinBudget(chunk, chunk.sizeBytes);
  const maxBytes = abstractionReadLimit(chunk);
  const loader = options.blobLoader || options.objectReader || globalThis.__TITLE_ANALYZER_OBJECT_READER__ || globalThis.__TITLE_ANALYZER_BLOB_LOADER__;
  const payload = loader
    ? await loader(chunk)
    : await readObject(chunk, { ...options, maxBytes });
  assertBlobSizeWithinBudget(chunk, payload.bytes.byteLength);
  if (payload.bytes.byteLength > maxBytes) {
    const error = new Error('Chunk storage bytes exceed the admitted raw byte limit.');
    error.status = 413;
    throw error;
  }
  return payload;
}

async function defaultModelClient(request) {
  const timeoutMs = request?.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const timeout = createTimeoutSignal(timeoutMs);
  try {
    return await invokeModel(request, {
      timeoutMs,
      createTimeoutSignal: () => timeout,
    });
  } finally {
    timeout.cleanup();
  }
}

export function getBlobLoader(options) {
  return options.blobLoader || globalThis.__TITLE_ANALYZER_BLOB_LOADER__ || defaultBlobLoader;
}

function getModelClient(options) {
  return options.modelClient || globalThis.__TITLE_ANALYZER_MODEL_CLIENT__ || defaultModelClient;
}

export async function resolveChunkDelivery(chunk, payloadBytes) {
  if (Array.isArray(chunk?.renderedImages) && chunk.renderedImages.length) {
    return { mode: 'rendered_images', pages: chunk.renderedImages };
  }
  if (isPdfChunk(chunk)) {
    return await resolvePdfTextDelivery(payloadBytes, {
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
    });
  }
  return { mode: 'visual' };
}

export async function enrichVisualDeliveryForModel(delivery, chunk, payloadBytes, model, options = {}) {
  if (getRenderedImagePages(chunk, delivery)) {
    return delivery;
  }
  if (!delivery || !isGeminiModel(model)) {
    return delivery;
  }
  const needsVisualUpload = delivery.mode === 'visual' || delivery.mode === 'hybrid';
  if (!needsVisualUpload) return delivery;
  if (shouldUseOpenRouter(model)) {
    return delivery;
  }
  const bytes = delivery.mode === 'hybrid' && delivery.visualBytes
    ? normalizeBytes(delivery.visualBytes)
    : normalizeBytes(payloadBytes);
  if (!shouldUseGeminiFileApi(bytes.byteLength)) {
    return delivery;
  }
  if (!isPdfChunk(chunk) && !isImageChunk(chunk)) {
    return delivery;
  }
  const mimeType = isPdfChunk(chunk) ? 'application/pdf' : (chunk.mediaType || 'image/jpeg');
  await options.beforeUpload?.();
  try {
    const uploaded = await uploadGeminiFile(bytes, mimeType, chunkDisplayName(chunk), {
      signal: options.signal,
      timeoutMs: options.upstreamTimeoutMs,
    });
    if (delivery.mode === 'hybrid') {
      return {
        ...delivery,
        fileUri: uploaded.uri,
        geminiFileName: uploaded.name,
        mimeType: uploaded.mimeType,
        sizeBytes: bytes.byteLength,
      };
    }
    return {
      mode: 'gemini_file',
      fileUri: uploaded.uri,
      geminiFileName: uploaded.name,
      mimeType: uploaded.mimeType,
      reason: 'gemini_file_api',
      sizeBytes: bytes.byteLength,
    };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    console.warn(JSON.stringify({
      event: 'gemini_file_upload_fallback',
      chunkId: chunk?.id,
      message: sanitizeErrorMessage(err),
    }));
    try {
      assertInlineVisualCanFit(chunk, payloadBytes, delivery);
    } catch {
      throw err;
    }
    return delivery;
  }
}

async function discardUnsentGeminiFile(delivery) {
  if (delivery?.geminiFileName) await deleteGeminiFile(delivery.geminiFileName);
}

export function estimateAbstractPayloadBytes(chunk, payloadBytes = null, delivery = null) {
  const renderedPages = getRenderedImagePages(chunk, delivery);
  if (renderedPages) {
    const imageBytes = renderedPages.reduce((sum, page) => {
      if (typeof page?.data === 'string') return sum + page.data.length;
      if (page?.bytes != null) return sum + Math.ceil(normalizeBytes(page.bytes).byteLength * 1.37);
      return sum;
    }, 0);
    return imageBytes + 2_000;
  }
  if (delivery?.mode === 'text') {
    return Math.min(
      REQUEST_ENVELOPE_SAFE_BYTES,
      Buffer.byteLength(String(delivery.extractedText || ''), 'utf8') + 4_000,
    );
  }
  if (delivery?.mode === 'hybrid') {
    const textBytes = Buffer.byteLength(String(delivery.extractedText || ''), 'utf8') + 4_000;
    if (delivery.fileUri) return textBytes + 6_000;
    const visual = delivery.visualBytes?.byteLength || 0;
    return textBytes + Math.ceil(visual * 1.37);
  }
  if (delivery?.mode === 'gemini_file') {
    return 6_000;
  }
  if (isCsvChunk(chunk)) {
    const size = (payloadBytes?.byteLength ?? Number(chunk.sizeBytes)) || 0;
    return size + 500;
  }
  const size = (payloadBytes?.byteLength ?? Number(chunk.sizeBytes)) || 0;
  if (isPdfChunk(chunk)) {
    const fileMin = parseSetting(process.env.GEMINI_FILE_API_MIN_BYTES);
    return estimatePdfPlanningPayloadBytes(size, {
      geminiFileMinBytes: Number.isFinite(fileMin) && fileMin > 0 ? fileMin : 1_500_000,
    });
  }
  if (payloadBytes) {
    return Math.ceil(payloadBytes.byteLength * 1.37);
  }
  return Math.ceil(size * 1.37);
}

function sanitizeEscalationWarningMessage(message) {
  let sanitized = sanitizeModelClientError(message);
  for (const envKey of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY']) {
    const secret = process.env[envKey];
    if (typeof secret === 'string' && secret.length >= 8) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  return sanitized.slice(0, 500);
}

function logEscalationFailure({ chunk = null, model, reasons = [], errorType, message }) {
  try {
    console.warn(JSON.stringify({
      event: 'abstraction_escalation_failed',
      jobId: chunk?.jobId ?? null,
      chunkId: chunk?.id ?? null,
      model,
      reasons,
      errorType,
      message: sanitizeEscalationWarningMessage(message),
    }));
  } catch {
  }
}

export function isAbstractionEscalationEnabled({ model, escalationModel, options = {}, responseSchema = null } = {}) {
  return (!responseSchema || responseSchema === SOLO_ABSTRACT_RESPONSE_SCHEMA)
    && options?.escalationEnabled !== false
    && process.env.ABSTRACTION_ESCALATION_ENABLED !== 'false'
    && Boolean(escalationModel)
    && escalationModel !== model;
}

export function buildEscalationQualityContext(chunk, delivery = null) {
  const isCsv = chunk ? isCsvChunk(chunk) : false;
  const mode = delivery?.mode;
  const hasExtractedText = !isCsv && (mode === 'text' || mode === 'hybrid') && Boolean(String(delivery?.extractedText || '').trim());
  return {
    isCsv,
    documentText: hasExtractedText ? delivery.extractedText : null,
    textCoverage: hasExtractedText ? (mode === 'hybrid' ? 'partial' : 'full') : null,
  };
}

export async function buildEscalationRequestForChunk({
  chunk,
  payloadBytes,
  sequenceIndex = 0,
  escalationModel = resolveEscalationModel(),
  escalationMaxTokens = resolveEscalationMaxTokens(),
  options = {},
}) {
  const rawBytes = normalizeBytes(payloadBytes);
  const delivery = await enrichVisualDeliveryForModel({ mode: 'visual' }, chunk, rawBytes, escalationModel, options);
  try {
    assertInlineVisualCanFit(chunk, rawBytes, delivery);
    const messages = buildAbstractMessagesForChunk(chunk, rawBytes, sequenceIndex, delivery);
    const requestBytes = estimateRequestBytes(escalationModel, escalationMaxTokens, ABSTRACTION_PROMPT, messages);
    if (requestBytes > REQUEST_ENVELOPE_SAFE_BYTES) {
      const error = new Error(`Escalation request too large (${(requestBytes / 1024 / 1024).toFixed(1)} MB).`);
      error.status = 413;
      throw error;
    }
    return { messages, payloadBytes: requestBytes, delivery };
  } catch (err) {
    await discardUnsentGeminiFile(delivery);
    throw err;
  }
}

async function markEscalationStarted(chunk, options) {
  const store = options.store;
  if (!chunk?.id || typeof store?.markChunkEscalationStarted !== 'function') return 'unavailable';
  const outcome = await store.markChunkEscalationStarted(chunk.jobId, chunk.id, { workerId: options.workerId });
  if (outcome === 'lost') throw chunkLeaseLostError(chunk.id);
  return outcome;
}

export async function runChunkEscalation({
  chunk,
  payloadBytes,
  sequenceIndex = 0,
  escalationModel = resolveEscalationModel(),
  escalationMaxTokens = resolveEscalationMaxTokens(),
  reasons = [],
  mediaResolution = undefined,
  options = {},
}) {
  const modelClient = getModelClient(options);
  let guardError = null;
  try {
    const request = await buildEscalationRequestForChunk({
      chunk,
      payloadBytes,
      sequenceIndex,
      escalationModel,
      escalationMaxTokens,
      options,
    });
    const escalationMediaResolution = isGeminiModel(escalationModel) && !shouldUseOpenRouter(escalationModel) && messagesHaveVisualMedia(request.messages)
      ? resolveGeminiMediaResolution(mediaResolution)
      : null;
    let mark;
    try {
      await options.modelCallGuard?.();
      mark = await markEscalationStarted(chunk, options);
    } catch (err) {
      guardError = err;
      await discardUnsentGeminiFile(request.delivery);
      throw err;
    }
    if (mark === 'already_started') {
      await discardUnsentGeminiFile(request.delivery);
      logEscalationFailure({
        chunk,
        model: escalationModel,
        reasons,
        errorType: 'escalation_already_billed',
        message: 'Escalation skipped: an earlier attempt on this chunk already issued it.',
      });
      return { ok: false, truncated: false, usage: null, skipped: true };
    }
    const escalatedResponse = await modelClient({
      model: escalationModel,
      maxTokens: escalationMaxTokens,
      system: ABSTRACTION_PROMPT,
      messages: request.messages,
      payloadBytes: request.payloadBytes,
      escalation: true,
      ...(options.upstreamTimeoutMs ? { upstreamTimeoutMs: options.upstreamTimeoutMs } : {}),
      ...(escalationMediaResolution ? { mediaResolution: escalationMediaResolution } : {}),
    });
    const usage = extractUsage(escalatedResponse?.usage);
    if (isTruncatedStopReason(escalatedResponse?.stopReason)) {
      logEscalationFailure({
        chunk,
        model: escalationModel,
        reasons,
        errorType: 'output_truncated',
        message: `Escalated model output was truncated at the token limit (${escalatedResponse.stopReason}).`,
      });
      return {
        ok: false,
        truncated: true,
        usage,
        response: escalatedResponse,
        payloadBytes: request.payloadBytes,
      };
    }
    const text = String(escalatedResponse?.text || '').trim();
    if (!text) {
      logEscalationFailure({
        chunk,
        model: escalationModel,
        reasons,
        errorType: 'empty_output',
        message: 'Escalated model returned empty output.',
      });
      return {
        ok: false,
        truncated: false,
        usage,
        response: escalatedResponse,
        payloadBytes: request.payloadBytes,
      };
    }
    return {
      ok: true,
      text: escalatedResponse.text || '',
      model: escalatedResponse.model || escalationModel,
      usage,
      payloadBytes: request.payloadBytes,
      deliveryMode: request.delivery.mode,
      stopReason: escalatedResponse.stopReason || null,
    };
  } catch (err) {
    if (guardError) throw guardError;
    logEscalationFailure({
      chunk,
      model: escalationModel,
      reasons,
      errorType: classifyError(err),
      message: err?.message || String(err),
    });
    return {
      ok: false,
      truncated: false,
      usage: null,
      error: err,
    };
  }
}

const isTruncatedStopReason = stopReason => stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded';

export async function runModelAbstraction({
  messages,
  model,
  maxTokens,
  payloadBytes,
  escalationModel = resolveEscalationModel(),
  escalationMaxTokens = resolveEscalationMaxTokens(),
  responseSchema = null,
  chunk = null,
  rawPayloadBytes = null,
  sequenceIndex = 0,
  escalationContext = {},
  mediaResolution = undefined,
  options = {},
}) {
  const modelClient = getModelClient(options);
  const schemaForModel = responseSchema
    && isGeminiModel(model)
    && !(responseSchema === SOLO_ABSTRACT_RESPONSE_SCHEMA && shouldUseOpenRouter(model))
    ? responseSchema
    : null;
  const hasVisualMedia = messagesHaveVisualMedia(messages);
  const mediaResolutionForModel = isGeminiModel(model) && !shouldUseOpenRouter(model) && hasVisualMedia
    ? resolveGeminiMediaResolution(mediaResolution)
    : null;
  const guard = typeof options.modelCallGuard === 'function' ? options.modelCallGuard : null;
  if (guard) await guard();
  let response = await modelClient({
    model,
    maxTokens,
    system: ABSTRACTION_PROMPT,
    messages,
    payloadBytes,
    ...(options.upstreamTimeoutMs ? { upstreamTimeoutMs: options.upstreamTimeoutMs } : {}),
    ...(schemaForModel ? { responseSchema: schemaForModel } : {}),
    ...(mediaResolutionForModel ? { mediaResolution: mediaResolutionForModel } : {}),
  });
  if (schemaForModel === SOLO_ABSTRACT_RESPONSE_SCHEMA && !isTruncatedStopReason(response?.stopReason)) {
    response = { ...response, text: formatSoloStructuredAbstract(response.text) };
  }
  let usage = extractUsage(response.usage);
  let finalPayloadBytes = payloadBytes;
  const escalationEnabled = isAbstractionEscalationEnabled({ model, escalationModel, options, responseSchema });
  const assessment = escalationEnabled
    ? evaluateAbstractEscalation(response.text, usage, maxTokens, escalationContext)
    : { shouldEscalate: false, reasons: [], quality: null };
  let escalated = false;

  if (escalationEnabled && assessment.shouldEscalate) {
    if (chunk && rawPayloadBytes != null) {
      const escalatedResult = await runChunkEscalation({
        chunk,
        payloadBytes: rawPayloadBytes,
        sequenceIndex,
        escalationModel,
        escalationMaxTokens,
        reasons: assessment.reasons,
        mediaResolution,
        options,
      });
      if (escalatedResult.usage) {
        usage = addUsage(usage, escalatedResult.usage);
      }
      if (escalatedResult.ok) {
        response = {
          text: escalatedResult.text,
          model: escalatedResult.model,
          stopReason: escalatedResult.stopReason,
        };
        finalPayloadBytes = escalatedResult.payloadBytes ?? finalPayloadBytes;
        escalated = true;
      } else if (escalatedResult.truncated) {
        response = escalatedResult.response;
        finalPayloadBytes = escalatedResult.payloadBytes ?? finalPayloadBytes;
        escalated = true;
      }
    } else {
      const escalationMediaResolution = isGeminiModel(escalationModel) && !shouldUseOpenRouter(escalationModel) && hasVisualMedia
        ? resolveGeminiMediaResolution(mediaResolution)
        : null;
      let guardError = null;
      try {
        try {
          if (guard) await guard();
        } catch (err) {
          guardError = err;
          throw err;
        }
        const escalatedResponse = await modelClient({
          model: escalationModel,
          maxTokens: escalationMaxTokens,
          system: ABSTRACTION_PROMPT,
          messages,
          payloadBytes,
          escalation: true,
          ...(options.upstreamTimeoutMs ? { upstreamTimeoutMs: options.upstreamTimeoutMs } : {}),
          ...(escalationMediaResolution ? { mediaResolution: escalationMediaResolution } : {}),
        });
        usage = addUsage(usage, extractUsage(escalatedResponse.usage));
        if (isTruncatedStopReason(escalatedResponse?.stopReason)) {
          logEscalationFailure({
            chunk,
            model: escalationModel,
            reasons: assessment.reasons,
            errorType: 'output_truncated',
            message: `Escalated model output was truncated at the token limit (${escalatedResponse.stopReason}).`,
          });
          response = escalatedResponse;
          escalated = true;
        } else if (String(escalatedResponse?.text || '').trim()) {
          response = escalatedResponse;
          escalated = true;
        } else {
          logEscalationFailure({
            chunk,
            model: escalationModel,
            reasons: assessment.reasons,
            errorType: 'empty_output',
            message: 'Escalated model returned empty output.',
          });
        }
      } catch (err) {
        if (guardError) throw guardError;
        logEscalationFailure({
          chunk,
          model: escalationModel,
          reasons: assessment.reasons,
          errorType: classifyError(err),
          message: err?.message || String(err),
        });
      }
    }
  }
  if (isTruncatedStopReason(response.stopReason)) {
    const err = new Error(`Model output was truncated at the token limit (${response.stopReason}).`);
    err.code = 'output_truncated';
    throw err;
  }
  return {
    text: response.text || '',
    model: response.model || model,
    usage,
    escalated,
    escalationReasons: escalated ? assessment.reasons : [],
    payloadBytes: finalPayloadBytes,
  };
}

const SOURCE_CONFLICT_REASON = /^(?:fraction_mismatch|reservation_fraction_mismatch|legal_desc_mismatch|low_text_match|inverted_dates|minerals_without_fraction|identity_field_mismatch:.+)$/;

// The note travels inside the abstract, so reuse and later jobs keep it.
export function noteUnresolvedConflicts(text, context = null) {
  if (!context || context.isCsv || context.checkStructure === false) return text;
  const { reasons } = validateAbstractQuality(text, {
    documentText: context.documentText ?? null,
    textCoverage: context.textCoverage ?? 'full',
  });
  const conflicts = reasons.filter(reason => SOURCE_CONFLICT_REASON.test(reason));
  return conflicts.length
    ? `${text}\nREVIEW REQUIRED: This abstract may not match the source document (${conflicts.join(', ')}). Verify manually.`
    : text;
}

export async function persistCompletedAbstract({
  store,
  chunk,
  workerId,
  sequenceIndex,
  abstractText,
  modelUsed,
  payloadBytes,
  usage,
  latencyMs,
  attemptCount,
  qualityContext = null,
}) {
  const record = {
    jobId: chunk.jobId,
    documentId: chunk.documentId,
    chunkId: chunk.id,
    abstractText: noteUnresolvedConflicts(stripDocumentLabel(abstractText, sequenceIndex + 1), qualityContext),
    modelUsed,
    payloadBytes,
    latencyMs,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    status: 'completed',
    attemptCount,
    workerId,
  };
  const validation = validateAbstractPersistenceInput(record);
  if (!validation.valid) {
    const error = new Error(validation.reason);
    error.status = 500;
    throw error;
  }
  const latestChunk = store.getChunk
    ? await store.getChunk(chunk.jobId, chunk.id)
    : chunk;
  if (
    !latestChunk
    || latestChunk.abstractionStatus !== 'processing'
    || (latestChunk.abstractionWorkerId && latestChunk.abstractionWorkerId !== workerId)
  ) {
    return { status: 'stale', chunkId: chunk.id };
  }
  const saved = await store.saveDocumentAbstract(record);
  if (!saved) {
    return { status: 'stale', chunkId: chunk.id };
  }
  return { status: 'completed', chunkId: chunk.id, abstract: record };
}

async function defaultBlobWriter(parentChunk, childName, bytes) {
  return await writeObject(parentChunk, childName, bytes);
}

function getBlobWriter(options) {
  return options.blobWriter || globalThis.__TITLE_ANALYZER_BLOB_WRITER__ || defaultBlobWriter;
}

function extractUsage(usage = {}) {
  return {
    inputTokens: Number.isInteger(usage.input_tokens) ? usage.input_tokens : Number.isInteger(usage.inputTokens) ? usage.inputTokens : null,
    outputTokens: Number.isInteger(usage.output_tokens) ? usage.output_tokens : Number.isInteger(usage.outputTokens) ? usage.outputTokens : null,
  };
}

function sumNullableTokenCounts(a, b) {
  if (a == null && b == null) return null;
  return (a || 0) + (b || 0);
}

export function addUsage(left, right) {
  return {
    inputTokens: sumNullableTokenCounts(left?.inputTokens, right?.inputTokens),
    outputTokens: sumNullableTokenCounts(left?.outputTokens, right?.outputTokens),
  };
}

export function evaluateAbstractEscalation(text, usage = {}, maxTokens = ABSTRACT_MAX_TOKENS, context = {}) {
  const value = String(text || '').trim();
  const reasons = [];
  if (!value) {
    reasons.push('empty_output');
  } else {
    if (!context?.isCsv && hasKeyIllegibleMarker(value)) {
      reasons.push('illegible_marker');
    }
    if (/CONFIDENCE:\s*(low|limited|poor|unclear|uncertain)/i.test(value)) {
      reasons.push('low_confidence');
    }
  }
  const outputTokens = Number(usage?.outputTokens ?? usage?.output_tokens ?? 0);
  if (Number.isFinite(outputTokens) && maxTokens > 0 && outputTokens >= Math.floor(maxTokens * 0.9)) {
    reasons.push('near_token_limit');
  }
  let quality = null;
  if (value && context?.checkStructure !== false && !context?.isCsv) {
    quality = validateAbstractQuality(value, {
      documentText: context?.documentText ?? null,
      textCoverage: context?.textCoverage ?? 'full',
    });
    for (const reason of quality.reasons) {
      reasons.push(reason);
    }
  }
  return {
    shouldEscalate: reasons.length > 0,
    reasons,
    quality,
  };
}

export function shouldEscalateAbstract(text, usage = {}, maxTokens = ABSTRACT_MAX_TOKENS, context = {}) {
  return evaluateAbstractEscalation(text, usage, maxTokens, context).shouldEscalate;
}

export function stripDocumentLabel(text, docNum) {
  const value = String(text || '').trim();
  const regex = new RegExp(`^DOCUMENT\\s*#${docNum}\\s*:?\\s*`, 'i');
  return value.replace(regex, '').trim() || value;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function computePdfSplitRanges(pageCount, sourcePageStart = 1, sourcePageEnd = null) {
  if (!Number.isInteger(pageCount) || pageCount <= 1) return [];
  const start = Number.isInteger(sourcePageStart) && sourcePageStart >= 1 ? sourcePageStart : 1;
  const end = Number.isInteger(sourcePageEnd) && sourcePageEnd >= start ? sourcePageEnd : start + pageCount - 1;
  if (end <= start) return [];

  const overlap = pageCount >= 4 ? 1 : 0;
  const leftCount = Math.ceil(pageCount / 2);
  const rightStartIndex = leftCount - overlap;
  return [
    { startPageIndex: 0, endPageIndex: leftCount - 1, pageStart: start, pageEnd: start + leftCount - 1 },
    { startPageIndex: rightStartIndex, endPageIndex: pageCount - 1, pageStart: start + rightStartIndex, pageEnd: end },
  ];
}

export async function splitPdfChunk(parentChunk, bytes, reason, options) {
  if (!isPdfChunk(parentChunk)) {
    return false;
  }
  const hasAtomicCommit = typeof options.store?.commitSplitPdfChunks === 'function';
  if (!hasAtomicCommit && (!options.store?.createSplitChunk || !options.store?.markChunkAbstractionSplitSuperseded)) {
    return false;
  }
  const { PDFDocument } = await import('pdf-lib');
  const source = await PDFDocument.load(normalizeBytes(bytes), { ignoreEncryption: true });
  // pdf-lib cannot decrypt, so split children of an encrypted PDF would be blank pages.
  if (source.isEncrypted) return false;
  const pageCount = source.getPageCount();
  if (pageCount <= 1) return false;

  const sourcePageStart = parentChunk.pageStart || 1;
  const sourcePageEnd = parentChunk.pageEnd && parentChunk.pageEnd >= sourcePageStart
    ? parentChunk.pageEnd
    : sourcePageStart + pageCount - 1;
  const ranges = computePdfSplitRanges(pageCount, sourcePageStart, sourcePageEnd);
  if (!ranges.length) return false;
  const baseName = String(parentChunk.originalFilename || 'document.pdf').replace(/\.pdf$/i, '');

  const preparedChildren = [];
  for (const range of ranges) {
    const childDoc = await PDFDocument.create();
    const indices = [];
    for (let i = range.startPageIndex; i <= range.endPageIndex; i++) indices.push(i);
    const pages = await childDoc.copyPages(source, indices);
    for (const page of pages) childDoc.addPage(page);
    const childBytes = Buffer.from(await childDoc.save());
    const childName = `${baseName} (pp ${range.pageStart}${range.pageEnd === range.pageStart ? '' : `-${range.pageEnd}`}).pdf`;
    const blob = await getBlobWriter(options)(parentChunk, childName, childBytes);
    preparedChildren.push({
      originalFilename: childName,
      mediaType: 'application/pdf',
      sizeBytes: childBytes.byteLength,
      pageStart: range.pageStart,
      pageEnd: range.pageEnd,
      splitFrom: parentChunk.splitFrom || parentChunk.originalFilename,
      fingerprint: `${parentChunk.fingerprint || parentChunk.id}:split:${range.pageStart}-${range.pageEnd}`,
      checksumSha256: sha256Hex(childBytes),
      chunkOrder: parentChunk.chunkOrder,
      blobKey: blob.blobKey,
      blobUrl: blob.blobUrl,
      splitParentChunkId: parentChunk.id,
      splitReason: reason,
      workerId: options.workerId,
    });
  }

  if (hasAtomicCommit) {
    const committed = await options.store.commitSplitPdfChunks(
      parentChunk.jobId,
      parentChunk.documentId,
      parentChunk.id,
      preparedChildren,
      { reason, workerId: options.workerId },
    );
    return Boolean(committed);
  }

  const createdChildIds = [];
  const splitFailure = {
    errorType: 'storage_error',
    errorMessage: 'PDF split child creation failed.',
    workerId: options.workerId,
  };
  let splitComplete = false;
  try {
    for (const childInput of preparedChildren) {
      const child = await options.store.createSplitChunk(parentChunk.jobId, parentChunk.documentId, childInput);
      if (!child) return false;
      createdChildIds.push(child.id);
    }

    const superseded = await options.store.markChunkAbstractionSplitSuperseded(parentChunk.jobId, parentChunk.id, reason, options.workerId);
    if (!superseded) return false;
    splitComplete = true;
    return true;
  } finally {
    if (!splitComplete) await abandonSplitChildren(options.store, parentChunk, createdChildIds, splitFailure);
  }
}

async function abandonSplitChildren(store, parentChunk, childIds, failure) {
  await Promise.allSettled(childIds.map(async childId => {
    if (!store.discardSplitChunk) {
      return store.markChunkAbstractionFailed?.(parentChunk.jobId, childId, failure);
    }
    return store.discardSplitChunk(parentChunk.jobId, childId, {
      splitParentChunkId: parentChunk.id,
      workerId: failure.workerId,
    });
  }));
}

export function computeRetryBackoff(attempt, retryAfterMs = 0) {
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(Math.floor(retryAfterMs), MAX_RETRY_WAIT_MS);
  }
  return Math.min(2000 * (2 ** Math.max(0, attempt - 1)), MAX_RETRY_WAIT_MS);
}

export function extractRetryAfterMs(err) {
  if (err?.retryAfterMs != null) {
    const ms = Number(err.retryAfterMs);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  const raw = err?.retryAfter ?? err?.headers?.['retry-after'] ?? err?.response?.headers?.['retry-after'];
  if (raw == null || raw === '') return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return seconds > 0 ? seconds * 1000 : 0;
  }
  const targetMs = Date.parse(String(raw));
  if (Number.isFinite(targetMs)) {
    const delta = targetMs - Date.now();
    return delta > 0 ? delta : 0;
  }
  return 0;
}

export async function claimChunkWithLease(store, chunk, workerId, leaseMs, maxAttempts) {
  if (store.claimChunkForAbstraction) {
    return await store.claimChunkForAbstraction(chunk.jobId, chunk.id, {
      workerId,
      leaseMs,
      maxAttempts,
    });
  }
  if (store.markChunkAbstractionProcessing) {
    return await store.markChunkAbstractionProcessing(chunk.jobId, chunk.id);
  }
  return chunk;
}

export async function tryReuseExistingAbstract(store, chunk, workerId) {
  if (!store?.getDocumentAbstractByChunkId) return null;
  if ((chunk.abstractionStatus || 'pending') !== 'processing') return null;
  if (chunk.abstractionWorkerId && workerId && chunk.abstractionWorkerId !== workerId) return null;
  const existing = await store.getDocumentAbstractByChunkId(chunk.jobId, chunk.id);
  if (existing?.abstractText?.trim()) {
    return { source: 'same_chunk', abstractText: existing.abstractText, modelUsed: existing.modelUsed || ABSTRACT_MODEL };
  }
  const attemptCount = Math.max(0, Number(chunk.abstractionAttempts) || 0);
  if (attemptCount <= 1 && store.findReusableAbstractForChunk) {
    const donor = await store.findReusableAbstractForChunk(chunk.jobId, chunk);
    if (donor?.abstractText?.trim()) {
      return {
        source: 'peer_chunk',
        abstractText: donor.abstractText,
        modelUsed: donor.modelUsed || ABSTRACT_MODEL,
        donorChunkId: donor.chunkId,
      };
    }
  }
  return null;
}

export async function processChunkAbstraction(chunk, options = {}) {
  const store = options.store;
  const model = options.model || ABSTRACT_MODEL;
  const maxTokens = options.maxTokens || ABSTRACT_MAX_TOKENS;
  const maxAttempts = options.maxAttempts || getAbstractionConfig().maxAttempts;
  const leaseMs = options.leaseMs || DEFAULT_LEASE_MS;
  const workerId = options.workerId || `wkr_${Math.random().toString(36).slice(2, 10)}`;
  const sequenceIndex = Number.isInteger(options.sequenceIndex) ? options.sequenceIndex : chunk.chunkOrder || 0;
  const startedAt = Date.now();
  const claimedChunk = await claimChunkWithLease(store, chunk, workerId, leaseMs, maxAttempts);
  if (!claimedChunk) {
    return { status: 'skipped', chunkId: chunk.id };
  }
  if (claimedChunk.abstractionStatus === 'failed') {
    return {
      status: 'failed',
      chunkId: claimedChunk.id,
      failure: {
        errorType: claimedChunk.abstractionErrorType || 'max_attempts',
        errorMessage: claimedChunk.abstractionErrorMessage || 'Abstraction attempt limit exceeded.',
      },
    };
  }
  const processingChunk = claimedChunk;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const attemptCount = Math.max(1, Number(processingChunk.abstractionAttempts) || 1);
  const stageLoggingEnabled = options.logStages || process.env.WORKER_STAGE_LOGS === 'true';

  const renewLeaseMs = callLeaseMs(leaseMs, upstreamTimeoutMs);
  const modelCallGuard = async () => {
    if (typeof options.chunkLeaseGuard === 'function') {
      const outcome = await options.chunkLeaseGuard(processingChunk, renewLeaseMs);
      if (outcome === 'lost') throw chunkLeaseLostError(processingChunk.id);
      if (outcome !== undefined) return;
    }
    const outcome = await renewChunkLease(store, processingChunk, { workerId, leaseMs: renewLeaseMs });
    if (outcome === 'lost') throw chunkLeaseLostError(processingChunk.id);
  };

  let loadedPayload = null;
  let delivery = null;
  try {
    const reuse = await tryReuseExistingAbstract(store, claimedChunk, workerId);
    if (reuse) {
      const record = {
        jobId: processingChunk.jobId,
        documentId: processingChunk.documentId,
        chunkId: processingChunk.id,
        abstractText: stripDocumentLabel(reuse.abstractText, sequenceIndex + 1),
        modelUsed: reuse.modelUsed,
        payloadBytes: 0,
        latencyMs: Date.now() - startedAt,
        inputTokens: 0,
        outputTokens: 0,
        status: 'completed',
        attemptCount,
        workerId,
      };
      const validation = validateAbstractPersistenceInput(record);
      if (!validation.valid) {
        const error = new Error(validation.reason);
        error.status = 500;
        throw error;
      }
      const saved = await store.saveDocumentAbstract(record, { reuseSource: reuse.source });
      if (!saved) {
        return { status: 'stale', chunkId: processingChunk.id };
      }
      logChunkStage('reused_abstract', processingChunk, {
        workerId,
        attemptCount,
        reuseSource: reuse.source,
        donorChunkId: reuse.donorChunkId || null,
        elapsedMs: Date.now() - startedAt,
      }, stageLoggingEnabled);
      return { status: 'completed', chunkId: processingChunk.id, abstract: record, reused: true };
    }
    logChunkStage('claimed', processingChunk, { workerId, attemptCount }, stageLoggingEnabled);
    const payload = options.preloadedPayload?.chunkId === processingChunk.id
      ? options.preloadedPayload.payload
      : await getBlobLoader(options)(processingChunk);
    loadedPayload = payload;
    logChunkStage('loaded', processingChunk, {
      workerId,
      attemptCount,
      loadedBytes: payload.bytes?.byteLength ?? null,
      loadedMediaType: payload.mediaType || processingChunk.mediaType || null,
      elapsedMs: Date.now() - startedAt,
    }, stageLoggingEnabled);
    const resolvedDelivery = options.preloadedDelivery?.chunkId === processingChunk.id
      ? options.preloadedDelivery.delivery
      : await resolveChunkDelivery(processingChunk, payload.bytes);
    delivery = await enrichVisualDeliveryForModel(
      resolvedDelivery,
      processingChunk,
      payload.bytes,
      model,
      { ...options, beforeUpload: modelCallGuard },
    );
    assertInlineVisualCanFit(processingChunk, payload.bytes, delivery);
    const messages = buildAbstractMessagesForChunk(processingChunk, payload.bytes, sequenceIndex, delivery);
    const payloadBytes = estimateRequestBytes(model, maxTokens, ABSTRACTION_PROMPT, messages);
    if (payloadBytes > REQUEST_ENVELOPE_SAFE_BYTES) {
      const error = new Error(`Abstraction request too large (${(payloadBytes / 1024 / 1024).toFixed(1)} MB).`);
      error.status = 413;
      throw error;
    }
    logChunkStage('model_start', processingChunk, {
      workerId,
      attemptCount,
      model,
      payloadBytes,
      deliveryMode: delivery.mode,
      elapsedMs: Date.now() - startedAt,
    }, stageLoggingEnabled);
    const modelResult = await runModelAbstraction({
      messages,
      model,
      maxTokens,
      payloadBytes,
      escalationModel: options.escalationModel ?? resolveEscalationModel(),
      escalationMaxTokens: options.escalationMaxTokens ?? resolveEscalationMaxTokens(),
      responseSchema: !isCsvChunk(processingChunk) && isGeminiModel(model) && !shouldUseOpenRouter(model) ? SOLO_ABSTRACT_RESPONSE_SCHEMA : null,
      chunk: processingChunk,
      rawPayloadBytes: payload.bytes,
      sequenceIndex,
      escalationContext: buildEscalationQualityContext(processingChunk, delivery),
      mediaResolution: options.mediaResolution,
      options: { ...options, workerId, modelCallGuard },
    });
    const finalPayloadBytes = modelResult.payloadBytes ?? payloadBytes;
    logChunkStage('model_response', processingChunk, {
      workerId,
      attemptCount,
      modelUsed: modelResult.model,
      payloadBytes: finalPayloadBytes,
      deliveryMode: delivery.mode,
      escalated: modelResult.escalated,
      ...(modelResult.escalated ? { escalationReasons: modelResult.escalationReasons } : {}),
      elapsedMs: Date.now() - startedAt,
    }, stageLoggingEnabled);
    const saved = await persistCompletedAbstract({
      store,
      chunk: processingChunk,
      workerId,
      sequenceIndex,
      abstractText: modelResult.text,
      modelUsed: modelResult.model,
      payloadBytes: finalPayloadBytes,
      usage: modelResult.usage,
      latencyMs: Date.now() - startedAt,
      attemptCount,
      qualityContext: buildEscalationQualityContext(processingChunk, delivery),
    });
    if (saved.status === 'completed') {
      logChunkStage('saved', processingChunk, { workerId, attemptCount, payloadBytes: finalPayloadBytes, elapsedMs: Date.now() - startedAt }, stageLoggingEnabled);
    }
    return saved;
  } catch (err) {
    await discardUnsentGeminiFile(delivery);
    if (isChunkLeaseLostError(err)) return { status: 'stale', chunkId: processingChunk.id };
    const expired = isOriginalFileExpiredError(err);
    const errorType = expired ? ORIGINAL_FILE_EXPIRED_TYPE : classifyError(err);
    const errorMessage = expired ? ORIGINAL_FILE_EXPIRED_MESSAGE : sanitizeErrorMessage(err);
    logChunkStage('error', processingChunk, {
      workerId,
      attemptCount,
      errorType,
      errorMessage,
      elapsedMs: Date.now() - startedAt,
    }, stageLoggingEnabled);
    if (loadedPayload && !options.signal?.aborted && ['payload_too_large', 'upstream_timeout', 'output_truncated'].includes(errorType)) {
      const split = await splitPdfChunk(processingChunk, loadedPayload.bytes, errorType, { ...options, workerId }).catch(() => false);
      if (split) {
        return { status: 'split_superseded', chunkId: processingChunk.id };
      }
    }
    const failure = {
      errorType,
      errorMessage,
      latencyMs: Date.now() - startedAt,
      modelUsed: model,
      workerId,
    };
    const isRetryable = ['rate_limit', 'upstream_timeout', 'provider_error', 'storage_error'].includes(errorType);
    const hasAttemptsLeft = attemptCount < maxAttempts;
    if (isRetryable && hasAttemptsLeft && store.markChunkAbstractionRetryWait) {
      const retryAtMs = Date.now() + computeRetryBackoff(attemptCount, extractRetryAfterMs(err));
      const updated = await store.markChunkAbstractionRetryWait(processingChunk.jobId, processingChunk.id, {
        ...failure,
        retryAtIso: new Date(retryAtMs).toISOString(),
      });
      if (!updated) return { status: 'stale', chunkId: processingChunk.id };
      return { status: 'retry_wait', chunkId: processingChunk.id, failure, retryAt: retryAtMs };
    }
    if (store.markChunkAbstractionFailed) {
      const updated = await store.markChunkAbstractionFailed(processingChunk.jobId, processingChunk.id, failure);
      if (!updated) return { status: 'stale', chunkId: processingChunk.id };
    }
    return { status: 'failed', chunkId: processingChunk.id, failure };
  }
}

export async function retryChunkAbstraction(jobId, chunkId, options = {}) {
  const store = options.store;
  if (!store) throw new Error('A job store is required.');
  if (store.resetStaleProcessingChunks) {
    await store.resetStaleProcessingChunks(jobId, options.staleProcessingMs || STALE_PROCESSING_MS);
  }
  const job = await store.getJob(jobId);
  if (job?.status === 'canceled') {
    const error = new Error('Job has been canceled.');
    error.statusCode = 409;
    throw error;
  }
  const chunk = await store.getChunk(jobId, chunkId);
  if (!chunk) {
    const error = new Error('Chunk not found.');
    error.statusCode = 404;
    throw error;
  }
  if (!['failed', 'retry_wait'].includes(chunk.abstractionStatus)) {
    const error = new Error('Only failed or retry_wait chunks can be retried.');
    error.statusCode = 409;
    throw error;
  }
  if (chunk.abstractionErrorType === ORIGINAL_FILE_EXPIRED_TYPE || await jobObjectIsMissing(chunk)) {
    if (store.markFailedChunkExpired) await store.markFailedChunkExpired(jobId, chunkId);
    const error = new Error(ORIGINAL_FILE_EXPIRED_MESSAGE);
    error.statusCode = 409;
    throw error;
  }
  const reset = store.resetChunkAbstraction ? await store.resetChunkAbstraction(jobId, chunkId) : { ...chunk, abstractionStatus: 'pending' };
  if (!reset) {
    const error = new Error('Chunk is no longer eligible for retry.');
    error.statusCode = 409;
    throw error;
  }
  const result = await processChunkAbstraction(reset, { ...options, store, sequenceIndex: reset.chunkOrder || 0 });
  const status = store.getAbstractionStatus ? await store.getAbstractionStatus(jobId) : null;
  return { result, status };
}

export function serverAbstractionSetupError() {
  if (!storageIsConfigured() && !globalThis.__TITLE_ANALYZER_BLOB_LOADER__) {
    return 'Google Cloud Storage is not configured. Set GCS_BUCKET to enable server-side abstraction.';
  }
  if (!globalThis.__TITLE_ANALYZER_MODEL_CLIENT__) {
    const keyError = abstractionApiKeyError(ABSTRACT_MODEL);
    if (keyError) return keyError;
  }
  return null;
}
