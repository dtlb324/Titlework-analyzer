const MAX_FILES = 400;
const CLOUD_RUN_MAX_REQUEST_BYTES = 20_000_000;
const REQUEST_ENVELOPE_SAFE_BYTES = 18_000_000;
const REQUEST_OVERHEAD_BYTES = 350_000;
const MAX_PAYLOAD_BYTES = REQUEST_ENVELOPE_SAFE_BYTES - REQUEST_OVERHEAD_BYTES;
const MAX_DOCS_PER_BATCH = 24;
const LARGE_FILE_BYTES = 800_000;
const TIMEOUT_SAFE_FILE_BYTES = 800_000;
const TIMEOUT_SPLIT_CHUNK_RAW = 1_500_000;
const CLOUD_RUN_REQUEST_TIMEOUT_MS = 240_000;
const ABSTRACT_CONCURRENCY = 2;
const DURABLE_UPLOAD_CONCURRENCY = 4;
const SYNTHESIS_CHUNK_SIZE = 120;
const FOLLOWUP_HISTORY_TURNS = 4;
const CLIENT_MAX_REQUESTS_PER_MIN = 120;
const MIN_REQUEST_GAP_MS = 500;
const MAX_RETRIES = 8;
const MAX_PDF_CHUNK_RAW_BYTES = 7_500_000;
const LONG_PDF_PAGE_THRESHOLD = 15;

const ABSTRACT_MODEL = 'gemini-helium';
const ABSTRACT_ESCALATION_MODEL = 'claude-sonnet-5-6';
const SYNTHESIS_MODEL = 'claude-sonnet-5-6';
const SYNTHESIS_PARTIAL_MODEL = 'gemini-helium';
const ABSTRACT_MAX_TOKENS = 2000;
const JOB_DOCUMENT_LIMIT = 2000; // Matches MAX_TOTAL_DOCUMENTS on the server.
const SYNTHESIS_PARTIAL_MAX_TOKENS = 5000;
const ABSTRACT_ESCALATION_MAX_TOKENS = 4096;
const SYNTHESIS_MAX_TOKENS = 8000;

let requestTimestamps = [];
let requestSlotQueue = Promise.resolve();
let activeProgressTimer = null;
let observedBatchBytesPerMs = 80;
let activeJobId = null;
let activeJobPollTimer = null;
let displacedRunPollJobId = null;
let jobPatchQueue = Promise.resolve();
let activeJobCompletedDocuments = 0;

function createRequestId() {
  const random = Math.random().toString(36).slice(2, 10);
  return `req_${Date.now().toString(36)}_${random}`;
}

function safeJsonStringify(value) {
  return JSON.stringify(value);
}

function utf8ByteLength(value) {
  const text = String(value);
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

function buildBackendPayload(model, max_tokens, system, messages) {
  return { model, max_tokens, system, messages };
}

function serializeBackendPayload(model, max_tokens, system, messages) {
  const payload = buildBackendPayload(model, max_tokens, system, messages);
  const body = safeJsonStringify(payload);
  return { payload, body, bytes: utf8ByteLength(body) };
}

function assertRequestEnvelope(model, max_tokens, system, messages, label = 'Request') {
  const serialized = serializeBackendPayload(model, max_tokens, system, messages);
  if (serialized.bytes > REQUEST_ENVELOPE_SAFE_BYTES) {
    throw new Error(`${label} too large: ${(serialized.bytes / 1024 / 1024).toFixed(1)} MB exceeds the app's ${(REQUEST_ENVELOPE_SAFE_BYTES / 1024 / 1024).toFixed(1)} MB request safety budget. Split the documents or reduce scan resolution.`);
  }
  return serialized;
}

function fileProcessingWeight(file) {
  if (isImageFile(file)) return 1.25;
  if (isCsvFile(file)) return 0.75;
  return 1;
}

function estimateBatchTimeMs(batch, model = ABSTRACT_MODEL) {
  const files = batch.files || batch;
  let payload = 0;
  for (const f of files) payload += estimateFilePayload(f) * fileProcessingWeight(f);
  const docs = files.length;
  const bytesPerMs = Math.max(30, Math.min(observedBatchBytesPerMs, 100));
  const modelMultiplier = model === SYNTHESIS_MODEL ? 1.3 : 1;
  const payloadMs = Math.min((payload / bytesPerMs) * modelMultiplier, 35_000);
  return 7000 + docs * 5000 + payloadMs;
}

function batchExceedsTimeoutLimit(files) {
  return files.length > 0 && estimateBatchTimeMs({ files }) > CLOUD_RUN_REQUEST_TIMEOUT_MS;
}

function recordBatchLatency(files, elapsedMs) {
  if (!files.length || elapsedMs <= 0) return;
  const baselineMs = 7000 + files.length * 5000;
  const payloadMs = Math.max(1, elapsedMs - baselineMs);
  const payloadBytes = files.reduce((sum, file) => sum + estimateFilePayload(file) * fileProcessingWeight(file), 0);
  const measuredBytesPerMs = payloadBytes / payloadMs;
  if (Number.isFinite(measuredBytesPerMs) && measuredBytesPerMs > 0) {
    observedBatchBytesPerMs = observedBatchBytesPerMs * 0.7 + measuredBytesPerMs * 0.3;
  }
}

function splitFilesForTimeout(files) {
  if (!files.length) return [];
  if (files.length === 1 || !batchExceedsTimeoutLimit(files)) return [files];
  const mid = Math.ceil(files.length / 2);
  return [
    ...splitFilesForTimeout(files.slice(0, mid)),
    ...splitFilesForTimeout(files.slice(mid)),
  ];
}

function finalizeBatchesForTimeout(batches) {
  const split = [];
  for (const batch of batches) {
    for (const files of splitFilesForTimeout(batch.files)) {
      split.push({ files, globalStart: 0 });
    }
  }
  let globalStart = 0;
  for (const batch of split) {
    batch.globalStart = globalStart;
    globalStart += batch.files.length;
  }
  return split;
}

function sumParallelWaves(batchTimes, concurrency) {
  const times = batchTimes.slice();
  let total = 0;
  while (times.length) {
    const wave = times.splice(0, concurrency);
    total += Math.max(...wave);
  }
  return total;
}

function countSynthesisSteps(docCount) {
  if (docCount <= SYNTHESIS_CHUNK_SIZE) return 1;
  return Math.ceil(docCount / SYNTHESIS_CHUNK_SIZE) + 1;
}

function estimateSynthesisTimeMs(docCount) {
  if (docCount <= SYNTHESIS_CHUNK_SIZE) {
    return 28000 + docCount * 800;
  }
  const segments = Math.ceil(docCount / SYNTHESIS_CHUNK_SIZE);
  let total = 0;
  for (let i = 0; i < segments; i++) {
    const segDocs = Math.min(SYNTHESIS_CHUNK_SIZE, docCount - i * SYNTHESIS_CHUNK_SIZE);
    total += 32000 + segDocs * 600;
  }
  return total + 45000 + segments * 8000;
}

function estimateThrottleOverheadMs(requestCount) {
  const slotMs = requestCount * MIN_REQUEST_GAP_MS;
  const rateLimitBuffer = requestCount > 80 ? Math.floor(requestCount / 100) * 15000 : 0;
  return slotMs + rateLimitBuffer;
}

function buildProcessingPlan(abstractFiles, synthesisDocCount) {
  const batches = buildAdaptiveBatches(abstractFiles);
  const batchTimes = batches.map(estimateBatchTimeMs);
  const abstractMs = sumParallelWaves(batchTimes, ABSTRACT_CONCURRENCY);
  const synthSteps = countSynthesisSteps(synthesisDocCount);
  const synthesisMs = estimateSynthesisTimeMs(synthesisDocCount);
  const requestCount = batches.length + synthSteps;
  const throttleMs = estimateThrottleOverheadMs(requestCount);
  return {
    docCount: abstractFiles.length,
    batchCount: batches.length,
    synthesisDocCount,
    synthSteps,
    requestCount,
    abstractMs,
    synthesisMs,
    throttleMs,
    totalMs: abstractMs + synthesisMs + throttleMs,
  };
}

function createProgressTimer(abstractFiles, synthesisDocCount) {
  return {
    startedAt: Date.now(),
    plan: buildProcessingPlan(abstractFiles, synthesisDocCount),
    completedBatchCount: 0,
    actualBatchMs: 0,
    synthesisStep: 0,
    phase: 'abstract',
  };
}

function formatDurationPrecise(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 90) return `${sec} sec`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 ? `${m} min ${s} sec` : `${m} min`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
}

function formatInitialEstimate(timer) {
  const p = timer.plan;
  const docs = p.docCount;
  const batches = p.batchCount;
  const steps = p.synthSteps;
  return `Estimated ${formatDurationPrecise(p.totalMs)} for ${docs} document${docs === 1 ? '' : 's'} · ${batches} read batch${batches === 1 ? '' : 'es'} · ${steps} synthesis step${steps === 1 ? '' : 's'}`;
}

function getProgressFraction(timer) {
  if (!timer?.plan) return 0;
  const p = timer.plan;
  const abstractFrac = p.batchCount ? timer.completedBatchCount / p.batchCount : 1;
  const synthFrac = p.synthSteps ? timer.synthesisStep / p.synthSteps : 0;
  const abstractWeight = p.abstractMs / p.totalMs;
  const synthWeight = p.synthesisMs / p.totalMs;
  const throttleWeight = p.throttleMs / p.totalMs;
  const elapsed = Date.now() - timer.startedAt;
  const throttleFrac = Math.min(1, elapsed / Math.max(p.throttleMs, 1));
  return Math.min(
    0.99,
    abstractFrac * abstractWeight + synthFrac * synthWeight + throttleFrac * throttleWeight
  );
}

function getRemainingMs(timer) {
  const p = timer.plan;
  let remainingAbstract;
  if (timer.completedBatchCount > 0 && timer.actualBatchMs > 0) {
    const avgBatch = timer.actualBatchMs / timer.completedBatchCount;
    const remainingBatches = Math.max(0, p.batchCount - timer.completedBatchCount);
    const remainingWaves = Math.ceil(remainingBatches / ABSTRACT_CONCURRENCY);
    remainingAbstract = remainingWaves * avgBatch;
  } else {
    remainingAbstract = p.abstractMs;
  }

  let remainingSynth = p.synthesisMs;
  if (timer.phase === 'synthesis' && p.synthSteps > 0) {
    remainingSynth = p.synthesisMs * (1 - timer.synthesisStep / p.synthSteps);
  }

  const elapsed = Date.now() - timer.startedAt;
  const throttleRemaining = Math.max(0, p.throttleMs - elapsed * (p.throttleMs / p.totalMs));
  return Math.max(0, remainingAbstract + remainingSynth + throttleRemaining * 0.3);
}

function formatEtaRemaining(timer) {
  const remaining = getRemainingMs(timer);
  if (remaining < 8000) return 'Finishing up...';
  const p = timer.plan;
  const done = timer.phase === 'synthesis'
    ? `${timer.synthesisStep}/${p.synthSteps} synthesis steps`
    : `${timer.completedBatchCount}/${p.batchCount} read batches`;
  return `${formatDurationPrecise(remaining)} remaining · ${done}`;
}

function setProgressEta(text) {
  const el = document.getElementById('progressEta');
  if (el) el.textContent = text || '';
}

function clearProgressTimer() {
  activeProgressTimer = null;
  setProgressEta('');
}


const ABSTRACT_PROMPT = `You are an expert oil and gas title attorney abstracting a single courthouse instrument. Be accurate, concise, and cautious. Extract only what is clearly visible.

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

const SYNTHESIS_PROMPT = `You are a Texas-licensed oil and gas title attorney with 30+ years of experience rendering Drilling Title Opinions and Division Order Title Opinions.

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
- Cite source documents by the number in their heading, written "Doc 12". Put it at the end of the Recording Ref cell, e.g. "Vol 12, Pg 34 (Doc 12)", and in every Source Doc cell. Write "Doc" before every number, e.g. "Doc 3, Doc 4"; never use a range.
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

const PARTIAL_SYNTHESIS_PROMPT = `You are a Texas-licensed oil and gas title attorney synthesizing one segment of a larger chain of title.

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
- Cite source documents by the number in their heading, written "Doc 12". Put it at the end of the Recording Ref cell, e.g. "Vol 12, Pg 34 (Doc 12)", and in every Source Doc cell. Write "Doc" before every number, e.g. "Doc 3, Doc 4"; never use a range.
- Give every document in this batch a CHAIN ROWS row, even when it has no effect on title.
- Do NOT add narrative paragraphs between table rows.
- Flag gaps explicitly instead of inventing links.`;

const APP_PASSWORD_STORAGE_KEY = 'app_password';
const APP_PASSWORD_REMEMBER_KEY = 'app_password_remember';

function loadStoredPassword() {
  try {
    localStorage.removeItem(APP_PASSWORD_STORAGE_KEY);
    localStorage.removeItem(APP_PASSWORD_REMEMBER_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(APP_PASSWORD_STORAGE_KEY);
  } catch {}
  return '';
}

function persistPassword(pw) {
  appPassword = pw;
  try {
    localStorage.removeItem(APP_PASSWORD_STORAGE_KEY);
    localStorage.removeItem(APP_PASSWORD_REMEMBER_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(APP_PASSWORD_STORAGE_KEY);
  } catch {}
}

function clearStoredPassword() {
  appPassword = '';
  try {
    localStorage.removeItem(APP_PASSWORD_STORAGE_KEY);
    localStorage.removeItem(APP_PASSWORD_REMEMBER_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(APP_PASSWORD_STORAGE_KEY);
  } catch {}
}

let appPassword = loadStoredPassword();
let files = [];
let lastCompletedSourceFiles = [];
let conversationHistory = [];
let documentAbstracts = [];
let activeAnalysisRun = null;
let pdfRasterModulePromise = null;
let highDpiRereadInFlight = false;
let lastFailedAbstractionContext = null;
const sessionSourceFilesByJob = new Map();
const sessionAbstractsByJob = new Map();
// Documents this tab read or re-read itself. The server never receives those readings, so its copies are older or missing.
const sessionReadDocumentsByJob = new Map();
let nextStageId = 1;
let buildStarting = false;
let buildEpoch = 0;
const intakeLanes = {
  home: { key: 'home', pending: 0, chain: Promise.resolve(), results: [], progressId: 'intakeProgress', summaryId: 'intakeSummary', list: () => files, render: () => renderFileList(), refresh: () => refreshBuildState() },
  additional: { key: 'additional', pending: 0, chain: Promise.resolve(), results: [], progressId: 'intakeProgress2', summaryId: 'intakeSummary2', list: () => additionalFiles, render: () => renderAdditionalFileList(), refresh: () => refreshAddDocsState() },
};
const queueView = { query: '', type: 'all', announceTimer: null };

async function loadAppVersion() {
  const el = document.getElementById('appVersion');
  if (!el) return;
  try {
    const r = await fetch('/api/healthz');
    if (!r.ok) return;
    const data = await r.json();
    const version = data?.release?.version;
    if (!version) return;
    el.textContent = version;
    el.hidden = false;
  } catch {
  }
}

function bindUiEventHandlers() {
  document.getElementById('passwordSubmitBtn')?.addEventListener('click', () => checkPassword());
  const wireDropZone = (zoneId, inputId) => {
    const zone = document.getElementById(zoneId);
    const input = document.getElementById(inputId);
    if (!zone || !input) return;
    zone.addEventListener('click', () => input.click());
    zone.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        input.click();
      }
    });
  };
  wireDropZone('uploadZone', 'fileInput');
  wireDropZone('uploadZone2', 'fileInput2');
  document.getElementById('analyzeBtn')?.addEventListener('click', () => analyze());
  document.getElementById('followupAskBtn')?.addEventListener('click', () => askFollowup());
  document.getElementById('showAddDocsBtn')?.addEventListener('click', () => showAddDocs());
  document.getElementById('downloadPdfBtn')?.addEventListener('click', () => downloadPDF());
  document.getElementById('addDocsBtn')?.addEventListener('click', () => analyzeAdditional());
  document.getElementById('hideAddDocsBtn')?.addEventListener('click', () => hideAddDocs());

  document.addEventListener('click', e => {
    const target = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('[data-action]')
      : null;
    if (!target) return;
    const action = target.getAttribute('data-action');
    if (action === 'check-password') return void checkPassword();
    if (action === 'retry-password-ping') return void retryPasswordPing();
    if (action === 'dismiss-resume-notice') return void dismissResumeNotice();
    if (action === 'show-needs-attention') return void showNeedsAttention();
    if (action === 'dismiss-intake-summary') return void dismissIntakeSummary(target.getAttribute('data-lane') || '');
    if (action === 'remove-staged-file') return void removeStagedFile(Number(target.getAttribute('data-stage-id')));
    if (action === 'clear-queue-filter') return void clearQueueFilter();
    if (action === 'reread-flagged-high-dpi') return void rereadFlaggedPdfsAsHighDpi();
    if (action === 'retry-failed-high-dpi') return void retryFailedWithHighDpiImages();
    if (action === 'remove-additional-file') return void removeAdditionalFile(Number(target.getAttribute('data-stage-id')));
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  loadAppVersion();
  pruneExpiredAbstractionCheckpoints();
  bindUiEventHandlers();
  const canLoadInitialRoute = await checkPasswordRequired();
  setupDragDrop();
  document.getElementById('fileInput').addEventListener('change', e => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    handleFiles(picked);
  });
  document.getElementById('queueSearch').addEventListener('input', e => {
    queueView.query = e.target.value.trim();
    renderFileList();
    announceQueueView(QUEUE_SEARCH_ANNOUNCE_DELAY_MS);
  });
  document.getElementById('queueFilter').addEventListener('change', e => {
    queueView.type = e.target.value;
    renderFileList();
    announceQueueView();
  });
  document.getElementById('followupInput').addEventListener('keydown', e => { if (e.key === 'Enter') askFollowup(); });
  document.getElementById('passwordInput').addEventListener('keydown', e => { if (e.key === 'Enter') checkPassword(); });
  window.addEventListener('hashchange', () => applyRoute(parseRoute()));
  if (canLoadInitialRoute) applyRoute(parseRoute());
});

const isJsonObject = data => Boolean(data) && typeof data === 'object' && !Array.isArray(data);
const isJobPayload = data => isJsonObject(data) && isJsonObject(data.job) && typeof data.job.id === 'string' && Boolean(data.job.id) && typeof data.job.status === 'string' && Boolean(data.job.status);
const isJobPayloadFor = jobId => data => isJobPayload(data) && data.job.id === jobId;
const isResultPayload = data => isJsonObject(data) && isJsonObject(data.result) && typeof data.result.finalTitleOpinion === 'string' && Boolean(data.result.finalTitleOpinion.trim());

async function fetchApiJson(url, init = {}, validate = isJsonObject) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (error) {
    return { kind: 'network', status: 0, data: null, error };
  }
  const status = Number(res?.status) || 0;
  let data = null;
  let parsed = false;
  try {
    if (typeof res.text === 'function') {
      const text = await res.text();
      if (String(text || '').trim()) { data = JSON.parse(text); parsed = true; }
    } else if (typeof res.json === 'function') {
      data = await res.json();
      parsed = true;
    }
  } catch {
    data = null;
    parsed = false;
  }
  if (status === 401) return { kind: 'unauthorized', status, data };
  if (status === 404) return { kind: 'not_found', status, data };
  if (!res.ok) return { kind: 'server', status, data };
  if (validate && (!parsed || !validate(data))) return { kind: 'invalid', status, data: null };
  return { kind: 'ok', status, data };
}

function apiErrorText(r, fallback) {
  const msg = r && isJsonObject(r.data) && typeof r.data.error === 'string' ? r.data.error.trim() : '';
  return msg && msg.length <= 300 ? msg : fallback;
}

function apiFailureSentence(r, what) {
  if (r.kind === 'network') return `Could not reach the server to ${what}. Check your connection and try again.`;
  if (r.kind === 'invalid') return `The server sent a reply this page could not read while trying to ${what}. Try again in a moment.`;
  const base = apiErrorText(r, `The server could not ${what}`).replace(/[.!?]\s*$/, '');
  return `${base}${r.status ? ` (HTTP ${r.status})` : ''}. Try again in a moment.`;
}

function showPasswordServerError(retryAction) {
  const box = document.getElementById('passwordError');
  const action = retryAction === 'check-password' ? 'check-password' : 'retry-password-ping';
  if (box) box.innerHTML = `<div class="error-msg" role="alert">Could not reach the server, so the password could not be checked. Check your connection. <button class="btn-secondary" type="button" data-action="${action}" style="margin-left:.4rem;padding:.25rem .6rem;font-size:.82rem">Retry</button></div>`;
}

function showPasswordRateLimitError(r, retryAction) {
  const box = document.getElementById('passwordError');
  const msg = apiErrorText(r, 'Too many failed attempts. Wait 60 seconds and try again.');
  const action = retryAction === 'check-password' ? 'check-password' : 'retry-password-ping';
  if (box) box.innerHTML = `<div class="error-msg" role="alert">${esc(msg)} <button class="btn-secondary" type="button" data-action="${action}" style="margin-left:.4rem;padding:.25rem .6rem;font-size:.82rem">Retry</button></div>`;
}

function showPasswordGate() {
  const gate = document.getElementById('passwordGate');
  if (gate) gate.style.display = 'block';
}

function handleUnauthorized(source) {
  clearStoredPassword();
  const state = activeJobPollState;
  if (state && !state.cancelled) {
    state.pausedForAuth = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.conn = 'unauthorized';
    renderJobConnStatus(state);
  }
  const main = document.getElementById('mainApp');
  if (main) main.style.display = 'none';
  showPasswordGate();
  const box = document.getElementById('passwordError');
  if (box) box.innerHTML = '<div class="error-msg" role="alert">Enter the access password again to continue. Your staged files and this page are kept.</div>';
  const input = document.getElementById('passwordInput');
  if (input && typeof input.focus === 'function') { try { input.focus(); } catch {} }
  return source;
}

async function retryPasswordPing() {
  if (await checkPasswordRequired()) applyRoute(parseRoute());
}

async function checkPasswordRequired() {
  const r = await fetchApiJson('/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-app-password': appPassword },
    body: JSON.stringify({ ping: true }),
  });
  if (r.kind === 'ok') {
    const gate = document.getElementById('passwordGate');
    if (gate) gate.style.display = 'none';
    const box = document.getElementById('passwordError');
    if (box) box.innerHTML = '';
    showMain();
    return true;
  }
  showPasswordGate();
  if (r.status === 429) showPasswordRateLimitError(r, 'retry-password-ping');
  else if (r.kind !== 'unauthorized') showPasswordServerError('retry-password-ping');
  return false;
}

function showMain() {
  document.getElementById('mainApp').style.display = 'block';
  document.getElementById('disclaimer').style.display = 'block';
  if (document.body && document.body.classList) document.body.classList.add('app-ready');
  renderRecentJobsToolbar();
  if (parseRoute().name === 'home') resumeLastAnalysisJob();
}

let passwordCheckInFlight = null;

function checkPassword() {
  if (passwordCheckInFlight) return passwordCheckInFlight;
  const pw = document.getElementById('passwordInput').value.trim();
  if (!pw) return;
  persistPassword(pw);
  const paused = activeJobPollState && activeJobPollState.pausedForAuth && !activeJobPollState.cancelled ? activeJobPollState : null;
  passwordCheckInFlight = fetchApiJson('/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-app-password': appPassword },
    body: JSON.stringify({ ping: true }),
  }).then(r => {
    if (r.kind === 'ok') {
      document.getElementById('passwordInput').value = '';
      document.getElementById('passwordGate').style.display = 'none';
      document.getElementById('passwordError').innerHTML = '';
      showMain();
      applyRoute(parseRoute());
      resumePollerAfterAuth(paused);
      return;
    }
    clearStoredPassword();
    if (r.kind === 'unauthorized') {
      document.getElementById('passwordError').innerHTML = '<div class="error-msg" role="alert">Incorrect password.</div>';
    } else if (r.status === 429) {
      showPasswordRateLimitError(r, 'check-password');
    } else {
      showPasswordServerError('check-password');
    }
  }).finally(() => {
    passwordCheckInFlight = null;
  });
  return passwordCheckInFlight;
}

function resumePollerAfterAuth(paused) {
  if (!paused) return;
  if (parseRoute().name === 'job') return;
  if (activeJobPollState === paused && !paused.cancelled) {
    paused.pausedForAuth = false;
    paused.conn = 'live';
    scheduleJobPoll(paused, 0);
  } else if (paused.scope === 'run' && !activeJobPollState && parseRoute().name === 'home') {
    startJobPolling(paused.jobId);
  }
}

function setupDragDrop() {
  const zone = document.getElementById('uploadZone');
  ['dragenter','dragover'].forEach(evt => zone.addEventListener(evt, e => { e.preventDefault(); e.stopPropagation(); zone.classList.add('drag'); }));
  ['dragleave','drop'].forEach(evt => zone.addEventListener(evt, e => { e.preventDefault(); e.stopPropagation(); zone.classList.remove('drag'); }));
  zone.addEventListener('drop', e => { handleFiles(Array.from(e.dataTransfer.files)); });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function acquireRequestSlot() {
  const job = requestSlotQueue.then(async () => {
    while (true) {
      const now = Date.now();
      requestTimestamps = requestTimestamps.filter(t => now - t < 60000);
      if (requestTimestamps.length < CLIENT_MAX_REQUESTS_PER_MIN) {
        if (requestTimestamps.length > 0) {
          const sinceLast = now - requestTimestamps[requestTimestamps.length - 1];
          if (sinceLast < MIN_REQUEST_GAP_MS) {
            await sleep(MIN_REQUEST_GAP_MS - sinceLast);
          }
        }
        requestTimestamps.push(Date.now());
        return;
      }
      const waitMs = 60000 - (now - requestTimestamps[0]) + 300;
      await sleep(waitMs);
    }
  });
  requestSlotQueue = job.catch(() => {});
  await job;
}

const EXTENSION_TO_MEDIA_TYPE = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

// Browsers report OS-registered types, such as application/vnd.ms-excel for a .csv on a Windows machine with
// Excel, so a type the app does not accept falls back to the extension.
const SUPPORTED_MEDIA_TYPES = new Set(Object.values(EXTENSION_TO_MEDIA_TYPE));

function inferNormalizedMediaType(file) {
  const raw = String(file?.type || '').trim().toLowerCase();
  const normalized = raw === 'image/jpg' ? 'image/jpeg' : raw;
  if (SUPPORTED_MEDIA_TYPES.has(normalized)) return normalized;
  const match = /\.([a-z0-9]+)$/i.exec(String(file?.name || ''));
  const ext = match ? match[1].toLowerCase() : '';
  return EXTENSION_TO_MEDIA_TYPE[ext] || normalized || '';
}

function isPdfFile(file) {
  return inferNormalizedMediaType(file) === 'application/pdf';
}

function isImageFile(file) {
  return inferNormalizedMediaType(file).startsWith('image/');
}

function isCsvFile(file) {
  return inferNormalizedMediaType(file) === 'text/csv';
}

async function readFileAsBase64(file) {
  return await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(new Error('Read failed'));
    r.readAsDataURL(file);
  });
}

async function readFileAsText(file) {
  return await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('Read failed'));
    r.readAsText(file);
  });
}

async function extractPdfPageRange(srcDoc, fromPage, toPage) {
  const newDoc = await PDFLib.PDFDocument.create();
  const indices = Array.from({ length: toPage - fromPage }, (_, i) => fromPage + i);
  const copied = await newDoc.copyPages(srcDoc, indices);
  copied.forEach(p => newDoc.addPage(p));
  return new Uint8Array(await newDoc.save());
}

function estimatePdfChunkRequestBytes(name, rawBytes) {
  const dataLength = Math.ceil(rawBytes * 1.37);
  const placeholderData = 'x'.repeat(dataLength);
  const messages = [{
    role: 'user',
    content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: placeholderData } },
      { type: 'text', text: `Abstract each of the following documents in order: Document #1 (${name}). Label each section clearly as DOCUMENT #1:. Extract every relevant fact. Do not guess at anything illegible.` },
    ],
  }];
  return estimateRequestBytes(ABSTRACT_MODEL, ABSTRACT_MAX_TOKENS, ABSTRACT_PROMPT, messages);
}

async function splitPdfIntoEntries(file, slotsAvailable, maxChunkRaw = MAX_PDF_CHUNK_RAW_BYTES) {
  if (!window.PDFLib) {
    throw new Error(`${file.name}: PDF splitting library did not load. Refresh the page or split the PDF manually.`);
  }
  const bytes = await file.arrayBuffer();
  let srcDoc;
  try {
    srcDoc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch (e) {
    throw new Error(`${file.name}: could not read PDF for splitting. Re-export the file or scan at 150 DPI.`);
  }
  // pdf-lib cannot decrypt, so split parts of an encrypted PDF would be blank pages.
  if (srcDoc.isEncrypted) {
    throw new Error(`${file.name}: this PDF is encrypted, so it cannot be split without blanking its pages. Print it to a new PDF or split it by page range manually.`);
  }

  const pageCount = srcDoc.getPageCount();
  if (!pageCount) throw new Error(`${file.name}: PDF has no pages.`);

  const baseName = file.name.replace(/\.pdf$/i, '');
  const entries = [];
  let page = 0;

  while (page < pageCount) {
    if (entries.length >= slotsAvailable) {
      throw new Error(`${file.name}: split would exceed the ${MAX_FILES}-file limit. Upload this PDF separately or remove other files.`);
    }

    let lo = 1;
    let hi = pageCount - page;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const chunk = await extractPdfPageRange(srcDoc, page, page + mid);
      if (chunk.byteLength <= maxChunkRaw && estimatePdfChunkRequestBytes(file.name, chunk.byteLength) <= REQUEST_ENVELOPE_SAFE_BYTES) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const chunkBytes = await extractPdfPageRange(srcDoc, page, page + best);
    if (estimatePdfChunkRequestBytes(file.name, chunkBytes.byteLength) > REQUEST_ENVELOPE_SAFE_BYTES) {
      throw new Error(`${file.name} page ${page + 1}: single page exceeds the safe upload limit. Scan at 150 DPI black and white or split into about 10-page sections.`);
    }

    const from = page + 1;
    const to = page + best;
    const chunkName = pageCount === 1 && best === pageCount
      ? file.name
      : `${baseName} (pp ${from}${to === from ? '' : `-${to}`}).pdf`;
    const chunkFile = new File([chunkBytes], chunkName, { type: 'application/pdf' });
    const data = await readFileAsBase64(chunkFile);
    const entry = {
      name: chunkName,
      type: 'application/pdf',
      size: chunkBytes.byteLength,
      data,
      csvText: null,
      sourceFile: chunkFile,
      sourceOriginalFile: file,
      originalSizeBytes: file.size,
      originalMediaType: inferNormalizedMediaType(file),
      splitFrom: file.name,
      sourceDocumentKey: `${file.name}:${file.size}:${file.lastModified || ''}`,
      pageRange: [from, to],
    };
    const actualMessages = await buildAbstractMessages([entry], 0);
    const actualBytes = estimateRequestBytes(ABSTRACT_MODEL, ABSTRACT_MAX_TOKENS, ABSTRACT_PROMPT, actualMessages);
    if (actualBytes > REQUEST_ENVELOPE_SAFE_BYTES) {
      throw new Error(`${chunkName}: chunk exceeds the safe upload limit after encoding. Scan at 150 DPI black and white or split into about 10-page sections.`);
    }
    entries.push(entry);
    page += best;
  }

  return entries;
}

async function readPdfPageCount(file) {
  if (!window.PDFLib || !file?.arrayBuffer) return null;
  try {
    const bytes = await file.arrayBuffer();
    const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    const count = doc.getPageCount();
    return Number.isInteger(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

async function prepareFileEntries(file, slotsAvailable) {
  if (isCsvFile(file)) {
    const text = await readFileAsText(file);
    return [{ name: file.name, type: 'text/csv', size: file.size, data: null, csvText: text, sourceFile: file, originalSizeBytes: file.size, originalMediaType: 'text/csv', sourceDocumentKey: `${file.name}:${file.size}:${file.lastModified || ''}:${hashStringSample(text)}` }];
  }
  const pdfPageCount = isPdfFile(file) ? await readPdfPageCount(file) : null;
  const data = await readFileAsBase64(file);
  const mediaType = inferNormalizedMediaType(file) || file.type;
  return [{
    name: file.name,
    type: mediaType,
    size: file.size,
    data,
    csvText: null,
    sourceFile: file,
    originalSizeBytes: file.size,
    originalMediaType: mediaType,
    sourceDocumentKey: `${file.name}:${file.size}:${file.lastModified || ''}:${hashStringSample(data)}`,
    pageRange: pdfPageCount ? [1, pdfPageCount] : undefined,
  }];
}

const INTAKE_EXTENSIONS = new Set(['pdf', 'csv', 'jpg', 'jpeg', 'png', 'gif', 'webp']);
const INTAKE_MEDIA_TYPES = new Set(['application/pdf', 'text/csv', 'image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const SUPPORTED_TYPES_TEXT = 'Use PDF, CSV, JPG, PNG, GIF or WEBP.';

function fileExtension(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return match ? match[1].toLowerCase() : '';
}

function intakeKey(file) {
  return `${file?.name}|${file?.size}|${file?.lastModified || ''}`;
}

function intakeRejection(file) {
  const ext = fileExtension(file.name);
  const type = String(file.type || '').toLowerCase();
  if (!INTAKE_EXTENSIONS.has(ext) && !INTAKE_MEDIA_TYPES.has(type)) {
    return ext ? `.${ext} files are not supported. ${SUPPORTED_TYPES_TEXT}` : `No file type. ${SUPPORTED_TYPES_TEXT}`;
  }
  if (!file.size) return 'The file is empty (0 bytes).';
  return '';
}

// Acrobat accepts the %PDF- header anywhere in the first 1024 bytes.
async function hasPdfHeader(file) {
  if (typeof file?.slice !== 'function') return true;
  const bytes = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  let head = '';
  for (let i = 0; i < bytes.length; i++) head += String.fromCharCode(bytes[i]);
  return head.includes('%PDF-');
}

async function ingestUploadedFiles(newFiles, targetArray, onProgress, isStale = () => false) {
  const result = { offered: newFiles.length, accepted: [], rejected: [], duplicates: [], overCap: [], longPdfs: [] };
  const seen = new Set(targetArray.map(entry => intakeKey(entry.sourceFile || entry)));
  for (let i = 0; i < newFiles.length; i++) {
    if (isStale()) break;
    const file = newFiles[i];
    if (targetArray.length >= MAX_FILES) {
      result.overCap = newFiles.slice(i).map(f => f.name);
      break;
    }
    if (onProgress) onProgress(i + 1, newFiles.length);
    const problem = intakeRejection(file);
    if (problem) {
      result.rejected.push({ name: file.name, reason: problem });
      continue;
    }
    try {
      if (isPdfFile(file) && !(await hasPdfHeader(file))) {
        result.rejected.push({ name: file.name, reason: 'Not a readable PDF. Re-export or re-scan it, then add it again.' });
        continue;
      }
      const entries = await prepareFileEntries(file, MAX_FILES - targetArray.length);
      const key = intakeKey(file);
      const duplicate = seen.has(key);
      seen.add(key);
      for (const entry of entries) {
        if (targetArray.length >= MAX_FILES) {
          result.overCap.push(entry.name);
          continue;
        }
        entry.stageId = nextStageId++;
        entry.duplicate = duplicate;
        targetArray.push(entry);
        result.accepted.push(entry.name);
        if (isPdfFile(entry) && Array.isArray(entry.pageRange)) {
          const pages = entry.pageRange[1] - entry.pageRange[0] + 1;
          if (pages >= LONG_PDF_PAGE_THRESHOLD) {
            result.longPdfs.push({ name: entry.name, pages });
          }
        }
      }
      if (duplicate) result.duplicates.push(file.name);
    } catch (err) {
      console.warn('Could not read staged file', file.name, err);
      result.rejected.push({ name: file.name, reason: 'Could not be read. It may have been moved, renamed or locked; add it again.' });
    }
  }
  return result;
}

function markDuplicates(list) {
  const seen = new Set();
  list.forEach(entry => {
    const key = intakeKey(entry.sourceFile || entry);
    entry.duplicate = seen.has(key);
    seen.add(key);
  });
}

async function readSourceFile(entry) {
  const file = entry.sourceFile;
  if (!file) throw new Error(`${entry.name}: file data missing — remove and re-upload this document.`);
  if (isCsvFile(entry)) {
    entry.csvText = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('Read failed'));
      r.readAsText(file);
    });
    entry.data = null;
    return;
  }
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('Read failed'));
    r.readAsDataURL(file);
  });
  const base64 = typeof dataUrl === 'string' && dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
  if (!base64) throw new Error(`${entry.name}: could not read file data — try re-uploading.`);
  entry.data = base64;
  if (!entry.type || entry.type === 'application/octet-stream') {
    if (isPdfFile(entry)) entry.type = 'application/pdf';
  }
}

async function ensureFileData(entry) {
  if (isCsvFile(entry)) {
    if (entry.csvText) return;
    return readSourceFile(entry);
  }
  if (typeof entry.data === 'string' && entry.data.length > 0) return;
  return readSourceFile(entry);
}

function freeFileMemory(file) {
  file.data = null;
  file.csvText = null;
  file.renderedPages = null;
}

function getStorage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {}
  return null;
}

function getCheckpointStorage() {
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch {}
  return null;
}

function isUsableCheckpointEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && Number.isInteger(entry.localIndex) && typeof entry.abstract === 'string';
}

function migrateLegacyAbstractionCheckpoints() {
  const legacy = getStorage();
  const session = getCheckpointStorage();
  if (!legacy) return;
  try {
    const keys = [];
    for (let i = 0; i < legacy.length; i++) {
      const key = legacy.key(i);
      if (key && key.startsWith(ABSTRACTION_CHECKPOINT_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      const raw = legacy.getItem(key);
      let parsed = null;
      try { parsed = JSON.parse(raw || 'null'); } catch {}
      if (isFreshAbstractionCheckpoint(parsed) && Array.isArray(parsed.entries) && parsed.entries.every(isUsableCheckpointEntry)) {
        if (!session) continue;
        try {
          if (session.getItem(key) === null) session.setItem(key, raw);
        } catch {
          continue;
        }
      }
      legacy.removeItem(key);
    }
  } catch {}
}

function hashStringSample(value) {
  const text = String(value || '');
  const sample = `${text.length}:${text.slice(0, 512)}:${text.slice(-512)}`;
  let hash = 2166136261;
  for (let i = 0; i < sample.length; i++) {
    hash ^= sample.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function getFileFingerprint(file) {
  const source = file.sourceFile || file;
  const modified = source?.lastModified || file.lastModified || '';
  const range = file.pageRange ? file.pageRange.join('-') : '';
  const split = file.splitFrom || '';
  const highDpi = Array.isArray(file.renderedPages) && file.renderedPages.length ? `:highdpi:${file.renderedPages.length}` : '';
  const contentHash = file.csvText
    ? hashStringSample(file.csvText)
    : typeof file.data === 'string'
      ? hashStringSample(file.data)
      : '';
  return `${file.name}:${file.size}:${file.type || ''}:${modified}:${split}:${range}${highDpi}:${contentHash}`;
}

const ABSTRACTION_CHECKPOINT_PREFIX = 'title-analyzer-abstraction:';
const ABSTRACTION_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

function getFileSignature(fileList, indexOffset, label) {
  const filesKey = fileList.map(getFileFingerprint).join('|');
  return `${ABSTRACTION_CHECKPOINT_PREFIX}${label}:${indexOffset}:${filesKey}`;
}

function isFreshAbstractionCheckpoint(parsed) {
  return Number.isFinite(parsed?.savedAt) && Date.now() - parsed.savedAt < ABSTRACTION_CHECKPOINT_TTL_MS;
}

function pruneExpiredAbstractionCheckpoints() {
  migrateLegacyAbstractionCheckpoints();
  const storage = getCheckpointStorage();
  if (!storage) return;
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && key.startsWith(ABSTRACTION_CHECKPOINT_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      let parsed = null;
      try { parsed = JSON.parse(storage.getItem(key) || 'null'); } catch {}
      if (!isFreshAbstractionCheckpoint(parsed)) storage.removeItem(key);
    }
  } catch {}
}

function loadAbstractionCheckpoint(fileList, indexOffset, label) {
  const storage = getCheckpointStorage();
  if (!storage) return null;
  const key = getFileSignature(fileList, indexOffset, label);
  try {
    const parsed = JSON.parse(storage.getItem(key) || 'null');
    if (!parsed || !Array.isArray(parsed.entries)) return { key, entries: [] };
    if (!isFreshAbstractionCheckpoint(parsed)) {
      storage.removeItem(key);
      return { key, entries: [] };
    }
    return { key, entries: parsed.entries };
  } catch {
    storage.removeItem(key);
    return { key, entries: [] };
  }
}

function saveAbstractionCheckpoint(key, entries) {
  const storage = getCheckpointStorage();
  if (!storage || !key) return false;
  try {
    storage.setItem(key, JSON.stringify({ savedAt: Date.now(), entries }));
    return true;
  } catch {
    return false;
  }
}

function clearAbstractionCheckpoint(key) {
  const storage = getCheckpointStorage();
  if (storage && key) storage.removeItem(key);
}

function parseRoute() {
  try {
    const hash = String(location.hash || '');
    if (hash.startsWith('#/job/')) {
      const id = decodeURIComponent(hash.slice('#/job/'.length).split(/[?&/]/)[0] || '');
      return id ? { name: 'job', jobId: id } : { name: 'home' };
    }
    if (hash === '#/jobs' || hash.startsWith('#/jobs?')) return { name: 'history' };
    const legacy = getRequestedJobId();
    if (legacy) {
      const clean = `${location.origin}${location.pathname}#/job/${encodeURIComponent(legacy)}`;
      history.replaceState({}, '', clean);
      return { name: 'job', jobId: legacy };
    }
    if (hash === '' || hash === '#' || hash === '#/') return { name: 'home' };
    return { name: 'home' };
  } catch {
    return { name: 'home' };
  }
}

function navigate(route) {
  const next = route && route.startsWith('#') ? route : `#${route || '/'}`;
  if (location.hash === next) {
    applyRoute(parseRoute());
  } else {
    location.hash = next;
  }
}

function applyRoute(route) {
  const home = document.getElementById('view-home');
  const job = document.getElementById('view-job');
  const history = document.getElementById('view-history');
  if (!home || !job || !history) return;
  home.style.display = route.name === 'home' ? '' : 'none';
  job.style.display = route.name === 'job' ? '' : 'none';
  history.style.display = route.name === 'history' ? '' : 'none';
  const navNew = document.getElementById('navNewAnalysis');
  if (navNew && navNew.classList) navNew.classList[route.name === 'home' ? 'add' : 'remove']('active');
  if (route.name === 'job') {
    loadJobView(route.jobId).catch(err => console.warn('Job view load failed', err));
  } else if (route.name === 'history') {
    if (activeJobPollState && activeJobPollState.scope !== 'run') stopJobPoller();
    renderRecentJobsView();
  } else {
    renderRecentJobsToolbar();
    if (!activeJobPollState || activeJobPollState.scope !== 'run') stopJobPolling();
    restoreDisplacedRunPoller();
  }
}


const JOB_STATUS_LABELS = {
  created:        { label: 'Preparing job…',          badge: 'status-badge--active' },
  uploading:      { label: 'Uploading documents…',    badge: 'status-badge--active' },
  ready:          { label: 'Ready to start',          badge: 'status-badge--active' },
  queued:         { label: 'Queued',                  badge: 'status-badge--active' },
  planning:       { label: 'Planning…',               badge: 'status-badge--active' },
  abstracting:    { label: 'Reading documents…',      badge: 'status-badge--active' },
  synthesizing:   { label: 'Building chain of title…', badge: 'status-badge--active' },
  complete:       { label: 'Analysis complete',       badge: 'status-badge--complete' },
  partial_failed: { label: 'Finished with errors',    badge: 'status-badge--partial' },
  failed:         { label: 'Job failed',              badge: 'status-badge--failed' },
  canceled:       { label: 'Canceled',                badge: 'status-badge--canceled' },
};

const TERMINAL_STATUSES = new Set(['complete', 'partial_failed', 'failed', 'canceled']);

function statusInfo(status) {
  return JOB_STATUS_LABELS[status] || { label: status || 'Unknown', badge: 'status-badge' };
}

function failedDocumentCount(value) {
  if (Array.isArray(value)) return value.length;
  const count = Number(value || 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function failedDocumentList(value) {
  return Array.isArray(value) ? value : [];
}

function shortJobId(id) {
  if (!id) return '';
  const trimmed = id.startsWith('job_') ? id.slice(4) : id;
  return trimmed.slice(0, 8);
}

function formatRelative(iso) {
  if (!iso) return '';
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diffSec = Math.max(1, Math.round((Date.now() - t) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.round(diffSec / 3600)}h ago`;
  return `${Math.round(diffSec / 86400)}d ago`;
}

const JOB_TITLE_MAX_CHARS = 160;
const JOB_NAME_MAX_CHARS = 500;

function jobDisplayName(job) {
  const name = job.jobName || job.subjectTract || job.tractDescription || '';
  return name.length > JOB_TITLE_MAX_CHARS ? `${name.slice(0, JOB_TITLE_MAX_CHARS - 1)}…` : name;
}

function renderJobHeader(job) {
  const el = document.getElementById('jobHeader');
  if (!el || !job) return;
  jobHeaderLatest = job;
  if (jobNameEditor.jobId === job.id) return;
  if (jobNameEditor.jobId) jobNameEditor = { jobId: null };
  const info = statusInfo(job.status);
  const tractText = job.subjectTract || job.tractDescription || '';
  const title = jobDisplayName(job) || `Job ${shortJobId(job.id)}`;
  const hasDownloadableResult = job.status === 'complete' || job.status === 'partial_failed';
  const pdf = hasDownloadableResult ? jobPdfAvailability(job) : { ok: false, why: '' };
  el.innerHTML = `
    <div>
      <div style="display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:.8rem">
        <div id="jobTitleBlock">
          <div style="display:flex;align-items:center;gap:.55rem;flex-wrap:wrap">
            <h2 id="jobTitleText" style="margin:0">${esc(title)}</h2>
            <button class="btn-secondary" id="jobRenameBtn" type="button" style="padding:.25rem .55rem;font-size:.78rem">Rename</button>
          </div>
          <div style="color:#64748b;font-size:.85rem;margin-top:.3rem">
            Job <code>${esc(shortJobId(job.id))}</code> · created ${esc(formatRelative(job.createdAt))} ·
            updated ${esc(formatRelative(job.updatedAt))}
          </div>
          ${tractText && tractText !== title ? `<div style="color:#64748b;font-size:.85rem;margin-top:.3rem">Subject tract: ${esc(tractText)}</div>` : ''}
        </div>
        <span class="status-badge ${info.badge}">${esc(info.label)}</span>
      </div>
      <div id="jobHeaderActionsFooter" style="display:flex;justify-content:flex-end;gap:.6rem;align-items:center;flex-wrap:wrap;border-top:1px solid #eeece6;margin-top:1rem;padding-top:.85rem">
        ${hasDownloadableResult ? `<button class="btn-primary" id="jobDownloadPdfBtn" type="button"${pdf.ok ? '' : ` disabled aria-disabled="true" title="${esc(pdf.why)}"`}>Download PDF</button>` : ''}
        <button class="btn-secondary" id="jobStartNewBtn" type="button">Start New Job</button>
      </div>
    </div>`;
  const renameBtn = document.getElementById('jobRenameBtn');
  if (renameBtn) {
    const editable = job.jobName || tractText || title;
    renameBtn.onclick = () => renderJobNameEditor(job, editable.length <= JOB_NAME_MAX_CHARS ? editable : '');
  }
  const downloadBtn = document.getElementById('jobDownloadPdfBtn');
  if (downloadBtn && pdf.ok) {
    downloadBtn.addEventListener('click', () => {
      downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: title });
    });
  }
  const startNewBtn = document.getElementById('jobStartNewBtn');
  if (startNewBtn) {
    startNewBtn.addEventListener('click', () => {
      resetHomeForNewJob();
      navigate('#/');
    });
  }
}

let jobHeaderLatest = null;
let jobNameEditor = { jobId: null };
let jobNameEditorSeq = 0;

function focusJobRenameControl() {
  const btn = document.getElementById('jobRenameBtn');
  if (btn && typeof btn.focus === 'function') { try { btn.focus(); } catch {} }
}

function closeJobNameEditor(job) {
  jobNameEditor = { jobId: null };
  const latest = jobHeaderLatest && jobHeaderLatest.id === job.id ? jobHeaderLatest : job;
  renderJobHeader(latest);
  focusJobRenameControl();
}

function renderJobNameEditor(job, currentTitle) {
  const block = document.getElementById('jobTitleBlock');
  if (!block || !job) return;
  jobNameEditor = { jobId: job.id, token: ++jobNameEditorSeq, saving: false };
  block.innerHTML = `
    <label class="field-label job-name-label" for="jobNameInput">Job name</label>
    <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
      <input id="jobNameInput" type="text" value="${esc(currentTitle)}" maxlength="${JOB_NAME_MAX_CHARS}" aria-describedby="jobNameError" style="font-size:1.25rem;font-weight:700;padding:.42rem .55rem;border:1px solid #cbd5e1;border-radius:8px;min-width:min(420px, 80vw)" />
      <button class="btn-primary" id="jobNameSaveBtn" type="button" style="padding:.35rem .75rem;font-size:.82rem">Save</button>
      <button class="btn-secondary" id="jobNameCancelBtn" type="button" style="padding:.35rem .75rem;font-size:.82rem">Cancel</button>
    </div>
    <p class="job-name-error" id="jobNameError" role="alert"></p>
    <div style="color:#64748b;font-size:.85rem;margin-top:.3rem">
      Job <code>${esc(shortJobId(job.id))}</code> · created ${esc(formatRelative(job.createdAt))} ·
      updated ${esc(formatRelative(job.updatedAt))}
    </div>`;
  const input = document.getElementById('jobNameInput');
  const saveBtn = document.getElementById('jobNameSaveBtn');
  const cancelBtn = document.getElementById('jobNameCancelBtn');
  const errorEl = document.getElementById('jobNameError');
  if (errorEl) { errorEl.textContent = ''; errorEl.innerHTML = ''; }
  const save = () => (jobNameEditor.saving ? undefined : saveJobName(job, input?.value || ''));
  if (saveBtn) { saveBtn.disabled = false; saveBtn.onclick = save; }
  if (cancelBtn) cancelBtn.onclick = () => closeJobNameEditor(job);
  if (input) {
    if (typeof input.focus === 'function') { try { input.focus(); } catch {} }
    input.select?.();
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') save();
      if (e.key === 'Escape') closeJobNameEditor(job);
    });
  }
}

function showJobNameError(text) {
  const el = document.getElementById('jobNameError');
  if (!el) return;
  el.textContent = text;
  el.innerHTML = esc(text);
}

async function saveJobName(job, value) {
  const nextName = String(value || '').trim();
  if (!nextName) {
    showJobNameError('Enter a job name before saving.');
    return;
  }
  const editor = jobNameEditor.jobId === job.id ? jobNameEditor : null;
  if (editor && editor.saving) return;
  if (editor) editor.saving = true;
  const ownsView = () => Boolean(editor) && jobNameEditor === editor && isCurrentJobRoute(job.id);
  const saveBtn = document.getElementById('jobNameSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  let updated;
  const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(job.id)}`, {
    method: 'PATCH',
    headers: getJobHeaders(),
    body: JSON.stringify({ jobName: nextName }),
  }, isJobPayloadFor(job.id));
  if (editor) editor.saving = false;
  if (r.kind === 'ok') {
    updated = r.data.job;
    if (isHomeRunJob(updated.id)) {
      saveActiveJob(updated);
      renderJobMeta(updated);
    }
  } else {
    if (r.kind === 'unauthorized') handleUnauthorized('rename');
    if (!ownsView()) return;
    const reason = r.kind === 'network'
      ? 'Check your connection and try again.'
      : r.kind === 'invalid'
        ? 'The server sent a reply this page could not read. Try again in a moment.'
        : apiFailureSentence(r, 'save the name');
    showJobNameError(`Could not rename the job. ${reason}`);
    if (saveBtn) saveBtn.disabled = false;
    return;
  }
  rememberRecentJob(updated);
  if (ownsView()) {
    jobNameEditor = { jobId: null };
    await applyJobToView(updated, () => isCurrentJobRoute(job.id));
    focusJobRenameControl();
  } else if (editor && jobNameEditor === editor) {
    jobNameEditor = { jobId: null };
  } else if (isCurrentJobRoute(job.id) && !jobNameEditor.jobId) {
    renderJobHeader(updated);
  }
}

function isHomeRunJob(jobId) {
  const homeId = (activeAnalysisRun && activeAnalysisRun.jobId) || activeJobId || loadSavedJobRecord()?.id || null;
  return Boolean(homeId) && homeId === jobId;
}

const liveAnalysisRuns = new Set();

function beginAnalysisRun(jobId) {
  const run = { jobId, cancelled: false, driver: 'browser' };
  liveAnalysisRuns.add(run);
  activeAnalysisRun = run;
  return run;
}

function isAnalysisCanceled(run) {
  return Boolean(run?.cancelled);
}

function cancelAllAnalysisRuns() {
  liveAnalysisRuns.forEach(run => { run.cancelled = true; });
}

function endAnalysisRun(run) {
  liveAnalysisRuns.delete(run);
  if (activeAnalysisRun === run) activeAnalysisRun = null;
}

function prepareHomeForAnalysisRun() {
  document.getElementById('results').innerHTML = '';
  const highDpiBar = document.getElementById('highDpiRereadBar');
  if (highDpiBar) highDpiBar.innerHTML = '';
  document.getElementById('followupSection').style.display = 'none';
  document.getElementById('addDocsSection').style.display = 'none';
  lastFailedAbstractionContext = null;
  clearKeepOpenNotice();
  clearSynthesisPreview();
}

function resetHomeForNewJob() {
  stopJobPolling();
  clearProgressTimer();
  cancelAllAnalysisRuns();
  activeAnalysisRun = null;
  buildEpoch += 1;
  buildStarting = false;
  highDpiRereadInFlight = false;
  lastFailedAbstractionContext = null;
  files.forEach(freeFileMemory);
  files = [];
  lastCompletedSourceFiles = [];
  additionalFiles = [];
  documentAbstracts = [];
  conversationHistory = [];
  activeJobId = null;
  activeJobCompletedDocuments = 0;
  jobPatchQueue = Promise.resolve();
  const storage = getStorage();
  try { storage?.removeItem(getJobStorageKey()); } catch {}

  const idsToClear = ['fileList', 'fileList2', 'results', 'highDpiRereadBar', 'progressList', 'jobMeta', 'progressStatus'];
  idsToClear.forEach(id => {
    const node = document.getElementById(id);
    if (node) node.innerHTML = '';
  });
  const tract = document.getElementById('tractDescription');
  const context = document.getElementById('contextNotes');
  const fileInput = document.getElementById('fileInput');
  const fileInput2 = document.getElementById('fileInput2');
  const progressFill = document.getElementById('progressFill');
  const progressEta = document.getElementById('progressEta');
  if (tract) tract.value = '';
  if (context) context.value = '';
  if (fileInput) fileInput.value = '';
  if (fileInput2) fileInput2.value = '';
  if (progressFill) progressFill.style.width = '0%';
  if (progressEta) progressEta.textContent = '';
  clearError();
  clearKeepOpenNotice();
  clearSynthesisPreview();

  const upload = document.getElementById('uploadSection');
  const progress = document.getElementById('progressSection');
  const followup = document.getElementById('followupSection');
  const addDocs = document.getElementById('addDocsSection');
  const analyzeBtn = document.getElementById('analyzeBtn');
  if (upload) upload.style.display = 'block';
  if (progress) progress.style.display = 'none';
  if (followup) followup.style.display = 'none';
  if (addDocs) addDocs.style.display = 'none';
  if (analyzeBtn) analyzeBtn.disabled = true;
  resetIntakeView();
  renderResumeNotice(null);
  updateStagedSummary();
}

function handleJobCanceled() {
  resetHomeForNewJob();
  navigate('#/');
}

function derivedProgressPercent(job) {
  if (!job) return 0;
  if (job.status === 'complete') return 100;
  if (job.status === 'failed' || job.status === 'canceled') return 0;
  if (job.status === 'created' || job.status === 'uploading') {
    const total = Number(job.totalChunks) || 0;
    const done = Number(job.completedChunks) || 0;
    return total > 0 ? Math.min(15, Math.round((done / total) * 15)) : 0;
  }
  if (job.status === 'ready' || job.status === 'queued' || job.status === 'planning') return 15;
  if (job.status === 'synthesizing' || job.status === 'partial_failed') {
    const segTotal = Number(job.synthesisTotalSegments) || 0;
    const segDone = Number(job.synthesisCompletedSegments) || 0;
    if (segTotal > 0) {
      const mergeBoost = job.synthesisPreviewComplete
        ? 5
        : (job.synthesisPreviewBytes > 0 ? 4 : (job.synthesisMergeWorkerId ? 2 : 0));
      return Math.min(99, Math.round(70 + (segDone / segTotal) * 24 + mergeBoost));
    }
    if (job.synthesisPreviewComplete) return 98;
    if (job.synthesisPreviewBytes > 0) return 92;
    if (job.synthesisMergeWorkerId) return 85;
    return 75;
  }
  const hasAbstractChunkStats = job.abstractChunkTotal != null
    || job.abstractChunkCompleted != null
    || job.abstractChunkFailed != null;
  const abstractTotal = Number(job.abstractChunkTotal ?? job.totalChunks) || 0;
  if (hasAbstractChunkStats && abstractTotal > 0) {
    const abstractDone = (Number(job.abstractChunkCompleted) || 0) + (Number(job.abstractChunkFailed) || 0);
    return Math.min(70, Math.round(15 + (abstractDone / abstractTotal) * 55));
  }
  if (!job.totalDocuments) return 15;
  const finished = (Number(job.completedDocuments) || 0) + (Number(job.failedDocuments) || 0);
  return Math.min(70, Math.round(15 + (finished / job.totalDocuments) * 55));
}

let lastJobProgressId = null;
let lastJobProgressPct = 0;
let rdProgressLeave = { jobId: null, at: 0, token: 0 };
function renderJobProgressView(job) {
  const wrap = document.getElementById('jobProgress');
  if (!wrap || !job) return;
  if (TERMINAL_STATUSES.has(job.status)) {
    const wasShowingThisJob = lastJobProgressId === job.id && wrap.style.display !== 'none';
    lastJobProgressId = null;
    lastJobProgressPct = 0;
    if (wasShowingThisJob && rdMotionAllowed() && wrap.classList) {
      const token = ++rdProgressLeave.token;
      rdProgressLeave = { jobId: job.id, at: Date.now(), token };
      wrap.classList.add('rd-leaving');
      setTimeout(() => {
        if (rdProgressLeave.token !== token) return;
        wrap.style.display = 'none';
        wrap.classList.remove('rd-leaving');
      }, 260);
      return;
    }
    wrap.style.display = 'none';
    return;
  }
  rdProgressLeave.token++;
  if (wrap.classList) wrap.classList.remove('rd-leaving');
  wrap.style.display = '';
  const info = statusInfo(job.status);
  const rawPct = derivedProgressPercent(job);
  if (job.id !== lastJobProgressId) {
    lastJobProgressId = job.id;
    lastJobProgressPct = 0;
  }
  const pct = Math.max(rawPct, lastJobProgressPct);
  lastJobProgressPct = pct;
  const statusEl = document.getElementById('jobProgressStatus');
  const fillEl = document.getElementById('jobProgressFill');
  const metaEl = document.getElementById('jobProgressMeta');
  const listEl = document.getElementById('jobProgressList');
  if (statusEl) statusEl.textContent = job.currentPhase || info.label;
  if (fillEl) fillEl.style.width = `${Math.min(99, pct)}%`;
  if (metaEl) {
    const docs = `${job.completedDocuments || 0} / ${job.totalDocuments || 0} documents`;
    const failed = job.failedDocuments ? ` · ${job.failedDocuments} failed` : '';
    metaEl.textContent = `${docs}${failed}`;
  }
  if (listEl) listEl.innerHTML = '';
}

function jobStoppedPhaseIndex(job) {
  const err = String(job.errorMessage || job.lastError || (typeof job.error === 'string' ? job.error : '')).toLowerCase();
  if (/synth|merge|opinion/.test(err)) return 2;
  if (/abstract|split|storage/.test(err)) return 1;
  const phase = String(job.currentPhase || '').toLowerCase();
  if (/synth|merge|opinion/.test(phase)) return 2;
  if (/abstract|read|chunk/.test(phase)) return 1;
  if (/upload/.test(phase)) return 0;
  const total = Number(job.totalDocuments) || 0;
  const done = (Number(job.completedDocuments) || 0) + failedDocumentCount(job.failedDocuments);
  if (total > 0 && done >= total) return 2;
  if (done > 0 || Number(job.completedChunks) > 0 || Number(job.totalChunks) > 0) return 1;
  return total > 0 && job.status !== 'canceled' ? 1 : 0;
}

function renderJobStepper(job) {
  const el = document.getElementById('jobStepper');
  if (!el || !job) return;
  if (job.status === 'complete' || job.status === 'partial_failed') {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  const phases = ['Upload', 'Abstract', 'Synthesize'];
  if (job.status === 'failed' || job.status === 'canceled') {
    const stopped = jobStoppedPhaseIndex(job);
    el.innerHTML = phases.map((p, i) => {
      const cls = i < stopped ? 'step-card done' : i === stopped ? 'step-card stopped' : 'step-card unreached';
      const meta = i < stopped ? 'Done' : i === stopped ? 'Stopped here' : 'Not reached';
      return `<span class="${cls}"><span class="step-meta">${esc(meta)}</span><span class="step-name">${esc(p)}</span></span>`;
    }).join('');
    return;
  }
  const order = { uploading: 0, ready: 1, queued: 1, planning: 1, abstracting: 1, synthesizing: 2 };
  let activeIdx = order[job.status];
  if (job.status === 'created') activeIdx = 0;
  el.innerHTML = phases.map((p, i) => {
    const cls = i === activeIdx ? 'step-card active' :
                (typeof activeIdx === 'number' && i < activeIdx) ? 'step-card done' : 'step-card';
    const meta = i < activeIdx ? 'Done' : i === activeIdx ? 'Now' : 'Next';
    const progress = i === activeIdx ? '<span class="step-progress" aria-hidden="true"></span>' : '';
    const spinner = i === activeIdx ? '<span class="step-spinner" aria-hidden="true"></span>' : '';
    return `<span class="${cls}"><span class="step-meta">${esc(meta)}</span><span class="step-name">${esc(p)}${spinner}</span>${progress}</span>`;
  }).join('');
}

const JOB_ERROR_SENTENCES = [
  [/synthesis attempt limit|synthesis failed after \d+ attempts|final_merge_failed|merge.*attempt/i, 'Building the chain of title failed after several attempts.'],
  [/synthesis|final merge|merge failed/i, 'Building the chain of title failed.'],
  [/abstraction attempt limit|max_attempts/i, 'Reading the documents failed after several attempts.'],
  [/no abstracts available|missing_abstracts/i, 'No readable document summaries were available to build the chain of title.'],
  [/pdf split|split child/i, 'A large PDF could not be split into readable parts.'],
  [/timed? ?out|timeout|deadline/i, 'The AI service took too long to respond.'],
  [/rate limit|\b429\b|overloaded|quota/i, 'The AI service was too busy to finish the job.'],
  [/storage|bucket|signed url/i, 'The uploaded files could not be read from storage.'],
];

function jobErrorSentence(raw) {
  const text = String(raw || '').trim();
  if (!text) return { sentence: '', raw: '' };
  for (const [re, sentence] of JOB_ERROR_SENTENCES) if (re.test(text)) return { sentence, raw: text };
  return { sentence: 'The job stopped because of an error this page does not recognize.', raw: text };
}

function renderJobDetail(job) {
  const el = document.getElementById('jobDetail');
  if (!el || !job) return;
  const failed = failedDocumentList(job.failedDocuments).length
    ? failedDocumentList(job.failedDocuments)
    : failedDocumentList(rdLatestJob.jobId === job.id ? rdLatestJob.result?.failedDocuments : null);
  const failedCount = failed.length || failedDocumentCount(job.failedDocuments);
  let reasonHtml = '';
  if (job.status === 'failed' || job.status === 'canceled' || job.status === 'partial_failed') {
    const { sentence, raw } = jobErrorSentence(job.errorMessage || job.lastError || (typeof job.error === 'string' ? job.error : ''));
    const phase = ['uploading', 'reading the documents', 'building the chain of title'][jobStoppedPhaseIndex(job)];
    const headline = job.status === 'canceled'
      ? `This job was canceled while ${phase}.`
      : job.status === 'failed' ? 'This job failed.' : '';
    const next = job.status === 'failed'
      ? 'Use the actions below to retry, or start a new job.'
      : job.status === 'canceled' ? 'Nothing more will run for it. Start a new job to analyze these documents again.' : '';
    const body = [sentence, next].filter(Boolean).join(' ');
    if (headline || sentence) {
      reasonHtml = `<div class="job-reason${job.status === 'failed' ? ' job-reason--failed' : ''}" role="status">
        ${headline ? `<strong>${esc(headline)}</strong> ` : ''}${esc(body)}
        ${raw ? `<details class="rd-codes"><summary>Details</summary><code>${esc(raw)}</code></details>` : ''}
      </div>`;
    }
  }
  const resultShown = (job.status === 'complete' || job.status === 'partial_failed') && rdJobIsShown(job.id);
  const failedItems = failed.map(d => `<li>${esc(d.originalFilename || d.name || d.id)}${d.lastError || d.errorMessage ? ` — ${esc(d.lastError || d.errorMessage)}` : ''}</li>`).join('');
  const failedLabel = `${failedCount} document${failedCount === 1 ? '' : 's'} failed to read.`;
  const failedHtml = !failedCount ? '' : resultShown
    ? (failed.length ? `<details class="verify-note job-failed-list" style="margin-top:.8rem"><summary>Show the ${failedCount} failed document${failedCount === 1 ? '' : 's'}</summary><ul style="margin:.4rem 0 0 1.2rem">${failedItems}</ul></details>` : '')
    : `
    <div class="verify-note" style="margin-top:.8rem">
      <strong>${failedLabel}</strong>
      ${failed.length ? `<ul style="margin:.4rem 0 0 1.2rem">
        ${failedItems}
      </ul>` : ''}
    </div>`;
  el.innerHTML = reasonHtml + failedHtml;
}

let actionInFlight = false;

let jobActionError = { jobId: null, text: '' };

const JOB_ACTION_VERBS = {
  '/cancel': 'cancel this job',
  '/retry-failed': 'retry the failed documents',
  '/synthesis/start': 'start synthesis',
};

async function runJobAction(job, endpointPath, opts = {}) {
  if (actionInFlight) return;
  actionInFlight = true;
  const buttons = document.querySelectorAll('#jobActions button');
  buttons.forEach(b => { b.disabled = true; });
  jobActionError = { jobId: null, text: '' };
  try {
    const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(job.id)}${endpointPath}`, {
      method: 'POST',
      headers: getJobHeaders(),
      body: opts.body ? JSON.stringify(opts.body) : '{}',
    }, null);
    if (r.kind === 'unauthorized') {
      handleUnauthorized('action');
      return;
    }
    if (r.kind === 'ok' && isJsonObject(r.data) && isJsonObject(r.data.job) && r.data.job.id !== job.id) {
      r.kind = 'invalid';
      r.data = null;
    }
    if (r.kind !== 'ok') {
      jobActionError = { jobId: job.id, text: apiFailureSentence(r, JOB_ACTION_VERBS[endpointPath] || 'run that action') };
      renderJobActionError(job.id);
      return;
    }
    if (endpointPath === '/cancel') {
      const isHomeRun = Boolean(job.id) && (activeJobId === job.id || activeAnalysisRun?.jobId === job.id);
      if (isHomeRun) {
        handleJobCanceled();
        return;
      }
      if (activeJobPollState && activeJobPollState.jobId === job.id) stopJobPoller();
      if (isJsonObject(r.data) && isJsonObject(r.data.job) && r.data.job.id === job.id) rememberRecentJob(r.data.job);
      if (isCurrentJobRoute(job.id)) await loadJobView(job.id);
      return;
    }
    if (activeJobPollState && !activeJobPollState.cancelled && activeJobPollState.jobId === job.id) {
      activeJobPollState.consecutiveUnchanged = 0;
      activeJobPollState.lastChangeAt = Date.now();
      scheduleJobPoll(activeJobPollState, 0);
    } else if (isCurrentJobRoute(job.id)) {
      await loadJobView(job.id);
    }
  } finally {
    actionInFlight = false;
    buttons.forEach(b => { b.disabled = false; });
  }
}

function renderJobActionError(jobId) {
  const el = document.getElementById('jobActionError');
  if (!el || !isCurrentJobRoute(jobId)) return;
  el.textContent = jobActionError.jobId === jobId ? jobActionError.text : '';
}

let jobActionButtons = [];

function renderJobActions(job) {
  const el = document.getElementById('jobActions');
  if (!el || !job) return;
  const isTerminal = TERMINAL_STATUSES.has(job.status);
  const failedDocs = failedDocumentCount(job.failedDocuments);
  const buttons = [];

  if (failedDocs > 0 && (job.status === 'abstracting' || job.status === 'partial_failed' || job.status === 'failed')) {
    buttons.push({
      label: `Retry ${failedDocs} failed`,
      class: 'btn-primary',
      onClick: () => runJobAction(job, '/retry-failed'),
    });
  }
  if (job.status === 'partial_failed') {
    const hasOpinion = rdJobIsShown(job.id);
    const n = failedDocs;
    const without = n ? `without the ${n} failed document${n === 1 ? '' : 's'}` : 'without the failed documents';
    buttons.push({
      label: hasOpinion ? 'Rebuild opinion without failed documents' : 'Synthesize with warnings',
      class: 'btn-secondary',
      onClick: () => {
        const message = hasOpinion
          ? `Rebuild the opinion ${without}? This will replace the opinion shown on this page.`
          : 'Synthesize without retrying the failed documents? The opinion may be incomplete.';
        if (confirm(message)) {
          runJobAction(job, '/synthesis/start', hasOpinion ? { body: { rebuild: true } } : {});
        }
      },
    });
  }
  if (job.status === 'failed') {
    buttons.push({
      label: 'Retry synthesis',
      class: failedDocs > 0 ? 'btn-secondary' : 'btn-primary',
      onClick: () => runJobAction(job, '/synthesis/start'),
    });
  }
  if (isTerminal && job.status !== 'canceled' && job.status !== 'complete' && jobHasHighDpiCandidates(job)) {
    buttons.push({
      label: 'Re-read as high-DPI page images',
      class: 'btn-secondary',
      onClick: () => rereadJobPdfsAsHighDpi(job),
    });
  }
  if (!isTerminal) {
    buttons.push({
      label: 'Cancel job',
      class: 'btn-secondary',
      onClick: () => {
        if (confirm('Cancel this job? Work in progress will be stopped.')) {
          runJobAction(job, '/cancel');
        }
      },
    });
  }

  jobActionButtons = buttons;
  renderJobActionError(job.id);
  el.innerHTML = buttons.map((b, i) =>
    `<button class="${b.class}" data-action-idx="${i}" type="button">${esc(b.label)}</button>`
  ).join('');
  el.querySelectorAll('button[data-action-idx]').forEach(btn => {
    const i = Number(btn.getAttribute('data-action-idx'));
    btn.addEventListener('click', () => buttons[i].onClick());
  });
}

const RD_SECTION_RULES = [
  ['owners', /final ownership|ownership determination|^(current |mineral |record )?owner(ship|s)?( of record| schedule| table)?$/i],
  ['defects', /defect|curative/i],
  ['owners', /\bowner(ship|s)?\b/i],
  ['chain', /chain of title|\bchain\b|run ?sheet/i],
  ['summary', /\bsummary\b/i],
  ['quals', /qualification|assumption|limitation|caveat/i],
];
const RD_EMPTY_CELL = /^(none|n\/a|na|nil|null|clear|—|–|-|--|0|\.)?$/i;
const RD_UNRECONCILED = /heirship|probate|intestate|administration of (the )?estate|unknown (heirs?|owners?)|missing (link|conveyance|instrument|deed)|(gap|break) in (the )?chain|chain (gap|break)/i;
const RD_MATERIAL = /overgrant|over-?conve|habendum|conflict|discrepan|exceed|forg|\bvoid\b|title failure|adverse/i;
const RD_CLARIFY = /ambig|unclear|uncertain|floating|fixed vs|interpret|clarif|illegib/i;
const RD_FLAG_LABELS = { AMBIG: 'Ambiguous', OVERGRANT: 'Overgrant', UNRELEASED: 'Unreleased', GAP: 'Gap', ILLEGIBLE: 'Illegible' };
const RD_PALETTE = ['#b45309', '#475569', '#0f766e', '#f59e0b', '#0e7490', '#a16207', '#334155', '#94a3b8'];

function rdSectionKey(text) {
  const t = String(text || '');
  for (const [key, re] of RD_SECTION_RULES) if (re.test(t)) return key;
  return null;
}

const RD_BOLD_SECTION = /^(executive summary|summary|chain of title|run ?sheet|title defects?|title defects? (&|and) curative( requirements?)?|curative requirements?|defects (&|and) curative( requirements?)?|final ownership( determination)?|ownership determination|(opinion )?qualifications?( (&|and) limitations?)?|limitations?( (&|and) qualifications?)?)$/i;
const RD_NONE_PHRASE = /^(none|n\/a|na|nil|null|—|–|-|--|none (identified|found|noted|listed)|no (title |known |material )?(defects?|issues?|curative)( (identified|found|noted|listed|required))?)\.?$/i;
const RD_MAX_HEADING = 400;

function rdIsTableLine(t) {
  const u = t.replace(/\\\|/g, '');
  return u.includes('|') && (u.startsWith('|') || (u.match(/\|/g) || []).length >= 2);
}

function rdSplitRow(line) {
  let s = line.trim().replace(/\\\|/g, '\u0000');
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map(c => c.replace(/\u0000/g, '|').trim());
}

function rdHashHeading(line) {
  if (line.charCodeAt(0) !== 35) return null;
  let level = 0;
  while (line.charCodeAt(level) === 35) level++;
  if (level > 4 || !/[ \t]/.test(line.charAt(level))) return null;
  if (line.includes('|')) return null;
  let text = line.slice(level);
  if (text.length > RD_MAX_HEADING) text = text.replace(/\s+/g, ' ');
  if (text.length > RD_MAX_HEADING) return null;
  text = text.trim();
  while (text.endsWith('#')) text = text.slice(0, -1);
  text = text.trim();
  if (!text || /^of\b/i.test(text)) return null;
  return { level, text };
}

const rdIsSectionName = text => RD_BOLD_SECTION.test(String(text).replace(/^\d+[.)]\s*/, '').replace(/\s*\([^)]*\)$/, '').replace(/\s+/g, ' ').trim());

const RD_LOOSE_SECTION = /^(?:(?:title )?defects?(?: table| list| summary| analysis)?|curative(?: requirements?)?|chain of title(?: analysis| table| summary| detail)?|chain)$/i;
const rdIsLooseSection = text => RD_LOOSE_SECTION.test(String(text).replace(/^\d+[.)]\s*/, '').replace(/\s+/g, ' ').trim());
const RD_LABEL_WORDS = /\b(?:title|defects?|curative|requirements?|table|list|summary|analysis|and|of|chain|ownership|owners?|final|determination|qualifications?|opinion|executive)\b|[&:\s]/gi;
const rdIsLabelOnly = text => !String(text).replace(RD_LABEL_WORDS, '');

function rdBoldHeading(line) {
  if (line.length > 90 || !line.startsWith('**')) return null;
  const m = line.match(/^\*\*([^*]{3,80})\*\*:?$/);
  if (!m) return null;
  const text = m[1].replace(/:$/, '').trim();
  return rdIsSectionName(text) ? { level: 0, text } : null;
}

const rdNormHeader = cells => cells.map(c => String(c).replace(/[*_`]/g, '').trim().toLowerCase()).join('|');

function rdReadTable(lines) {
  const tables = [];
  const notes = [];
  let cur = null;
  const list = lines.map(raw => String(raw).trim());
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!t) continue;
    if (rdIsTableLine(t)) {
      if (/^[\s|:\-]+$/.test(t)) continue;
      const cells = rdSplitRow(t);
      let next = '';
      for (let j = i + 1; j < list.length; j++) { if (list[j]) { next = list[j]; break; } }
      const startsTable = !cur || (/^[\s|:\-]+$/.test(next) && next.includes('-'));
      if (cur && rdNormHeader(cells) === rdNormHeader(cur.header)) continue;
      if (startsTable) {
        cur = { header: cells, rows: [] };
        tables.push(cur);
      } else if (cells.some(c => c)) cur.rows.push(cells);
    } else {
      notes.push(t);
    }
  }
  const first = tables[0] || null;
  return { header: first ? first.header : null, rows: first ? first.rows : [], tables, notes };
}

function rdNormId(text) {
  const t = String(text || '').replace(/[*_`]/g, '').trim();
  const m = t.match(/^([A-Za-z]{1,3})\s{0,3}[-–]?\s{0,3}0*(\d{1,3})[.:)]?$/);
  return m ? `${m[1].toUpperCase()}${m[2]}` : t.replace(/[.:]$/, '');
}

function rdIsNoneCell(text) {
  const t = String(text || '').replace(/[*_`]/g, '').trim();
  return RD_EMPTY_CELL.test(t) || RD_NONE_PHRASE.test(t);
}

function rdColumns(header, spec) {
  const map = {};
  const taken = new Set();
  const norm = (header || []).map(h => String(h).replace(/[*_`]/g, '').trim().toLowerCase());
  for (const [key, re] of spec) {
    const idx = norm.findIndex((h, i) => !taken.has(i) && re.test(h));
    if (idx >= 0) { map[key] = idx; taken.add(idx); }
  }
  map._free = norm.map((_, i) => i).filter(i => !taken.has(i));
  return map;
}

function rdCell(row, idx) {
  if (idx == null || idx < 0) return '';
  return String(row[idx] ?? '').trim();
}

function rdBullets(lines) {
  const items = [];
  let lastWasBullet = false;
  for (const raw of lines) {
    const t = String(raw).trim();
    if (!t) { lastWasBullet = false; continue; }
    if (/^[\s|:\-]+$/.test(t)) continue;
    const m = t.match(/^(?:[-*•+]|\d+[.)])\s+(.*)$/);
    if (m) { items.push(m[1].trim()); lastWasBullet = true; }
    else if (lastWasBullet && items.length && !/^\*\*[^*]+\*\*:?$/.test(t)) items[items.length - 1] += ' ' + t;
    else { items.push(t); lastWasBullet = false; }
  }
  return items.filter(Boolean);
}

function rdParseNumber(text) {
  const s = String(text ?? '').replace(/\s/g, '');
  if (!s || s.length > 40) return null;
  let num = s;
  const fn = s.match(/^([^()]*)\(\d{1,3}\)$/);
  if (fn) num = fn[1];
  if (num.includes(',')) {
    if (!/^\d+,\d+$/.test(num)) return null;
    const asDecimal = Number(num.replace(',', '.'));
    if (!(asDecimal <= 1 && Number(num.replace(',', '')) > 1)) return null;
    num = num.replace(',', '.');
  }
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(num)) return null;
  const n = Number(num);
  return Number.isFinite(n) && Math.abs(n) < 1e6 ? n : null;
}

function rdParseFraction(text) {
  const s = String(text || '').trim();
  if (s.length > 40) return null;
  if (/^0+(\.0+)?$/.test(s)) return 0;
  const m = s.match(/^(\d{1,12})\s*\/\s*(\d{1,12})$/);
  if (!m || Number(m[2]) === 0) return null;
  return Number(m[1]) / Number(m[2]);
}

function rdTrimNum(n) {
  return String(Math.round(n * 1e8) / 1e8);
}

function rdOwnerShare(decimal, interest) {
  const dec = rdParseNumber(decimal);
  const frac = rdParseFraction(interest);
  if (dec != null && dec < 0) return { value: null, issue: 'negative' };
  if (dec != null && frac != null) {
    const places = Math.min(8, Math.max(1, ((String(decimal).replace(',', '.').match(/\.(\d+)/) || [])[1] || '').length));
    const slack = places === 1 ? -1e-9 : 1e-9;
    if (Math.abs(dec - frac) > 0.5 * 10 ** -places + slack) return { value: null, issue: 'conflict' };
  }
  return { value: dec ?? frac, issue: '' };
}

function rdHash(text) {
  const s = String(text ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function rdDefectIds(text, known = new Set()) {
  const t = String(text || '').trim();
  if (RD_EMPTY_CELL.test(t)) return { ids: [], other: '' };
  const ids = [];
  const rest = t.replace(/(?<![\w.-])\*{0,2}([A-Za-z]{1,3})\s{0,3}-?\s{0,3}0*(\d{1,3})\*{0,2}(?!\w|\.\d)/g, (all, letters, num) => {
    const id = `${letters.toUpperCase()}${num}`;
    if (!known.has(id) && !/^D\d+$/.test(id)) return all;
    if (!ids.includes(id)) ids.push(id);
    return ' ';
  });
  const other = rest.replace(/\s+/g, ' ').replace(/^(?:[\s,;&/:.()\-–—]|\band\b)+|(?:[\s,;&/:.()\-–—]|\band\b)+$/gi, '').trim();
  return { ids, other: RD_EMPTY_CELL.test(other) ? '' : other };
}

function rdDefectSeverity(d) {
  const text = `${d.defect} ${d.curative}`;
  if (RD_UNRECONCILED.test(text) || RD_MATERIAL.test(text)) return 'material';
  if (RD_CLARIFY.test(text)) return 'clarify';
  return 'curative';
}

function rdYear(text) {
  const m = String(text || '').match(/\b(1[6-9]\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
}

function parseTitleOpinion(markdown) {
  const out = { ok: false, reason: '', title: '', summary: [], chain: [], defects: [], defectProse: [], defectNone: false, owners: [], qualifications: [], notes: {}, sections: [], stats: null };
  if (typeof markdown !== 'string' || !markdown.trim()) { out.reason = 'empty'; return out; }
  const sections = {};
  let current = null;
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    const hashHeading = rdHashHeading(line);
    const boldHeading = !hashHeading && rdBoldHeading(line);
    if (hashHeading || boldHeading) {
      const text = (hashHeading || boldHeading).text.replace(/\*\*/g, '').replace(/:$/, '').trim();
      const key = rdSectionKey(text);
      const beforeSections = !Object.keys(sections).length;
      if (/^title opinion\b/i.test(text) || (hashHeading && hashHeading.level === 1 && !key && !out.title && beforeSections)) {
        out.title = text.replace(/^title opinion\s*[:\-–—]?\s*/i, '').trim() || text;
        current = null;
        continue;
      }
      if (hashHeading && current && hashHeading.level > current.level && !rdIsSectionName(text) && !rdIsLooseSection(text)) {
        if (!(key === current.key && rdIsLabelOnly(text))) current.lines.push(`**${text}**`);
        continue;
      }
      if (key) {
        sections[key] = sections[key] || { key, heading: text, level: hashHeading ? hashHeading.level : 2, lines: [] };
        current = sections[key];
        continue;
      }
      if (hashHeading) { current = null; continue; }
    }
    if (current) current.lines.push(raw);
  }
  out.sections = Object.keys(sections);

  if (sections.summary) out.summary = rdBullets(sections.summary.lines.filter(l => !rdIsTableLine(String(l).trim())));
  if (sections.quals) {
    out.qualifications = rdBullets(sections.quals.lines).map(text => {
      const m = text.replace(/^\*\*([^*]+)\*\*/, '$1').match(/^([A-Za-z][A-Za-z /&-]{1,28}):\s+(.+)$/);
      return m && m[1].trim().split(/\s+/).length <= 3 ? { label: m[1].trim(), text: m[2].trim() } : { label: '', text };
    });
  }

  if (sections.chain) {
    const t = rdReadTable(sections.chain.lines);
    out.notes.chain = t.notes;
    t.tables.forEach(tbl => {
      const c = rdColumns(tbl.header, [
        ['num', /^(#|no\.?|n|seq|step|item)$/], ['date', /date/],
        ['doc', /^(source( doc(ument)?)?( #| no\.?| number)?|src|doc(ument)? ?(#|no\.?|num(ber)?|id))$/],
        ['type', /type|instrument|^doc(ument)?$/],
        ['ref', /record|ref|book|vol|page|clerk/], ['grantor', /grantor|^from$|lessor|assignor/],
        ['grantee', /grantee|^to$|lessee|assignee/], ['conveyed', /convey|interest|fraction/],
        ['balance', /balance|running|remaining/], ['flags', /flag|issue|comment/],
      ]);
      tbl.rows.forEach(row => {
        const i = out.chain.length;
        const conveyedRaw = rdCell(row, c.conveyed);
        const note = conveyedRaw.length <= 300 && conveyedRaw.endsWith(')') ? conveyedRaw.match(/^([^(]*?)\s*\(([^()]+)\)$/) : null;
        const flagText = rdCell(row, c.flags);
        const docCell = rdCell(row, c.doc);
        const docNum = (docCell.match(/\d{1,4}/) || [''])[0];
        out.chain.push({
          n: rdCell(row, c.num) || String(i + 1),
          date: rdCell(row, c.date),
          type: rdCell(row, c.type),
          ref: rdCell(row, c.ref),
          doc: docNum,
          grantor: rdCell(row, c.grantor),
          grantee: rdCell(row, c.grantee),
          conveyed: note && note[1] ? note[1] : conveyedRaw,
          convNote: note && note[1] ? note[2] : '',
          balance: rdCell(row, c.balance),
          flags: flagText.split(/[,;]+/).map(f => f.trim()).filter(f => f && !RD_EMPTY_CELL.test(f)),
        });
      });
    });
  }

  if (sections.defects) {
    const t = rdReadTable(sections.defects.lines);
    out.notes.defects = t.notes;
    const noteItems = rdBullets(t.notes).filter(x => !/^[-_*=\s]{3,}$/.test(x));
    out.defectProse = noteItems.filter(x => !rdIsNoneCell(x));
    out.defectNone = noteItems.some(x => rdIsNoneCell(x));
    t.tables.forEach(tbl => {
      const c = rdColumns(tbl.header, [
        ['id', /^(#|id|no\.?|item|ref)$/], ['curative', /curative|cure|remed|requirement|action|fix/],
        ['source', /source|doc|instrument|reference/], ['defect', /defect|issue|problem|description|finding/],
      ]);
      if (c.defect == null) c.defect = c._free[0];
      tbl.rows.forEach(row => {
        const d = {
          id: rdNormId(rdCell(row, c.id)),
          defect: rdCell(row, c.defect),
          curative: rdCell(row, c.curative),
          source: rdCell(row, c.source),
        };
        if (rdIsNoneCell(d.defect) && rdIsNoneCell(d.curative)) {
          if (d.defect || d.curative) out.defectNone = true;
          return;
        }
        if (!d.id || rdIsNoneCell(d.id)) d.id = `D${out.defects.length + 1}`;
        const doc = d.source.match(/doc(?:ument)?\.?\s*#?\s*(\d{1,4})/i) || d.source.match(/^#?(\d{1,4})$/);
        d.sourceDoc = doc ? doc[1] : '';
        d.severity = rdDefectSeverity(d);
        d.unreconciled = RD_UNRECONCILED.test(`${d.defect} ${d.curative}`);
        out.defects.push(d);
      });
    });
  }

  let ownersTable = null;
  if (sections.owners) {
    ownersTable = rdReadTable(sections.owners.lines);
    out.notes.owners = ownersTable.notes;
    const defectById = new Map(out.defects.map(d => [d.id.toUpperCase(), d]));
    ownersTable.tables.forEach(tbl => {
      const c = rdColumns(tbl.header, [
        ['royalty', /royalty|npri|orri|overrid/], ['subject', /subject|defect|burden|encumb|exception/],
        ['decimal', /decimal|\bnri\b|\bdec\b/], ['interest', /interest|fraction|share|reconciled/],
        ['owner', /owner|name|party|holder|grantee/], ['note', /note|basis|vesting|comment/],
      ]);
      if (c.owner == null) c.owner = c._free.length ? c._free[0] : 0;
      tbl.rows.forEach(row => {
        const name = rdCell(row, c.owner);
        const interest = rdCell(row, c.interest);
        const decimal = rdCell(row, c.decimal);
        if (!name && !interest && !decimal) return;
        if (rdIsNoneCell(name) && rdIsNoneCell(interest) && rdIsNoneCell(decimal)) return;
        const royaltyRaw = rdCell(row, c.royalty);
        const royalty = RD_EMPTY_CELL.test(royaltyRaw) ? '' : royaltyRaw;
        const subject = rdDefectIds(rdCell(row, c.subject), defectById);
        const { value, issue } = rdOwnerShare(decimal, interest);
        const royaltyOnly = Boolean(royalty) && (value === 0 || (value == null && RD_EMPTY_CELL.test(interest) && RD_EMPTY_CELL.test(decimal)));
        const unreconciled = /^(the\s+)?(unknown|heirs|estate of|unidentified)\b/i.test(name)
          || /unreconciled|unknown|undetermined|tbd/i.test(`${interest} ${decimal}`)
          || subject.ids.some(id => defectById.get(id.toUpperCase())?.unreconciled);
        out.owners.push({ name, interest, decimal, value, issue, royalty, royaltyOnly, subjectTo: subject.ids, subjectOther: subject.other, note: rdCell(row, c.note), unreconciled });
      });
    });
  }

  out.stats = rdOpinionStats(out);
  if (!sections.owners) out.reason = 'missing ownership section';
  else if (!ownersTable || !ownersTable.header) out.reason = 'ownership section has no table';
  else if (!sections.chain && !sections.defects && !sections.summary) out.reason = 'missing chain, defects and summary sections';
  out.ok = !out.reason;
  return out;
}

const RD_PCT_LEAD = /\b(?:not|never|no longer|none of|far from|close to|essentially|virtually|practically|mostly|largely|partly|partially|short of|less than|fewer than|under|below|at most|no more than|up to|more than|over|above|at least|exceeds?|about|approximately|approx\.?|roughly|nearly|almost)\b|n['’]t\b/i;
const RD_PCT_TRAIL = /\b(?:except(?:ing)?|excluding|exclusive of|other than|apart from|aside from|save for|but not|subject to|provided|unless|however|although|though|contingent|pending|until|with the exception)\b/i;
const RD_PCT_HEDGE = /(?:\bnot(?:\s+(?:yet|fully|quite|completely|entirely|even))?|\bnever|\bno longer|n['’]t(?:\s+yet)?|\bless than|\bfewer than|\bunder|\bbelow|\bat most|\bno more than|\bup to|\bmore than|\bover|\babove|\bat least|\bexceeds?|\babout|\bapproximately|\bapprox\.?|\broughly|\bnearly|\balmost|\bshort of)\s+$/i;
const RD_RECONCILED_AFTER = /^([^.;:%]{0,80}?)\b(un)?reconciled\b/i;
const RD_NEGATOR = /\b(?:not|never|no longer|cannot|unable|fails? to|failed to|without|to be|yet to|must|needs?|requires?|pending|awaits?|awaiting)\b|n['’]t\b/i;
const RD_TEXT_OPEN = /\b(?:(?:not|never|cannot|\w*n['’]t|unable to|fails? to|failed to|needs? to be|yet to be|requires?|awaits?|pending)\s+(?:\w+\s+){0,3}?reconcil(?:e|ed|iation)|unreconciled|reconcil\w*[^.;]{0,60}?\b(?:remains?|remaining|is|are|still)\s+(?:open|outstanding|incomplete|unresolved|unfinished))\b/i;
const RD_TEXT_NO_OPEN = /\b(?:no|zero|without|nothing)\s+(?:\w+\s+){0,2}unreconciled\b/i;

const RD_PCT_LEAD_G = new RegExp(RD_PCT_LEAD.source, 'gi');
const RD_PCT_TRAIL_G = new RegExp(RD_PCT_TRAIL.source, 'gi');
const RD_PCT_BREAK = /[,;:()]|\s[—–]\s|\b(?:and|but|while|whereas|because|so|which|although|though)\b/i;
const RD_PCT_WINDOW = 200;

function rdLastMatchStart(re, text) {
  let last = -1;
  for (const m of text.matchAll(re)) last = m.index;
  return last;
}

function rdPctHedged(text, index) {
  const before = text.slice(Math.max(0, index - RD_PCT_WINDOW), index);
  if (RD_PCT_HEDGE.test(before.slice(-30))) return true;
  for (const m of before.matchAll(RD_PCT_LEAD_G)) {
    const between = before.slice(m.index + m[0].length);
    if (!RD_PCT_BREAK.test(between) || between.split(/[^A-Za-z0-9']+/).filter(Boolean).length <= 2) return true;
  }
  return false;
}

function rdSummaryClaim(items) {
  const claims = [];
  for (const item of items || []) {
    const whole = String(item).replace(/\*\*/g, '').trim();
    for (const raw of whole.split(/(?<=[.;!?])\s+|\s[—–]\s/)) {
      const text = raw.trim();
      if (!text) continue;
      let withPct = false;
      let lastTrail = -2;
      for (const m of text.matchAll(/(?<![\d.,/])(\d{1,3}(?:\.\d+)?)\s*%/g)) {
        const pct = Number(m[1]);
        const end = m.index + m[0].length;
        const after = pct <= 100 ? text.slice(end, end + 120).match(RD_RECONCILED_AFTER) : null;
        if (!after) continue;
        withPct = true;
        const negated = RD_NEGATOR.test(after[1]);
        const lead = rdPctHedged(text, m.index);
        if (lastTrail === -2) lastTrail = rdLastMatchStart(RD_PCT_TRAIL_G, text);
        const trail = !after[2] && lastTrail >= end;
        const kind = lead || (after[2] && negated) ? 'bounded' : after[2] || negated ? 'open' : trail ? 'bounded' : 'reconciled';
        claims.push({ kind, pct, text: whole });
      }
      if (!withPct && RD_TEXT_OPEN.test(text) && !RD_TEXT_NO_OPEN.test(text)) claims.push({ kind: 'open', pct: null, text: whole });
    }
  }
  const quote = c => (c.text.length > 200 ? `${c.text.slice(0, 197)}...` : c.text);
  const stated = [...new Set(claims.filter(c => c.kind === 'reconciled').map(c => c.pct))];
  const open = claims.filter(c => c.kind === 'open');
  const bounded = claims.filter(c => c.kind === 'bounded');
  if (stated.length > 1) return { state: 'conflict', pct: null, openPct: null, figures: stated, quote: quote(claims.find(c => c.kind === 'reconciled')) };
  if (stated.length === 1) {
    const clash = open.find(c => c.pct != null && Math.abs(c.pct + stated[0] - 100) > 0.05) || bounded.find(c => c.pct === stated[0]);
    if (clash) return { state: 'conflict', pct: null, openPct: null, figures: [stated[0], clash.pct], quote: quote(clash) };
    const unquantified = open.find(c => c.pct == null);
    if (unquantified) {
      return { state: stated[0] === 100 ? 'conflict' : 'qualified', pct: null, openPct: null, figures: stated[0] === 100 ? [100] : [], quote: quote(unquantified) };
    }
    return { state: 'stated', pct: stated[0], openPct: null, figures: [], quote: '' };
  }
  const first = open[0] || bounded[0];
  if (!first) return { state: 'none', pct: null, openPct: null, figures: [], quote: '' };
  const openPcts = [...new Set(open.map(c => c.pct))];
  const openPct = !bounded.length && openPcts.length === 1 && openPcts[0] != null ? openPcts[0] : null;
  return { state: 'qualified', pct: null, openPct, figures: [], quote: quote(first) };
}

function rdOpinionStats(p) {
  const owners = p.owners || [];
  const unreadable = owners.filter(o => o.value == null && !o.royaltyOnly);
  const total = owners.reduce((s, o) => s + (o.value > 0 ? o.value : 0), 0);
  const unrec = owners.reduce((s, o) => s + (o.unreconciled && o.value > 0 ? o.value : 0), 0);
  let reconciledPct = null;
  let reconciledRawPct = null;
  let reconciledWhy = '';
  if (!owners.length) reconciledWhy = 'No owners listed';
  else if (unreadable.some(o => o.issue)) reconciledWhy = `${rdPlural(unreadable.length, 'owner row')} with a negative share or an interest that disagrees with its decimal`;
  else if (unreadable.length) reconciledWhy = `${unreadable.length} decimal${unreadable.length === 1 ? '' : 's'} not numeric`;
  else if (total <= 0) reconciledWhy = 'No mineral decimals';
  else if (total > 1 + 1e-6) reconciledWhy = `Shares total ${rdTrimNum(total)}, more than the whole`;
  else {
    const reconciled = total - unrec;
    reconciledRawPct = reconciled * 100;
    reconciledPct = Math.round(reconciled * 1000) / 10;
    if (reconciledPct === 100 && reconciled < 1 - 1e-6) reconciledPct = 99.9;
  }
  const summaryClaim = rdSummaryClaim(p.summary);
  const summaryPct = summaryClaim.state === 'stated' ? summaryClaim.pct : null;
  const years = (p.chain || []).map(r => rdYear(r.date)).filter(Boolean);
  const sev = { material: 0, curative: 0, clarify: 0 };
  (p.defects || []).forEach(d => { sev[d.severity] = (sev[d.severity] || 0) + 1; });
  return {
    reconciledPct,
    reconciledRawPct,
    reconciledWhy,
    summaryPct,
    summaryClaim,
    overReconciled: total > 1 + 1e-6 && !unreadable.length ? Math.round((total - unrec) * 1e8) / 1e8 : null,
    decimalTotal: Math.round(total * 1e8) / 1e8,
    openShare: Math.max(0, 1 - (total - unrec)),
    sumState: !owners.length || unreadable.length ? 'unknown' : Math.abs(total - 1) <= 1e-6 ? 'whole' : total < 1 ? 'under' : 'over',
    unreconciledOwners: owners.filter(o => o.unreconciled && o.value > 0),
    ownerCount: owners.length,
    mineralOwners: owners.filter(o => o.value > 0).length,
    royaltyOwners: owners.filter(o => o.royalty).length,
    divestedOwners: owners.filter(o => o.value === 0 && !o.royalty).length,
    defectCount: (p.defects || []).length,
    defectsState: !(p.sections || []).includes('defects') ? 'missing' : (p.defects || []).length ? 'listed' : (p.defectProse || []).length ? 'prose' : p.defectNone ? 'none' : 'unknown',
    severity: sev,
    chainCount: (p.chain || []).length,
    flaggedCount: (p.chain || []).filter(r => r.flags.length).length,
    firstYear: years.length ? Math.min(...years) : null,
    lastYear: years.length ? Math.max(...years) : null,
  };
}

function rdInline(text) {
  return esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

const RD_ICON = {
  alert: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  doc: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  flag: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>',
  arrow: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>',
};

const rdSevClass = { material: 'red', curative: 'amber', clarify: 'slate' };
const rdSevLabel = { material: 'Material', curative: 'Curative', clarify: 'Clarify' };
const rdPlural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const rdFmtPct = n => `${Number.isInteger(n) ? n : n.toFixed(1)}%`;

function rdFlagChips(flags) {
  if (!flags.length) return '<span class="rd-none">—</span>';
  return `<span class="rd-chips">${flags.map(f => {
    const key = f.toUpperCase().replace(/[^A-Z]/g, '');
    const label = RD_FLAG_LABELS[key] || (f.length > 2 ? f.charAt(0).toUpperCase() + f.slice(1).toLowerCase() : f);
    const cls = /AMBIG|ILLEG|CLARIF|UNCLEAR/.test(key) ? 'amber' : /OVER|UNREL|GAP|BREAK|MISSING|CONFLICT|DEFECT|CLOUD|LIEN/.test(key) ? 'red' : 'slate';
    return `<span class="rd-chip ${cls}">${RD_ICON.flag}${esc(label)}</span>`;
  }).join('')}</span>`;
}

function rdDonut(p, pid, kpi) {
  const r = 54, C = 2 * Math.PI * r, gap = 1.6;
  const st = p.stats;
  const parts = [];
  let colorIdx = 0;
  p.owners.forEach(o => {
    if (!(o.value > 0)) return;
    parts.push({ label: o.name, frac: o.interest || o.decimal, v: o.value, hatch: o.unreconciled, color: o.unreconciled ? '#b91c1c' : RD_PALETTE[colorIdx++ % RD_PALETTE.length] });
  });
  const total = parts.reduce((s, x) => s + x.v, 0);
  if (total < 1 - 1e-6 && st.sumState === 'under') parts.push({ label: 'Unaccounted', frac: (1 - total).toFixed(8), v: 1 - total, hatch: true, color: '#cbd5e1', muted: true });
  const scale = total > 1 ? 1 / total : 1;
  let acc = 0;
  const segs = parts.map((x, i) => {
    const len = Math.max(x.v * scale * C - (parts.length > 1 ? gap : 0), 0);
    const stroke = x.hatch ? `url(#${pid}-${x.muted ? 'gap' : 'hatch'})` : x.color;
    const s = `<circle class="rd-seg" style="--i:${i};stroke-dasharray:${len.toFixed(2)} 400;stroke-dashoffset:${(-acc).toFixed(2)}" cx="70" cy="70" r="${r}" fill="none" stroke="${stroke}" stroke-width="20"><title>${esc(x.label)}: ${esc(x.frac)}</title></circle>`;
    acc += x.v * scale * C;
    return s;
  }).join('');
  const center = kpi && kpi.center != null ? rdFmtPct(kpi.center) : '—';
  const aria = `Mineral ownership: ${parts.map(x => `${x.label} ${x.frac}`).join(', ') || 'none listed'}`;
  return {
    colors: parts,
    svg: `<svg class="rd-donut" width="196" height="196" viewBox="0 0 140 140" role="img" aria-label="${esc(aria)}">
      <defs>
        <pattern id="${pid}-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="#fecaca"/><rect width="2.2" height="5" fill="#b91c1c"/></pattern>
        <pattern id="${pid}-gap" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="#f1f5f9"/><rect width="2.2" height="5" fill="#cbd5e1"/></pattern>
      </defs>
      <circle cx="70" cy="70" r="${r}" fill="none" stroke="#f1efe9" stroke-width="20"/>
      <g transform="rotate(-90 70 70)">${segs}</g>
      <text x="70" y="69" text-anchor="middle" font-family="ui-monospace, SF Mono, Menlo, monospace" font-size="19" font-weight="700" fill="#0f172a">${esc(center)}</text>
      <text x="70" y="86" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="9.5" font-weight="600" fill="#64748b" letter-spacing=".04em">${esc(kpi ? kpi.centerLabel : 'RECONCILED')}</text>
    </svg>`,
  };
}

let rdInstanceSeq = 0;
const RD_DEFECTS_OPEN_MAX = 8;
const RD_CHAIN_TOOLS_MIN = 12;
const rdAnimatedKeys = new Set();
let rdLastJobRender = { el: null, sig: '', jobId: null };
function isBrowserResult(result) {
  return result?.synthesisDriver === 'browser'
    || (result?.warnings || []).some(w => String(w) === 'synthesis_driver:browser');
}

let rdLatestJob = { jobId: null, job: null, result: null };

function rdShouldAnimate(key) {
  if (rdAnimatedKeys.has(key)) return false;
  rdAnimatedKeys.add(key);
  return true;
}

function rdReconciledKpi(p) {
  const st = p.stats;
  const stated = st.summaryPct;
  const computed = st.reconciledPct;
  const computedRaw = st.reconciledRawPct ?? computed;
  const over = st.sumState === 'over';
  const claim = st.summaryClaim || { state: 'none' };
  const prose = st.defectsState === 'prose';
  const defects = st.defectCount || (prose || st.defectsState === 'unknown' ? 1 : 0);
  const openDefects = st.defectCount ? rdPlural(st.defectCount, 'defect') + ' open' : prose ? 'defects listed as text' : st.defectsState === 'unknown' ? 'defects section is empty' : '';
  const openParts = pct => {
    const rawOpen = Math.max(0, 100 - pct);
    const open = Math.round(rawOpen * 10) / 10;
    const sliver = (open > 0 && pct === computed && st.openShare < 0.001) || (rawOpen > 1e-4 && open === 0);
    if (open > 0 || sliver) return [`${sliver ? 'Less than 0.1%' : rdFmtPct(open)} open`, ...st.unreconciledOwners.slice(0, 2).map(o => `${esc(o.name)} ${esc(o.interest || o.decimal)}`)];
    return [defects ? `All listed interest reconciled · ${esc(openDefects)}` : 'All listed interest reconciled'];
  };
  const tone = pct => (pct === 100 && defects ? '' : 'teal');
  const overFacts = `shares total ${esc(rdTrimNum(st.decimalTotal))} of the whole${st.overReconciled != null ? `, ${esc(rdTrimNum(st.overReconciled))} reconciled` : ''}`;
  const overWarn = `Ownership table is over-allocated: ${overFacts}`;
  const complements = claim.state === 'qualified' && claim.openPct != null && computedRaw != null
    && !(claim.openPct === 0 && st.openShare > 1e-6)
    && Math.abs(claim.openPct + computedRaw - 100) <= 0.05;
  if ((claim.state === 'conflict' || claim.state === 'qualified') && !complements) {
    const said = claim.state === 'conflict'
      ? (claim.figures.length > 1 ? `The opinion gives conflicting figures (${claim.figures.map(rdFmtPct).join(' and ')})` : `The opinion states ${claim.figures.map(rdFmtPct).join('')} reconciled and also an unresolved claim`)
      : 'The opinion qualifies its reconciled figure';
    const table = computed != null ? `Table computes ${rdFmtPct(computed)}` : st.reconciledWhy ? `Table not computed (${st.reconciledWhy.toLowerCase()})` : '';
    return { state: claim.state, value: null, text: claim.state === 'conflict' ? 'Conflicting' : 'Qualified', tone: 'amber sm', sub: table ? [esc(table)] : [], warn: `${esc(said)}: “${esc(claim.quote)}”`, center: null, centerLabel: 'CHECK TEXT' };
  }
  if (stated != null) {
    const sub = ['As stated in the opinion'];
    let warn = '';
    const falseFullClaim = stated === 100 && st.openShare > 1e-6;
    if (over) warn = overWarn;
    else if (computed != null && (falseFullClaim || Math.abs(computedRaw - stated) > 0.05)) warn = `Ownership table computes ${esc(rdFmtPct(computed))}; check before relying on either`;
    else if (computed == null) sub.push(`table not computed (${esc(st.reconciledWhy.toLowerCase())})`);
    else sub.push(...openParts(stated));
    const verified = !warn && computed != null;
    return { state: warn ? 'mismatch' : 'stated', value: stated, text: '', tone: warn ? 'amber' : verified ? tone(stated) : '', sub, warn, center: verified ? stated : null, centerLabel: warn ? (over ? 'OVER 1/1' : 'CHECK TABLE') : 'RECONCILED' };
  }
  if (computed != null) return { state: 'computed', value: computed, text: '', tone: tone(computed), sub: openParts(computed), warn: '', center: computed, centerLabel: 'RECONCILED' };
  if (over) return { state: 'over', value: null, text: 'Over-allocated', tone: 'amber sm', sub: [], warn: overFacts.charAt(0).toUpperCase() + overFacts.slice(1) + '; no percentage until the table is fixed', center: null, centerLabel: 'OVER 1/1' };
  return { state: 'unknown', value: null, text: '—', tone: '', sub: [esc(st.reconciledWhy)], warn: '', center: null, centerLabel: 'RECONCILED' };
}

function rdRefKey(text) {
  const t = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    .split(' ').map(w => (/^(?:pages?|pgs?|pp)$/.test(w) ? 'p' : w === 'volume' ? 'vol' : w)).join(' ');
  return t ? ` ${t} ` : '';
}

function rdChainIndex(chain) {
  return chain.map(r => {
    const nums = String(r.ref || '').match(/\d+/g) || [];
    return {
      ref: nums.length >= 2 || nums.some(n => n.length >= 5) ? rdRefKey(r.ref) : '',
      doc: r.doc || '',
    };
  });
}

function rdMatchChainRow(d, index) {
  const only = test => {
    let hit = -1;
    for (let i = 0; i < index.length; i++) {
      if (!test(index[i])) continue;
      if (hit >= 0) return -2;
      hit = i;
    }
    return hit;
  };
  const hay = rdRefKey(d.source) + rdRefKey(d.defect);
  const byRef = only(r => r.ref && hay.includes(r.ref));
  const byDoc = d.sourceDoc ? only(r => r.doc === d.sourceDoc) : -1;
  if (byRef === -2) return -1;
  if (byRef >= 0) return byDoc >= 0 && byDoc !== byRef ? -1 : byRef;
  return Math.max(byDoc, -1);
}

function renderResultsDashboard(p, rawMarkdown, opts = {}) {
  const pid = `rd${++rdInstanceSeq}`;
  const st = p.stats;
  const askInput = opts.askInputId || '';
  const defectSev = new Map(p.defects.map(d => [d.id.toUpperCase(), d.severity]));
  let cardIdx = 0;
  const enter = () => `rd-enter" style="--i:${cardIdx++}`;

  const [lead, ...restSummary] = p.summary;
  const kpi = rdReconciledKpi(p);
  const headline = lead
    ? rdInline(lead)
      .replace(kpi.value == null ? /(?!)/ : /\d{1,3}(?:\.\d+)?%\s*reconciled/i, m => `<span class="${/teal/.test(kpi.tone) ? 'ok' : 'warn'}">${m}</span>`)
      .replace(/(\b\d+\s+material\s+defects?\b)/i, '<span class="bad">$1</span>')
    : '';
  const ownerSub = [
    st.mineralOwners ? `${st.mineralOwners} mineral` : '',
    st.royaltyOwners ? `${st.royaltyOwners} royalty` : '',
    st.divestedOwners ? `${st.divestedOwners} divested` : '',
  ].filter(Boolean).join(' · ') || 'None listed';
  const defectSub = st.defectCount
    ? ['material', 'curative', 'clarify'].filter(k => st.severity[k]).map(k => `${st.severity[k]} ${k}`).join(' · ')
    : st.defectsState === 'prose' ? 'Written as text, not counted' : st.defectsState === 'unknown' ? 'Defects section is empty' : (p.sections.includes('defects') ? 'None listed' : 'Section not in opinion');
  const span = st.firstYear ? (st.firstYear === st.lastYear ? `${st.firstYear}` : `${st.firstYear}–${st.lastYear}`) : '';
  const docs = Number(opts.totalDocuments) > 0 ? `from ${opts.totalDocuments} documents` : '';
  const chainSub = [span, docs].filter(Boolean).join(' · ') || (p.sections.includes('chain') ? 'Instruments listed' : 'Section not in opinion');
  const count = (n, text, attrs = '') => `<span data-count="${n}"${attrs}>${esc(text)}</span>`;
  const kpiVal = kpi.value == null
    ? esc(kpi.text)
    : count(kpi.value, rdFmtPct(kpi.value), ` data-dec="${Number.isInteger(kpi.value) ? 0 : 1}" data-suffix="%"`);
  const kpis = `<div class="rd-kpis">
      <div class="rd-kpi" data-rd-kpi="${kpi.state}"><div class="lbl">Reconciled</div><div class="val ${kpi.tone}">${kpiVal}</div>${kpi.value == null ? '' : `<div class="bar" aria-hidden="true"><span class="rd-grow" style="width:${Math.min(100, Math.max(0, kpi.value))}%"></span></div>`}${kpi.sub.length ? `<div class="sub">${kpi.sub.join(' · ')}</div>` : ''}${kpi.warn ? `<div class="sub warn" role="note">${RD_ICON.alert}<span>${kpi.warn}</span></div>` : ''}</div>
      <div class="rd-kpi"><div class="lbl">Owners of record</div><div class="val">${count(st.ownerCount, String(st.ownerCount))}</div><div class="sub">${esc(ownerSub)}</div></div>
      <div class="rd-kpi"><div class="lbl">Defects open</div>${st.defectsState === 'prose' ? '<div class="val amber sm">See text</div>' : st.defectsState === 'unknown' ? '<div class="val amber sm">Unknown</div>' : `<div class="val ${st.defectCount ? 'red' : ''}">${count(st.defectCount, String(st.defectCount))}</div>`}<div class="sub">${esc(defectSub)}</div></div>
      <div class="rd-kpi"><div class="lbl">Instruments in chain</div><div class="val">${count(st.chainCount, String(st.chainCount))}</div><div class="sub">${esc(chainSub)}</div></div>
    </div>`;
  const hero = `<section class="card rd-hero ${enter()}" aria-labelledby="${pid}-exec">
    <div class="rd-hero-top">
      <div><h3 class="rd-eyebrow" id="${pid}-exec" tabindex="-1">Executive summary</h3>${p.title ? `<p class="rd-subject">${rdInline(p.title)}</p>` : ''}</div>
      <span class="rd-ai-pill" role="note">${RD_ICON.alert}AI draft · verify against instruments</span>
    </div>
    ${headline ? `<p class="rd-headline">${headline}</p>` : ''}
    ${restSummary.length ? `<ul class="rd-sumlist">${restSummary.map(s => `<li>${rdInline(s)}</li>`).join('')}</ul>` : ''}
    ${kpis}
  </section>`;

  const donut = rdDonut(p, pid, kpi);
  let colorIdx = 0;
  const swatchFor = o => {
    if (o.unreconciled && o.value > 0) return '<span class="rd-swatch hatch"></span>';
    if (o.value > 0) return `<span class="rd-swatch" style="background:${RD_PALETTE[colorIdx++ % RD_PALETTE.length]}"></span>`;
    return `<span class="rd-swatch" style="background:${o.royalty ? '#94a3b8' : '#e2e8f0'}"></span>`;
  };
  const subjectChips = o => {
    const chips = o.subjectTo.length ? `<span class="rd-chips">${o.subjectTo.map(id => `<span class="rd-chip d ${rdSevClass[defectSev.get(id.toUpperCase())] || 'slate'}">${esc(id)}</span>`).join('')}</span>` : '';
    const other = o.subjectOther ? rdInline(o.subjectOther) : '';
    return chips || other ? [chips, other].filter(Boolean).join(' ') : '<span class="rd-none">none</span>';
  };
  const issueNote = { conflict: 'Interest and decimal disagree', negative: 'Negative share' };
  const ownerNote = o => o.issue ? `<small>${issueNote[o.issue]}</small>` : o.note ? `<small>${rdInline(o.note)}</small>` : (o.unreconciled && o.value > 0 ? '<small>Unreconciled</small>' : (o.royaltyOnly ? '<small>Royalty only</small>' : ''));
  const sumCell = st.sumState === 'whole'
    ? `<span class="rd-sum">${RD_ICON.check} Sums to whole</span>`
    : st.sumState === 'under'
      ? `<span class="rd-sum warn">${RD_ICON.alert} ${esc((1 - st.decimalTotal).toFixed(8))} unaccounted</span>`
      : st.sumState === 'over'
        ? `<span class="rd-sum warn">${RD_ICON.alert} Over by ${esc((st.decimalTotal - 1).toFixed(8))}</span>`
        : '<span class="rd-none">Total not computed</span>';
  const unrecIds = [...new Set(st.unreconciledOwners.flatMap(o => o.subjectTo.filter(id => p.defects.some(d => d.unreconciled && d.id.toUpperCase() === id.toUpperCase()))))];
  const legendWhy = unrecIds.length ? ` (${unrecIds.join(', ')})` : '';
  const legend = st.unreconciledOwners.length
    ? `<div class="legend"><span class="rd-swatch hatch"></span>Hatched = unreconciled${esc(legendWhy)}</div>`
    : st.sumState === 'under' ? '<div class="legend"><span class="rd-swatch" style="background:#cbd5e1"></span>Grey = unaccounted interest</div>' : '';
  const places = Math.max(0, ...p.owners.map(o => ((o.decimal.split('.')[1] || '').match(/^\d+/) || [''])[0].length));
  const ownerRows = p.owners.map(o => `<tr class="${o.value === 0 && !o.royalty ? 'muted-row' : ''}">
      <td data-label="Owner"><div class="rd-owner">${swatchFor(o)}<div><b>${rdInline(o.name || '—')}</b>${ownerNote(o)}</div></div></td>
      <td class="num rd-frac" data-label="Interest">${rdInline(o.interest || '—')}</td>
      <td class="num rd-mono" data-label="Decimal">${rdInline(o.decimal || '—')}</td>
      <td data-label="Royalty / NPRI">${o.royalty ? `<span class="rd-frac">${rdInline(o.royalty)}</span>` : '<span class="rd-none">none</span>'}</td>
      <td data-label="Subject to">${subjectChips(o)}</td></tr>`).join('');
  const ownersCard = `<section class="card ${enter()}" aria-labelledby="${pid}-own">
    <div class="rd-card-head"><h3 id="${pid}-own" tabindex="-1">Final ownership determination</h3><span class="aside">${esc(rdPlural(st.ownerCount, 'owner'))}${places >= 4 ? ` · decimals to ${places} places` : ''}</span></div>
    ${p.owners.length ? `<div class="rd-own">
      <div class="rd-own-viz">${donut.svg}${legend}</div>
      <div class="rd-tbl-wrap"><table class="rd-tbl rd-owners">
        <caption class="rd-sr">Final ownership: each owner's interest, decimal, royalty and the defects it is subject to</caption>
        <thead><tr><th scope="col">Owner</th><th scope="col" class="num">Interest</th><th scope="col" class="num">Decimal</th><th scope="col">Royalty / NPRI</th><th scope="col">Subject to</th></tr></thead>
        <tbody>${ownerRows}</tbody>
        <tfoot><tr class="rd-total"><td>Total mineral interest</td><td class="num rd-frac"${st.sumState === 'whole' ? ' data-label="Interest"' : ''}>${st.sumState === 'whole' ? '1/1' : ''}</td><td class="num rd-mono" data-label="Decimal">${st.sumState === 'unknown' ? '—' : esc(st.decimalTotal.toFixed(8))}</td><td colspan="2">${sumCell}</td></tr></tfoot>
      </table></div>
    </div>` : '<p class="rd-empty">No owners are listed in the opinion’s ownership table.</p>'}
    ${(p.notes.owners || []).length ? `<p class="rd-note">${p.notes.owners.map(rdInline).join('<br>')}</p>` : ''}
  </section>`;

  let defectsCard = '';
  if (p.sections.includes('defects')) {
    const chainIndex = rdChainIndex(p.chain);
    const defectsOpen = p.defects.length <= RD_DEFECTS_OPEN_MAX;
    const cards = p.defects.map(d => {
      const affected = p.owners.filter(o => o.subjectTo.some(id => id.toUpperCase() === d.id.toUpperCase()));
      const rowIdx = rdMatchChainRow(d, chainIndex);
      const row = rowIdx >= 0 ? p.chain[rowIdx] : null;
      const showRef = row && row.ref && !rdRefKey(d.source).includes(rdRefKey(row.ref));
      const citeText = `${d.source || ''}${showRef ? `${d.source ? ' · ' : ''}${row.ref}` : ''}`;
      const cite = !citeText ? '' : row
        ? `<button type="button" class="rd-cite" data-rd-goto="${pid}-chain-${rowIdx}" title="Show in chain of title">${RD_ICON.doc}${esc(citeText)}</button>`
        : `<span class="rd-cite">${RD_ICON.doc}${esc(citeText)}</span>`;
      return `<article class="rd-dcard ${d.severity}">
        <div class="rd-dtop"><span class="rd-chip d ${rdSevClass[d.severity]}">${esc(d.id)}</span><span class="rd-sev ${d.severity}">${rdSevLabel[d.severity]}</span>${cite}</div>
        <h4>${rdInline(d.defect || '—')}</h4>
        <details class="rd-dmore"${defectsOpen ? ' open' : ''}><summary>Curative${affected.length ? ' and affected owners' : ''}</summary>
        <dl class="rd-dgrid"><dt>Curative</dt><dd class="cure">${rdInline(d.curative || '—')}</dd>${affected.length ? `<dt>Affects</dt><dd>${affected.map(o => `${esc(o.name)}${o.interest && o.interest !== '0' ? ` · ${esc(o.interest)}` : ''}`).join('; ')}</dd>` : ''}</dl>
        ${askInput ? `<div class="rd-dfoot"><button type="button" class="rd-link" data-rd-ask="${esc(d.id)}" data-rd-input="${esc(askInput)}">Ask about ${esc(d.id)} ${RD_ICON.arrow}</button></div>` : ''}
        </details>
      </article>`;
    }).join('');
    defectsCard = `<section class="card ${enter()}" aria-labelledby="${pid}-def">
      <div class="rd-card-head"><h3 id="${pid}-def" tabindex="-1">Title defects &amp; curative requirements</h3><span class="aside">${esc(st.defectsState === 'prose' ? 'as text' : st.defectsState === 'unknown' ? 'unknown' : `${st.defectCount} open`)}${p.defects.length > 1 ? ` <button type="button" class="rd-link rd-dtoggle" data-rd-defects-toggle="${p.defects.length <= RD_DEFECTS_OPEN_MAX ? 'collapse' : 'expand'}" aria-controls="${pid}-defs">${p.defects.length <= RD_DEFECTS_OPEN_MAX ? 'Collapse all' : 'Expand all'}</button>` : ''}</span></div>
      ${p.defects.length ? `<div class="rd-defects" id="${pid}-defs">${cards}</div>` : st.defectsState === 'prose'
        ? `<p class="rd-note">The opinion lists defects as text, not as a table. They are shown as written and are not counted or linked.</p><ul class="rd-sumlist">${p.defectProse.map(t => `<li>${rdInline(t)}</li>`).join('')}</ul>`
        : st.defectsState === 'unknown'
          ? '<p class="rd-empty">The defects section is empty. The opinion neither lists defects nor says there are none.</p>'
          : '<p class="rd-empty">No title defects are listed in the opinion.</p>'}
      ${st.defectsState !== 'prose' && (p.notes.defects || []).length ? `<p class="rd-note">${p.notes.defects.map(rdInline).join('<br>')}</p>` : ''}
    </section>`;
  }

  let chainCard = '';
  if (p.sections.includes('chain')) {
    const rows = p.chain.map((r, idx) => `<tr id="${pid}-chain-${idx}" class="${r.flags.length ? 'flagged' : ''}">
      <td class="rd-mono">${esc(r.n)}</td><td class="date rd-mono">${esc(r.date || '—')}</td>
      <td class="ref">${rdInline(r.type || '—')}${r.ref ? `<small class="rd-mono">${esc(r.ref)}</small>` : ''}</td>
      <td class="parties">${rdInline(r.grantor || '—')}<span class="arr">→</span><b>${rdInline(r.grantee || '—')}</b></td>
      <td class="conv"><span class="rd-frac">${rdInline(r.conveyed || '—')}</span>${r.convNote ? `<small>${rdInline(r.convNote)}</small>` : ''}</td>
      <td class="bal rd-mono">${rdInline(r.balance || '—')}</td><td>${rdFlagChips(r.flags)}</td></tr>`).join('');
    const aside = [rdPlural(st.chainCount, 'instrument'), span, st.flaggedCount ? `${st.flaggedCount} flagged` : ''].filter(Boolean).join(' · ');
    const flaggedRows = p.chain.filter(r => r.flags.length).length;
    const tools = p.chain.length >= RD_CHAIN_TOOLS_MIN ? `<div class="rd-chain-tools" data-rd-chain-tools="${pid}">
        <div class="rd-seg-group" role="group" aria-label="Rows shown">
          <button type="button" class="rd-seg-btn" data-rd-chain-filter="all" aria-pressed="true">All</button>
          <button type="button" class="rd-seg-btn" data-rd-chain-filter="flagged" aria-pressed="false"${flaggedRows ? '' : ' disabled'}>Flagged only (${flaggedRows})</button>
        </div>
        <label class="rd-sr" for="${pid}-chain-q">Search the chain of title</label>
        <input type="search" class="rd-chain-search" id="${pid}-chain-q" data-rd-chain-search placeholder="Search parties, recording refs, dates" autocomplete="off" />
        <button type="button" class="rd-link" data-rd-chain-clear hidden>Clear filters</button>
        <span class="rd-chain-count" data-rd-chain-count role="status" aria-live="polite">Showing ${p.chain.length} of ${p.chain.length}</span>
      </div>` : '';
    chainCard = `<section class="card ${enter()}" aria-labelledby="${pid}-chain">
      <div class="rd-card-head"><h3 id="${pid}-chain" tabindex="-1">Chain of title</h3><span class="aside">${esc(aside)}</span></div>
      ${tools}
      ${p.chain.length ? `<p class="rd-scroll-hint">Swipe the table sideways to see every column.</p><div class="rd-tbl-wrap rd-scroll"><table class="rd-tbl rd-chain">
        <caption class="rd-sr">Chain of title: each instrument in date order with its recording reference, parties, interest conveyed and flags</caption>
        <thead><tr><th scope="col">#</th><th scope="col">Date</th><th scope="col">Instrument · Recording</th><th scope="col">Grantor → Grantee</th><th scope="col">Conveyed</th><th scope="col">Running balance</th><th scope="col">Flags</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
        <p class="rd-empty rd-chain-none" hidden>No instruments match. <button type="button" class="rd-link" data-rd-chain-clear>Clear filters</button></p>` : '<p class="rd-empty">No instruments are listed in the chain of title table.</p>'}
      ${(p.notes.chain || []).length ? `<p class="rd-note">${p.notes.chain.map(rdInline).join('<br>')}</p>` : ''}
    </section>`;
  }

  const qualsCard = p.qualifications.length ? `<section class="card ${enter()}" aria-labelledby="${pid}-q">
      <div class="rd-card-head"><h3 id="${pid}-q" tabindex="-1">Opinion qualifications</h3></div>
      <dl class="rd-quals">${p.qualifications.map(q => `<dt>${esc(q.label || 'Note')}</dt><dd>${rdInline(q.text)}</dd>`).join('')}</dl>
    </section>` : '';

  const raw = `<details class="rd-raw ${enter()}"${opts.rawOpen ? ' open' : ''}><summary>Full opinion text</summary><div class="analysis-card"><div class="ac">${md(String(rawMarkdown))}</div></div></details>`;

  const jumps = [
    ['Summary', `${pid}-exec`, true],
    ['Ownership', `${pid}-own`, true],
    ['Defects', `${pid}-def`, Boolean(defectsCard)],
    ['Chain', `${pid}-chain`, Boolean(chainCard)],
    ['Qualifications', `${pid}-q`, Boolean(qualsCard)],
  ].filter(j => j[2]);
  const jumpBar = jumps.length >= 3 ? `<nav class="rd-jump" aria-label="Result sections">${jumps.map(([name, target]) => `<button type="button" class="rd-jump-btn" data-rd-jump="${target}">${name}</button>`).join('')}</nav>` : '';

  const cls = ['rd', opts.animate ? 'rd-animate' : '', opts.fromProcessing ? 'rd-from-processing' : ''].filter(Boolean).join(' ');
  return `<div class="${cls}" data-rd="${pid}">${hero}${jumpBar}${ownersCard}${defectsCard}${chainCard}${qualsCard}${raw}</div>`;
}

function rdRawIsOpen(root) {
  try {
    const d = root && typeof root.querySelector === 'function' ? root.querySelector('details.rd-raw') : null;
    return Boolean(d && d.open);
  } catch {
    return false;
  }
}

function rdJobIsShown(jobId) {
  return rdLastJobRender.jobId === jobId && rdLastJobRender.el === document.getElementById('jobResults');
}

function rdMotionAllowed() {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && typeof window.requestAnimationFrame === 'function'
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function rdAnimateCounts(root) {
  if (!root || typeof root.querySelectorAll !== 'function' || !rdMotionAllowed()) return;
  const ease = p => 1 - Math.pow(1 - p, 3);
  root.querySelectorAll('.rd-animate [data-count]').forEach(el => {
    const finalText = el.textContent;
    const target = Number(el.getAttribute('data-count'));
    if (!Number.isFinite(target)) return;
    const dec = Number(el.getAttribute('data-dec') || 0);
    const suffix = el.getAttribute('data-suffix') || '';
    el.textContent = (0).toFixed(dec) + suffix;
    setTimeout(() => {
      const t0 = Date.now();
      const step = () => {
        const p = Math.min(1, (Date.now() - t0) / 900);
        el.textContent = p < 1 ? (target * ease(p)).toFixed(dec) + suffix : finalText;
        if (p < 1) window.requestAnimationFrame(step);
      };
      window.requestAnimationFrame(step);
    }, 200);
  });
}

function rdApplyChainFilter(tools) {
  const card = tools && typeof tools.closest === 'function' ? tools.closest('section') : null;
  if (!card) return;
  const flaggedOnly = Boolean(tools.querySelector('[data-rd-chain-filter="flagged"][aria-pressed="true"]'));
  const search = tools.querySelector('[data-rd-chain-search]');
  const q = String(search ? search.value : '').trim().toLowerCase();
  const rows = Array.from(card.querySelectorAll('.rd-chain tbody tr'));
  let shown = 0;
  rows.forEach(tr => {
    const show = (!flaggedOnly || tr.classList.contains('flagged')) && (!q || String(tr.textContent || '').toLowerCase().includes(q));
    tr.hidden = !show;
    if (show) shown++;
  });
  const filtered = flaggedOnly || Boolean(q);
  const count = tools.querySelector('.rd-chain-count');
  if (count) count.textContent = `Showing ${shown} of ${rows.length}${filtered ? (flaggedOnly ? ' · flagged only' : '') + (q ? ` · matching “${q}”` : '') : ''}`;
  card.querySelectorAll('[data-rd-chain-clear]').forEach(b => { b.hidden = !filtered; });
  const none = card.querySelector('.rd-chain-none');
  if (none) none.hidden = shown > 0;
}

function rdHandleInput(e) {
  const target = e && e.target;
  if (!target || typeof target.closest !== 'function' || !target.hasAttribute('data-rd-chain-search')) return;
  rdApplyChainFilter(target.closest('[data-rd-chain-tools]'));
}

function rdHandleClick(e) {
  const target = e && e.target;
  if (!target || typeof target.closest !== 'function') return;
  const jump = target.closest('[data-rd-jump]');
  if (jump) {
    const heading = document.getElementById(jump.getAttribute('data-rd-jump'));
    if (!heading) return;
    const section = typeof heading.closest === 'function' ? (heading.closest('section') || heading) : heading;
    if (typeof section.scrollIntoView === 'function') section.scrollIntoView({ behavior: rdMotionAllowed() ? 'smooth' : 'auto', block: 'start' });
    if (typeof heading.focus === 'function') { try { heading.focus({ preventScroll: true }); } catch {} }
    return;
  }
  const filter = target.closest('[data-rd-chain-filter]');
  if (filter) {
    const tools = filter.closest('[data-rd-chain-tools]');
    tools.querySelectorAll('[data-rd-chain-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === filter)));
    rdApplyChainFilter(tools);
    return;
  }
  const clear = target.closest('[data-rd-chain-clear]');
  if (clear) {
    const card = clear.closest('section');
    const tools = card && card.querySelector('[data-rd-chain-tools]');
    if (!tools) return;
    tools.querySelectorAll('[data-rd-chain-filter]').forEach(b => b.setAttribute('aria-pressed', String(b.getAttribute('data-rd-chain-filter') === 'all')));
    const search = tools.querySelector('[data-rd-chain-search]');
    if (search) search.value = '';
    rdApplyChainFilter(tools);
    if (search && typeof search.focus === 'function') search.focus();
    return;
  }
  const toggle = target.closest('[data-rd-defects-toggle]');
  if (toggle) {
    const open = toggle.getAttribute('data-rd-defects-toggle') === 'expand';
    const list = document.getElementById(toggle.getAttribute('aria-controls'));
    if (list) list.querySelectorAll('details.rd-dmore').forEach(d => { d.open = open; });
    toggle.setAttribute('data-rd-defects-toggle', open ? 'collapse' : 'expand');
    toggle.textContent = open ? 'Collapse all' : 'Expand all';
    return;
  }
  const ask = target.closest('[data-rd-ask]');
  if (ask) {
    const input = document.getElementById(ask.getAttribute('data-rd-input'));
    if (input) {
      input.value = `Explain defect ${ask.getAttribute('data-rd-ask')}: what curative is needed and which owners it affects.`;
      input.focus();
    }
    return;
  }
  const go = target.closest('[data-rd-goto]');
  if (go) {
    const row = document.getElementById(go.getAttribute('data-rd-goto'));
    if (!row || typeof row.scrollIntoView !== 'function') return;
    if (row.hidden) {
      const tools = row.closest('section') && row.closest('section').querySelector('[data-rd-chain-tools]');
      if (tools) {
        tools.querySelectorAll('[data-rd-chain-filter]').forEach(b => b.setAttribute('aria-pressed', String(b.getAttribute('data-rd-chain-filter') === 'all')));
        const search = tools.querySelector('[data-rd-chain-search]');
        if (search) search.value = '';
        rdApplyChainFilter(tools);
      }
    }
    row.scrollIntoView({ behavior: rdMotionAllowed() ? 'smooth' : 'auto', block: 'center' });
    row.classList.add('rd-hit');
    setTimeout(() => row.classList.remove('rd-hit'), 1600);
  }
}

function rdBarStatus(parsed) {
  if (!parsed || !parsed.ok) return 'AI draft';
  const { defectCount: n, defectsState } = parsed.stats;
  if (defectsState === 'prose') return 'Draft · defects listed as text';
  if (defectsState === 'missing') return 'Draft · no defects section';
  if (defectsState === 'unknown') return 'Draft · defects section empty';
  return `Draft · ${n ? rdPlural(n, 'open defect') : 'no open defects'}`;
}

// Warnings from opinion-checks.js. They name documents, so a file name must not be read as the message.
const DOCUMENT_CHECK_WARNING = /^(?:The opinion (?:never cites|may contradict|cites documents)|Parts of these summaries|Key details could not be read) /;

function rdCompletenessNotices(job, result) {
  const notices = [];
  const seen = new Set();
  const add = (kind, text, code) => {
    const key = kind === 'other' ? `other:${code || text}` : kind;
    if (seen.has(key)) return;
    seen.add(key);
    notices.push(code ? { kind, text, code } : { kind, text });
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const failedDocuments = failedDocumentList(result?.failedDocuments);
  const namesOf = list => [...new Set(list.map(d => d?.filename || d?.originalFilename || d?.name).filter(Boolean))];
  // One document can have several failed parts; legacy records without documentId count per chunk.
  const excluded = new Set(failedDocuments.filter(d => !d?.partlyRead).map((d, i) => d?.documentId || d?.chunkId || d?.id || i)).size;
  const driver = result?.synthesisDriver
    || (warnings.some(w => String(w) === 'synthesis_driver:browser') ? 'browser' : 'server');
  if (driver === 'browser') {
    add('browser_fallback', 'Browser synthesis fallback: written in the browser because server synthesis was unavailable. Check it against the documents.');
  }
  if (excluded) {
    add('omitted_documents', `Excluded ${plural(excluded, 'failed document')}. ${excluded === 1 ? 'It' : 'They'} could not be read and ${excluded === 1 ? 'is' : 'are'} not reflected in this opinion.`);
  }
  const missingNames = namesOf(failedDocuments.filter(d => !d?.partlyRead));
  if (missingNames.length) add('omitted_names', `Not reflected in this opinion: ${missingNames.join(', ')}.`);
  const partlyReadNames = namesOf(failedDocuments.filter(d => d?.partlyRead));
  if (partlyReadNames.length) add('unread_names', `Some pages were not read: ${partlyReadNames.join(', ')}.`);
  let unread = 0;
  for (const w of warnings) {
    const text = (typeof w === 'string' ? w : (w && typeof w.message === 'string' ? w.message : '')).trim();
    if (!text || text === 'synthesis_driver:browser') continue;
    if (DOCUMENT_CHECK_WARNING.test(text)) {
      add('other', text);
      continue;
    }
    if (/opinion[^.]*truncat|truncat[^.]*(opinion|last section|output limit)/i.test(text)) {
      add('truncated_opinion', 'The opinion was cut off at the model’s length limit; its last section may be missing text.');
      continue;
    }
    const unreadPages = text.match(/^(\d+) document\(s\) (?:could not be|were not) fully read/);
    if (unreadPages) {
      unread += Number(unreadPages[1]);
      continue;
    }
    const omitted = text.match(/^(\d+)\s+(?:abstraction\s+|added\s+)?(chunk|document|file)[^.]*\b(failed|omitted|excluded|no usable reading)\b/i);
    if (omitted) {
      const n = Number(omitted[1]);
      const noun = /chunk/i.test(omitted[2]) ? 'failed document part' : 'failed document';
      add('omitted_documents', `Excluded ${plural(n, noun)}. ${n === 1 ? 'It' : 'They'} could not be read and ${n === 1 ? 'is' : 'are'} not reflected in this opinion.`);
      continue;
    }
    if (/^[a-z0-9]+(?:[_:][\w.-]+)+$/i.test(text)) {
      add('other', 'The run reported a warning this page does not recognize.', text);
      continue;
    }
    add('other', text);
  }
  if (unread) add('unread_pages', `${plural(unread, 'document')} ${unread === 1 ? 'was not fully read. Its' : 'were not fully read. Their'} unread pages are not reflected in this opinion.`);
  const jobFailed = failedDocumentCount(job?.failedDocuments);
  if (jobFailed && !seen.has('omitted_documents') && !seen.has('unread_pages')) {
    add('failed_documents', `${plural(jobFailed, 'document')} failed to read and may be missing from this opinion.`);
  }
  return notices;
}

function rdDocumentsAnalyzedLine(job, result = null) {
  const total = Number(job?.totalDocuments);
  const done = Number(job?.completedDocuments);
  if (!(total > 0) || job?.completedDocuments == null || !Number.isFinite(done)) return '';
  const lost = (result?.failedDocuments || []).filter(d => d?.errorType === 'synthesis_segment_failed').length;
  return `Documents analyzed: ${Math.max(0, done - lost)} of ${total}`;
}

function rdNoticeBlock(notices, docsLine, titleId = 'rdIncompleteTitle') {
  if (!notices.length) return '';
  return `<section class="rd-incomplete" aria-labelledby="${titleId}">
    <div class="rd-incomplete-head">${RD_ICON.alert}<h3 id="${titleId}">This result may be incomplete</h3>${docsLine ? `<span class="rd-incomplete-docs">${esc(docsLine)}</span>` : ''}</div>
    <ul>${notices.map(n => `<li>${esc(n.text)}${n.code ? ` <details class="rd-codes"><summary>Details</summary><code>${esc(n.code)}</code></details>` : ''}</li>`).join('')}</ul>
  </section>`;
}

const jobFollowupHistoryByJob = new Map();
const jobFollowupsInFlight = new Set();

function renderJobResults(job, result) {
  const el = document.getElementById('jobResults');
  const followupWrap = document.getElementById('jobFollowup');
  if (!el || !job) return;
  if (!result || !result.finalTitleOpinion) {
    el.innerHTML = '';
    rdLastJobRender = { el: null, sig: '', jobId: null };
    rdLatestJob = { jobId: null, job: null, result: null };
    if (followupWrap) followupWrap.style.display = 'none';
    const staleHistory = document.getElementById('jobFollowupHistory');
    if (staleHistory) staleHistory.innerHTML = '';
    return;
  }
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const failedDocs = Array.isArray(result.failedDocuments) ? result.failedDocuments : [];
  const synthesisDriver = result.synthesisDriver
    || (warnings.some(w => String(w) === 'synthesis_driver:browser') ? 'browser' : 'server');
  const noticeHtml = rdNoticeBlock(rdCompletenessNotices(job, result), rdDocumentsAnalyzedLine(job, result));
  const opinionText = String(result.finalTitleOpinion);
  rdLatestJob = { jobId: job.id, job, result };
  const renderSig = JSON.stringify([job.id, opinionText, warnings, failedDocs.length, synthesisDriver, job.totalDocuments ?? null, job.completedDocuments ?? null, failedDocumentCount(job.failedDocuments)]);
  const sameJobShown = rdLastJobRender.el === el && rdLastJobRender.jobId === job.id && Boolean(el.innerHTML);
  const sameAsShown = sameJobShown && rdLastJobRender.sig === renderSig;
  const rawOpen = sameJobShown && rdRawIsOpen(el);
  const parsed = parseTitleOpinion(opinionText);
  const animate = !sameAsShown && parsed.ok && rdShouldAnimate(`job:${job.id}:${rdHash(opinionText)}`);
  const opinionHtml = sameAsShown ? '' : parsed.ok
    ? renderResultsDashboard(parsed, opinionText, {
      animate,
      fromProcessing: animate && rdProgressLeave.jobId === job.id && Date.now() - rdProgressLeave.at < 3000,
      askInputId: 'jobFollowupInput',
      totalDocuments: job.totalDocuments,
      rawOpen,
    })
    : `<div class="analysis-card"><div class="ac">${md(opinionText)}</div></div>`;
  if (!sameAsShown) {
    el.innerHTML = `${noticeHtml}${opinionHtml}`;
    rdLastJobRender = { el, sig: renderSig, jobId: job.id };
  }
  el.onclick = rdHandleClick;
  el.oninput = rdHandleInput;
  if (animate) rdAnimateCounts(el);
  if (followupWrap) {
    followupWrap.style.display = '';
    const input = document.getElementById('jobFollowupInput');
    const btn = document.getElementById('jobFollowupBtn');
    const historyEl = document.getElementById('jobFollowupHistory');
    const statusEl = document.getElementById('jobBarStatus');
    if (statusEl) statusEl.textContent = rdBarStatus(parsed);
    const bar = document.getElementById('jobActionBar');
    if (bar && animate && rdMotionAllowed()) bar.classList.add('rd-animate');
    const barDownload = document.getElementById('jobBarDownloadBtn');
    if (barDownload) {
      const title = jobDisplayName(job) || `Job ${shortJobId(job.id)}`;
      barDownload.onclick = () => downloadPDF({ rootElement: document.getElementById('jobResults'), tractOverride: title });
    }
    renderJobFollowupHistory(job.id, opinionText);
    const submit = (questionOverride) => submitJobFollowup(job, result, typeof questionOverride === 'string' ? questionOverride : null);
    if (historyEl) {
      historyEl.onclick = e => {
        const retry = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-followup-retry]') : null;
        if (!retry) return;
        const entry = (jobFollowupPendingByJob.get(job.id) || []).find(p => String(p.id) === retry.getAttribute('data-followup-retry'));
        if (entry) submit(entry.question);
      };
    }
    if (btn) {
      btn.onclick = () => submit();
      const busy = jobFollowupsInFlight.has(job.id);
      btn.disabled = busy;
      btn.textContent = busy ? 'Asking…' : 'Ask';
    }
    if (input) {
      input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
    }
  }
}

const jobFollowupPendingByJob = new Map();
let jobFollowupSeq = 0;
const FOLLOWUP_EMPTY_MESSAGE = 'The answer came back empty. Try asking again.';

const EARLIER_OPINION_NOTE = ' <em>(asked about an earlier draft of this opinion)</em>';

function askedAboutEarlierOpinion(turn, opinionText) {
  return Boolean(turn.opinionHash && turn.opinionHash !== rdHash(opinionText));
}

function renderJobFollowupHistory(jobId, opinionText) {
  const historyEl = document.getElementById('jobFollowupHistory');
  if (!historyEl) return;
  const list = jobFollowupHistoryByJob.get(jobId) || [];
  const waiting = jobFollowupPendingByJob.get(jobId) || [];
  historyEl.innerHTML = list.map(pair => `
        <div class="analysis-card" style="margin-top:.7rem">
          <div class="ac"><strong>Q:</strong> ${esc(pair.question)}${askedAboutEarlierOpinion(pair, opinionText) ? EARLIER_OPINION_NOTE : ''}<br><br><strong>A:</strong> ${md(String(pair.answer || ''))}</div>
        </div>`).join('') + waiting.map(p => `
        <div class="analysis-card followup-card followup-card--${p.state}" style="margin-top:.7rem">
          <div class="ac"><strong>Q:</strong> ${esc(p.question)}</div>
          ${p.state === 'pending'
            ? '<p class="followup-pending"><span class="spinner" aria-hidden="true"></span>Working on the answer…</p>'
            : `<p class="followup-error">${esc(p.message)} <button class="btn-secondary" type="button" data-followup-retry="${esc(String(p.id))}">Ask again</button></p>`}
        </div>`).join('');
}

function announceJobFollowup(text) {
  const el = document.getElementById('jobFollowupStatus');
  if (el) el.textContent = text;
}

function revealLatestFollowup(container) {
  if (!container) return;
  const cards = typeof container.querySelectorAll === 'function' ? container.querySelectorAll('.analysis-card') : [];
  const last = cards && cards.length ? cards[cards.length - 1] : null;
  if (!last || typeof last.scrollIntoView !== 'function') return;
  try { last.scrollIntoView({ block: 'nearest', behavior: rdMotionAllowed() ? 'smooth' : 'auto' }); } catch {}
}

async function submitJobFollowup(job, result, questionOverride) {
  const input = document.getElementById('jobFollowupInput');
  const btn = document.getElementById('jobFollowupBtn');
  const q = (questionOverride != null ? questionOverride : (input?.value || '')).trim();
  if (!q || !btn || jobFollowupsInFlight.has(job.id)) return;
  jobFollowupsInFlight.add(job.id);
  btn.disabled = true;
  btn.textContent = 'Asking…';
  const waiting = (jobFollowupPendingByJob.get(job.id) || []).filter(p => p.question !== q);
  const entry = { id: ++jobFollowupSeq, question: q, state: 'pending', message: '' };
  waiting.push(entry);
  jobFollowupPendingByJob.set(job.id, waiting);
  const opinionText = String(result.finalTitleOpinion);
  if (rdJobIsShown(job.id)) {
    renderJobFollowupHistory(job.id, opinionText);
    announceJobFollowup('Working on the answer…');
  }
  const fail = message => { entry.state = 'error'; entry.message = message; };
  let answer = '';
  try {
    const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(job.id)}/followup`, {
      method: 'POST',
      headers: getJobHeaders(),
      body: JSON.stringify({ question: q }),
    }, null);
    if (r.kind === 'ok') {
      answer = r.data && isJsonObject(r.data.followup) && typeof r.data.followup.answer === 'string' ? r.data.followup.answer : '';
      if (r.data?.truncationWarning) showError(r.data.truncationWarning);
    } else if (r.kind === 'server' && r.status === 503) {
      showError(`Server follow-up unavailable (${apiErrorText(r, `HTTP ${r.status}`)}); using browser fallback.`);
      const priorPairs = jobFollowupHistoryByJob.get(job.id) || [];
      answer = await callBackend(buildFollowupMessages(q, result.finalTitleOpinion, priorPairs, result), SYNTHESIS_PROMPT, {
        model: SYNTHESIS_MODEL,
        max_tokens: SYNTHESIS_MAX_TOKENS,
        phase: 'followup',
        docCount: job.totalDocuments || 0,
        label: 'Follow-up request',
      });
    } else if (r.kind === 'unauthorized') {
      handleUnauthorized('followup');
      fail('The access password is needed again. Enter it, then ask again.');
    } else {
      fail(`The answer could not be loaded. ${apiFailureSentence(r, 'answer the question')}`);
    }
    if (entry.state === 'pending') {
      if (!String(answer || '').trim()) {
        fail(FOLLOWUP_EMPTY_MESSAGE);
      } else {
        const list = jobFollowupHistoryByJob.get(job.id) || [];
        list.push({ question: q, answer, opinionHash: rdHash(result.finalTitleOpinion) });
        jobFollowupHistoryByJob.set(job.id, list);
        const remainingPending = (jobFollowupPendingByJob.get(job.id) || []).filter(p => p !== entry);
        if (remainingPending.length) jobFollowupPendingByJob.set(job.id, remainingPending);
        else jobFollowupPendingByJob.delete(job.id);
      }
    }
  } catch (err) {
    console.warn('Follow-up failed', err);
    fail('The answer could not be loaded. Check your connection and try again.');
  } finally {
    jobFollowupsInFlight.delete(job.id);
    if (btn && (rdJobIsShown(job.id) || !rdLastJobRender.jobId)) {
      btn.disabled = false;
      btn.textContent = 'Ask';
    }
  }
  if (!rdJobIsShown(job.id)) return;
  if (entry.state === 'pending') {
    if (input && input.value.trim() === q) input.value = '';
    renderJobResults(rdLatestJob.job, rdLatestJob.result);
    announceJobFollowup('Answer ready.');
  } else {
    renderJobFollowupHistory(job.id, opinionText);
    announceJobFollowup(entry.message);
  }
  revealLatestFollowup(document.getElementById('jobFollowupHistory'));
}

let jobViewLoadSeq = 0;

function isCurrentJobRoute(jobId) {
  const route = parseRoute();
  return route.name === 'job' && route.jobId === jobId;
}

let jobResultView = { jobId: null, state: 'idle', reason: '', refreshFailed: false };

function setJobResultView(jobId, state, extra = {}) {
  jobResultView = { jobId, state, reason: extra.reason || '', refreshFailed: Boolean(extra.refreshFailed) };
  renderJobResultNotice();
}

function jobPdfAvailability(job) {
  const v = jobResultView;
  if (v.jobId === job.id && v.state === 'ready' && rdJobIsShown(job.id) && rdLatestJob.result && String(rdLatestJob.result.finalTitleOpinion || '').trim()) return { ok: true, why: '' };
  if (v.jobId === job.id && v.state === 'unavailable') return { ok: false, why: 'No opinion to download: the result is unavailable.' };
  return { ok: false, why: 'The opinion is still loading.' };
}

function renderJobResultNotice() {
  const el = document.getElementById('jobResultNotice');
  if (!el) return;
  const v = jobResultView;
  if (v.state === 'ready' && v.refreshFailed && isCurrentJobRoute(v.jobId)) {
    const said = v.reason === 'not_found'
      ? 'The saved result could not be found. Showing the last loaded copy.'
      : 'Could not refresh this result. Showing the copy already loaded.';
    el.innerHTML = `<div class="info-msg job-refresh-failed">${said} <button class="btn-secondary" type="button" id="jobResultRefreshBtn">Retry</button></div>`;
    const btn = document.getElementById('jobResultRefreshBtn');
    if (btn) btn.addEventListener('click', () => { const job = rdLatestJob.job; if (job && job.id === v.jobId) loadJobResult(job, () => isCurrentJobRoute(job.id)); });
  } else {
    el.innerHTML = '';
  }
}

function clearJobViewBody() {
  const stepper = document.getElementById('jobStepper');
  if (stepper) { stepper.style.display = 'none'; stepper.innerHTML = ''; }
  const progress = document.getElementById('jobProgress');
  if (progress) progress.style.display = 'none';
  ['jobDetail', 'jobActions'].forEach(id => { const n = document.getElementById(id); if (n) n.innerHTML = ''; });
  renderJobResults({ id: null }, null);
  setJobResultView(null, 'idle');
  renderJobConnStatus(null);
}

function renderJobLoadProblem(jobId, kind, message) {
  const headerEl = document.getElementById('jobHeader');
  clearJobViewBody();
  if (!headerEl) return;
  if (kind === 'not_found') {
    const known = loadRecentJobs().some(entry => entry.id === jobId);
    headerEl.innerHTML = `<div class="error-msg" role="alert"><strong>Job not found.</strong> The id is unknown or the link is wrong. Jobs are kept until they are canceled or deleted; they do not expire on a timer.
      <div class="job-problem-actions">${known ? '<button class="btn-secondary" type="button" id="jobRemoveRecentBtn">Remove from Recent Jobs</button>' : ''}<a href="#/jobs">Recent Jobs</a></div></div>`;
    const remove = document.getElementById('jobRemoveRecentBtn');
    if (remove) remove.addEventListener('click', () => { removeRecentJob(jobId); navigate('#/jobs'); });
    return;
  }
  headerEl.innerHTML = `<div class="error-msg" role="alert"><strong>Could not load this job.</strong> ${esc(message)}
    <div class="job-problem-actions"><button class="btn-primary" type="button" id="jobLoadRetryBtn">Retry</button><a href="#/jobs">Recent Jobs</a></div></div>`;
  const retry = document.getElementById('jobLoadRetryBtn');
  if (retry) retry.addEventListener('click', () => loadJobView(jobId));
}

async function loadJobView(jobId) {
  const loadSeq = ++jobViewLoadSeq;
  const stillCurrent = () => loadSeq === jobViewLoadSeq && isCurrentJobRoute(jobId);
  const headerEl = document.getElementById('jobHeader');
  if (!jobId) {
    stopJobPoller();
    if (headerEl) headerEl.innerHTML = '<div class="error-msg"><strong>No job specified.</strong></div>';
    return;
  }
  if (activeJobPollState && activeJobPollState.jobId !== jobId) {
    noteDisplacedRunPoller();
    stopJobPoller();
  }
  jobNameEditor = { jobId: null };
  if (headerEl) headerEl.innerHTML = '<div style="color:#64748b" role="status">Loading job…</div>';
  if (rdLastJobRender.jobId && rdLastJobRender.jobId !== jobId) renderJobResults({ id: jobId }, null);
  if (jobActionButtons.length) {
    jobActionButtons = [];
    const actionsEl = document.getElementById('jobActions');
    if (actionsEl) actionsEl.innerHTML = '';
  }
  if (jobResultView.jobId !== jobId) setJobResultView(jobId, 'loading');
  renderJobConnStatus(null);
  const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    headers: getJobHeaders(),
  }, isJobPayloadFor(jobId));
  if (!stillCurrent()) return;
  if (r.kind === 'unauthorized') {
    handleUnauthorized('job-load');
    return;
  }
  if (r.kind !== 'ok') {
    if (r.kind !== 'not_found') noteDisplacedRunPoller();
    stopJobPoller();
    renderJobLoadProblem(jobId, r.kind, r.kind === 'not_found' ? '' : apiFailureSentence(r, 'load this job'));
    return;
  }
  const job = r.data.job;
  rememberRecentJob(job);
  await applyJobToView(job, stillCurrent);
  if (!stillCurrent()) return;
  if (!TERMINAL_STATUSES.has(job.status)) {
    const scope = activeAnalysisRun && activeAnalysisRun.jobId === jobId ? 'run' : 'route';
    if (scope !== 'run') noteDisplacedRunPoller();
    startJobPoller(jobId, jobUpdate => {
      if (TERMINAL_STATUSES.has(jobUpdate.status)) return;
      if (isCurrentJobRoute(jobId)) return applyJobToView(jobUpdate, () => isCurrentJobRoute(jobId));
    }, async terminalJob => {
      if (!isCurrentJobRoute(jobId)) return;
      rememberRecentJob(terminalJob);
      await applyJobToView(terminalJob, () => isCurrentJobRoute(jobId));
    }, scope);
  } else {
    stopJobPoller();
  }
}

async function applyJobToView(job, isCurrent = () => true) {
  if (!isCurrent()) return;
  renderJobHeader(job);
  renderJobProgressView(job);
  renderJobStepper(job);
  renderJobDetail(job);
  renderJobActions(job);
  if (job.status === 'complete' || job.status === 'partial_failed') {
    await loadJobResult(job, isCurrent);
  } else {
    if (!isCurrent()) return;
    renderJobResults(job, null);
    setJobResultView(job.id, 'idle');
  }
}

const RESULT_UNAVAILABLE_REASONS = {
  not_found: 'The analysis finished, but no saved opinion was found for this job.',
  invalid: 'The saved opinion came back empty or in a form this page could not read.',
};

async function loadJobResult(job, isCurrent = () => true) {
  if (!rdJobIsShown(job.id)) {
    setJobResultView(job.id, 'loading');
    const el = document.getElementById('jobResults');
    if (el && !el.innerHTML) el.innerHTML = '<p class="job-result-loading" role="status">Loading the opinion…</p>';
  }
  const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(job.id)}/result`, {
    method: 'GET',
    headers: getJobHeaders(),
  }, isResultPayload);
  if (!isCurrent()) return;
  if (r.kind === 'unauthorized') {
    handleUnauthorized('result');
    return;
  }
  if (r.kind === 'ok') {
    renderJobResults(job, r.data.result);
    setJobResultView(job.id, 'ready');
    renderJobHeader(job);
    renderJobDetail(job);
    renderJobActions(job);
    return;
  }
  if (rdJobIsShown(job.id)) {
    console.warn('Could not refresh the job result', r.kind, r.status);
    setJobResultView(job.id, 'ready', { refreshFailed: true, reason: r.kind === 'not_found' ? 'not_found' : '' });
    return;
  }
  renderJobResultUnavailable(job, RESULT_UNAVAILABLE_REASONS[r.kind] || apiFailureSentence(r, 'load the opinion'));
}

function renderJobResultUnavailable(job, reason) {
  renderJobResults(job, null);
  setJobResultView(job.id, 'unavailable', { reason });
  const el = document.getElementById('jobResults');
  if (el) {
    el.innerHTML = `<section class="rd-unavailable" role="alert" aria-labelledby="jobResultUnavailableTitle">
      <h3 id="jobResultUnavailableTitle">Result unavailable</h3>
      <p>${esc(reason)}</p>
      <button class="btn-primary" type="button" id="jobResultRetryBtn">Retry</button>
    </section>`;
    const retry = document.getElementById('jobResultRetryBtn');
    if (retry) retry.addEventListener('click', () => {
      el.innerHTML = '';
      loadJobResult(job, () => isCurrentJobRoute(job.id));
    });
  }
  renderJobHeader(job);
}
const RECENT_JOBS_KEY = 'title-analyzer:recent-jobs:v1';
const RECENT_JOBS_LIMIT = 20;
const recentJobsCheck = new Map();
const COMPLETED_RECENT_JOB_STATUSES = new Set(['complete', 'partial_failed']);

function normalizeRecentJobTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function loadRecentJobs() {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_JOBS_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data.map(entry => {
      const lastViewedAt = normalizeRecentJobTimestamp(entry?.lastViewedAt);
      return entry && typeof entry.id === 'string' && entry.id && lastViewedAt
        ? { ...entry, lastViewedAt }
        : null;
    }).filter(Boolean).slice(0, RECENT_JOBS_LIMIT);
  } catch {
    return [];
  }
}

function saveRecentJobs(list) {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(RECENT_JOBS_KEY, JSON.stringify(list.slice(0, RECENT_JOBS_LIMIT)));
  } catch {
  }
}

function rememberRecentJob(job) {
  if (!job || !job.id) return;
  const list = loadRecentJobs().filter(entry => entry.id !== job.id);
  list.unshift({
    id: job.id,
    tractDescription: jobDisplayName(job),
    status: job.status || '',
    documentCount: job.totalDocuments || 0,
    lastViewedAt: Date.now(),
  });
  saveRecentJobs(list);
  renderRecentJobsToolbar();
}

function removeRecentJob(jobId) {
  saveRecentJobs(loadRecentJobs().filter(entry => entry.id !== jobId));
  recentJobsCheck.delete(jobId);
  renderRecentJobsToolbar();
  if (parseRoute().name === 'history') renderRecentJobsView();
}

function hasCompletedRecentJob() {
  return loadRecentJobs().some(entry => COMPLETED_RECENT_JOB_STATUSES.has(entry.status));
}

function renderRecentJobsToolbar() {
  const button = document.getElementById('recentJobsButton');
  const hint = document.getElementById('recentJobsToolbarHint');
  if (!button) return;
  const countEl = document.getElementById('recentJobsCount');
  if (countEl) {
    const recentCount = loadRecentJobs().length;
    countEl.textContent = recentCount ? `(${recentCount})` : '';
  }
  const enabled = hasCompletedRecentJob();
  button.className = enabled
    ? 'recent-jobs-toolbar-button'
    : 'recent-jobs-toolbar-button recent-jobs-toolbar-button--disabled';
  button.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  if (enabled) {
    button.setAttribute('href', '#/jobs');
    button.setAttribute('tabindex', '0');
    if (hint) hint.textContent = 'Resume or review a completed run.';
  } else {
    button.removeAttribute('href');
    button.setAttribute('tabindex', '0');
    if (hint) hint.textContent = 'Recent jobs available after your first completed analysis.';
  }
}

let recentJobsRefresh = { running: false, summary: '' };
const RECENT_JOBS_REFRESH_CONCURRENCY = 4;

function updateRecentJobStatus(jobId, status) {
  const list = loadRecentJobs();
  const entry = list.find(e => e.id === jobId);
  if (!entry) return;
  entry.status = status;
  entry.checkedAt = Date.now();
  saveRecentJobs(list);
}

async function refreshRecentJobs() {
  if (recentJobsRefresh.running) return;
  const list = loadRecentJobs().slice(0, RECENT_JOBS_LIMIT);
  recentJobsRefresh = { running: true, summary: '' };
  if (parseRoute().name === 'history') renderRecentJobsView();
  let next = 0;
  let unauthorized = false;
  const counts = { updated: 0, not_found: 0, unknown: 0 };
  const worker = async () => {
    while (next < list.length && !unauthorized) {
      const entry = list[next++];
      const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(entry.id)}`, { method: 'GET', headers: getJobHeaders() }, isJobPayload);
      if (r.kind === 'ok') {
        updateRecentJobStatus(entry.id, r.data.job.status);
        recentJobsCheck.set(entry.id, 'updated');
        counts.updated++;
      } else if (r.kind === 'not_found') {
        recentJobsCheck.set(entry.id, 'not_found');
        counts.not_found++;
      } else if (r.kind === 'unauthorized') {
        unauthorized = true;
      } else {
        recentJobsCheck.set(entry.id, 'unknown');
        counts.unknown++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECENT_JOBS_REFRESH_CONCURRENCY, list.length) }, worker));
  const parts = [
    counts.updated ? `${counts.updated} updated` : '',
    counts.not_found ? `${counts.not_found} not found` : '',
    counts.unknown ? `${counts.unknown} could not be checked` : '',
  ].filter(Boolean);
  recentJobsRefresh = { running: false, summary: parts.length ? `Checked just now: ${parts.join(', ')}.` : '' };
  renderRecentJobsToolbar();
  if (unauthorized) {
    handleUnauthorized('recent-jobs');
    return;
  }
  if (parseRoute().name === 'history') renderRecentJobsView();
  else {
    const el = document.getElementById('view-history');
    if (el && el.innerHTML) renderRecentJobsView();
  }
}

function renderRecentJobsView() {
  const el = document.getElementById('view-history');
  if (!el) return;
  const list = loadRecentJobs();
  if (!list.length) {
    el.innerHTML = `
      <div class="card">
        <h2 style="margin-top:0">Recent jobs</h2>
        <div class="recent-jobs-empty">No jobs on this device yet. Start a new job from the home view.</div>
        <div style="margin-top:.8rem"><a href="#/" class="btn-secondary" style="text-decoration:none;display:inline-block;padding:.45rem .9rem">Back home</a></div>
      </div>`;
    return;
  }
  const busy = recentJobsRefresh.running;
  el.innerHTML = `
    <div class="card">
      <div class="recent-jobs-head">
        <h2 style="margin:0">Recent jobs</h2>
        <button class="btn-secondary" id="recentJobsRefreshBtn" type="button"${busy ? ' disabled' : ''}>${busy ? 'Checking…' : 'Refresh status'}</button>
      </div>
      <p class="recent-jobs-note" role="status" aria-live="polite">${esc(busy ? `Checking ${list.length} job${list.length === 1 ? '' : 's'} with the server…` : recentJobsRefresh.summary || 'Last-seen statuses. Refresh to check the server.')}</p>
      ${list.map(entry => {
        const info = statusInfo(entry.status);
        const title = entry.tractDescription || `Job ${shortJobId(entry.id)}`;
        const lastViewed = formatRelative(entry.lastViewedAt);
        const checked = formatRelative(entry.checkedAt);
        const documentCount = Number.isFinite(Number(entry.documentCount)) ? Number(entry.documentCount) : 0;
        const check = recentJobsCheck.get(entry.id);
        const badge = check === 'not_found'
          ? '<span class="status-badge status-badge--failed">Not found</span>'
          : `<span class="status-badge ${info.badge}">${check === 'updated' ? '' : 'Last seen: '}${esc(info.label)}</span>`;
        const note = check === 'not_found'
          ? 'The server has no job with this id.'
          : check === 'unknown' ? 'Could not check the server; this is the last status seen.'
          : check === 'updated' && checked ? `Checked ${checked}` : '';
        return `
          <div class="recent-jobs-row${check === 'not_found' ? ' recent-jobs-row--missing' : ''}">
            <a class="recent-jobs-link" href="#/job/${encodeURIComponent(entry.id)}">
              <div style="font-weight:600">${esc(title)}</div>
              <div style="color:#64748b;font-size:.82rem">${esc(shortJobId(entry.id))}${lastViewed ? ` · viewed ${esc(lastViewed)}` : ''} · ${documentCount} document${documentCount === 1 ? '' : 's'}</div>
              ${note ? `<div class="recent-jobs-check">${esc(note)}</div>` : ''}
            </a>
            <div class="recent-jobs-side">
              ${badge}
              <button class="recent-jobs-remove" type="button" data-recent-remove="${esc(entry.id)}" aria-label="Remove ${esc(title)} from Recent Jobs">Remove</button>
            </div>
          </div>`;
      }).join('')}
      <div style="margin-top:.8rem"><a href="#/" class="btn-secondary" style="text-decoration:none;display:inline-block;padding:.45rem .9rem">Back home</a></div>
    </div>`;
  el.onclick = e => {
    const target = e && e.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('#recentJobsRefreshBtn')) { refreshRecentJobs(); return; }
    const remove = target.closest('[data-recent-remove]');
    if (remove) {
      removeRecentJob(remove.getAttribute('data-recent-remove'));
      const btn = document.getElementById('recentJobsRefreshBtn');
      if (btn && typeof btn.focus === 'function') btn.focus();
    }
  };
}

const JOB_POLL_INTERVALS = {
  initial: 2000,
  unchanged: 5000,
  cool: 10_000,
  cold: 30_000,
  backoffMin: 5000,
  backoffMax: 60_000,
  hiddenMultiplier: 3,
};

const WORKFLOW_STALL_THRESHOLD = 4;

let activeJobPollState = null;

function abstractionWorkflowSignature(status) {
  if (!status) return '';
  return `${status.completed || 0}|${status.failed || 0}|${status.processing || 0}|${status.retry_wait || 0}|${status.pending || 0}`;
}

function synthesisWorkflowSignature(status) {
  if (!status) return '';
  return `${status.complete || 0}|${status.failed || 0}|${status.processing || 0}|${status.retry_wait || 0}|${status.mergeInProgress ? 1 : 0}|${status.pending || 0}`;
}

function jobPollerOwnsWork(state) {
  if (!state || state.cancelled || state.pausedForAuth || jobPollerSuperseded(state)) return false;
  return state.scope === 'run' || isCurrentJobRoute(state.jobId);
}

function jobPollerSuperseded(state) {
  return Boolean(activeJobPollState) && activeJobPollState !== state;
}

async function maybeKickStalledJobWorkflow(state, job) {
  if (!job || state.workflowKickInFlight) return;
  const needsAbstraction = ['ready', 'abstracting', 'queued', 'planning'].includes(job.status);
  const needsSynthesis = job.status === 'synthesizing';
  if (!needsAbstraction && !needsSynthesis) {
    state.workflowStatus = '';
    state.workflowSignature = '';
    state.workflowStallPolls = 0;
    return;
  }
  if (state.workflowStatus !== job.status) {
    state.workflowStatus = job.status;
    state.workflowSignature = '';
    state.workflowStallPolls = 0;
  }

  try {
    let signature = '';
    let shouldKick = false;
    if (needsSynthesis) {
      const payload = await fetchServerSynthesisStatus(job.id);
      if (!jobPollerOwnsWork(state)) return;
      const status = payload?.status || null;
      const isActiveBrowserRun = Boolean(activeAnalysisRun && activeAnalysisRun.jobId === job.id && activeAnalysisRun.driver === 'browser');
      const unplanned = Boolean(status) && (status.total || 0) === 0 && !status.hasResult && !isActiveBrowserRun;
      signature = synthesisWorkflowSignature(status);
      const pending = (status?.pending || 0) + (status?.processing || 0) + (status?.retry_wait || 0);
      if (signature === state.workflowSignature) state.workflowStallPolls += 1;
      else {
        state.workflowStallPolls = 0;
        state.workflowSignature = signature;
      }
      shouldKick = state.workflowStallPolls >= WORKFLOW_STALL_THRESHOLD
        && (pending > 0 || (status?.mergeInProgress && !status?.mergeLeaseHeld) || unplanned);
    } else {
      const payload = await fetchServerAbstractionStatus(job.id);
      if (!jobPollerOwnsWork(state)) return;
      const status = payload?.status || {};
      signature = abstractionWorkflowSignature(status);
      const pending = (status.pending || 0) + (status.processing || 0) + (status.retry_wait || 0);
      if (signature === state.workflowSignature) state.workflowStallPolls += 1;
      else {
        state.workflowStallPolls = 0;
        state.workflowSignature = signature;
      }
      shouldKick = state.workflowStallPolls >= WORKFLOW_STALL_THRESHOLD && pending > 0;
    }
    if (!shouldKick || !jobPollerOwnsWork(state)) return;
    state.workflowStallPolls = 0;
    state.workflowKickInFlight = true;
    if (needsSynthesis) await processServerSynthesisBatch(job.id);
    else await processServerAbstractionBatch(job.id);
  } catch (err) {
    console.warn('Could not auto-continue stalled job workflow', err);
  } finally {
    state.workflowKickInFlight = false;
  }
}

function pollerKey(job) {
  if (!job) return '';
  return `${job.status || ''}:${job.updatedAt || ''}:${job.completedDocuments || 0}:${job.failedDocuments || 0}:${job.completedChunks || 0}:${job.failedChunks || 0}`;
}

function visibilityMultiplier() {
  return (typeof document !== 'undefined' && document.hidden)
    ? JOB_POLL_INTERVALS.hiddenMultiplier : 1;
}

function nextPollDelay(state) {
  if (state.errorBackoffMs) return state.errorBackoffMs * visibilityMultiplier();
  const idleMs = Date.now() - state.lastChangeAt;
  let base = JOB_POLL_INTERVALS.initial;
  if (state.consecutiveUnchanged >= 3) base = JOB_POLL_INTERVALS.unchanged;
  if (idleMs > 2 * 60_000) base = JOB_POLL_INTERVALS.cool;
  if (idleMs > 10 * 60_000) base = JOB_POLL_INTERVALS.cold;
  return Math.max(JOB_POLL_INTERVALS.initial, base * visibilityMultiplier());
}

function scheduleJobPoll(state, delayMs) {
  if (state.cancelled) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => runJobPollTick(state), delayMs);
}

function jobPollBackoff(state) {
  state.errorBackoffMs = Math.min(
    JOB_POLL_INTERVALS.backoffMax,
    Math.max(JOB_POLL_INTERVALS.backoffMin, (state.errorBackoffMs || JOB_POLL_INTERVALS.backoffMin) * 2)
  );
}

function renderJobConnStatus(state) {
  const el = document.getElementById('jobConnStatus');
  if (!el) return;
  if (state && !isCurrentJobRoute(state.jobId)) return;
  let text = '';
  if (state && state.conn === 'reconnecting') {
    text = state.failures > 2
      ? `Connection lost. Retrying… (${state.failures} attempts so far). The status shown is the last one received.`
      : 'Connection lost. Retrying…';
  } else if (state && state.conn === 'unauthorized') {
    text = 'Updates paused until the access password is entered.';
  }
  if (el.textContent !== text) el.textContent = text;
}

async function runJobPollTick(state) {
  if (state.inFlight) return;
  state.inFlight = true;
  try {
    await pollJobOnce(state);
  } finally {
    state.inFlight = false;
  }
}

async function pollJobOnce(state) {
  if (state.cancelled || state.pausedForAuth) return;
  const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(state.jobId)}`, {
    method: 'GET',
    headers: getJobHeaders(),
  }, isJobPayloadFor(state.jobId));
  if (state.cancelled || jobPollerSuperseded(state)) return;
  if (r.kind === 'unauthorized') {
    state.pausedForAuth = true;
    state.conn = 'unauthorized';
    handleUnauthorized('poll');
    renderJobConnStatus(state);
    return;
  }
  if (r.kind === 'not_found') {
    state.cancelled = true;
    state.conn = 'missing';
    if (activeJobPollState === state) activeJobPollState = null;
    if (state.scope !== 'run' && isCurrentJobRoute(state.jobId)) renderJobLoadProblem(state.jobId, 'not_found');
    return;
  }
  if (r.kind !== 'ok') {
    console.warn('Job poll failed', r.kind, r.status || '');
    state.failures = (state.failures || 0) + 1;
    state.conn = 'reconnecting';
    jobPollBackoff(state);
    renderJobConnStatus(state);
    scheduleJobPoll(state, nextPollDelay(state));
    return;
  }
  state.errorBackoffMs = 0;
  state.failures = 0;
  state.conn = 'live';
  renderJobConnStatus(state);
  const job = r.data.job;
  const key = pollerKey(job);
  if (key !== state.lastKey) {
    state.lastKey = key;
    state.lastChangeAt = Date.now();
    state.consecutiveUnchanged = 0;
  } else {
    state.consecutiveUnchanged += 1;
  }
  state.lastJob = job;
  if (typeof state.onUpdate === 'function') {
    try { state.onUpdate(job); } catch (err) { console.warn('poller onUpdate failed', err); }
  }
  if (TERMINAL_STATUSES.has(job.status)) {
    state.cancelled = true;
    if (activeJobPollState === state) activeJobPollState = null;
    if (typeof state.onTerminal === 'function') {
      try { await state.onTerminal(job); } catch (err) { console.warn('poller onTerminal failed', err); }
    }
    return;
  }
  await maybeKickStalledJobWorkflow(state, job);
  if (!jobPollerOwnsWork(state)) return;
  scheduleJobPoll(state, nextPollDelay(state));
}

function startJobPoller(jobId, onUpdate, onTerminal, scope = 'route') {
  stopJobPoller();
  activeJobPollState = {
    jobId,
    scope,
    conn: 'live',
    failures: 0,
    pausedForAuth: false,
    timer: null,
    cancelled: false,
    consecutiveUnchanged: 0,
    lastKey: '',
    lastChangeAt: Date.now(),
    errorBackoffMs: 0,
    workflowStatus: '',
    workflowSignature: '',
    workflowStallPolls: 0,
    workflowKickInFlight: false,
    onUpdate,
    onTerminal,
  };
  scheduleJobPoll(activeJobPollState, JOB_POLL_INTERVALS.initial);
}

function stopJobPoller() {
  if (activeJobPollState) {
    activeJobPollState.cancelled = true;
    if (activeJobPollState.timer) clearTimeout(activeJobPollState.timer);
    activeJobPollState = null;
  }
  if (typeof activeJobPollTimer !== 'undefined' && activeJobPollTimer) {
    clearTimeout(activeJobPollTimer);
    clearInterval(activeJobPollTimer);
    activeJobPollTimer = null;
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    const state = activeJobPollState;
    if (!state || state.cancelled) return;
    if (!document.hidden && !state.pausedForAuth) {
      state.consecutiveUnchanged = 0;
      state.lastChangeAt = Date.now();
      scheduleJobPoll(state, 0);
    }
  });
}

function startJobPolling(jobId) {
  displacedRunPollJobId = null;
  startJobPoller(jobId, job => renderPolledJobStatus(job), null, 'run');
}

function noteDisplacedRunPoller() {
  if (activeJobPollState && activeJobPollState.scope === 'run') displacedRunPollJobId = activeJobPollState.jobId;
}
function restoreDisplacedRunPoller() {
  const jobId = displacedRunPollJobId;
  displacedRunPollJobId = null;
  if (!jobId || jobId !== activeJobId) return;
  if (activeJobPollState && activeJobPollState.scope === 'run') return;
  startJobPolling(jobId);
}
function stopJobPolling() { stopJobPoller(); clearKeepOpenNotice(); }
function refreshJobViewIfCurrent(jobId) {
  if (!jobId || !isCurrentJobRoute(jobId)) return;
  loadJobView(jobId).catch(err => console.warn('Could not refresh job view', err));
}

function getJobStorageKey() {
  return 'title-analyzer:last-job';
}

function getJobHeaders() {
  return { 'Content-Type': 'application/json', 'x-app-password': appPassword };
}

function getJobLink(jobId) {
  if (!jobId || typeof window === 'undefined' || !window.location) return '';
  return `${window.location.origin}${window.location.pathname}#/job/${encodeURIComponent(jobId)}`;
}

function getRequestedJobId() {
  try {
    const hash = String(location.hash || '');
    if (hash.startsWith('#/job/')) {
      const id = decodeURIComponent(hash.slice('#/job/'.length).split(/[?&/]/)[0] || '');
      if (id) return id;
    }
    const params = new URLSearchParams(location.search || '');
    const fromQuery = params.get('job');
    if (fromQuery) return fromQuery;
    const raw = hash.replace(/^#/, '');
    return raw.startsWith('job_') ? raw : '';
  } catch {
    return '';
  }
}

function saveActiveJob(job, driver) {
  const storage = getStorage();
  if (!storage || !job?.id) return;
  const previous = loadSavedJobRecord();
  const keep = driver || (previous?.id === job.id ? previous.driver : null);
  try {
    storage.setItem(getJobStorageKey(), JSON.stringify({ id: job.id, savedAt: Date.now(), ...(keep ? { driver: keep } : {}) }));
  } catch {}
}

function isPlausibleJobId(id) {
  return typeof id === 'string' && /^job_[A-Za-z0-9_-]{1,128}$/.test(id);
}

function loadSavedJobRecord() {
  const storage = getStorage();
  if (!storage) return null;
  let saved;
  try {
    saved = JSON.parse(storage.getItem(getJobStorageKey()) || 'null');
  } catch {
    saved = undefined;
  }
  if (saved === null) return null;
  if (!saved || !isPlausibleJobId(saved.id)) {
    try { storage.removeItem(getJobStorageKey()); } catch {}
    return null;
  }
  return { id: saved.id, driver: saved.driver === 'browser' || saved.driver === 'server' ? saved.driver : null };
}

function clearSavedJob(jobId) {
  const storage = getStorage();
  if (!storage) return;
  if (!jobId || loadSavedJobRecord()?.id === jobId) {
    try { storage.removeItem(getJobStorageKey()); } catch {}
  }
}

function loadSavedJobId() {
  const requested = getRequestedJobId();
  if (requested) return requested;
  return loadSavedJobRecord()?.id || '';
}

function renderResumeNotice(kind, job) {
  const el = document.getElementById('resumeNotice');
  if (!el) return;
  if (!kind || !job?.id) { el.innerHTML = ''; return; }
  const href = `#/job/${encodeURIComponent(job.id)}`;
  const total = Number(job.totalDocuments) || 0;
  const details = [statusInfo(job.status).label, total ? `${total} document${total === 1 ? '' : 's'}` : '', jobDisplayName(job)]
    .filter(Boolean).map(esc).join(' · ');
  const dismiss = `<button type="button" class="btn-secondary" data-action="dismiss-resume-notice">Dismiss</button>`;
  if (kind === 'finished') {
    const hasResult = job.status === 'complete' || job.status === 'partial_failed';
    const ended = job.status === 'failed' || job.status === 'canceled' ? 'stopped' : 'finished';
    el.innerHTML = `<div class="resume-card" role="status">
      <div class="resume-copy"><strong>Your last run ${ended}.</strong>${details}</div>
      <div class="resume-actions"><a class="btn-primary" href="${href}">${hasResult ? 'Open results' : 'Open run details'}</a>${dismiss}</div>
    </div>`;
    return;
  }
  el.innerHTML = `<div class="resume-card resume-card--stopped" role="status">
    <div class="resume-copy"><strong>Your last run stopped when this tab closed.</strong>It was running in this browser, so no work continued after the tab closed or reloaded. Add the documents again and build a new run.</div>
    <div class="resume-actions"><a class="btn-secondary" href="${href}">Open run details</a>${dismiss}</div>
  </div>`;
}

function dismissResumeNotice() {
  clearSavedJob();
  renderResumeNotice(null);
  focusUploadZone('uploadZone');
}

function focusUploadZone(id) {
  const zone = document.getElementById(id);
  if (zone && typeof zone.focus === 'function') zone.focus();
}

function renderJobMeta(job) {
  const el = document.getElementById('jobMeta');
  if (!el || !job?.id) return;
  const link = getJobLink(job.id);
  el.innerHTML = link
    ? `Job ID: <strong>${esc(job.id)}</strong> · <a href="${esc(link)}">resume link</a>`
    : `Job ID: <strong>${esc(job.id)}</strong>`;
}

function progressPercentFromJob(job) {
  if (!job?.totalDocuments) return job?.status === 'complete' ? 100 : 0;
  const finished = (job.completedDocuments || 0) + (job.failedDocuments || 0);
  if (job.status === 'complete') return 100;
  if (job.status === 'synthesizing') return Math.max(88, Math.round((finished / job.totalDocuments) * 85));
  return Math.round(Math.min(85, (finished / job.totalDocuments) * 85));
}

function jobPhaseLabel(job) {
  const phase = String(job?.currentPhase || '').trim();
  if (phase && !JOB_STATUS_LABELS[phase] && !/^[a-z]+(_[a-z]+)*$/.test(phase)) return phase;
  return statusInfo(JOB_STATUS_LABELS[phase] ? phase : job?.status).label;
}

function renderPolledJobStatus(job) {
  if (!job) return;
  renderJobMeta(job);
  if (activeAnalysisRun) return;
  if (TERMINAL_STATUSES.has(job.status)) {
    stopJobPolling();
    if (!conversationHistory.length) {
      document.getElementById('progressSection').style.display = 'none';
      renderResumeNotice('finished', job);
      return;
    }
  }
  document.getElementById('progressSection').style.display = 'block';
  const pct = progressPercentFromJob(job);
  updateProgress(pct, `Job ${job.id}: ${jobPhaseLabel(job)}`, null);
}

async function createAnalysisJob(input, isStale = () => false) {
  const response = await fetch('/api/jobs', {
    method: 'POST',
    headers: getJobHeaders(),
    body: JSON.stringify(input),
  });
  let data = null;
  try { data = await response.json(); } catch {}
  if (!response.ok || !data?.job?.id) {
    const serverMessage = typeof data?.error === 'string' ? data.error : '';
    const error = new Error(serverMessage || `Could not create job metadata (HTTP ${response.status}).`);
    error.status = response.status;
    error.unexpected = !serverMessage;
    throw error;
  }
  if (isStale()) return null;
  activeJobId = data.job.id;
  activeJobCompletedDocuments = 0;
  jobPatchQueue = Promise.resolve();
  saveActiveJob(data.job);
  renderJobMeta(data.job);
  startJobPolling(activeJobId);
  return data.job;
}

async function patchAnalysisJob(jobId, patch) {
  if (!jobId) return null;
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    headers: getJobHeaders(),
    body: JSON.stringify(patch),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Could not update job metadata (HTTP ${response.status}).`);
  saveActiveJob(data.job);
  renderJobMeta(data.job);
  return data.job;
}

async function durableJsonFetch(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...getJobHeaders(),
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!response.ok) {
    const error = new Error(data.error || `Durable upload request failed (HTTP ${response.status}).`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

async function getDurableStorageStatus() {
  try {
    return await durableJsonFetch('/api/blob/upload', { method: 'GET' });
  } catch (err) {
    console.warn('Durable file storage status unavailable', err);
    return { available: false, error: err.message };
  }
}

function arrayBufferToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function computeFileChecksum(file) {
  if (!file || typeof crypto === 'undefined' || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return arrayBufferToHex(digest);
}

function durableUploadWarning(reason) {
  const suffix = reason ? ` ${reason}` : '';
  return `Durable file resume unavailable.${suffix} Continuing with browser-only analysis; keep this tab open until the run finishes.`;
}

async function entryChecksum(entry, file = entry.sourceFile) {
  if (entry._checksumByFile && entry._checksumByFile.has(file)) {
    return entry._checksumByFile.get(file);
  }
  const checksum = await computeFileChecksum(file).catch(() => null);
  if (!entry._checksumByFile) entry._checksumByFile = new Map();
  entry._checksumByFile.set(file, checksum);
  return checksum;
}

async function sourceDocumentKeyForEntry(entry) {
  const source = entry.sourceOriginalFile || entry.sourceFile || entry;
  const sourceName = entry.splitFrom || source?.name || entry.name;
  const sourceSize = entry.originalSizeBytes || source?.size || entry.size || 0;
  const sourceModified = source?.lastModified || entry.lastModified || '';
  const checksum = await entryChecksum(entry, source);
  entry.sourceChecksum = checksum;
  entry.sourceDocumentKey = `${sourceName}:${sourceSize}:${checksum || sourceModified}`;
  return entry.sourceDocumentKey;
}

async function registerDocumentForUpload(jobId, entry) {
  const sourceName = entry.splitFrom || entry.name;
  const source = entry.sourceOriginalFile || entry.sourceFile;
  const checksum = await entryChecksum(entry, source);
  const sourceKey = await sourceDocumentKeyForEntry(entry);
  const data = await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/documents`, {
    method: 'POST',
    body: JSON.stringify({
      originalFilename: sourceName,
      mediaType: entry.originalMediaType || entry.type,
      sizeBytes: entry.originalSizeBytes || entry.size || 0,
      fingerprint: sourceKey,
      checksumSha256: checksum,
    }),
  });
  return data.document;
}

async function registerChunkForUpload(jobId, documentId, entry, chunkOrder) {
  const checksum = await entryChecksum(entry, entry.sourceFile);
  const data = await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/documents/${encodeURIComponent(documentId)}/chunks`, {
    method: 'POST',
    body: JSON.stringify({
      chunkOrder,
      originalFilename: entry.name,
      mediaType: entry.type || entry.originalMediaType,
      sizeBytes: entry.size || entry.sourceFile?.size || 0,
      pageStart: entry.pageRange?.[0] || null,
      pageEnd: entry.pageRange?.[1] || null,
      splitFrom: entry.splitFrom || null,
      fingerprint: getFileFingerprint(entry),
      checksumSha256: checksum,
    }),
  });
  return data.chunk;
}

async function patchChunkUploadStatus(jobId, chunkId, patch) {
  const data = await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/chunks/${encodeURIComponent(chunkId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return data.chunk;
}

async function uploadChunkToBlob(jobId, documentId, chunk, entry, onProgress) {
  if (onProgress) onProgress(0);
  const signed = await durableJsonFetch('/api/blob/upload', {
    method: 'POST',
    body: JSON.stringify({
      jobId,
      documentId,
      chunkId: chunk.id,
      mediaType: entry.type || entry.originalMediaType,
    }),
  });
  const upload = signed.upload;
  const uploadResponse = await fetch(upload.uploadUrl, {
    method: upload.method || 'PUT',
    headers: upload.headers || { 'content-type': entry.type || entry.originalMediaType || 'application/octet-stream' },
    body: entry.sourceFile,
  });
  if (!uploadResponse.ok) {
    throw new Error(`Durable storage upload failed (HTTP ${uploadResponse.status}).`);
  }
  if (onProgress) onProgress(100);
  await patchChunkUploadStatus(jobId, chunk.id, {
    uploadStatus: 'uploaded',
    blobKey: upload.blobKey || upload.objectKey || chunk.blobKey,
    blobUrl: upload.blobUrl || upload.objectUrl,
  });
  entry.documentId = documentId;
  entry.chunkId = chunk.id;
  entry.sourceDocumentKey = entry.sourceDocumentKey || documentId;
  entry.blobKey = upload.blobKey || upload.objectKey || chunk.blobKey;
  entry.blobUrl = upload.blobUrl || upload.objectUrl;
  entry.uploadStatus = 'uploaded';
  return upload;
}

async function finalizeJobUploads(jobId) {
  const data = await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/finalize-uploads`, {
    method: 'POST',
  });
  return data.job;
}

async function startServerAbstraction(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/abstraction/start`, {
    method: 'POST',
  });
}

async function processServerAbstractionBatch(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/abstraction/process`, {
    method: 'POST',
  });
}

async function retryFailedServerAbstractionChunks(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/retry-failed`, {
    method: 'POST',
  });
}

async function cancelServerAbstractionJob(jobId, reason) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason || 'User canceled job.' }),
  });
}

async function fetchServerAbstractionStatus(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/abstraction/status`, {
    method: 'GET',
  });
}

async function fetchServerAbstracts(jobId) {
  const data = await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/abstracts`, {
    method: 'GET',
  });
  if (!Array.isArray(data?.abstracts)) throw new Error('The server sent readings this page could not use.');
  return data.abstracts.map(item => ({
    filename: item.sourceFilename || item.filename || item.originalFilename || item.chunkId,
    sourceFilename: item.sourceFilename,
    abstract: item.abstractText ?? item.abstract ?? '',
    chunkId: item.chunkId,
    documentId: item.documentId,
    chunkOrder: item.chunkOrder,
    pageStart: item.pageStart,
    pageEnd: item.pageEnd,
    splitFrom: item.splitFrom,
  }));
}

function isServerAbstractionTerminal(status) {
  if (!status) return false;
  const total = status.total || 0;
  return total > 0 && (status.completed || 0) + (status.failed || 0) >= total;
}

function kickServerWorkflowBatch(runBatch) {
  void runBatch().catch(err => console.warn('Could not kick server workflow batch', err));
}

const SERVER_READ_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

async function readServerState(read, run) {
  for (let failures = 0; ; failures++) {
    try {
      return await read();
    } catch (err) {
      if (isAnalysisCanceled(run)) throw new Error('Job canceled.');
      if (Number(err?.status) === 401 || failures >= SERVER_READ_RETRY_DELAYS_MS.length) throw err;
      console.warn('Server job read failed; retrying', err);
      await sleep(SERVER_READ_RETRY_DELAYS_MS[failures]);
    }
  }
}

function isDefiniteStartAnswer(err) {
  if (err?.status === 503 && err.data?.fallback) return true;
  return typeof err?.status === 'number' && err.status < 500;
}

async function startServerWork(start, run) {
  for (let failures = 0; ; failures++) {
    try {
      return await start();
    } catch (err) {
      if (isAnalysisCanceled(run)) throw new Error('Job canceled.');
      if (isDefiniteStartAnswer(err) || failures >= SERVER_READ_RETRY_DELAYS_MS.length) throw err;
      console.warn('Server job start failed; retrying', err);
      await sleep(SERVER_READ_RETRY_DELAYS_MS[failures]);
    }
  }
}

function allowBrowserFallbackIfNotStarted(err, fallbackHint) {
  if (err?.status === 503 && err.data?.fallback === fallbackHint) err.browserFallback = true;
  return err;
}

function showServerRunUnconfirmed(jobId, err) {
  showError(`Could not confirm server job ${jobId} (${err.message}). It may still be running, so no browser analysis was started. Keep this page open to follow its status, or reopen the job from Recent jobs.`);
  clearProgressTimer();
}

async function pollServerAbstraction(jobId, items, totalDocuments, run) {
  let latest = null;
  let lastTerminalCount = -1;
  let stallPolls = 0;
  const STALL_THRESHOLD = 4;
  for (let attempt = 0; attempt < 1800; attempt++) {
    if (isAnalysisCanceled(run)) throw new Error('Job canceled.');
    latest = await readServerState(() => fetchServerAbstractionStatus(jobId), run);
    if (latest.job?.status === 'canceled') throw new Error('Job was canceled.');
    const status = latest.status || {};
    const completed = status.completed || 0;
    const failed = status.failed || 0;
    const retryWait = status.retry_wait || 0;
    const processing = status.processing || 0;
    const pending = status.pending || 0;
    const total = status.total || totalDocuments || 0;
    const terminalCount = completed + failed;
    const pct = total ? Math.round(Math.min(85, (terminalCount / total) * 85)) : 8;
    if (items?.[0] && items.length <= 2) {
      items[0].status = isServerAbstractionTerminal(status) ? 'done' : 'active';
      const detail = [];
      if (processing) detail.push(`${processing} running`);
      if (retryWait) detail.push(`${retryWait} awaiting retry`);
      if (failed) detail.push(`${failed} failed`);
      items[0].label = `Server abstracted ${completed} of ${total} chunks${detail.length ? ` (${detail.join(', ')})` : ''}...`;
    }
    const detailText = [];
    if (processing) detailText.push(`${processing} running`);
    if (retryWait) detailText.push(`${retryWait} awaiting retry`);
    if (failed) detailText.push(`${failed} failed`);
    updateProgress(
      pct,
      `Server-side abstraction ${completed}/${total}${detailText.length ? ` (${detailText.join(', ')})` : ''}...`,
      items
    );
    if (isServerAbstractionTerminal(status)) return latest;

    if (terminalCount === lastTerminalCount) {
      stallPolls += 1;
    } else {
      stallPolls = 0;
      lastTerminalCount = terminalCount;
    }
    if (stallPolls >= STALL_THRESHOLD && (pending + processing + retryWait) > 0) {
      stallPolls = 0;
      try {
        await processServerAbstractionBatch(jobId);
      } catch (err) {
        console.warn('Could not kick server abstraction batch', err);
      }
    }
    await sleep(stallPolls > 0 ? 1000 : 750);
  }
  throw new Error('Server-side abstraction did not finish polling in this browser session.');
}

async function startServerSynthesis(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/synthesis/start`, {
    method: 'POST',
  });
}

async function processServerSynthesisBatch(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/synthesis/process`, {
    method: 'POST',
  });
}

async function fetchServerSynthesisStatus(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/synthesis/status`, {
    method: 'GET',
  });
}

async function fetchServerSynthesisPreview(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/synthesis/preview`, {
    method: 'GET',
  });
}

function renderSynthesisPreview(text, visible) {
  const section = document.getElementById('synthesisPreviewSection');
  const body = document.getElementById('synthesisPreviewBody');
  if (!section || !body) return;
  if (!visible || !text) {
    section.style.display = 'none';
    body.textContent = '';
    return;
  }
  section.style.display = 'block';
  body.textContent = text;
  const scrollEl = body.closest?.('.synthesis-preview-card') || section.querySelector?.('.synthesis-preview-card') || body;
  scrollEl.scrollTop = scrollEl.scrollHeight;
}

function clearSynthesisPreview() {
  renderSynthesisPreview('', false);
}

async function fetchServerJobResult(jobId) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/result`, {
    method: 'GET',
  });
}

// Older records can lack a document ID. Those parts are still unread, so each stays listed on its own.
const unreadKey = part => part.documentId || part.chunkId || part.id || part.originalFilename || part.filename || '';

// One entry per document, however many of its parts failed.
function unreadDocumentsFrom(parts) {
  const byId = new Map();
  for (const part of parts || []) {
    const key = part && unreadKey(part);
    if (!key || byId.has(key)) continue;
    byId.set(key, {
      ...(part.documentId ? {} : { id: part.id || null }),
      documentId: part.documentId || null,
      originalFilename: part.originalFilename || part.filename || '',
      errorMessage: part.errorMessage || '',
    });
  }
  return [...byId.values()];
}

function markPartlyRead(unreadDocuments, readings) {
  const docNumbers = new Map();
  readings.forEach((item, index) => {
    if (item.documentId) docNumbers.set(item.documentId, item.docNumber || index + 1);
  });
  return unreadDocuments.map(doc => (
    docNumbers.has(doc.documentId)
      ? { ...doc, partlyRead: true, docNumber: docNumbers.get(doc.documentId) }
      : doc
  ));
}

// What the last opinion could not use, without documents this tab has read since. A lost synthesis segment was read, so it is not included.
function unreadInOpinion(opinion, readIds = new Set()) {
  return unreadDocumentsFrom(failedDocumentList(opinion?.exportContext?.result?.failedDocuments)
    .filter(doc => doc.errorType !== 'synthesis_segment_failed' && !readIds.has(doc.documentId)));
}

// Returns the result as the server saved it. The server may hold unread pages this tab does not know about.
async function saveBrowserJobResult(jobId, result) {
  const saved = (await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/result`, {
    method: 'POST',
    body: JSON.stringify(result),
  }))?.result;
  if (!saved?.status) return result;
  const failedDocuments = failedDocumentList(saved.failedDocuments);
  if (saved.status === result.status && failedDocuments.length <= failedDocumentList(result.failedDocuments).length) return result;
  return { ...result, status: saved.status, warnings: saved.warnings || result.warnings, failedDocuments };
}

async function saveBrowserResultOrWarn(jobId, result) {
  try {
    return await saveBrowserJobResult(jobId, result);
  } catch (err) {
    console.warn('Could not save the browser-synthesized title opinion', err);
    showError(`This opinion was not saved to the job (${err.message}). Export it as a PDF before leaving this page.`);
    return null;
  }
}

async function askServerFollowup(jobId, question) {
  return await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/followup`, {
    method: 'POST',
    body: JSON.stringify({ question }),
  });
}

function isServerSynthesisTerminal(status) {
  if (!status) return false;
  if (status.mergeInProgress) return false;
  if (status.hasResult) return true;
  const pending = (status.pending || 0) + (status.processing || 0) + (status.retry_wait || 0);
  return pending === 0 && (status.total || 0) > 0;
}

function publicJobResultFromApi(payload) {
  if (!payload) return null;
  return payload.result || payload || null;
}

async function pollServerSynthesis(jobId, items, totalDocs, onProgress, run) {
  let latest = null;
  let cachedResult = null;
  let lastSignature = '';
  let stallPolls = 0;
  let lastPreviewBytes = 0;
  let mergeStartedAt = null;
  const STALL_THRESHOLD = 4;
  for (let attempt = 0; attempt < 1800; attempt++) {
    if (isAnalysisCanceled(run)) throw new Error('Job canceled.');
    latest = await readServerState(() => fetchServerSynthesisStatus(jobId), run);
    if (latest.job?.status === 'canceled') throw new Error('Job was canceled.');
    const status = latest.status || {};
    const complete = status.complete || 0;
    const total = status.total || 0;
    const failed = status.failed || 0;
    const processing = status.processing || 0;
    const retryWait = status.retry_wait || 0;
    const effectiveDone = total
      ? Math.min(total, complete + failed + processing * 0.5)
      : 0;
    let pct = total ? 88 + (effectiveDone / total) * 8 : 88;
    if (status.mergeInProgress) {
      if (mergeStartedAt === null) mergeStartedAt = Date.now();
      const mergeFrac = 1 - Math.exp(-(Date.now() - mergeStartedAt) / 90000);
      pct = Math.max(pct, 96 + mergeFrac * 3);
    } else {
      mergeStartedAt = null;
    }
    pct = Math.min(99, Math.round(pct));
    if (items && items.length) items[items.length - 1].status = isServerSynthesisTerminal(status) ? 'done' : 'active';
    const detail = [];
    if (processing) detail.push(`${processing} segment(s) running`);
    if (retryWait) detail.push(`${retryWait} awaiting retry`);
    if (failed) detail.push(`${failed} failed`);
    let phaseLabel = total > 0
      ? `Server synthesis ${complete}/${total} segment(s)${detail.length ? ` (${detail.join(', ')})` : ''}...`
      : 'Server synthesis planning...';
    if (status.mergeInProgress) {
      phaseLabel = 'Final title opinion merge in progress...';
      try {
        const previewPayload = await fetchServerSynthesisPreview(jobId);
        const preview = previewPayload?.preview || {};
        if ((preview.bytesReceived || 0) > lastPreviewBytes || preview.complete) {
          lastPreviewBytes = preview.bytesReceived || 0;
          renderSynthesisPreview(preview.text || '', Boolean(preview.text));
        }
      } catch (err) {
        console.warn('Could not fetch synthesis preview', err);
      }
    } else if (lastPreviewBytes > 0) {
      clearSynthesisPreview();
      lastPreviewBytes = 0;
    }
    if (onProgress) onProgress(Math.min(99, pct), phaseLabel);
    const jobEnded = ['complete', 'partial_failed', 'failed'].includes(latest.job?.status) && !status.mergeInProgress;
    if (isServerSynthesisTerminal(status) || jobEnded) {
      return { ...latest, result: cachedResult || publicJobResultFromApi(latest) };
    }
    const signature = `${complete}|${failed}|${processing}|${retryWait}|${status.mergeInProgress ? 1 : 0}`;
    if (signature === lastSignature) stallPolls += 1;
    else { stallPolls = 0; lastSignature = signature; }
    if (stallPolls >= STALL_THRESHOLD && (status.pending + processing + retryWait > 0 || (status.mergeInProgress && !status.mergeLeaseHeld))) {
      stallPolls = 0;
      try {
        const batch = await processServerSynthesisBatch(jobId);
        const batchResult = publicJobResultFromApi(batch);
        if (batchResult?.finalTitleOpinion) cachedResult = batchResult;
      } catch (err) {
        console.warn('Could not kick server synthesis batch', err);
      }
    }
    await sleep(stallPolls > 0 ? 1000 : 750);
  }
  clearSynthesisPreview();
  throw new Error('Server-side synthesis did not finish polling in this browser session.');
}

async function runServerSynthesis(jobId, totalDocs, items, onProgress, run) {
  showKeepOpenNotice();
  if (onProgress) onProgress(88, 'Starting server-side synthesis from saved abstracts...');
  const started = await startServerWork(() => startServerSynthesis(jobId), run)
    .catch(err => { throw allowBrowserFallbackIfNotStarted(err, 'browser_synthesis'); });
  kickServerWorkflowBatch(() => processServerSynthesisBatch(jobId));
  const status = started.status || {};
  const settled = isServerSynthesisTerminal(status)
    ? started
    : await pollServerSynthesis(jobId, items, totalDocs, onProgress, run);
  let result = publicJobResultFromApi(settled);
  if (!result?.finalTitleOpinion) {
    const final = await readServerState(() => fetchServerJobResult(jobId), run);
    result = final?.result || null;
  }
  if (!result?.finalTitleOpinion) {
    throw new Error('Server-side synthesis finished without producing a title opinion.');
  }
  return { result, status: settled.status };
}

// Failed pages, and documents the server holds but nothing was read from.
function unreadParts(status) {
  return [
    ...(status?.failedChunks || []),
    ...(status?.unreadDocuments || []).map(doc => ({ ...doc, neverRead: true, errorMessage: 'No page of this document was read.' })),
  ];
}

// An upload that stopped early leaves a document without pages on the server, though this tab may have read the file.
function readInThisTab(part, readings) {
  const ids = [part.documentId, part.sourceDocumentKey].filter(Boolean);
  return readings.some(item => ids.includes(item.documentId) || ids.includes(item.sourceDocumentKey));
}

// Each original file with no usable reading. Readings are in file order, and a split PDF is several files.
function settleBrowserReadings(jobId, fileList, readings) {
  // Two different files can share a name, so each original gets its own ID before its parts are grouped.
  const originals = new Map();
  for (const file of fileList) {
    const original = file.sourceOriginalFile || file;
    if (!originals.has(original)) originals.set(original, file.documentId || `local_${jobId}_${originals.size + 1}`);
    file.documentId = originals.get(original);
  }
  const abstracts = groupAbstractsBySourceDocument(readings.map((reading, i) => ({ ...reading, documentId: fileList[i]?.documentId })));
  const readIds = [...new Set(abstracts.map(item => item.documentId).filter(Boolean))];
  const unreadDocuments = [...originals]
    .filter(([, documentId]) => !readIds.includes(documentId))
    .map(([original, documentId]) => ({ documentId, originalFilename: original.name }));
  return { abstracts, readIds, unreadDocuments };
}

async function runServerDocumentAbstraction(jobId, fileList, items, run) {
  showKeepOpenNotice();
  updateProgress(8, 'Starting server-side abstraction from durable chunks...', items);
  const start = await startServerWork(() => startServerAbstraction(jobId), run)
    .catch(err => { throw allowBrowserFallbackIfNotStarted(err, 'browser_abstraction'); });
  kickServerWorkflowBatch(() => processServerAbstractionBatch(jobId));
  const latest = isServerAbstractionTerminal(start.status)
    ? start
    : await pollServerAbstraction(jobId, items, fileList.length, run);
  const status = latest.status || {};
  const abstracts = await readServerState(() => fetchServerAbstracts(jobId), run);
  if (!abstracts.length) {
    throw Object.assign(new Error('Server-side abstraction failed before saving any abstracts; falling back to browser abstraction.'), { browserFallback: true });
  }
  if ((status.failed || 0) > 0) {
    showError(`Server-side abstraction completed with ${status.failed} failed chunk(s); continuing synthesis with ${abstracts.length} saved abstract(s). Retry failed chunks from the job status API before final use if needed.`);
  }
  activeJobCompletedDocuments = Math.max(activeJobCompletedDocuments, abstracts.length);
  updateProgress(85, `Loaded ${abstracts.length} saved server abstract${abstracts.length === 1 ? '' : 's'}...`, items);
  const parts = unreadParts(status);
  const neverReadCount = (status.unreadDocuments || []).length;
  const identified = parts.filter(part => part.documentId);
  const unreadDocuments = unreadDocumentsFrom(parts);
  const unreadDocumentIds = unreadDocuments.map(doc => doc.documentId).filter(Boolean);
  return {
    abstracts,
    unreadDocuments,
    unreadDocumentIds,
    // A failed chunk that does not say which document it belongs to counts as one of its own.
    unreadCount: unreadDocumentIds.length + Math.max(0, (status.failed || 0) + neverReadCount - identified.length),
  };
}

// The count alone does not say which documents to check.
function completedDocumentsForJob(abstractCount, fileCount) {
  return Math.min(abstractCount, fileCount);
}

function failedDocumentsForJob(failedCount, completedCount, totalDocuments) {
  const total = Math.max(0, Number(totalDocuments) || 0);
  const completed = Math.max(0, Math.min(total, Number(completedCount) || 0));
  const failed = Math.max(0, Number(failedCount) || 0);
  return Math.min(failed, Math.max(0, total - completed));
}

async function importContinuationAbstracts(jobId, sourceJobId, newDocuments) {
  const data = await durableJsonFetch(`/api/jobs/${encodeURIComponent(jobId)}/import-continuation`, {
    method: 'POST',
    body: JSON.stringify({ sourceJobId, newDocuments }),
  });
  return data;
}

function latestTitleOpinion() {
  return conversationHistory.findLast(m => m.role === 'assistant' && m.kind === 'title-opinion') || null;
}

// The server copy of a browser-written opinion lacks the pages this tab read, so it cannot seed a new job.
function canImportFromServer(opinion = latestTitleOpinion()) {
  return !opinion || Boolean(opinion.sourceJobId && opinion.exportContext?.result?.synthesisDriver !== 'browser');
}

function getContinuationSourceJobId() {
  const fromHistory = conversationHistory
    .slice()
    .reverse()
    .find(m => m.role === 'assistant' && m.kind === 'title-opinion' && m.sourceJobId)?.sourceJobId;
  return fromHistory || activeJobId || loadSavedJobId() || null;
}

// The home form is hidden while documents are added, so the job being added to decides the tract and notes.
async function scopeForContinuation(jobId) {
  const form = () => ({
    unread: 0,
    total: 0,
    tract: document.getElementById('tractDescription').value,
    ctx: document.getElementById('contextNotes').value,
  });
  if (!jobId) return form();
  const r = await fetchApiJson(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'GET', headers: getJobHeaders() }, isJobPayloadFor(jobId));
  if (r.kind === 'ok') return {
    tract: r.data.job.subjectTract || '',
    ctx: r.data.job.contextNotes || '',
    unread: failedDocumentCount(r.data.job.failedDocuments),
    total: Number(r.data.job.totalDocuments) || 0,
  };
  if (r.kind === 'not_found') return form();
  throw Object.assign(new Error('Could not load the tract and notes of the earlier job.'), { status: r.status });
}

async function resolvePriorAbstractsForContinuation() {
  if (documentAbstracts.length) {
    return groupAbstractsBySourceDocument(documentAbstracts);
  }
  const sourceJobId = getContinuationSourceJobId();
  if (!sourceJobId) return [];
  try {
    return groupAbstractsBySourceDocument(await fetchServerAbstracts(sourceJobId));
  } catch (err) {
    if (err?.status === 404) return [];
    throw Object.assign(new Error('Could not load the readings from the earlier job.'), { status: err?.status });
  }
}

async function registerJobUploads(jobId, fileList, options = {}) {
  const chunkOrderOffset = Number.isInteger(options.chunkOrderOffset) ? options.chunkOrderOffset : 0;
  const status = await getDurableStorageStatus();
  if (!status.available) {
    return { durable: false, warning: durableUploadWarning(status.error || 'Set GCS_BUCKET to enable durable file resume.') };
  }
  const maxUploadBytes = status.maxUploadBytes || Infinity;
  const documentIdsBySource = new Map();
  const documentCreateBySource = new Map();
  let completed = 0;
  const total = fileList.length;

  await safePatchAnalysisJob(jobId, {
    status: 'uploading',
    completedDocuments: 0,
    failedDocuments: 0,
    currentPhase: `Uploading ${total} document chunk${total === 1 ? '' : 's'}`,
  });

  async function documentIdForEntry(entry) {
    const sourceKey = await sourceDocumentKeyForEntry(entry);
    if (documentIdsBySource.has(sourceKey)) return documentIdsBySource.get(sourceKey);
    let pending = documentCreateBySource.get(sourceKey);
    if (!pending) {
      pending = registerDocumentForUpload(jobId, entry).then(document => {
        documentIdsBySource.set(sourceKey, document.id);
        return document.id;
      });
      documentCreateBySource.set(sourceKey, pending);
    }
    return await pending;
  }

  const perEntryFraction = new Array(total).fill(0);
  const emitUploadProgress = label => {
    const aggregate = perEntryFraction.reduce((a, b) => a + b, 0) / total;
    updateProgress(Math.round(aggregate * 8), label, null);
  };

  const uploadTasks = fileList.map((entry, i) => async () => {
    if ((entry.size || entry.sourceFile?.size || 0) > maxUploadBytes) {
      throw new Error(`${entry.name}: exceeds durable upload limit of ${formatMegabytes(maxUploadBytes)} MB.`);
    }
    const documentId = await documentIdForEntry(entry);
    entry.sourceDocumentKey = documentId;
    entry.documentId = documentId;
    const chunk = await registerChunkForUpload(jobId, documentId, entry, chunkOrderOffset + i);
    entry.uploadStatus = 'uploading';
    await uploadChunkToBlob(jobId, documentId, chunk, entry, percentage => {
      perEntryFraction[i] = Math.min(1, Math.max(0, percentage / 100));
      emitUploadProgress(`Uploading source files to durable storage (${completed} of ${total})...`);
    });
    perEntryFraction[i] = 1;
    completed += 1;
    emitUploadProgress(`Uploaded ${completed} of ${total} document chunk${total === 1 ? '' : 's'}...`);
  });

  await runWithConcurrency(uploadTasks, DURABLE_UPLOAD_CONCURRENCY);

  const job = await finalizeJobUploads(jobId);
  renderJobMeta(job);
  return { durable: true, job };
}

async function safePatchAnalysisJob(jobId, patch) {
  try {
    jobPatchQueue = jobPatchQueue
      .catch(() => {})
      .then(() => patchAnalysisJob(jobId, patch));
    const job = await jobPatchQueue;
    if (Number.isInteger(job?.completedDocuments)) {
      activeJobCompletedDocuments = Math.max(activeJobCompletedDocuments, job.completedDocuments);
    }
    return job;
  } catch (err) {
    console.warn('Could not update durable job progress', err);
    return null;
  }
}

async function pollAnalysisJobOnce(jobId) {
  if (!jobId) return null;
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    headers: getJobHeaders(),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Could not fetch job metadata (HTTP ${response.status}).`);
  saveActiveJob(data.job);
  renderPolledJobStatus(data.job);
  return data.job;
}

let resumeCheckedJobId = null;

async function resumeLastAnalysisJob() {
  const saved = loadSavedJobRecord();
  if (!saved || activeJobId === saved.id || resumeCheckedJobId === saved.id) return;
  resumeCheckedJobId = saved.id;
  const epoch = buildEpoch;
  let response;
  let data = null;
  try {
    response = await fetch(`/api/jobs/${encodeURIComponent(saved.id)}`, { method: 'GET', headers: getJobHeaders() });
    try { data = await response.json(); } catch {}
  } catch (err) {
    console.warn('Could not resume durable job status', err);
    return;
  }
  if (response.status === 404) {
    clearSavedJob(saved.id);
    return;
  }
  const job = data?.job;
  if (!response.ok || !job?.id) {
    console.warn(`Could not resume durable job status (HTTP ${response.status}).`);
    return;
  }
  if (activeAnalysisRun || buildStarting || buildEpoch !== epoch) return;
  if (TERMINAL_STATUSES.has(job.status)) {
    renderResumeNotice('finished', job);
    return;
  }
  if (saved.driver === 'browser') {
    renderResumeNotice('stopped', job);
    return;
  }
  activeJobId = job.id;
  saveActiveJob(job);
  renderPolledJobStatus(job);
  startJobPolling(job.id);
}

function handleFiles(newFiles) {
  return queueIntake(intakeLanes.home, newFiles);
}

function queueIntake(lane, newFiles) {
  const selection = Array.from(newFiles || []);
  if (!selection.length) return lane.chain;
  if (activeAnalysisRun || buildStarting) {
    announce('Files cannot be added while a run is in progress.');
    return Promise.resolve();
  }
  if (!lane.pending) lane.results = [];
  lane.pending += 1;
  const target = lane.list();
  lane.refresh();
  renderIntakeProgress(lane);
  const job = lane.chain
    .then(async () => {
      const result = await ingestUploadedFiles(selection, target, (n, total) => renderIntakeProgress(lane, n, total), () => target !== lane.list());
      if (target !== lane.list()) return;
      markDuplicates(target);
      result.duplicates = result.duplicates.filter(name => target.some(entry => entry.duplicate && entry.name === name));
      lane.results.push(result);
      lane.render();
      renderIntakeSummary(lane);
      announce(intakeAnnouncement(result, target.length));
    })
    .catch(err => console.warn('File intake failed', err))
    .finally(() => {
      lane.pending -= 1;
      lane.progress = null;
      renderIntakeProgress(lane);
      lane.refresh();
    });
  lane.chain = job;
  return job;
}

function announce(message) {
  if (queueView.announceTimer) cancelQueueViewAnnouncement();
  const el = document.getElementById('homeStatus');
  if (el) el.textContent = message;
}

function renderIntakeProgress(lane, n, total) {
  if (n) lane.progress = { n, total };
  const el = document.getElementById(lane.progressId);
  if (!el) return;
  el.hidden = !lane.pending;
  const visual = document.getElementById(`${lane.progressId}Text`);
  const spoken = document.getElementById(`${lane.progressId}Say`);
  if (!lane.pending) {
    if (visual) visual.textContent = '';
    if (spoken) spoken.textContent = '';
    lane.spokenStep = null;
    return;
  }
  const waiting = lane.pending - 1;
  const text = (lane.progress ? `Reading files… ${lane.progress.n} of ${lane.progress.total}` : 'Reading files…')
    + (waiting ? ` · ${waiting} more selection${waiting === 1 ? '' : 's'} waiting` : '');
  if (visual) visual.textContent = text;
  const say = intakeProgressSpeech(lane);
  if (say && spoken) spoken.textContent = say;
}

function intakeProgressSpeech(lane) {
  const p = lane.progress;
  const step = p && p.total >= 8 ? Math.min(Math.floor((p.n / p.total) * 4), 4) : (p ? 0 : -1);
  if (step === lane.spokenStep || (step === 0 && lane.spokenStep === -1)) return '';
  lane.spokenStep = step;
  if (step <= 0) return 'Reading files…';
  if (step >= 4) return '';
  return `Read ${p.n} of ${p.total} files.`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function intakeAnnouncement(result, stagedCount) {
  const parts = [`Added ${result.accepted.length} of ${plural(result.offered, 'file')}.`];
  if (result.overCap.length) parts.push(`${result.overCap.length} not added because the queue is limited to ${MAX_FILES} files.`);
  if (result.rejected.length) parts.push(`${result.rejected.length} not added because ${result.rejected.length === 1 ? 'it' : 'they'} could not be used.`);
  if (result.duplicates.length) parts.push(`${plural(result.duplicates.length, 'duplicate')} marked.`);
  parts.push(`${plural(stagedCount, 'file')} staged.`);
  return parts.join(' ');
}

function intakeNameList(itemsHtml, label) {
  const list = `<ul>${itemsHtml.map(item => `<li>${item}</li>`).join('')}</ul>`;
  return itemsHtml.length <= 5 ? list : `<details><summary>Show ${itemsHtml.length} ${label}</summary>${list}</details>`;
}

function intakeNoteHtml(result, laneKey) {
  const added = result.accepted.length;
  const problems = result.overCap.length + result.rejected.length + result.duplicates.length;
  const lead = !added && result.overCap.length === result.offered
    ? `The queue is full (${MAX_FILES} of ${MAX_FILES} files).`
    : added === result.offered ? `Added ${plural(added, 'file')}.` : `Added ${added} of ${result.offered}.`;
  const body = [];
  if (result.overCap.length) {
    body.push(`<p>${result.overCap.length} not added because the queue is limited to ${MAX_FILES} files${added ? '' : '. Remove staged files to make room'}:</p>`
      + intakeNameList(result.overCap.map(esc), 'file names'));
  }
  if (result.rejected.length) {
    body.push(`<p>${result.rejected.length} not added:</p>`
      + intakeNameList(result.rejected.map(r => `<strong>${esc(r.name)}</strong> <span class="why">${esc(r.reason)}</span>`), 'files and reasons'));
  }
  if (result.duplicates.length) {
    const one = result.duplicates.length === 1;
    const show = laneKey === 'home' ? ' <button type="button" class="link-btn" data-action="show-needs-attention">Show duplicates</button>' : '';
    body.push(`<p>${result.duplicates.length} ${one ? 'has' : 'have'} the same name, size and date as another staged file. ${one ? 'It is' : 'They are'} staged and marked Duplicate; remove any you added by mistake.${show}</p>`);
  }
  if (result.longPdfs?.length) {
    const one = result.longPdfs.length === 1;
    body.push(`<p>${one ? '1 PDF is' : `${result.longPdfs.length} PDFs are`} ${LONG_PDF_PAGE_THRESHOLD} pages or longer. If ${one ? 'it bundles' : 'they bundle'} multiple recorded instruments, split ${one ? 'it' : 'them'} into one instrument per PDF for best accuracy:</p>`
      + intakeNameList(result.longPdfs.map(item => `<strong>${esc(item.name)}</strong> <span class="why">(${item.pages} pages)</span>`), 'long PDFs'));
  }
  return `<div class="intake-note${problems ? ' intake-note--warn' : ''}">
    <strong class="intake-lead">${lead}</strong>
    ${body.join('')}
    <button type="button" class="intake-dismiss" data-action="dismiss-intake-summary" data-lane="${esc(laneKey)}">Dismiss<span class="rd-sr"> file summary</span></button>
  </div>`;
}

function renderIntakeSummary(lane) {
  const el = document.getElementById(lane.summaryId);
  if (el) el.innerHTML = lane.results.map(result => intakeNoteHtml(result, lane.key)).join('');
}

function dismissIntakeSummary(key) {
  if (!clearIntakeSummary(key)) return;
  focusUploadZone(key === 'additional' ? 'uploadZone2' : 'uploadZone');
}

function clearIntakeSummary(key) {
  const lane = intakeLanes[key];
  if (!lane) return false;
  lane.results = [];
  renderIntakeSummary(lane);
  return true;
}

function resetIntakeView() {
  Object.values(intakeLanes).forEach(lane => { lane.results = []; renderIntakeSummary(lane); });
  queueView.query = '';
  queueView.type = 'all';
  syncQueueControls();
  announce('');
}

function refreshBuildState() {
  const btn = document.getElementById('analyzeBtn');
  if (btn) btn.disabled = intakeLanes.home.pending > 0 || !files.length || Boolean(activeAnalysisRun) || buildStarting;
  updateStageBar();
}

function refreshAddDocsState() {
  const btn = document.getElementById('addDocsBtn');
  if (btn) btn.disabled = intakeLanes.additional.pending > 0 || !additionalFiles.length;
}

function shouldWarnBeforeUnload() {
  if (activeAnalysisRun || buildStarting || highDpiRereadInFlight || hasLiveJobInThisTab()) return true;
  if (conversationHistory.length) return additionalFiles.length > 0 || intakeLanes.additional.pending > 0;
  return files.length > 0 || intakeLanes.home.pending > 0;
}

function hasLiveJobInThisTab() {
  const state = activeJobPollState;
  return Boolean(state && !state.cancelled && !TERMINAL_STATUSES.has(state.lastJob?.status));
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', event => {
    if (!shouldWarnBeforeUnload()) return;
    event.preventDefault();
    event.returnValue = '';
  });
}

function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b/1024).toFixed(1) + ' KB';
  return (b/1048576).toFixed(1) + ' MB';
}

let lastRenderedStageId = 0;
let lastQueueViewKey = '';

function stagedFileTag(f) {
  const rawName = String(f?.name || '').toLowerCase();
  const cleanName = rawName.replace(/\s*\(pp?\s*[^)]*\)\s*$/i, '').trim();
  const type = String(f?.type || '').toLowerCase();
  const ext = (cleanName.match(/\.([a-z0-9]+)$/) || [])[1] || '';
  if (type.includes('pdf') || ext === 'pdf') return { kind: 'pdf', label: 'PDF' };
  if (type.includes('csv') || ext === 'csv') return { kind: 'csv', label: 'CSV' };
  if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
    return { kind: 'img', label: ext === 'jpeg' ? 'JPG' : (ext ? ext.toUpperCase() : 'IMG') };
  }
  return { kind: 'other', label: ext ? ext.toUpperCase().slice(0, 4) : 'FILE' };
}

function renderHomeSubtitle() {
  const el = document.getElementById('homeSubtitle');
  if (!el) return;
  const count = files.length;
  const unread = failedDocumentCount(latestTitleOpinion()?.exportContext?.job?.failedDocuments);
  el.textContent = conversationHistory.some((m, i) => m.role === 'assistant' && (m.kind === 'title-opinion' || i === 1))
    ? `${unread ? 'Analysis finished, but not every document was fully read.' : 'Analysis complete.'} Review the draft opinion below, ask a follow-up, or add documents.`
    : count
      ? `${count} document${count === 1 ? '' : 's'} ready. Review the list, then build the chain of title.`
      : 'Add optional tract context, then stage up to 400 files for one chain-of-title run.';
}

function updateStagedSummary() {
  const count = files.length;
  const setText = (id, text) => { const node = document.getElementById(id); if (node) node.textContent = text; };
  setText('analyzeBtnCount', count ? `(${count})` : '');
  setText('dropSlots', String(count));
  renderHomeSubtitle();
  const totalBytes = files.reduce((sum, f) => sum + (Number(f?.size) || 0), 0);
  setText('stagedBadge', count ? `${count} / ${MAX_FILES} files · ${formatBytes(totalBytes)}` : `0 / ${MAX_FILES} files staged`);
  const badgeEl = document.getElementById('stagedBadge');
  if (badgeEl && badgeEl.classList) badgeEl.classList[count >= MAX_FILES ? 'add' : 'remove']('full');
  const home = document.getElementById('view-home');
  if (home && home.classList) {
    home.classList[count ? 'add' : 'remove']('has-files');
    home.classList[count >= MAX_FILES ? 'add' : 'remove']('is-full');
  }
  updateStageBar();
}

function updateStageBar() {
  const bar = document.getElementById('stageBar');
  const text = document.getElementById('stageBarText');
  const reading = intakeLanes.home.pending > 0;
  const count = files.length;
  const attention = files.filter(f => f.duplicate).length;
  if (bar) bar.hidden = !count && !reading;
  if (bar && bar.classList) bar.classList[reading ? 'add' : 'remove']('is-reading');
  if (text) {
    text.textContent = reading
      ? 'Reading files… Build unlocks when every file is read.'
      : `${plural(count, 'document')} ready${attention ? ` · ${attention} marked Duplicate` : ''}.`;
  }
}

function fileNameHtml(name) {
  const text = String(name || '');
  if (text.length <= 28) return `<span class="fn-start">${esc(text)}</span>`;
  let cut = text.length - 16;
  const before = text.slice(cut - 8, cut);
  const sep = Math.max(before.lastIndexOf(' '), before.lastIndexOf('_'), before.lastIndexOf('-'), before.lastIndexOf('('));
  if (sep >= 0) cut = cut - 8 + sep;
  return `<span class="fn-start">${esc(text.slice(0, cut))}</span><span class="fn-end">${esc(text.slice(cut))}</span>`;
}

const QUEUE_TYPE_LABELS = { pdf: 'PDF', csv: 'CSV', img: 'Images', attention: 'Needs attention' };

function stagedMatchesView(entry) {
  if (queueView.type === 'attention') {
    if (!entry.duplicate) return false;
  } else if (queueView.type !== 'all' && stagedFileTag(entry).kind !== queueView.type) {
    return false;
  }
  return !queueView.query || String(entry.name || '').toLowerCase().includes(queueView.query.toLowerCase());
}

function syncQueueControls() {
  const search = document.getElementById('queueSearch');
  const filter = document.getElementById('queueFilter');
  if (search) search.value = queueView.query;
  if (filter) filter.value = queueView.type;
}

function clearQueueFilter() {
  queueView.query = '';
  queueView.type = 'all';
  syncQueueControls();
  renderFileList();
  announceQueueView();
  const search = document.getElementById('queueSearch');
  if (search && typeof search.focus === 'function') search.focus();
}

function showNeedsAttention() {
  queueView.query = '';
  queueView.type = 'attention';
  syncQueueControls();
  renderFileList();
  announceQueueView();
  const filter = document.getElementById('queueFilter');
  if (filter && typeof filter.focus === 'function') filter.focus();
}

const QUEUE_SEARCH_ANNOUNCE_DELAY_MS = 600;

function announceQueueView(delayMs = 0) {
  cancelQueueViewAnnouncement();
  const speak = () => {
    queueView.announceTimer = null;
    if (!files.length) return;
    const shown = files.filter(stagedMatchesView).length;
    const filtered = Boolean(queueView.query) || queueView.type !== 'all';
    announce(!filtered
      ? `Showing all ${plural(files.length, 'staged file')}.`
      : shown
        ? `Showing ${shown} of ${plural(files.length, 'staged file')}.`
        : `No staged files match this filter. ${plural(files.length, 'file')} staged.`);
  };
  if (delayMs > 0) queueView.announceTimer = setTimeout(speak, delayMs);
  else speak();
}

function cancelQueueViewAnnouncement() {
  if (queueView.announceTimer) clearTimeout(queueView.announceTimer);
  queueView.announceTimer = null;
}

function renderFileList() {
  const el = document.getElementById('fileList');
  const tools = document.getElementById('queueTools');
  if (tools) tools.hidden = !files.length;
  if (!files.length) {
    el.innerHTML = '';
    lastRenderedStageId = 0;
    updateStagedSummary();
    return;
  }
  files.forEach(f => { if (!f.stageId) f.stageId = nextStageId++; });
  const oldRows = typeof el.querySelector === 'function' ? el.querySelector('.q-rows') : null;
  const viewKey = `${queueView.query}|${queueView.type}`;
  const keepScroll = oldRows && viewKey === lastQueueViewKey ? oldRows.scrollTop : 0;
  const techOpen = typeof el.querySelector === 'function' && Boolean(el.querySelector('.q-tech')?.open);
  lastQueueViewKey = viewKey;
  const shown = files.filter(stagedMatchesView);
  const filtered = Boolean(queueView.query) || queueView.type !== 'all';
  const previousMax = lastRenderedStageId;
  lastRenderedStageId = files.reduce((max, f) => Math.max(max, f.stageId), previousMax);
  let newRow = 0;
  const rows = shown.map(f => {
    const tag = stagedFileTag(f);
    const isNew = f.stageId > previousMax;
    return `<div class="file-item${isNew ? ' is-new' : ''}${f.duplicate ? ' is-attn' : ''}" data-stage-id="${f.stageId}" style="--row:${isNew ? Math.min(newRow++, 6) : 0}">
        <span class="file-type file-type--${tag.kind}">${tag.label}</span>
        <span class="file-name" title="${esc(f.name)}">${fileNameHtml(f.name)}</span>
        <span class="file-size">${formatBytes(f.size)}</span>
        <span class="file-status${f.duplicate ? ' file-status--attn' : ''}">${f.duplicate ? 'Duplicate' : 'Staged'}</span>
        <button type="button" class="file-remove" aria-label="Remove ${esc(f.name)}" data-action="remove-staged-file" data-stage-id="${f.stageId}">Remove</button>
      </div>`;
  }).join('');
  const what = [queueView.query ? `matching “${esc(queueView.query)}”` : '', queueView.type !== 'all' ? `· ${QUEUE_TYPE_LABELS[queueView.type] || ''}` : '']
    .filter(Boolean).join(' ');
  const note = filtered
    ? `<div class="q-filter-note"><span>Filtered: showing ${shown.length} of ${files.length} files ${what}</span><button type="button" class="link-btn q-clear" data-action="clear-queue-filter">Clear filter</button></div>`
    : '';
  const list = shown.length
    ? `<div class="staged-head" aria-hidden="true"><span>Type</span><span>Filename</span><span>Size</span><span>Status</span><span>Action</span></div>`
      + `<div class="q-rows" role="region" tabindex="0" aria-label="Staged files">${rows}</div>`
    : `<div class="q-nomatch">No staged files match this filter.</div>`;
  const limitNote = files.length >= MAX_FILES ? ' <span style="color:#b45309">(limit reached)</span>' : '';
  let batchNote = '';
  try {
    const batchCount = buildAdaptiveBatches(files).length;
    if (batchCount) batchNote = `Est. ${batchCount} processing batch${batchCount === 1 ? '' : 'es'} · `;
  } catch {}
  el.innerHTML = note + list
    + `<div class="staged-foot"><span class="file-count">Showing ${shown.length} of ${files.length} staged document${files.length === 1 ? '' : 's'}${limitNote}</span>`
    + `<details class="q-tech"${techOpen ? ' open' : ''}><summary>Technical details</summary><span class="mono">${batchNote}${Math.round(REQUEST_ENVELOPE_SAFE_BYTES / 1_000_000)} MB max per batch · files upload when you build</span></details></div>`;
  if (keepScroll) {
    const newRows = el.querySelector('.q-rows');
    if (newRows) newRows.scrollTop = keepScroll;
  }
  updateStagedSummary();
}

function focusAfterRemoval(selector, fallbackId) {
  const found = selector && typeof document.querySelector === 'function' ? document.querySelector(selector) : null;
  const target = found || document.getElementById(fallbackId);
  if (target && typeof target.focus === 'function') target.focus();
}

function removeStagedFile(stageId) {
  const index = files.findIndex(f => f.stageId === stageId);
  if (index < 0) return;
  const position = files.filter(stagedMatchesView).findIndex(f => f.stageId === stageId);
  const [removed] = files.splice(index, 1);
  markDuplicates(files);
  renderFileList();
  refreshBuildState();
  announce(`Removed ${removed.name}. ${plural(files.length, 'file')} staged.`);
  const visible = files.filter(stagedMatchesView);
  const neighbor = visible[position] || visible[position - 1];
  const selector = neighbor ? `#fileList [data-stage-id="${neighbor.stageId}"] .file-remove` : (files.length ? '#fileList .q-clear' : null);
  focusAfterRemoval(selector, 'uploadZone');
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function splitErrorMessage(msg) {
  const colonIdx = msg.indexOf(':');
  let title = 'Error';
  let detail = msg;
  if (colonIdx > 0 && colonIdx < 40) {
    title = msg.slice(0, colonIdx).trim();
    detail = msg.slice(colonIdx + 1).trim();
  }
  return { title, detail };
}
function showError(msg, actionHtml = '') {
  const { title, detail } = splitErrorMessage(msg);
  document.getElementById('errorBox').innerHTML = `
    <div class="error-msg">
      <strong>${esc(title)}</strong><br>${esc(detail)}${actionHtml || ''}
    </div>`;
  const route = parseRoute();
  if (route.name === 'job') {
    jobActionError = { jobId: route.jobId, text: [title, detail].filter(Boolean).join(' ') };
    renderJobActionError(route.jobId);
  }
}
function clearError() { document.getElementById('errorBox').innerHTML = ''; }

function focusErrorBox() {
  const box = document.getElementById('errorBox');
  if (!box) return;
  const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
  if (typeof box.focus === 'function') box.focus({ preventScroll: true });
}

function jobSetupErrorMessage(err) {
  const next = 'Your files are still staged; try again.';
  if (err?.unexpected) {
    return `Could not start the run: The server did not respond as expected${err.status >= 400 ? ` (HTTP ${err.status})` : ''}. ${next}`;
  }
  if (err?.name === 'TypeError') {
    return `Could not start the run: The server could not be reached. Check your connection. ${next}`;
  }
  const detail = String(err?.message || '').trim().replace(/([^.!?])$/, '$1.');
  return `Could not start the run: ${detail} ${next}`;
}

function markBrowserDriven(run, job) {
  if (run) run.driver = 'browser';
  if (job?.id) saveActiveJob(job, 'browser');
}

const KEEP_OPEN_NOTICE = 'Keep this tab open until the run finishes. Closing this tab pauses the run. Reopen the job to continue.';

function showKeepOpenNotice() {
  document.getElementById('infoBox').innerHTML = `<div class="info-msg">${esc(KEEP_OPEN_NOTICE)}</div>`;
}

function clearKeepOpenNotice() {
  document.getElementById('infoBox').innerHTML = '';
}

const SERVER_SYNTHESIS_NOTICE = KEEP_OPEN_NOTICE;

function showServerSynthesisNotice() {
  showKeepOpenNotice();
}

let lastDisplayedPct = 0;
function updateProgress(pct, status, items) {
  if (pct <= 0) lastDisplayedPct = 0;
  let displayPct = activeProgressTimer && pct < 100
    ? Math.max(pct, Math.round(getProgressFraction(activeProgressTimer) * 100))
    : pct;
  if (pct < 100) displayPct = Math.max(displayPct, lastDisplayedPct);
  lastDisplayedPct = displayPct;
  document.getElementById('progressFill').style.width = displayPct + '%';
  document.getElementById('progressStatus').textContent = status;
  if (activeProgressTimer && pct < 100) {
    setProgressEta(formatEtaRemaining(activeProgressTimer));
  } else if (pct >= 100) {
    setProgressEta('');
  }
  if (items) {
    document.getElementById('progressList').innerHTML = items.map(it => {
      const cls = 'pi' + (it.status === 'done' ? ' done' : it.status === 'active' ? ' active' : '');
      const icon = it.status === 'done'
        ? '✓ '
        : it.status === 'active'
        ? '<span class="spinner"></span>'
        : '○ ';
      return `<div class="${cls}">${icon}${esc(it.label)}</div>`;
    }).join('');
  }
}

async function callBackend(messages, system, options = {}, retryCount = 0) {
  const model = options.model || SYNTHESIS_MODEL;
  const max_tokens = options.max_tokens || SYNTHESIS_MAX_TOKENS;
  const requestId = options.requestId || createRequestId();
  const phase = options.phase || 'unknown';
  const serialized = assertRequestEnvelope(model, max_tokens, system, messages, options.label || `${phase} request`);
  await acquireRequestSlot();
  let response;
  const startedAt = Date.now();
  console.debug(JSON.stringify({
    event: 'client_api_request',
    requestId,
    phase,
    model,
    payloadBytes: serialized.bytes,
    docCount: options.docCount || 0,
    retryCount,
  }));
  try {
    response = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-app-password': appPassword, 'x-request-id': requestId },
      body: serialized.body,
    });
  } catch (networkErr) {
    if (networkErr.message.includes('Failed to fetch')) {
      throw new Error('Network error: Could not reach the server. Check your internet connection and make sure you are using the deployed Cloud Run URL (not a local file). If the problem persists, the server may be temporarily unavailable.');
    }
    throw new Error('Network error: ' + networkErr.message);
  }

  const text = await response.text();
  const elapsedMs = Date.now() - startedAt;
  console.debug(JSON.stringify({
    event: 'client_api_response',
    requestId,
    phase,
    model,
    payloadBytes: serialized.bytes,
    status: response.status,
    elapsedMs,
    retryCount,
  }));
  let data = null;
  function makeBackendError(message, code = null) {
    const err = new Error(message);
    err.status = response.status;
    if (data && typeof data === 'object') err.data = data;
    if (code) err.code = code;
    return err;
  }
  try { data = JSON.parse(text); }
  catch {
    if (response.status === 413) {
      throw makeBackendError('File too large (HTTP 413): This batch exceeds the configured server request limit. The app will retry with smaller batches automatically; if the error persists, scan at 150 DPI or split large PDFs by page range.');
    }
    if (response.status === 504 || response.status === 524) {
      throw makeBackendError('Timeout error (HTTP ' + response.status + '): The server took too long to process this batch. Retrying with smaller batches automatically...');
    }
    if (response.status === 403) {
      throw makeBackendError('Access denied (HTTP 403): Check Cloud Run ingress/IAM settings and confirm this app is available to your users.');
    }
    if (response.status === 401) {
      throw makeBackendError('Incorrect password (HTTP 401): The access password is wrong or was not entered. Please refresh and try again.');
    }
    if (text.toLowerCase().includes('too large') || text.toLowerCase().includes('request en') || text.toLowerCase().includes('payload')) {
      throw makeBackendError('File too large: The document(s) in this batch are too big to send. Try uploading one document at a time, or reduce the file size by scanning at 150 DPI.');
    }
    throw makeBackendError('Unexpected server response (HTTP ' + response.status + '): ' + text.slice(0, 200));
  }

  if (!response.ok || data.error) {
    const errMsg = data.error?.message || data.error || '';
    const lowerErr = String(errMsg).toLowerCase();
    const isKeyAuthError = lowerErr.includes('api key')
      || lowerErr.includes('x-api-key')
      || lowerErr.includes('api_key')
      || lowerErr.includes('authentication_error')
      || lowerErr.includes('invalid_api_key');
    if (response.status === 401 && !isKeyAuthError) {
      throw makeBackendError('Incorrect password (HTTP 401): The access password is wrong or was not entered. Please refresh and try again.');
    }
    if (isKeyAuthError || lowerErr.includes('authentication')) {
      const needsGemini = String(options.model || ABSTRACT_MODEL || '').startsWith('gemini-');
      const keyHint = needsGemini
        ? 'GEMINI_API_KEY (create one at https://aistudio.google.com/apikey)'
        : 'ANTHROPIC_API_KEY';
      throw makeBackendError(`API key error: The model API key is missing or invalid. Check that ${keyHint} is set correctly in Cloud Run environment variables, then redeploy.`);
    }
    if (response.status === 429 || errMsg.includes('rate limit') || errMsg.includes('overloaded')) {
      if (retryCount < MAX_RETRIES) {
        const retryAfterHdr = parseInt(response.headers?.get?.('Retry-After') || '0', 10);
        const isServerLimit = String(errMsg).includes('Wait 60') || response.status === 429 && !errMsg.includes('overloaded');
        const waitMs = retryAfterHdr > 0 ? retryAfterHdr * 1000
          : isServerLimit ? 62000
          : 5000 * (retryCount + 1);
        await sleep(waitMs);
        if (options.run && isAnalysisCanceled(options.run)) throw new Error('Job canceled.');
        return callBackend(messages, system, { ...options, requestId }, retryCount + 1);
      }
      throw makeBackendError('Rate limit reached: Too many requests in a short period. Wait 60 seconds — processing will continue automatically if you retry, or refresh and run a smaller batch first.');
    }
    if (errMsg.includes('credit') || errMsg.includes('balance') || errMsg.includes('billing')) {
      throw makeBackendError('Insufficient API credits: Your Anthropic account is out of credit. Add credit at console.anthropic.com/settings/billing.');
    }
    if (response.status === 504 || response.status === 524 || isTimeoutError({ message: errMsg })) {
      throw makeBackendError('Timeout error (HTTP ' + response.status + '): The server took too long to process this batch. Retrying with smaller batches automatically...');
    }
    if (errMsg.includes('max_tokens') || errMsg.includes('context') || errMsg.includes('too long')) {
      throw makeBackendError('Document too long: This document has too much text to process in one call. Try splitting it into separate files by page range.');
    }
    throw makeBackendError('API error: ' + (errMsg || 'HTTP ' + response.status));
  }

  if (data.stop_reason === 'max_tokens' || data.stop_reason === 'model_context_window_exceeded') {
    throw makeBackendError(`Output truncated: ${options.label || 'The model request'} hit its output limit before finishing, so the partial answer was not used.`, 'output_truncated');
  }
  return data.content?.map(b => b.text || '').join('') || '';
}


function estimateFilePayload(file) {
  if (Array.isArray(file.renderedPages) && file.renderedPages.length) {
    return file.renderedPages.reduce((sum, page) => sum + (page?.data?.length || 0), 0);
  }
  if (file.csvText) return file.csvText.length + 500;
  if (typeof file.data === 'string' && file.data.length) return file.data.length;
  return Math.ceil((file.size || 0) * 1.37);
}

function estimateRequestBytes(model, max_tokens, system, messages) {
  return serializeBackendPayload(model, max_tokens, system, messages).bytes;
}

function formatMegabytes(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

function isTimeoutError(err) {
  const msg = String(err?.message || err || '');
  const name = String(err?.name || '');
  return msg.includes('504')
    || msg.includes('524')
    || msg.includes('Timeout')
    || msg.includes('timeout')
    || msg.includes('aborted')
    || msg.includes('too long to process')
    || msg.includes('Cloud Run request timeout')
    || name.includes('Abort')
    || name.includes('Timeout');
}

const ILLEGIBLE_MARKER_RE = /ILLEGIBLE\s*[-—]\s*VERIFY MANUALLY/i;

function hasKeyIllegibleMarker(text) {
  return globalThis.TitleOpinionChecks.unreadableFields(text).length > 0;
}

function shouldEscalateAbstractText(text, options = {}) {
  const value = String(text || '').trim();
  if (!value) return true;
  if (!options?.isCsv && hasKeyIllegibleMarker(value)) return true;
  return /CONFIDENCE:\s*(low|limited|poor|unclear|uncertain)/i.test(value);
}

async function callAbstractionWithEscalation(messages, options) {
  const { isCsv = false, run = null, ...requestOptions } = options || {};
  if (run && isAnalysisCanceled(run)) return '';
  const initial = await callBackend(messages, ABSTRACT_PROMPT, {
    ...requestOptions,
    run,
    model: ABSTRACT_MODEL,
    max_tokens: ABSTRACT_MAX_TOKENS,
  });
  if (run && isAnalysisCanceled(run)) return '';
  if (!shouldEscalateAbstractText(initial, { isCsv })) return initial;

  try {
    return await callBackend(messages, ABSTRACT_PROMPT, {
      ...requestOptions,
      run,
      model: ABSTRACT_ESCALATION_MODEL,
      max_tokens: ABSTRACT_ESCALATION_MAX_TOKENS,
      phase: `${requestOptions.phase || 'abstraction'}-escalation`,
      label: `${requestOptions.label || 'Abstraction'} escalation`,
    });
  } catch (err) {
    console.warn('Abstraction escalation failed; keeping initial abstract.', err);
    return initial;
  }
}

function maxDocsForPayload(filePayload) {
  if (filePayload > TIMEOUT_SAFE_FILE_BYTES) return 1;
  return MAX_DOCS_PER_BATCH;
}

async function abstractSinglePdfOnTimeout(file, globalStartIdx, run = null) {
  if (run && isAnalysisCanceled(run)) return '';
  await ensureFileData(file);
  if (run && isAnalysisCanceled(run)) return '';
  const source = file.sourceFile || file;
  const parts = await splitPdfIntoEntries(source, 50, TIMEOUT_SPLIT_CHUNK_RAW);
  if (parts.length <= 1) {
    throw new Error(`${file.name}: server timed out and this file could not be split further. Scan at 150 DPI or split by page range manually.`);
  }
  const sections = [];
  for (let i = 0; i < parts.length; i++) {
    if (run && isAnalysisCanceled(run)) return '';
    const part = parts[i];
    const messages = await buildAbstractMessages([part], globalStartIdx);
    const partText = await callAbstractionWithEscalation(messages, {
      phase: 'abstraction-timeout-split',
      docCount: 1,
      label: 'Timeout PDF chunk',
      run,
    });
    const pr = part.pageRange;
    const rangeLabel = pr ? ` (pp ${pr[0]}${pr[1] !== pr[0] ? '-' + pr[1] : ''})` : '';
    sections.push(`[${file.name}${rangeLabel}]\n${partText}`);
  }
  return `DOCUMENT #${globalStartIdx + 1}:\n${sections.join('\n\n')}`;
}

function buildAdaptiveBatches(fileList) {
  const batches = [];
  let current = [];
  let currentPayload = 0;
  let globalStart = 0;

  for (const file of fileList) {
    const filePayload = estimateFilePayload(file);
    const hasRenderedPages = Array.isArray(file.renderedPages) && file.renderedPages.length > 0;
    const oversized = hasRenderedPages || filePayload > LARGE_FILE_BYTES;
    const timeoutRisk = hasRenderedPages || filePayload > TIMEOUT_SAFE_FILE_BYTES;
    const docLimit = maxDocsForPayload(filePayload);

    if ((oversized || timeoutRisk) && !current.length) {
      batches.push({ files: [file], globalStart });
      globalStart += 1;
      continue;
    }

    if (current.length && (
      current.length >= docLimit ||
      current.length >= MAX_DOCS_PER_BATCH ||
      currentPayload + filePayload > MAX_PAYLOAD_BYTES ||
      batchExceedsTimeoutLimit([...current, file])
    )) {
      batches.push({ files: [...current], globalStart });
      globalStart += current.length;
      current = [];
      currentPayload = 0;
    }

    if (oversized || timeoutRisk) {
      batches.push({ files: [file], globalStart });
      globalStart += 1;
      continue;
    }

    current.push(file);
    currentPayload += filePayload;
  }

  if (current.length) batches.push({ files: [...current], globalStart });
  return finalizeBatchesForTimeout(batches);
}

async function runWithConcurrency(taskFns, limit) {
  const executing = new Set();
  let firstError = null;
  let hasError = false;
  for (const fn of taskFns) {
    if (hasError) break;
    const p = Promise.resolve().then(fn).catch(err => {
      if (!hasError) {
        hasError = true;
        firstError = err;
      }
    }).finally(() => executing.delete(p));
    executing.add(p);
    if (executing.size >= limit) await Promise.race(executing);
  }
  await Promise.all(executing);
  if (hasError) throw firstError;
}

async function runDocumentAbstraction(fileList, indexOffset, items, showAllProgress, checkpointLabel = 'initial', jobId = null, run = null) {
  const batches = buildAdaptiveBatches(fileList);
  const results = new Array(batches.length);
  let completedDocs = 0;
  let firstError = null;
  const checkpoint = loadAbstractionCheckpoint(fileList, indexOffset, checkpointLabel);
  const checkpointEntries = new Map((checkpoint?.entries || []).map(entry => [entry.localIndex, entry]));
  let checkpointPersisted = checkpointEntries.size > 0;

  const tasks = batches.map((batch, bi) => async () => {
    if (firstError || (run && isAnalysisCanceled(run))) return;
    const batchFiles = batch.files;
    const globalStart = batch.globalStart + indexOffset;
    const localStart = batch.globalStart;
    const cached = batchFiles.map((_, j) => checkpointEntries.get(localStart + j));
    if (cached.every(Boolean)) {
      results[bi] = cached.map((entry, j) => readingFor(batchFiles[j], globalStart + j, entry.abstract));
      completedDocs += batchFiles.length;
      const totalCompletedDocs = indexOffset + completedDocs;
      activeJobCompletedDocuments = Math.max(activeJobCompletedDocuments, totalCompletedDocs);
      if (run && isAnalysisCanceled(run)) return;
      if (showAllProgress) {
        for (let j = 0; j < batchFiles.length; j++) {
          const itemIdx = localStart + j;
          if (items[itemIdx]) items[itemIdx].status = 'done';
        }
      }
      updateProgress(
        Math.round(Math.min(85, (completedDocs / fileList.length) * 85)),
        `Restored ${completedDocs} of ${fileList.length} abstracts from local checkpoint...`,
        items
      );
      await safePatchAnalysisJob(jobId, {
        status: 'abstracting',
        completedDocuments: totalCompletedDocs,
        failedDocuments: 0,
        currentPhase: `Restored ${completedDocs} of ${fileList.length} abstracts from local checkpoint`,
      });
      return;
    }

    if (showAllProgress) {
      for (let j = 0; j < batchFiles.length; j++) {
        const itemIdx = localStart + j;
        if (items[itemIdx]) items[itemIdx].status = 'active';
      }
    }

    const batchStarted = Date.now();
    try {
      const result = await abstractBatch(batchFiles, globalStart, true, run);
      if (run && isAnalysisCanceled(run)) return;
      const parsed = parseBatchResult(result, batchFiles, globalStart);
      results[bi] = parsed;
      parsed.forEach((abstract, j) => {
        checkpointEntries.set(localStart + j, {
          localIndex: localStart + j,
          filename: abstract.filename,
          abstract: abstract.abstract,
        });
      });
      checkpointPersisted = saveAbstractionCheckpoint(
        checkpoint?.key,
        Array.from(checkpointEntries.values()).sort((a, b) => a.localIndex - b.localIndex)
      ) || checkpointPersisted;
      completedDocs += batchFiles.length;
      const totalCompletedDocs = indexOffset + completedDocs;
      activeJobCompletedDocuments = Math.max(activeJobCompletedDocuments, totalCompletedDocs);
      if (activeProgressTimer?.plan) {
        activeProgressTimer.completedBatchCount += 1;
        activeProgressTimer.actualBatchMs += Date.now() - batchStarted;
      }

      if (run && isAnalysisCanceled(run)) return;
      if (showAllProgress) {
        for (let j = 0; j < batchFiles.length; j++) {
          const itemIdx = localStart + j;
          if (items[itemIdx]) items[itemIdx].status = 'done';
        }
      } else if (items[0]) {
        items[0].status = 'active';
        items[0].label = `Abstracted ${completedDocs} of ${fileList.length} documents (${batches.length} batches, ${ABSTRACT_CONCURRENCY} parallel)...`;
      }

      const pct = Math.round(Math.min(85, (completedDocs / fileList.length) * 85));
      updateProgress(pct, `Abstracted ${completedDocs} of ${fileList.length} documents (${completedDocs}/${fileList.length})...`, items);
      await safePatchAnalysisJob(jobId, {
        status: 'abstracting',
        completedDocuments: totalCompletedDocs,
        failedDocuments: 0,
        currentPhase: `Abstracted ${completedDocs} of ${fileList.length} documents`,
      });
    } catch (e) {
      if (run && isAnalysisCanceled(run)) return;
      firstError = new Error(`Batch failed (${batchFiles.map(f => f.name).join(', ')}): ${e.message}`);
    }
  });

  await runWithConcurrency(tasks, ABSTRACT_CONCURRENCY);
  if (run && isAnalysisCanceled(run)) {
    clearAbstractionCheckpoint(checkpoint?.key);
    return [];
  }
  if (firstError) {
    const savedCount = checkpointEntries.size;
    const resumeHint = checkpointPersisted
      ? `${savedCount} of ${fileList.length} document abstract(s) were saved in this tab; retry this same upload in this tab to skip completed batches and process only the remaining failures. Closing the tab discards them.`
      : `${savedCount} of ${fileList.length} document abstract(s) completed before the failure, but this browser did not allow saving progress for this tab. Keep the tab open and retry smaller batches if needed.`;
    throw new Error(`${firstError.message}. ${resumeHint}`);
  }
  clearAbstractionCheckpoint(checkpoint?.key);
  return results.flat();
}

function compareNullableNumber(a, b) {
  const aMissing = a == null;
  const bMissing = b == null;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return a - b;
}

function groupAbstractsBySourceDocument(abstracts) {
  const groups = [];
  const byKey = new Map();
  for (const item of abstracts || []) {
    const text = item.abstract || item.abstractText || '';
    if (!String(text).trim()) continue;
    const key = item.documentId
      || item.sourceDocumentKey
      || item.sourceFilename
      || item.splitFrom
      || item.filename
      || item.chunkId
      || `doc_${groups.length + 1}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        documentId: item.documentId || null,
        sourceDocumentKey: item.sourceDocumentKey || null,
        filename: item.sourceFilename || item.splitFrom || item.filename || item.originalFilename || key,
        chunks: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.chunks.push(item);
  }

  return groups.map(group => {
    const chunks = [...group.chunks].sort((a, b) => {
      const byOrder = compareNullableNumber(a.chunkOrder, b.chunkOrder);
      if (byOrder !== 0) return byOrder;
      return compareNullableNumber(a.pageStart, b.pageStart);
    });
    if (chunks.length === 1) {
      return {
        filename: group.filename,
        sourceFilename: group.filename,
        sourceDocumentKey: group.sourceDocumentKey,
        documentId: group.documentId,
        chunkIds: chunks.map(chunk => chunk.chunkId).filter(Boolean),
        abstract: chunks[0].abstract || chunks[0].abstractText || '',
      };
    }
    return {
      filename: group.filename,
      sourceFilename: group.filename,
      sourceDocumentKey: group.sourceDocumentKey,
      documentId: group.documentId,
      chunkIds: chunks.map(chunk => chunk.chunkId).filter(Boolean),
      abstract: chunks.map((chunk, index) => {
        const label = chunk.pageStart != null && chunk.pageEnd != null
          ? `Pages ${chunk.pageStart}-${chunk.pageEnd}`
          : `Chunk ${chunk.chunkOrder != null ? chunk.chunkOrder + 1 : index + 1}`;
        return `**${label}:**\n\n${chunk.abstract || chunk.abstractText || ''}`;
      }).join('\n\n'),
    };
  });
}

const SEGMENT_HEADING = /^(?:Segment \d+|Merged) \(Documents /;

function documentHeading(item, index) {
  if (!item.docNumber && SEGMENT_HEADING.test(item.filename)) return `### ${item.filename}`;
  return `### Document ${item.docNumber || index + 1}: ${item.filename}`;
}

function buildAbstractInput(abstracts, tract, ctx, preamble) {
  let input = preamble + '\n\n';
  if (tract) input += `**Subject Tract:** ${tract}\n\n`;
  if (ctx) input += `**Additional Context:** ${ctx}\n\n`;
  input += '---\n\n';
  abstracts.forEach((d, i) => { input += `${documentHeading(d, i)}\n\n${d.abstract}\n\n---\n\n`; });
  return input;
}

async function synthesizeAbstracts(abstracts, tract, ctx, preamble, systemPrompt, run = null) {
  if (run && isAnalysisCanceled(run)) return '';
  const input = buildAbstractInput(abstracts, tract, ctx, preamble);
  const prompt = systemPrompt || SYNTHESIS_PROMPT;
  const isPartialSegment = prompt === PARTIAL_SYNTHESIS_PROMPT;
  const model = isPartialSegment ? SYNTHESIS_PARTIAL_MODEL : SYNTHESIS_MODEL;
  const max_tokens = isPartialSegment ? SYNTHESIS_PARTIAL_MAX_TOKENS : SYNTHESIS_MAX_TOKENS;
  const messages = [{ role: 'user', content: input }];
  const requestBytes = estimateRequestBytes(model, max_tokens, prompt, messages);

  if (requestBytes > REQUEST_ENVELOPE_SAFE_BYTES && abstracts.length > 1) {
    return await synthesizeSplitAndMerge(abstracts, tract, ctx, preamble, prompt, 'safe request budget', run);
  }
  if (requestBytes > REQUEST_ENVELOPE_SAFE_BYTES) {
    throw new Error(`Synthesis request too large: ${(requestBytes / 1024 / 1024).toFixed(1)} MB exceeds the app's safe request budget. Split this document or reduce the source scan size.`);
  }

  try {
    return await callBackend(messages, prompt, {
      run,
      model,
      max_tokens,
      phase: isPartialSegment ? 'synthesis-partial' : 'synthesis',
      docCount: abstracts.length,
      label: isPartialSegment ? 'Partial synthesis request' : 'Synthesis request',
    });
  } catch (e) {
    if (run && isAnalysisCanceled(run)) return '';
    // A context limit is about the input, so smaller halves can finish. Halves already merged once are not split again.
    const overContext = e?.data?.stop_reason === 'model_context_window_exceeded' && !abstracts.some(item => item.merged);
    if (abstracts.length > 1 && (isEnvelopeError(e) || isTimeoutError(e) || overContext)) {
      return await synthesizeSplitAndMerge(abstracts, tract, ctx, preamble, prompt, isTimeoutError(e) ? 'timeout' : overContext ? 'the context limit' : 'request size', run);
    }
    throw e;
  }
}

function isEnvelopeError(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('413') || msg.includes('too large') || msg.includes('Payload') || msg.includes('request budget') || msg.includes('configured server request limit');
}

async function synthesizeSplitAndMerge(abstracts, tract, ctx, preamble, systemPrompt, reason, run = null) {
  if (run && isAnalysisCanceled(run)) return '';
  const mid = Math.ceil(abstracts.length / 2);
  const left = abstracts.slice(0, mid);
  const right = abstracts.slice(mid);
  const leftSummary = await synthesizeAbstracts(
    left,
    tract,
    ctx,
    `${preamble}\n\nThis subset was split automatically because the original synthesis hit ${reason}. Produce a faithful partial chain-of-title segment.`,
    PARTIAL_SYNTHESIS_PROMPT,
    run
  );
  if (run && isAnalysisCanceled(run)) return '';
  const rightSummary = await synthesizeAbstracts(
    right,
    tract,
    ctx,
    `${preamble}\n\nThis subset was split automatically because the original synthesis hit ${reason}. Produce a faithful partial chain-of-title segment.`,
    PARTIAL_SYNTHESIS_PROMPT,
    run
  );
  if (run && isAnalysisCanceled(run)) return '';

  const splitLabel = (docs, offset) => {
    const range = item => (item.docNumber ? [item.docNumber, item.docNumber] : item.filename.match(/\(Documents (\d+)-(\d+)\)$/)?.slice(1));
    const [first, last] = [range(docs[0]), range(docs[docs.length - 1])];
    return first && last
      ? `Merged (Documents ${first[0]}-${last[1]})`
      : `Documents ${offset + 1}-${offset + docs.length} partial synthesis`;
  };
  const mergeAbstracts = [
    { filename: splitLabel(left, 0), abstract: leftSummary, merged: true },
    { filename: splitLabel(right, left.length), abstract: rightSummary, merged: true },
  ];
  return await synthesizeAbstracts(
    mergeAbstracts,
    tract,
    ctx,
    'Merge these partial chain-of-title syntheses into one complete title opinion. Preserve all caveats, gaps, curative requirements, and fractional calculations.',
    systemPrompt,
    run
  );
}

function buildSynthesisChunks(abstracts, tract, ctx, preamble, systemPrompt) {
  const chunks = [];
  let current = [];
  for (const abstract of abstracts) {
    const candidate = [...current, abstract];
    const candidateInput = buildAbstractInput(candidate, tract, ctx, preamble);
    const candidateBytes = estimateRequestBytes(
      SYNTHESIS_MODEL,
      SYNTHESIS_MAX_TOKENS,
      systemPrompt || SYNTHESIS_PROMPT,
      [{ role: 'user', content: candidateInput }]
    );
    if (current.length && (current.length >= SYNTHESIS_CHUNK_SIZE || candidateBytes > REQUEST_ENVELOPE_SAFE_BYTES)) {
      chunks.push(current);
      current = [abstract];
    } else {
      current = candidate;
    }
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// An opinion must cite every document. A reading that conflicts with its source is a warning to check, not a failure.
function withOpinionChecks(result, abstracts) {
  const documents = groupAbstractsBySourceDocument(abstracts);
  const { documentCoverageWarnings, abstractReviewWarnings, unreadableDetailWarnings, opinionConflictWarnings } = globalThis.TitleOpinionChecks;
  const uncited = documentCoverageWarnings(documents, result.finalTitleOpinion);
  return {
    ...result,
    status: uncited.length ? 'partial_failed' : result.status,
    warnings: [...result.warnings, ...abstractReviewWarnings(documents), ...unreadableDetailWarnings(documents), ...uncited, ...opinionConflictWarnings(documents, result.finalTitleOpinion)],
  };
}

async function hierarchicalSynthesis(abstracts, tract, ctx, onProgress, run = null) {
  if (run && isAnalysisCanceled(run)) return '';
  abstracts = groupAbstractsBySourceDocument(abstracts).map((item, index) => ({ ...item, docNumber: index + 1 }));
  const singlePassPreamble = `Below are ${abstracts.length} document abstracts. Synthesize into a complete title opinion.`;
  const dynamicChunks = buildSynthesisChunks(abstracts, tract, ctx, singlePassPreamble, SYNTHESIS_PROMPT);

  if (dynamicChunks.length === 1) {
    return await synthesizeAbstracts(
      abstracts,
      tract,
      ctx,
      singlePassPreamble,
      undefined,
      run
    );
  }

  const segmentSummaries = [];
  let start = 1;
  for (let i = 0; i < dynamicChunks.length; i++) {
    if (run && isAnalysisCanceled(run)) return '';
    const chunk = dynamicChunks[i];
    const end = start + chunk.length - 1;
    onProgress(`Synthesizing segment ${i + 1} of ${dynamicChunks.length} (documents ${start}–${end})...`);
    const summary = await synthesizeAbstracts(
      chunk,
      tract,
      ctx,
      `Below are document abstracts ${start}–${end} of ${abstracts.length}. Produce a partial chain-of-title segment.`,
      PARTIAL_SYNTHESIS_PROMPT,
      run
    );
    if (run && isAnalysisCanceled(run)) return '';
    segmentSummaries.push({ segment: i + 1, start, end, summary });
    start = end + 1;
  }

  if (run && isAnalysisCanceled(run)) return '';
  onProgress('Final synthesis — merging all segments into complete title opinion...');
  return await synthesizeAbstracts(
    segmentSummaries.map(s => ({
      filename: `Segment ${s.segment} (Documents ${s.start}-${s.end})`,
      abstract: s.summary,
    })),
    tract,
    ctx,
    `Below are ${segmentSummaries.length} partial chain-of-title segments covering all ${abstracts.length} documents. Merge them into one complete title opinion.`,
    SYNTHESIS_PROMPT,
    run
  );
}

function normalizeSourceFilename(name) {
  return String(name || '').trim().toLowerCase();
}

async function loadPdfRasterizer() {
  if (typeof window !== 'undefined' && window.__TITLE_ANALYZER_PDF_RASTER__) {
    return window.__TITLE_ANALYZER_PDF_RASTER__;
  }
  if (!pdfRasterModulePromise) {
    pdfRasterModulePromise = import('/pdf-raster.js').catch(err => {
      pdfRasterModulePromise = null;
      throw err;
    });
  }
  return await pdfRasterModulePromise;
}

async function renderPdfToHighDpiPages(file) {
  const source = file?.sourceOriginalFile || file?.sourceFile || file;
  if (!source || typeof source.arrayBuffer !== 'function') {
    throw new Error(`${file?.name || 'PDF'}: original PDF file is no longer available in this browser tab.`);
  }
  const raster = await loadPdfRasterizer();
  const pdfInput = source.type === 'application/pdf'
    ? source
    : new File([await source.arrayBuffer()], source.name || file?.name || 'document.pdf', { type: 'application/pdf' });
  const pages = await raster.prepareDocument(pdfInput);
  if (!Array.isArray(pages) || !pages.length) {
    throw new Error(`${file?.name || 'PDF'}: no page images were produced.`);
  }
  return pages.map(page => ({
    mediaType: page.mediaType,
    data: page.data,
    width: page.width,
    height: page.height,
  }));
}

async function abstractPdfAsHighDpiImages(file, globalStartIdx = 0) {
  const pages = await renderPdfToHighDpiPages(file);
  const renderedEntry = {
    ...file,
    data: null,
    renderedPages: pages,
  };
  const messages = await buildAbstractMessages([renderedEntry], globalStartIdx);
  const requestBytes = estimateRequestBytes(ABSTRACT_MODEL, ABSTRACT_MAX_TOKENS, ABSTRACT_PROMPT, messages);
  if (requestBytes > REQUEST_ENVELOPE_SAFE_BYTES) {
    throw new Error(`${file.name}: rendered high-DPI page images (${formatMegabytes(requestBytes)} MB) exceed the ${formatMegabytes(REQUEST_ENVELOPE_SAFE_BYTES)} MB request limit.`);
  }
  const result = await callBackend(messages, ABSTRACT_PROMPT, {
    model: ABSTRACT_MODEL,
    max_tokens: ABSTRACT_MAX_TOKENS,
    phase: 'abstraction-high-dpi',
    docCount: 1,
    label: `High-DPI page image read (${file.name})`,
  });
  const parsed = parseBatchResult(result, [renderedEntry], globalStartIdx);
  return {
    abstract: parsed[0]?.abstract || '',
    pageCount: pages.length,
    entry: renderedEntry,
  };
}

function findHighDpiRereadCandidates(abstractList, fileList, { includeMissing = false, unreadDocumentIds = new Set() } = {}) {
  const sourcePdfs = [];
  const seenKeys = new Set();
  for (const file of fileList || []) {
    if (!file || !isPdfFile(file)) continue;
    if (!(file.sourceOriginalFile || file.sourceFile || typeof file.arrayBuffer === 'function')) continue;
    const key = file.documentId || file.sourceDocumentKey || file.splitFrom || file.sourceOriginalFile?.name || file.name;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    sourcePdfs.push(file);
  }
  if (!sourcePdfs.length) return [];

  const sourceName = file => normalizeSourceFilename(file.splitFrom || file.sourceOriginalFile?.name || file.name);
  const abstractName = item => normalizeSourceFilename(item.sourceFilename || item.splitFrom || item.filename || item.originalFilename);
  const abstracts = Array.isArray(abstractList) ? abstractList : [];
  const usedIndices = new Set();
  const candidates = [];

  for (const file of sourcePdfs) {
    const fileName = sourceName(file);
    let idx = abstracts.findIndex((item, i) => !usedIndices.has(i) && (
      (item.documentId && file.documentId && item.documentId === file.documentId)
      || (item.sourceDocumentKey && file.sourceDocumentKey && item.sourceDocumentKey === file.sourceDocumentKey)
    ));
    // A file known to be unread has no reading to match, so its name must not tie it to another document's.
    if (idx < 0 && !unreadDocumentIds.has(file.documentId)) {
      // A name only identifies a document when nothing else shares it.
      const sameName = abstracts.flatMap((item, n) => (abstractName(item) === fileName ? [n] : []));
      const filesWithName = sourcePdfs.filter(other => sourceName(other) === fileName).length;
      if (sameName.length > 1 || (sameName.length && filesWithName > 1)) continue;
      idx = sameName.length && !usedIndices.has(sameName[0]) ? sameName[0] : -1;
    }
    if (idx >= 0) {
      usedIndices.add(idx);
      const item = abstracts[idx];
      const text = String(item.abstract || item.abstractText || '');
      if (hasKeyIllegibleMarker(text) || unreadDocumentIds.has(item.documentId)) {
        candidates.push({
          file,
          abstractIndex: idx,
          filename: item.sourceFilename || item.filename || file.name,
        });
      }
    } else if (includeMissing) {
      candidates.push({
        file,
        abstractIndex: -1,
        filename: file.splitFrom || file.sourceOriginalFile?.name || file.name,
      });
    }
  }
  return candidates;
}

function renderHighDpiRereadBar() {
  const bar = document.getElementById('highDpiRereadBar');
  if (!bar) return;
  const opinion = conversationHistory.findLast(m => m.role === 'assistant' && m.kind === 'title-opinion');
  const hasOpinion = opinion && !['complete', 'canceled'].includes(opinion.exportContext?.job?.status);
  const sourceList = lastCompletedSourceFiles.length ? lastCompletedSourceFiles : files;
  const candidates = hasOpinion ? findHighDpiRereadCandidates(documentAbstracts, sourceList) : [];
  if (!candidates.length) {
    bar.innerHTML = '';
    return;
  }
  const count = candidates.length;
  bar.innerHTML = `<div class="info-msg" role="status" style="display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap">
    <span>${count} PDF ${count === 1 ? 'document still has' : 'documents still have'} illegible fields. Re-read ${count === 1 ? 'it' : 'them'} locally at high DPI and rebuild the opinion?</span>
    <button type="button" class="btn-secondary" id="highDpiRereadBtn" data-action="reread-flagged-high-dpi"${highDpiRereadInFlight ? ' disabled' : ''}>${highDpiRereadInFlight ? 'Re-reading at high DPI…' : 'Re-read as high-DPI page images'}</button>
  </div>`;
}

function jobHasHighDpiCandidates(job) {
  if (!job?.id) return false;
  const sourceFiles = sessionSourceFilesByJob.get(job.id);
  if (!Array.isArray(sourceFiles) || !sourceFiles.some(f => isPdfFile(f) && (f.sourceOriginalFile || f.sourceFile || typeof f.arrayBuffer === 'function'))) {
    return false;
  }
  if (failedDocumentCount(job.failedDocuments) > 0 || (job.failedChunks || 0) > 0 || (job.status === 'failed' && jobStoppedPhaseIndex(job) === 1)) {
    return true;
  }
  const cachedAbstracts = sessionAbstractsByJob.get(job.id);
  if (Array.isArray(cachedAbstracts) && cachedAbstracts.length) {
    return findHighDpiRereadCandidates(cachedAbstracts, sourceFiles, { includeMissing: true }).length > 0;
  }
  if (rdLatestJob.jobId === job.id) {
    const opinion = String(rdLatestJob.result?.finalTitleOpinion || '');
    if (ILLEGIBLE_MARKER_RE.test(opinion) || /\|\s*(?:[A-Z-]+\s*,\s*)*ILLEGIBLE(?:\s*,\s*[A-Z-]+)*\s*\|/.test(opinion)) {
      return true;
    }
  }
  return false;
}

async function rereadFlaggedPdfsAsHighDpi() {
  if (highDpiRereadInFlight || activeAnalysisRun || buildStarting) return;
  const opinion = conversationHistory.findLast(m => m.kind === 'title-opinion');
  if (['complete', 'canceled'].includes(opinion?.exportContext?.job?.status)) return;
  const sourceList = lastCompletedSourceFiles.length ? lastCompletedSourceFiles : files;
  const candidates = findHighDpiRereadCandidates(documentAbstracts, sourceList);
  if (!candidates.length) {
    renderHighDpiRereadBar();
    return;
  }
  highDpiRereadInFlight = true;
  renderHighDpiRereadBar();
  clearError();
  const jobId = opinion?.exportContext?.job?.id || activeJobId || getContinuationSourceJobId();
  const run = beginAnalysisRun(jobId);
  const progressSection = document.getElementById('progressSection');
  if (progressSection) progressSection.style.display = 'block';
  try {
    let currentJobData = null;
    if (jobId) {
      const current = await fetchApiJson(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'GET', headers: getJobHeaders() }, isJobPayloadFor(jobId));
      if (current.kind !== 'ok') throw new Error('Could not verify the job status before re-reading.');
      currentJobData = current.data.job;
      if (['complete', 'canceled'].includes(currentJobData.status)) {
        if (opinion?.exportContext?.job?.id === jobId) opinion.exportContext.job.status = currentJobData.status;
        return;
      }
    }
    for (let i = 0; i < candidates.length; i++) {
      if (isAnalysisCanceled(run)) return;
      const candidate = candidates[i];
      updateProgress(
        Math.round(10 + (i / candidates.length) * 70),
        `Re-reading ${candidate.filename} at high DPI (${i + 1} of ${candidates.length})...`,
        null
      );
      const reread = await abstractPdfAsHighDpiImages(candidate.file, candidate.abstractIndex >= 0 ? candidate.abstractIndex : 0);
      if (isAnalysisCanceled(run)) return;
      documentAbstracts[candidate.abstractIndex] = {
        ...documentAbstracts[candidate.abstractIndex],
        abstract: reread.abstract,
      };
    }
    if (jobId) sessionAbstractsByJob.set(jobId, documentAbstracts.slice());
    // Use the job's own details, even when blank: the form may already hold another job's draft.
    const tract = (jobId ? currentJobData.subjectTract : document.getElementById('tractDescription')?.value) || '';
    const ctx = (jobId ? currentJobData.contextNotes : document.getElementById('contextNotes')?.value) || '';
    updateProgress(88, 'Re-synthesizing chain of title after high-DPI re-read...', null);
    const synthesis = await hierarchicalSynthesis(documentAbstracts, tract, ctx, status => {
      updateProgress(92, status, null);
    }, run);
    if (isAnalysisCanceled(run)) return;
    const priorOpinion = conversationHistory.findLast((m, i) => m.role === 'assistant' && (m.kind === 'title-opinion' || i === 1));
    const priorExport = priorOpinion?.exportContext || null;
    // Documents only left out of the earlier opinion were read, so this new opinion covers them.
    const priorFailedDocs = markPartlyRead(unreadInOpinion(priorOpinion), documentAbstracts);
    const priorWarnings = Array.isArray(priorExport?.result?.warnings)
      // The checks below run again on the new opinion.
      ? priorExport.result.warnings.filter(w => !String(w).startsWith('synthesis_driver:') && !DOCUMENT_CHECK_WARNING.test(String(w)))
      : [];
    const missingDocsCount = Math.max(
      priorFailedDocs.length,
      Number(priorExport?.job?.failedDocuments) || 0,
      Number(priorExport?.failedDocuments) || 0,
      Number(currentJobData?.failedDocuments) || 0,
    );
    const isPartial = missingDocsCount > 0;
    const totalDocs = sourceList.length || documentAbstracts.length;
    const completedDocs = completedDocumentsForJob(documentAbstracts.length, totalDocs);
    let exportResult = withOpinionChecks({
      status: isPartial ? 'partial_failed' : 'complete',
      finalTitleOpinion: synthesis,
      warnings: isPartial
        ? (priorWarnings.length ? priorWarnings : [`${missingDocsCount} document abstract(s) excluded due to abstraction failure.`])
        : [],
      failedDocuments: isPartial ? priorFailedDocs : [],
      readDocumentIds: [...(sessionReadDocumentsByJob.get(jobId) || [])],
      modelUsed: SYNTHESIS_MODEL,
      synthesisDriver: 'browser',
    }, documentAbstracts);
    let savedResultOk = false;
    if (jobId) {
      const jobTotalDocs = Number(currentJobData?.totalDocuments) || totalDocs;
      const reopened = await reopenJobForBrowserResult(jobId, currentJobData?.status);
      if (reopened === false) showError('This opinion was not saved because the job changed during the re-read. Export it as a PDF before leaving this page.');
      const saved = reopened === false ? null : await saveBrowserResultOrWarn(jobId, exportResult);
      savedResultOk = Boolean(saved);
      if (saved) exportResult = saved;
      const unreadCount = Math.max(missingDocsCount, exportResult.failedDocuments.length);
      if (savedResultOk) await applyReopenedCounts(jobId, reopened, Math.min(completedDocs, jobTotalDocs - unreadCount), unreadCount, jobTotalDocs);
      else await restoreJobAfterFailedSave(jobId, reopened);
    }
    const synthesisInput = buildAbstractInput(
      documentAbstracts,
      tract,
      ctx,
      `Below are ${documentAbstracts.length} document abstracts. Synthesize into a complete title opinion.`
    );
    // A follow-up that finished meanwhile can have moved the opinion.
    const replaceAt = conversationHistory.indexOf(priorOpinion);
    if (replaceAt > 0 && conversationHistory[replaceAt - 1]?.role === 'user') {
      conversationHistory[replaceAt - 1].content = synthesisInput;
    }
    const nextOpinionMsg = {
      role: 'assistant',
      content: synthesis,
      kind: 'title-opinion',
      sourceJobId: savedResultOk ? jobId : null,
      exportContext: homeRunExportContext(jobId, tract, totalDocs, completedDocs, missingDocsCount, { ...exportResult, status: savedResultOk ? exportResult.status : null }),
    };
    if (replaceAt >= 0) conversationHistory[replaceAt] = nextOpinionMsg;
    else conversationHistory.push(nextOpinionMsg);
    updateProgress(100, 'High-DPI re-read complete.', null);
    renderResults();
  } catch (err) {
    if (!isAnalysisCanceled(run)) showError('High-DPI re-read failed: ' + err.message);
  } finally {
    highDpiRereadInFlight = false;
    if (progressSection) progressSection.style.display = 'none';
    endAnalysisRun(run);
    renderHighDpiRereadBar();
  }
}

async function reopenJobForBrowserResult(jobId, status) {
  if (status !== 'failed' && status !== 'partial_failed') return null;
  const patched = await safePatchAnalysisJob(jobId, {
    status: 'synthesizing',
    expectedStatus: status,
    currentPhase: 'Re-synthesizing after high-DPI page read',
  });
  // Another tab may have pressed Retry. Saving over that run would leave its pages unread with nothing to read them.
  return patched?.status === 'synthesizing' ? { previousStatus: status } : false;
}

async function applyReopenedCounts(jobId, reopened, completedDocs, failedCount, totalDocs) {
  if (!reopened) return;
  const completedDocuments = Math.min(completedDocs, Math.max(0, Number(totalDocs) || 0));
  await safePatchAnalysisJob(jobId, { completedDocuments, failedDocuments: failedDocumentsForJob(failedCount, completedDocuments, totalDocs) });
}

async function restoreJobAfterFailedSave(jobId, reopened) {
  if (!reopened) return;
  await safePatchAnalysisJob(jobId, {
    status: reopened.previousStatus,
    currentPhase: 'High-DPI re-read result was not saved',
  });
}

const JOB_CHANGED_MESSAGE = 'The job changed during the re-read, so nothing was saved. Reload it and try again.';

async function rereadJobPdfsAsHighDpi(job) {
  if (!job?.id || job.status === 'complete' || highDpiRereadInFlight || actionInFlight || activeAnalysisRun || buildStarting) return;
  const sourceFiles = sessionSourceFilesByJob.get(job.id) || [];
  if (!sourceFiles.length) return;
  highDpiRereadInFlight = true;
  actionInFlight = true;
  const buttons = document.querySelectorAll('#jobActions button');
  buttons.forEach(b => { b.disabled = true; });
  jobActionError = { jobId: null, text: '' };
  renderJobActionError(job.id);
  try {
    const cached = sessionAbstractsByJob.get(job.id) || [];
    const writtenInBrowser = rdLatestJob.jobId === job.id && isBrowserResult(rdLatestJob.result);
    // The server never receives browser readings, so its list is older than this tab's after a browser run.
    let usesTabReadings = Boolean(cached.length && writtenInBrowser);
    const rawAbstracts = usesTabReadings
      ? cached
      : await fetchServerAbstracts(job.id).catch(() => { usesTabReadings = true; return cached; });
    const mergedAbstracts = groupAbstractsBySourceDocument(rawAbstracts);
    const serverStatus = await fetchServerAbstractionStatus(job.id).then(data => data || {}, err => {
      throw Object.assign(new Error('Could not check which pages are unread. Try again in a moment.'), { status: err?.status });
    });
    if (serverStatus.job?.status && serverStatus.job.status !== job.status) throw new Error(JOB_CHANGED_MESSAGE);
    const failedChunks = unreadParts(serverStatus.status).filter(part => !(part.neverRead && readInThisTab(part, mergedAbstracts)));
    // What this tab read counts only while its readings are the ones in use.
    const readHere = new Set(usesTabReadings ? sessionReadDocumentsByJob.get(job.id) : []);
    // A browser-written opinion can leave out documents the server has no record of.
    const unreadInResult = writtenInBrowser ? failedDocumentList(rdLatestJob.result.failedDocuments) : [];
    const unread = new Map(unreadDocumentsFrom([...failedChunks, ...unreadInResult])
      .filter(doc => !readHere.has(doc.documentId)).map(doc => [unreadKey(doc), doc]));
    // Read in this tab, but the opinion that used the reading could not be saved.
    const unsavedReadings = unreadInResult.filter(doc => doc.documentId && readHere.has(doc.documentId)).length;
    let unnamedUnread = writtenInBrowser ? Math.max(0, failedDocumentCount(job.failedDocuments) - unread.size - unsavedReadings) : 0;
    const unreadDocumentIds = new Set(unread.keys());
    const candidates = findHighDpiRereadCandidates(mergedAbstracts, sourceFiles, { includeMissing: true, unreadDocumentIds });
    if (!candidates.length && !unsavedReadings) {
      jobActionError = { jobId: job.id, text: 'No illegible or failed PDF documents were found to re-read.' };
      renderJobActionError(job.id);
      return;
    }
    for (const candidate of candidates) {
      const idx = candidate.abstractIndex >= 0 ? candidate.abstractIndex : mergedAbstracts.length;
      const reading = await abstractPdfAsHighDpiImages(candidate.file, idx);
      if (!reading.abstract.trim()) continue;
      const documentId = mergedAbstracts[candidate.abstractIndex]?.documentId || candidate.file.documentId || null;
      const updatedEntry = {
        filename: candidate.filename,
        sourceFilename: candidate.filename,
        sourceDocumentKey: candidate.file.sourceDocumentKey || null,
        documentId,
        abstract: reading.abstract,
      };
      if (candidate.abstractIndex >= 0) {
        mergedAbstracts[candidate.abstractIndex] = { ...mergedAbstracts[candidate.abstractIndex], ...updatedEntry };
      } else {
        mergedAbstracts.push(updatedEntry);
      }
      if (!unread.delete(documentId) && candidate.abstractIndex < 0) unnamedUnread = Math.max(0, unnamedUnread - 1);
      if (documentId) readHere.add(documentId);
    }
    sessionAbstractsByJob.set(job.id, mergedAbstracts.slice());
    sessionReadDocumentsByJob.set(job.id, readHere);
    const homeOpinion = latestTitleOpinion();
    const onHomePage = homeOpinion?.exportContext?.job?.id === job.id;
    if (onHomePage || isHomeRunJob(job.id)) {
      documentAbstracts = mergedAbstracts.slice();
    }
    const tract = job.subjectTract || job.tractDescription || '';
    const ctx = job.contextNotes || '';
    const synthesis = await hierarchicalSynthesis(mergedAbstracts, tract, ctx, () => {});
    const totalDocs = job.totalDocuments || sourceFiles.length || mergedAbstracts.length;
    const countUnread = documents => {
      const partlyRead = documents.filter(doc => doc.partlyRead).length;
      const failed = Math.max(0, totalDocs - mergedAbstracts.length, documents.length + unnamedUnread);
      return { partlyRead, failed, neverRead: failed - partlyRead, completed: completedDocumentsForJob(mergedAbstracts.length - partlyRead, totalDocs) };
    };
    const failedDocuments = markPartlyRead([...unread.values()], mergedAbstracts);
    const { partlyRead, neverRead, failed } = countUnread(failedDocuments);
    const reopened = await reopenJobForBrowserResult(job.id, job.status);
    if (reopened === false) throw new Error(JOB_CHANGED_MESSAGE);
    let result = withOpinionChecks({
      status: failed ? 'partial_failed' : 'complete',
      finalTitleOpinion: synthesis,
      warnings: [
        ...(neverRead ? [`${neverRead} document(s) failed and were omitted from browser synthesis.`] : []),
        ...(partlyRead ? [`${partlyRead} document(s) could not be fully read; the unread pages were omitted from browser synthesis.`] : []),
      ],
      failedDocuments,
      readDocumentIds: [...readHere],
      modelUsed: SYNTHESIS_MODEL,
      synthesisDriver: 'browser',
    }, mergedAbstracts);
    try {
      result = await saveBrowserJobResult(job.id, result);
    } catch (err) {
      await restoreJobAfterFailedSave(job.id, reopened);
      throw err;
    }
    const saved = countUnread(result.failedDocuments);
    await applyReopenedCounts(job.id, reopened, saved.completed, saved.failed, totalDocs);
    // A follow-up that finished meanwhile can have moved the opinion.
    const homeOpinionIndex = conversationHistory.indexOf(homeOpinion);
    if (onHomePage && homeOpinionIndex >= 0) {
      // Otherwise the home page keeps the older opinion, and questions or added documents build on it.
      const question = conversationHistory[homeOpinionIndex - 1];
      if (question?.role === 'user' && question.kind === 'analysis-input') {
        question.content = buildAbstractInput(mergedAbstracts, tract, ctx, `Below are ${mergedAbstracts.length} document abstracts. Synthesize into a complete title opinion.`);
      }
      conversationHistory[homeOpinionIndex] = {
        role: 'assistant',
        content: synthesis,
        kind: 'title-opinion',
        sourceJobId: job.id,
        exportContext: homeRunExportContext(job.id, tract, totalDocs, saved.completed, saved.failed, result, saved.neverRead),
      };
      renderResults();
    }
    if (isCurrentJobRoute(job.id)) {
      await loadJobView(job.id);
    }
  } catch (err) {
    if (Number(err?.status) === 401) handleUnauthorized('high-dpi-reread');
    jobActionError = { jobId: job.id, text: `Could not re-read PDFs at high DPI: ${err.message}` };
    renderJobActionError(job.id);
  } finally {
    highDpiRereadInFlight = false;
    actionInFlight = false;
    buttons.forEach(b => { b.disabled = false; });
  }
}

async function retryFailedWithHighDpiImages() {
  if (highDpiRereadInFlight || activeAnalysisRun || buildStarting) return;
  const ctx = lastFailedAbstractionContext;
  if (!ctx?.files?.length) return;
  highDpiRereadInFlight = true;
  const btn = document.getElementById('highDpiRetryBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Rendering high-DPI pages…';
  }
  try {
    const preparedFiles = [];
    for (const entry of ctx.files) {
      if (isPdfFile(entry) && (entry.sourceOriginalFile || entry.sourceFile)) {
        const pages = await renderPdfToHighDpiPages(entry);
        preparedFiles.push({
          ...entry,
          data: null,
          renderedPages: pages,
        });
      } else {
        preparedFiles.push(entry);
      }
    }
    lastFailedAbstractionContext = null;
    if (ctx.mode === 'additional') {
      additionalFiles = preparedFiles;
      highDpiRereadInFlight = false;
      return await analyzeAdditional({ skipDurableUpload: true });
    }
    files = preparedFiles;
    highDpiRereadInFlight = false;
    return await runStagedAnalysis(preparedFiles, { skipDurableUpload: true });
  } catch (err) {
    showError('High-DPI page rendering failed: ' + err.message);
  } finally {
    highDpiRereadInFlight = false;
    const currentBtn = document.getElementById('highDpiRetryBtn');
    if (currentBtn) {
      currentBtn.disabled = false;
      currentBtn.textContent = 'Re-read as high-DPI page images';
    }
  }
}

async function buildAbstractMessages(batchFiles, globalStartIdx) {
  const content = [];
  const csvFiles = [];

  for (const file of batchFiles) {
    if (Array.isArray(file.renderedPages) && file.renderedPages.length) {
      for (const page of file.renderedPages) {
        if (!page?.data || !page?.mediaType) {
          throw new Error(`${file.name}: missing rendered page image data.`);
        }
        content.push({ type: 'image', source: { type: 'base64', media_type: page.mediaType, data: page.data } });
      }
      continue;
    }
    await ensureFileData(file);
    if (isCsvFile(file)) {
      csvFiles.push(file);
    } else if (isPdfFile(file)) {
      if (typeof file.data !== 'string' || !file.data.length) {
        throw new Error(`${file.name}: missing PDF data — remove and re-upload.`);
      }
      content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data } });
    } else if (isImageFile(file)) {
      if (typeof file.data !== 'string' || !file.data.length) {
        throw new Error(`${file.name}: missing image data — remove and re-upload.`);
      }
      content.push({ type: 'image', source: { type: 'base64', media_type: file.type, data: file.data } });
    } else {
      throw new Error(`${file.name}: unsupported file type (${file.type || 'unknown'}). Use PDF, image, or CSV.`);
    }
  }

  const docList = batchFiles.map((f, i) => {
    const label = Array.isArray(f.renderedPages) && f.renderedPages.length ? `${f.name} (rendered pages)` : f.name;
    return `Document #${globalStartIdx + i + 1} (${label})`;
  }).join(', ');
  let textPrompt = 'Abstract each of the following documents in order: ' + docList + '. Label each section clearly as DOCUMENT #' + (globalStartIdx + 1) + ':, DOCUMENT #' + (globalStartIdx + 2) + ':, etc. Extract every relevant fact. Do not guess at anything illegible.';
  if (batchFiles.some(f => Array.isArray(f.renderedPages) && f.renderedPages.length)) {
    textPrompt += ' Rendered page images are provided in page order for high-DPI reading.';
  }
  if (batchFiles.some(f => f.splitFrom || /\(pp\s+\d+/i.test(f.name))) {
    textPrompt += ' Some files are consecutive page ranges from the same original PDF (names include pp X-Y). Abstract each part fully; note they belong to the same source document.';
  }

  if (csvFiles.length > 0) {
    csvFiles.forEach(function(f) {
      var docNum = globalStartIdx + batchFiles.indexOf(f) + 1;
      textPrompt += '\n\nDOCUMENT #' + docNum + ' (' + f.name + ') - CSV DATA:\n' + f.csvText + '\n\nAbstract this CSV as a structured ownership or lease record. Identify all owners, interests, fractions, and any other relevant title information.';
    });
  }

  content.push({ type: 'text', text: textPrompt });
  return [{ role: 'user', content }];
}

async function abstractBatch(batchFiles, globalStartIdx, allowSplit = true, run = null) {
  if (!batchFiles.length || (run && isAnalysisCanceled(run))) return '';

  const isRenderedBatch = batchFiles.length === 1 && Array.isArray(batchFiles[0].renderedPages) && batchFiles[0].renderedPages.length > 0;

  if (allowSplit && batchExceedsTimeoutLimit(batchFiles)) {
    if (batchFiles.length > 1) {
      const mid = Math.ceil(batchFiles.length / 2);
      const part1 = await abstractBatch(batchFiles.slice(0, mid), globalStartIdx, true, run);
      if (run && isAnalysisCanceled(run)) return '';
      const part2 = await abstractBatch(batchFiles.slice(mid), globalStartIdx + mid, true, run);
      return part1 + '\n\n' + part2;
    }
    if (batchFiles.length === 1 && isPdfFile(batchFiles[0]) && !isRenderedBatch) {
      return await abstractSinglePdfOnTimeout(batchFiles[0], globalStartIdx, run);
    }
  }

  const messages = await buildAbstractMessages(batchFiles, globalStartIdx);
  if (run && isAnalysisCanceled(run)) return '';
  const requestBytes = estimateRequestBytes(ABSTRACT_MODEL, ABSTRACT_MAX_TOKENS, ABSTRACT_PROMPT, messages);

  if (requestBytes > REQUEST_ENVELOPE_SAFE_BYTES) {
    if (allowSplit && batchFiles.length > 1) {
      const mid = Math.ceil(batchFiles.length / 2);
      const part1 = await abstractBatch(batchFiles.slice(0, mid), globalStartIdx, true, run);
      if (run && isAnalysisCanceled(run)) return '';
      const part2 = await abstractBatch(batchFiles.slice(mid), globalStartIdx + mid, true, run);
      return part1 + '\n\n' + part2;
    }
    if (allowSplit && batchFiles.length === 1 && isPdfFile(batchFiles[0]) && !isRenderedBatch) {
      return await abstractSinglePdfOnTimeout(batchFiles[0], globalStartIdx, run);
    }
    const names = batchFiles.map(f => f.name).join(', ');
    throw new Error(`File too large: ${names} (${formatMegabytes(requestBytes)} MB) exceeds the app's safe ${formatMegabytes(REQUEST_ENVELOPE_SAFE_BYTES)} MB request budget. Scan at 150 DPI black and white or split into about 10-page sections.`);
  }

  try {
    const startedAt = Date.now();
    const result = await callAbstractionWithEscalation(messages, {
      phase: 'abstraction',
      docCount: batchFiles.length,
      label: 'Abstraction batch',
      isCsv: batchFiles.length > 0 && batchFiles.every(isCsvFile),
      run,
    });
    recordBatchLatency(batchFiles, Date.now() - startedAt);
    return result;
  } catch (e) {
    if (run && isAnalysisCanceled(run)) return '';
    const splittable = allowSplit && (e.message.includes('413') || e.message.includes('too large') || e.message.includes('Payload') || isTimeoutError(e) || e.code === 'output_truncated');
    if (splittable && batchFiles.length > 1) {
      const mid = Math.ceil(batchFiles.length / 2);
      const part1 = await abstractBatch(batchFiles.slice(0, mid), globalStartIdx, true, run);
      if (run && isAnalysisCanceled(run)) return '';
      const part2 = await abstractBatch(batchFiles.slice(mid), globalStartIdx + mid, true, run);
      return part1 + '\n\n' + part2;
    }
    if (allowSplit && batchFiles.length === 1 && isPdfFile(batchFiles[0]) && !isRenderedBatch && (isEnvelopeError(e) || isTimeoutError(e))) {
      return await abstractSinglePdfOnTimeout(batchFiles[0], globalStartIdx, run);
    }
    throw e;
  }
}

function batchHeaderPattern(docNum) {
  return `(?:^|(?<=\\n))[ \\t]*(?:#{1,6}[ \\t]*)?(?:\\*\\*|__)?DOCUMENT\\s*#${docNum}(?!\\d)`
    + `(?=[ \\t]*(?:\\([^)\\n]*\\))?[ \\t]*(?:\\*\\*|__)?[ \\t]*(?::|\\r?\\n|$))`;
}

function readingFor(f, chunkOrder, abstract) {
  const pageRange = f.pageRange || [];
  return {
    filename: f.name,
    sourceFilename: f.splitFrom || f.sourceOriginalFile?.name || f.name,
    sourceDocumentKey: f.documentId || f.sourceDocumentKey || null,
    documentId: f.documentId || null,
    chunkId: f.chunkId || null,
    chunkOrder,
    pageStart: pageRange[0] || null,
    pageEnd: pageRange[1] || null,
    splitFrom: f.splitFrom || null,
    abstract,
  };
}

function parseBatchResult(result, batchFiles, globalStartIdx) {
  const trimmed = String(result || '').trim();
  const missing = [];
  const parsed = batchFiles.map((f, j) => {
    const docNum = globalStartIdx + j + 1;
    const nextDocNum = docNum + 1;
    const regex = new RegExp(`${batchHeaderPattern(docNum)}\\s*:?([\\s\\S]*?)(?=\\n${batchHeaderPattern(nextDocNum)}|$)`, 'i');
    const match = trimmed.match(regex);
    let abstract = '';
    if (match) {
      abstract = match[1].trim();
    } else if (batchFiles.length === 1) {
      abstract = trimmed;
    }
    if (!abstract) missing.push(f.name);
    return readingFor(f, globalStartIdx + j, abstract);
  });
  if (missing.length) {
    throw new Error(`The model response had no usable DOCUMENT section for ${missing.join(', ')}.`);
  }
  return parsed;
}

async function analyze() {
  if (!files.length || intakeLanes.home.pending > 0 || buildStarting || activeAnalysisRun) return;
  return runStagedAnalysis(files.slice());
}

async function runStagedAnalysis(files, runOptions = {}) {
  buildEpoch += 1;
  const epoch = buildEpoch;
  const isStale = () => epoch !== buildEpoch;
  clearError();
  prepareHomeForAnalysisRun();
  renderResumeNotice(null);
  clearSavedJob();
  buildStarting = true;
  refreshBuildState();
  document.getElementById('uploadSection').style.display = 'none';
  document.getElementById('progressSection').style.display = 'block';

  const tract = document.getElementById('tractDescription').value;
  const ctx = document.getElementById('contextNotes').value;
  const hasRenderedPages = files.some(f => Array.isArray(f.renderedPages) && f.renderedPages.length);
  const skipDurableUpload = Boolean(runOptions.skipDurableUpload || hasRenderedPages);

  let job;
  try {
    job = await createAnalysisJob({
      subjectTract: tract,
      contextNotes: ctx,
      totalDocuments: files.length,
    }, isStale);
  } catch (e) {
    if (isStale()) return;
    buildStarting = false;
    if (e?.status === 401) handleUnauthorized('build');
    showError(e?.status === 401 ? 'Enter the access password to start the run. Your files are still staged.' : jobSetupErrorMessage(e));
    document.getElementById('progressSection').style.display = 'none';
    document.getElementById('uploadSection').style.display = 'block';
    refreshBuildState();
    focusErrorBox();
    return;
  }
  if (!job) return;
  buildStarting = false;
  sessionSourceFilesByJob.set(job.id, files.slice());
  lastCompletedSourceFiles = files.slice();

  const run = beginAnalysisRun(job.id);
  saveActiveJob(job, 'browser');
  try {
  updateProgress(0, skipDurableUpload ? 'Preparing high-DPI page images...' : 'Checking durable file storage...', null);
  const uploadRegistration = skipDurableUpload
    ? { durable: false }
    : await registerJobUploads(job.id, files).catch(err => ({
      durable: false,
      warning: durableUploadWarning(err.message),
    }));
  if (isAnalysisCanceled(run)) return;
  if (uploadRegistration.warning) {
    showError(uploadRegistration.warning);
  } else if (uploadRegistration.durable) {
    run.driver = 'server';
    saveActiveJob(job, 'server');
    updateProgress(8, 'Durable uploads complete; starting browser-driven analysis...', null);
    if (job?.id) {
      try {
        navigate(`#/job/${encodeURIComponent(job.id)}`);
      } catch (err) {
        console.warn('Could not navigate to durable job view', err);
      }
    }
  }

  const showAllProgress = files.length <= 50;
  const items = showAllProgress
    ? [...files.map(f => ({ label: f.name, status: 'pending' })), { label: 'Synthesize chain of title & ownership', status: 'pending' }]
    : [{ label: `Abstracting ${files.length} documents...`, status: 'pending' }, { label: 'Synthesize chain of title & ownership', status: 'pending' }];

  documentAbstracts = [];

  activeProgressTimer = createProgressTimer(files, files.length);
  setProgressEta(formatInitialEstimate(activeProgressTimer));
  updateProgress(0, `Starting analysis of ${files.length} document${files.length === 1 ? '' : 's'}...`, items);
  let usedServerAbstraction = false;
  let serverAbstractionFailedCount = 0;
  let unreadDocuments = [];
  let readHereIds = [];

  if (uploadRegistration.durable) {
    try {
      const serverAbstraction = await runServerDocumentAbstraction(job.id, files, items, run);
      if (isAnalysisCanceled(run)) return;
      documentAbstracts = groupAbstractsBySourceDocument(serverAbstraction.abstracts);
      sessionAbstractsByJob.set(job.id, documentAbstracts.slice());
      usedServerAbstraction = true;
      serverAbstractionFailedCount = serverAbstraction.unreadCount;
      unreadDocuments = serverAbstraction.unreadDocuments;
    } catch (serverErr) {
      if (isAnalysisCanceled(run)) return;
      if (!serverErr.browserFallback) return showServerRunUnconfirmed(job.id, serverErr);
      showError(`Server-side abstraction unavailable (${serverErr.message}); falling back to browser abstraction. Keep this tab open until the run finishes.`);
      markBrowserDriven(run, job);
    }
  }

  if (!usedServerAbstraction) {
    await safePatchAnalysisJob(job.id, {
      status: 'abstracting',
      completedDocuments: 0,
      failedDocuments: 0,
      currentPhase: `Starting analysis of ${files.length} document${files.length === 1 ? '' : 's'}`,
    });

    try {
      const readings = await runDocumentAbstraction(files, 0, items, showAllProgress, 'initial', job.id, run);
      if (isAnalysisCanceled(run)) return;
      const settled = settleBrowserReadings(job.id, files, readings);
      documentAbstracts = settled.abstracts;
      unreadDocuments = settled.unreadDocuments;
      serverAbstractionFailedCount = unreadDocuments.length;
      readHereIds = settled.readIds;
      sessionAbstractsByJob.set(job.id, documentAbstracts.slice());
      sessionReadDocumentsByJob.set(job.id, new Set(readHereIds));
    } catch (e) {
      if (isAnalysisCanceled(run)) return;
      const completedOnFailure = completedDocumentsForJob(activeJobCompletedDocuments, files.length);
      await safePatchAnalysisJob(job.id, {
        status: 'failed',
        completedDocuments: completedOnFailure,
        failedDocuments: failedDocumentsForJob(files.length - completedOnFailure, completedOnFailure, files.length),
        currentPhase: 'abstracting',
        errorMessage: e.message,
      });
      const hasRetryablePdf = files.some(f => isPdfFile(f) && (f.sourceOriginalFile || f.sourceFile));
      if (hasRetryablePdf && !hasRenderedPages) {
        lastFailedAbstractionContext = { mode: 'home', files: files.slice(), priorAbstracts: [] };
        showError(
          e.message,
          '<div style="margin-top:.55rem"><button type="button" class="btn-secondary" id="highDpiRetryBtn" data-action="retry-failed-high-dpi">Re-read as high-DPI page images</button></div>'
        );
      } else {
        lastFailedAbstractionContext = null;
        showError(e.message);
      }
      clearProgressTimer();
      stopJobPolling();
      document.getElementById('progressSection').style.display = 'none';
      document.getElementById('uploadSection').style.display = 'block';
      document.getElementById('analyzeBtn').disabled = false;
      refreshJobViewIfCurrent(job.id);
      return;
    }
  }

  if (isAnalysisCanceled(run)) return;

  if (activeProgressTimer) activeProgressTimer.phase = 'synthesis';
  items[items.length - 1].status = 'active';
  updateProgress(88, 'Synthesizing chain of title and final ownership...', items);
  const completedForSynth = completedDocumentsForJob(documentAbstracts.length, files.length);
  const failedForSynth = failedDocumentsForJob(serverAbstractionFailedCount, completedForSynth, files.length);
  const synthesisInput = buildAbstractInput(
    documentAbstracts,
    tract,
    ctx,
    `Below are ${files.length} document abstracts. Synthesize into a complete title opinion.`
  );

  try {
    let synthesis = null;
    let usedServerSynthesis = false;
    let exportResult = null;
    if (usedServerAbstraction) {
      try {
        const serverResult = await runServerSynthesis(job.id, files.length, items, (pct, label) => {
          updateProgress(pct, label, items);
        }, run);
        synthesis = serverResult.result.finalTitleOpinion;
        exportResult = serverResult.result;
        usedServerSynthesis = true;
        if (serverResult.result.warnings?.length) {
          showError(`Server synthesis completed with warnings: ${serverResult.result.warnings.slice(0, 3).join('; ')}.`);
        }
      } catch (serverErr) {
        if (isAnalysisCanceled(run)) return;
        if (!serverErr.browserFallback) return showServerRunUnconfirmed(job.id, serverErr);
        showError(`Server-side synthesis unavailable (${serverErr.message}); falling back to browser synthesis. Keep this tab open until the run finishes.`);
        markBrowserDriven(run, job);
      }
    }
    if (isAnalysisCanceled(run)) return;
    if (!usedServerSynthesis) {
      await safePatchAnalysisJob(job.id, {
        status: 'synthesizing',
        completedDocuments: completedDocumentsForJob(documentAbstracts.length, files.length),
        failedDocuments: failedForSynth,
        currentPhase: 'Synthesizing chain of title and final ownership',
      });
      let synthStep = 0;
      const synthSteps = Math.max(1, Math.ceil(documentAbstracts.length / SYNTHESIS_CHUNK_SIZE) + 1);
      synthesis = await hierarchicalSynthesis(documentAbstracts, tract, ctx, status => {
        if (isAnalysisCanceled(run)) return;
        synthStep += 1;
        if (activeProgressTimer) activeProgressTimer.synthesisStep = synthStep;
        const pct = 88 + Math.round((synthStep / synthSteps) * 10);
        updateProgress(Math.min(99, pct), status, items);
        safePatchAnalysisJob(job.id, {
          status: 'synthesizing',
          completedDocuments: completedForSynth,
          failedDocuments: failedForSynth,
          currentPhase: status,
        });
      }, run);
    }
    if (isAnalysisCanceled(run)) return;
    items[items.length - 1].status = 'done';
    updateProgress(100, `Analysis complete — ${documentAbstracts.length} document abstracts synthesized${serverAbstractionFailedCount ? ` (${serverAbstractionFailedCount} not fully read)` : ''}`, items);
    if (!usedServerSynthesis) {
      const browserResultStatus = serverAbstractionFailedCount ? 'partial_failed' : 'complete';
      exportResult = {
        status: browserResultStatus,
        finalTitleOpinion: synthesis,
        warnings: serverAbstractionFailedCount
          ? [`${serverAbstractionFailedCount} document(s) could not be fully read; the unread pages were omitted from browser synthesis.`]
          : [],
        failedDocuments: markPartlyRead(unreadDocuments, documentAbstracts),
        readDocumentIds: readHereIds,
        modelUsed: SYNTHESIS_MODEL,
        synthesisDriver: 'browser',
      };
      exportResult = withOpinionChecks(exportResult, documentAbstracts);
      exportResult = await saveBrowserResultOrWarn(job.id, exportResult) || { ...exportResult, status: null };
    }
    if (isAnalysisCanceled(run)) return;
    clearProgressTimer();
    stopJobPolling();
    refreshJobViewIfCurrent(job.id);
    files.forEach(freeFileMemory);
    conversationHistory = [
      { role: 'user', content: synthesisInput, displayText: `Analyzed ${files.length} document(s)`, kind: 'analysis-input' },
      {
        role: 'assistant', content: synthesis, kind: 'title-opinion', sourceJobId: usedServerSynthesis ? job.id : null,
        exportContext: homeRunExportContext(job.id, tract, files.length, completedDocumentsForJob(documentAbstracts.length, files.length), serverAbstractionFailedCount, exportResult),
      },
    ];
    setTimeout(() => {
      if (isAnalysisCanceled(run) || isStale()) return;
      document.getElementById('progressSection').style.display = 'none';
      renderResults();
      document.getElementById('followupSection').style.display = 'block';
    }, 600);
  } catch (e) {
    if (isAnalysisCanceled(run)) return;
    await safePatchAnalysisJob(job.id, {
      status: 'failed',
      completedDocuments: completedForSynth,
      failedDocuments: failedDocumentsForJob(serverAbstractionFailedCount || Math.max(0, files.length - documentAbstracts.length), completedForSynth, files.length),
      currentPhase: 'synthesizing',
      errorMessage: e.message,
    });
    showError('Synthesis failed: ' + e.message);
    clearProgressTimer();
    stopJobPolling();
    document.getElementById('progressSection').style.display = 'none';
    document.getElementById('uploadSection').style.display = 'block';
    document.getElementById('analyzeBtn').disabled = false;
    refreshJobViewIfCurrent(job.id);
  }
  } finally {
    endAnalysisRun(run);
  }
}

function followupLimitations(result) {
  const byId = new Map();
  (result?.failedDocuments || []).forEach((d, i) => {
    const name = d?.filename || d?.originalFilename || d?.name;
    if (!name) return;
    const id = d?.documentId || d?.chunkId || d?.id || `idx:${i}`;
    const prev = byId.get(id);
    byId.set(id, {
      name,
      documentId: d?.documentId || d?.id || d?.chunkId || null,
      partlyRead: Boolean(prev?.partlyRead || d?.partlyRead),
      docNumber: prev?.docNumber || (Number.isInteger(d?.docNumber) && d.docNumber > 0 ? d.docNumber : null),
    });
  });
  const entries = [...byId.values()];
  const missingNames = new Set(entries.filter(e => !e.partlyRead).map(e => e.name));
  const partlyNames = new Set(entries.filter(e => e.partlyRead).map(e => e.name));
  const colliding = new Set([...missingNames].filter(name => partlyNames.has(name)));
  const format = entry => {
    if (!colliding.has(entry.name)) return entry.name;
    if (entry.partlyRead) {
      return entry.docNumber ? `${entry.name} (Doc ${entry.docNumber})` : `${entry.name} (${entry.documentId || 'partly read upload'})`;
    }
    return `${entry.name} (${entry.documentId ? `omitted upload ${entry.documentId}` : 'omitted upload'})`;
  };
  const missing = [...new Set(entries.filter(e => !e.partlyRead).map(format))];
  const partlyRead = [...new Set(entries.filter(e => e.partlyRead).map(format))];
  const lines = [
    ...(missing.length ? [`Documents not reflected in this opinion: ${missing.join(', ')}.`] : []),
    ...(partlyRead.length ? [`Documents with some pages not read: ${partlyRead.join(', ')}.`] : []),
    ...(result?.warnings || []).map(String).filter(w => !w.startsWith('synthesis_driver:')),
  ];
  // Long lists must not crowd the opinion out of the request.
  const budget = Math.min(20_000, Math.floor(REQUEST_ENVELOPE_SAFE_BYTES / 10));
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > budget) {
      kept.push(`${line.slice(0, Math.max(0, budget - used))}… (list cut short; the opinion page shows every limit)`);
      break;
    }
    kept.push(line);
    used += line.length;
  }
  return kept.length
    ? `## Known Limits Of This Opinion\n\n${kept.map(line => `- ${line}`).join('\n')}\n\nSay so when one of these limits affects the answer.\n\n`
    : '';
}

function buildFollowupMessages(question, titleOpinionOverride = null, priorPairs = null, resultOverride = null) {
  const limitations = followupLimitations(resultOverride || latestTitleOpinion()?.exportContext?.result);
  const titleOpinion = titleOpinionOverride || conversationHistory
    .slice()
    .reverse()
    .find(m => m.role === 'assistant' && (m.kind === 'title-opinion' || !m.kind))?.content || '';
  // An answer about an earlier opinion could repeat what the current one corrected.
  const followupOnly = Array.isArray(priorPairs)
    ? priorPairs.filter(pair => !askedAboutEarlierOpinion(pair, titleOpinion)).flatMap(pair => ([
        { role: 'user', content: pair.question, kind: 'followup' },
        { role: 'assistant', content: pair.answer, kind: 'followup' },
      ])).filter(m => typeof m.content === 'string')
    : conversationHistory
        .slice(Math.max(2, conversationHistory.findLastIndex(m => m.role === 'assistant' && m.kind === 'title-opinion') + 1), -1)
        .filter(m => m.kind === 'followup' && typeof m.content === 'string' && !askedAboutEarlierOpinion(m, titleOpinion));
  for (let turns = FOLLOWUP_HISTORY_TURNS; turns >= 0; turns--) {
    const recent = turns === 0 ? [] : followupOnly.slice(-turns * 2);
    const recentText = recent.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n');
    const content = `Use the completed title opinion below to answer the landman's follow-up question. Do not rely on the original raw document abstracts unless they are quoted in the title opinion. If the answer requires checking source documents, say so clearly.\n\n## Completed Title Opinion\n\n${titleOpinion}\n\n${recentText ? `## Recent Follow-up Context\n\n${recentText}\n\n` : ''}${limitations}## Follow-up Question\n\n${question}`;
    const messages = [{ role: 'user', content }];
    if (estimateRequestBytes(SYNTHESIS_MODEL, SYNTHESIS_MAX_TOKENS, SYNTHESIS_PROMPT, messages) <= REQUEST_ENVELOPE_SAFE_BYTES) {
      return messages;
    }
  }
  let keepChars = Math.min(titleOpinion.length, Math.max(0, REQUEST_ENVELOPE_SAFE_BYTES - 100_000));
  while (keepChars > 0) {
    const trimmedOpinion = titleOpinion.slice(0, keepChars);
    const messages = [{
      role: 'user',
      content: `Use this truncated title opinion to answer the follow-up. If the truncation removes facts needed to answer safely, ask the user to rerun or narrow the question.\n\n## Title Opinion\n\n${trimmedOpinion}\n\n${limitations}## Follow-up Question\n\n${question}`,
    }];
    if (estimateRequestBytes(SYNTHESIS_MODEL, SYNTHESIS_MAX_TOKENS, SYNTHESIS_PROMPT, messages) <= REQUEST_ENVELOPE_SAFE_BYTES) {
      return messages;
    }
    keepChars = Math.floor(keepChars * 0.75);
  }
  return [{
    role: 'user',
    content: `The prior title opinion is too large to include safely in this follow-up request. Ask the user to narrow the question or rerun a smaller analysis.\n\n${limitations}## Follow-up Question\n\n${question}`,
  }];
}

let followupTurnQueue = Promise.resolve();

const followupPendingQuestions = new Set();
const followupFailuresByHistory = new WeakMap();

function renderFollowupAskButton() {
  const btn = document.getElementById('followupAskBtn');
  if (!btn) return;
  const busy = followupPendingQuestions.size > 0;
  btn.disabled = busy;
  btn.textContent = busy ? 'Asking…' : 'Ask';
}

function askFollowup(questionOverride) {
  const input = document.getElementById('followupInput');
  const q = (typeof questionOverride === 'string' ? questionOverride : input.value).trim();
  if (!q || followupPendingQuestions.has(q)) return;
  if (typeof questionOverride !== 'string') input.value = '';
  clearError();
  const history = conversationHistory;
  const failures = followupFailuresByHistory.get(history);
  if (failures) followupFailuresByHistory.set(history, failures.filter(f => f.question !== q));
  followupPendingQuestions.add(q);
  renderFollowupAskButton();
  const turn = followupTurnQueue.then(() => runFollowupTurn(q, history)).finally(() => {
    followupPendingQuestions.delete(q);
    renderFollowupAskButton();
  });
  followupTurnQueue = turn.catch(() => {});
  return turn;
}

async function runFollowupTurn(q, history) {
  if (conversationHistory !== history) return;
  const currentOpinionHash = () => {
    const opinion = latestTitleOpinion();
    return opinion ? rdHash(opinion.content) : null;
  };
  const question = { role: 'user', content: q, kind: 'followup', opinionHash: currentOpinionHash(), pending: true };
  history.push(question);
  renderResults();
  try {
    const serverJobId = history
      .slice()
      .reverse()
      .find(m => m.role === 'assistant' && m.kind === 'title-opinion')?.sourceJobId || null;
    let reply;
    if (serverJobId) {
      try {
        const response = await askServerFollowup(serverJobId, q);
        reply = response?.followup?.answer || '';
        if (response?.truncationWarning) {
          showError(response.truncationWarning);
        }
      } catch (serverErr) {
        if (serverErr?.status === 503) {
          showError(`Server follow-up unavailable (${serverErr.message}); using browser fallback.`);
          // A re-read may have replaced the opinion while the server was answering.
          question.opinionHash = currentOpinionHash();
          reply = await callBackend(buildFollowupMessages(q), SYNTHESIS_PROMPT, {
            model: SYNTHESIS_MODEL,
            max_tokens: SYNTHESIS_MAX_TOKENS,
            phase: 'followup',
            docCount: documentAbstracts.length,
            label: 'Follow-up request',
          });
        } else {
          throw serverErr;
        }
      }
    } else {
      reply = await callBackend(buildFollowupMessages(q), SYNTHESIS_PROMPT, {
        model: SYNTHESIS_MODEL,
        max_tokens: SYNTHESIS_MAX_TOKENS,
        phase: 'followup',
        docCount: documentAbstracts.length,
        label: 'Follow-up request',
      });
    }
    if (conversationHistory !== history) return;
    delete question.pending;
    if (typeof reply !== 'string' || !reply.trim()) {
      const at = history.indexOf(question);
      if (at !== -1) history.splice(at, 1);
      const failures = followupFailuresByHistory.get(history) || [];
      failures.push({ question: q, message: FOLLOWUP_EMPTY_MESSAGE });
      followupFailuresByHistory.set(history, failures);
    } else {
      // Documents may have been added meanwhile, so the end of the history can belong to a newer opinion.
      history.splice(history.indexOf(question) + 1, 0, { role: 'assistant', content: reply, kind: 'followup', opinionHash: question.opinionHash });
    }
  } catch (e) {
    if (conversationHistory !== history) return;
    console.warn('Follow-up failed', e);
    if (Number(e?.status) === 401) handleUnauthorized('followup');
    delete question.pending;
    const at = history.indexOf(question);
    if (at !== -1) history.splice(at, 1);
    const failures = followupFailuresByHistory.get(history) || [];
    failures.push({ question: q, message: homeFollowupFailureMessage(e) });
    followupFailuresByHistory.set(history, failures);
  }
  renderResults();
  revealLatestFollowup(document.getElementById('results'));
  const said = document.getElementById('followupStatus');
  if (said && conversationHistory === history) {
    const failure = (followupFailuresByHistory.get(history) || []).find(f => f.question === q);
    said.textContent = history.includes(question) && !failure ? 'Answer ready.' : (failure ? failure.message : 'The follow-up failed. Try asking again.');
  }
}

function homeFollowupFailureMessage(err) {
  const status = Number(err && err.status) || 0;
  if (status === 401) return 'The access password is needed again. Enter it, then ask again.';
  const network = !status && (err instanceof TypeError || err?.name === 'AbortError' || /network|fetch/i.test(String(err?.message || '')));
  const kind = network ? 'network' : (status === 404 ? 'not_found' : 'server');
  return `The answer could not be loaded. ${apiFailureSentence({ kind, status, data: err && isJsonObject(err.data) ? err.data : null }, 'answer the question')}`;
}

function renderResults() {
  const resultsEl = document.getElementById('results');
  let latestOpinion = -1;
  conversationHistory.forEach((m, i) => {
    if (m.role === 'assistant' && (m.kind === 'title-opinion' || i === 1) && typeof m.content === 'string') latestOpinion = i;
  });
  let animateRoot = false;
  const rawOpen = rdRawIsOpen(resultsEl);
  let opinionAbove = '';
  resultsEl.innerHTML = conversationHistory.map((m, i) => {
    if (m.role === 'assistant') {
      if (m.kind === 'title-opinion') opinionAbove = m.content;
      let noticeHtml = '';
      if (i === latestOpinion) {
        const { job, result } = m.exportContext || {};
        if (job && result) noticeHtml = rdNoticeBlock(rdCompletenessNotices(job, result), rdDocumentsAnalyzedLine(job, result), 'homeIncompleteTitle');
        const parsed = parseTitleOpinion(m.content);
        if (parsed.ok) {
          const animate = rdShouldAnimate(`tab:${i}:${rdHash(m.content)}`);
          animateRoot = animateRoot || animate;
          return noticeHtml + renderResultsDashboard(parsed, m.content, { animate, askInputId: 'followupInput', rawOpen });
        }
      }
      return `${noticeHtml}<div class="analysis-card">
        <div class="analysis-label">◈ Title Opinion Analysis</div>
        ${i === 1 ? '<div class="verify-note"><strong>⚠ Verify before relying on this:</strong> Cross-check every fact against the source documents. The AI may misread fractions or miss reservations. This is a research aid, not a legal opinion.</div>' : ''}
        <div class="ac">${md(m.content)}</div>
      </div>`;
    }
    if (m.role === 'user' && i > 1) {
      const txt = m.displayText || (typeof m.content === 'string' ? m.content : '');
      if (!txt) return '';
      return `<div class="q-card">${m.kind === 'analysis-input' ? esc(txt) : `Q: ${esc(txt)}${askedAboutEarlierOpinion(m, opinionAbove) ? EARLIER_OPINION_NOTE : ''}`}</div>${m.pending ? '<p class="followup-pending"><span class="spinner" aria-hidden="true"></span>Working on the answer…</p>' : ''}`;
    }
    return '';
  }).join('') + (followupFailuresByHistory.get(conversationHistory) || []).map((f, i) => `
    <div class="followup-card followup-card--error"><div class="q-card">Q: ${esc(f.question)}</div>
      <p class="followup-error">${esc(f.message)} <button class="btn-secondary" type="button" data-followup-retry="${i}">Ask again</button></p></div>`).join('');
  resultsEl.onclick = e => {
    const retry = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-followup-retry]') : null;
    if (!retry) return rdHandleClick(e);
    const failure = (followupFailuresByHistory.get(conversationHistory) || [])[Number(retry.getAttribute('data-followup-retry'))];
    if (failure) askFollowup(failure.question);
  };
  resultsEl.oninput = rdHandleInput;
  if (animateRoot) rdAnimateCounts(resultsEl);
  renderHighDpiRereadBar();
  renderHomeSubtitle();
}

function md(text) {
  let h = esc(String(text ?? '').replace(/\r\n?/g, '\n'));
  h = h.replace(/(^|\n)((?:[ \t]*\|[^\n]*\|[ \t]*(?:\n|$))+)/g, (match, lead, block, offset) => {
    const rows = block.trim().split('\n');
    let bodyStart = 1;
    if (rows[1] && /^\|?[\s\-\|:]+\|?$/.test(rows[1].trim())) bodyStart = 2;
    const headers = rows[0].split('|').map(c => c.trim()).filter(c => c);
    const thead = '<tr>' + headers.map(h => `<th scope="col">${h}</th>`).join('') + '</tr>';
    const tbody = rows.slice(bodyStart).map(r => {
      const cells = r.split('|').map(c => c.trim()).filter((c,i,a) => !(i===0&&c==='') && !(i===a.length-1&&c===''));
      return '<tr>' + cells.map(c => `<td>${c}</td>`).join('') + '</tr>';
    }).join('');
    const headings = h.slice(0, offset).match(/^#{1,3} .+$/gm);
    const caption = headings ? headings[headings.length - 1].replace(/^#+ /, '').replace(/\*\*/g, '').trim() : 'Table';
    return `${lead}\n\n<table><caption class="rd-sr">${caption || 'Table'}</caption>${thead}${tbody}</table>\n\n`;
  });
  h = h.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  h = h.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  h = h.replace(/^# (.+)$/gm, '<h2>$1</h2>');
  h = h.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(?:^[-*•] .+(?:\n|$))+/gm, match => {
    const items = match.trim().split('\n').map(l => `<li>${l.replace(/^[-*•] /,'')}</li>`).join('');
    return `<ul>${items}</ul>`;
  });
  h = h.split(/\n[ \t]*\n/).map(b => {
    b = b.trim();
    if (!b) return '';
    if (/^<(h[23]|ul|table)/.test(b)) return b;
    return `<p>${b.replace(/\n/g,'<br>')}</p>`;
  }).filter(Boolean).join('\n');
  return h;
}

let addDocsListenersBound = false;

function showAddDocs() {
  document.getElementById('addDocsSection').style.display = 'block';
  document.getElementById('followupSection').style.display = 'none';
  if (addDocsListenersBound) return;
  addDocsListenersBound = true;
  const zone2 = document.getElementById('uploadZone2');
  ['dragenter','dragover'].forEach(evt => zone2.addEventListener(evt, e => { e.preventDefault(); e.stopPropagation(); zone2.classList.add('drag'); }));
  ['dragleave','drop'].forEach(evt => zone2.addEventListener(evt, e => { e.preventDefault(); e.stopPropagation(); zone2.classList.remove('drag'); }));
  zone2.addEventListener('drop', e => { handleAdditionalFiles(Array.from(e.dataTransfer.files)); });
  document.getElementById('fileInput2').addEventListener('change', e => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    handleAdditionalFiles(picked);
  });
}

function hideAddDocs() {
  document.getElementById('addDocsSection').style.display = 'none';
  document.getElementById('followupSection').style.display = 'block';
  additionalFiles = [];
  clearIntakeSummary('additional');
  document.getElementById('fileList2').innerHTML = '';
  if (conversationHistory.length) renderResults();
  refreshAddDocsState();
}

let additionalFiles = [];

function handleAdditionalFiles(newFiles) {
  return queueIntake(intakeLanes.additional, newFiles);
}

function renderAdditionalFileList() {
  const el = document.getElementById('fileList2');
  if (!additionalFiles.length) { el.innerHTML = ''; return; }
  additionalFiles.forEach(f => { if (!f.stageId) f.stageId = nextStageId++; });
  const count = additionalFiles.length;
  const limitNote = count >= MAX_FILES ? ' <span style="color:#b45309">(limit reached)</span>' : '';
  el.innerHTML = `<div class="file-count" style="margin-top:.6rem">${count} of ${MAX_FILES} additional document${count !== 1 ? 's' : ''} ready${limitNote}</div>`
    + `<div class="add-rows">${additionalFiles.map(f => {
      const tag = stagedFileTag(f);
      return `<div class="file-item" data-stage-id="${f.stageId}">
        <span class="file-type file-type--${tag.kind}">${tag.label}</span>
        <span class="file-name" title="${esc(f.name)}">${fileNameHtml(f.name)}</span>
        ${f.duplicate ? '<span class="file-status file-status--attn">Duplicate</span>' : ''}
        <span class="file-size">${formatBytes(f.size)}</span>
        <button type="button" class="file-remove" aria-label="Remove ${esc(f.name)}" data-action="remove-additional-file" data-stage-id="${f.stageId}">Remove</button>
      </div>`;
    }).join('')}</div>`;
}

function removeAdditionalFile(stageId) {
  const index = additionalFiles.findIndex(f => f.stageId === stageId);
  if (index < 0) return;
  const [removed] = additionalFiles.splice(index, 1);
  markDuplicates(additionalFiles);
  renderAdditionalFileList();
  refreshAddDocsState();
  announce(`Removed ${removed.name}. ${plural(additionalFiles.length, 'additional file')} ready.`);
  const neighbor = additionalFiles[index] || additionalFiles[index - 1];
  focusAfterRemoval(neighbor ? `#fileList2 [data-stage-id="${neighbor.stageId}"] .file-remove` : null, 'uploadZone2');
}

async function analyzeAdditional(additionalOptions = {}) {
  if (!additionalFiles.length || intakeLanes.additional.pending > 0 || buildStarting || activeAnalysisRun) return;
  if (highDpiRereadInFlight) {
    showError('Wait for the high-DPI re-read to finish, then add these documents.');
    return;
  }
  buildEpoch += 1;
  const epoch = buildEpoch;
  const isStale = () => epoch !== buildEpoch;
  clearError();
  prepareHomeForAnalysisRun();
  buildStarting = true;
  refreshBuildState();
  document.getElementById('addDocsBtn').disabled = true;

  document.getElementById('addDocsSection').style.display = 'none';
  document.getElementById('progressSection').style.display = 'block';

  const sourceJobId = getContinuationSourceJobId();
  const newFiles = additionalFiles.slice();
  const hasRenderedPages = newFiles.some(f => Array.isArray(f.renderedPages) && f.renderedPages.length);
  const skipDurableUpload = Boolean(additionalOptions.skipDurableUpload || hasRenderedPages);

  const showAllProgress = newFiles.length <= 50;
  const items = showAllProgress
    ? [...newFiles.map(f => ({ label: f.name, status: 'pending' })), { label: 'Update chain of title with all documents', status: 'pending' }]
    : [{ label: `Abstracting ${newFiles.length} additional documents...`, status: 'pending' }, { label: 'Update chain of title with all documents', status: 'pending' }];

  let job;
  let tract;
  let ctx;
  let priorAbstracts;
  let priorCount;
  let totalAfter;
  let earlierUnread;
  let unreadExtra; // Earlier unread documents with no reading at all; partly read ones are already in priorCount.
  // A browser-written opinion has no source job on the server, so sourceJobId can be an older job than the one shown.
  const earlierJobId = latestTitleOpinion()?.exportContext?.job?.id || sourceJobId;
  let earlierUnreadDocuments = unreadInOpinion(latestTitleOpinion(), sessionReadDocumentsByJob.get(earlierJobId));
  // Re-read since that opinion was written, which only happens when the re-read's own opinion could not be saved.
  const rereadSince = unreadInOpinion(latestTitleOpinion()).length - earlierUnreadDocuments.length;
  const copyEarlierJob = Boolean(!skipDurableUpload && sourceJobId && canImportFromServer() && !sessionReadDocumentsByJob.get(earlierJobId)?.size);
  try {
    priorAbstracts = await resolvePriorAbstractsForContinuation();
    if (isStale()) return;
    priorCount = priorAbstracts.length;
    const earlierJob = latestTitleOpinion()?.exportContext?.job;
    const scope = await scopeForContinuation(earlierJobId);
    if (isStale()) return;
    ({ tract, ctx } = scope);
    earlierUnread = Math.max(0, (earlierJob ? failedDocumentCount(earlierJob.failedDocuments) : scope.unread) - rereadSince);
    const earlierTotal = Number(earlierJob?.totalDocuments) || scope.total;
    // Without a record of how many had no reading, the earlier total is the best evidence.
    unreadExtra = Math.min(earlierUnread, Number.isInteger(earlierJob?.whollyUnread) && !rereadSince
      ? earlierJob.whollyUnread
      : (earlierTotal ? Math.max(0, earlierTotal - priorCount) : earlierUnread));
    totalAfter = priorCount + newFiles.length + unreadExtra;
    job = await createAnalysisJob({
      subjectTract: tract,
      contextNotes: ctx,
      // Earlier unread documents must not push a job that would otherwise fit over the limit.
      totalDocuments: Math.max(priorCount + newFiles.length, Math.min(totalAfter, JOB_DOCUMENT_LIMIT)),
    }, isStale);
  } catch (e) {
    if (isStale()) return;
    buildStarting = false;
    if (e?.status === 401) handleUnauthorized('additional');
    showError(e?.status === 401 ? 'Enter the access password to start the run. Your files are still staged.' : jobSetupErrorMessage(e));
    document.getElementById('progressSection').style.display = 'none';
    document.getElementById('addDocsSection').style.display = 'block';
    document.getElementById('addDocsBtn').disabled = false;
    refreshBuildState();
    focusErrorBox();
    return;
  }
  if (!job) return;
  buildStarting = false;

  const priorSourceFiles = sessionSourceFilesByJob.get(earlierJobId) || lastCompletedSourceFiles || [];
  let combinedSourceFiles = [...priorSourceFiles, ...newFiles];
  sessionSourceFilesByJob.set(job.id, combinedSourceFiles);
  lastCompletedSourceFiles = combinedSourceFiles;

  const run = beginAnalysisRun(job.id);
  saveActiveJob(job, 'browser');
  try {
  updateProgress(0, skipDurableUpload ? 'Preparing high-DPI page images...' : 'Checking durable file storage...', null);
  let importedContinuation = false;
  let chunkOrderOffset = 0;
  if (copyEarlierJob) {
    try {
      const imported = await importContinuationAbstracts(job.id, sourceJobId, newFiles.length);
      importedContinuation = (imported.imported || 0) > 0;
      const newId = item => (imported.documentIds?.[item.documentId] ? { ...item, documentId: imported.documentIds[item.documentId] } : item);
      priorAbstracts = priorAbstracts.map(newId);
      earlierUnreadDocuments = earlierUnreadDocuments.map(newId);
      combinedSourceFiles = [...priorSourceFiles.map(newId), ...newFiles];
      sessionSourceFilesByJob.set(job.id, combinedSourceFiles);
      lastCompletedSourceFiles = combinedSourceFiles;
      if (importedContinuation) {
        const extra = Number.isInteger(imported.carriedDocuments) ? imported.carriedDocuments : unreadExtra;
        totalAfter = Number.isInteger(imported.totalDocuments) ? imported.totalDocuments : totalAfter + extra - unreadExtra;
        unreadExtra = extra;
        earlierUnread = Math.max(earlierUnread, imported.unreadDocuments || 0);
      }
      chunkOrderOffset = Number.isInteger(imported.nextChunkOrder)
        ? imported.nextChunkOrder
        : (imported.imported || 0);
    } catch (importErr) {
      showError(`Could not import prior job abstracts (${importErr.message}); combining in-browser for synthesis.`);
    }
  }
  // Without the earlier readings on the server, its worker would write an opinion from the new files alone.
  const serverHasEverything = importedContinuation || (!sourceJobId && !priorCount);
  const uploadRegistration = skipDurableUpload || !serverHasEverything
    ? { durable: false, warning: skipDurableUpload ? '' : 'This run stays in the browser because the earlier documents are not on the server. Keep this tab open until it finishes.' }
    : await registerJobUploads(job.id, newFiles, { chunkOrderOffset }).catch(err => ({
      durable: false,
      warning: durableUploadWarning(err.message),
    }));
  if (isAnalysisCanceled(run)) return;
  if (uploadRegistration.warning) {
    showError(uploadRegistration.warning);
  } else if (uploadRegistration.durable) {
    run.driver = 'server';
    saveActiveJob(job, 'server');
    updateProgress(8, 'Durable uploads complete; starting server-side abstraction for new documents...', null);
    try {
      navigate(`#/job/${encodeURIComponent(job.id)}`);
    } catch (err) {
      console.warn('Could not navigate to durable job view', err);
    }
  }

  // Finalizing can drop a carried document that was uploaded again, so its total replaces the earlier one.
  if (Number.isInteger(uploadRegistration.job?.totalDocuments)) totalAfter = uploadRegistration.job.totalDocuments;
  activeProgressTimer = createProgressTimer(newFiles, totalAfter);
  setProgressEta(formatInitialEstimate(activeProgressTimer));
  updateProgress(0, `Starting analysis of ${newFiles.length} additional document${newFiles.length === 1 ? '' : 's'}...`, items);

  let newAbstracts = [];
  let usedServerAbstraction = false;
  let serverAbstractionFailedCount = 0;
  let unreadAdded = 0;
  let failedAddedDocuments = [];
  let serverUnreadIds = [];
  let serverUnreadDocuments = [];
  let readHereIds = [];

  if (uploadRegistration.durable) {
    try {
      const serverAbstraction = await runServerDocumentAbstraction(job.id, newFiles, items, run);
      newAbstracts = groupAbstractsBySourceDocument(serverAbstraction.abstracts);
      usedServerAbstraction = true;
      serverUnreadIds = serverAbstraction.unreadDocumentIds;
      serverUnreadDocuments = serverAbstraction.unreadDocuments;
      serverAbstractionFailedCount = serverAbstraction.unreadCount;
    } catch (serverErr) {
      if (isAnalysisCanceled(run)) return;
      if (!serverErr.browserFallback) return showServerRunUnconfirmed(job.id, serverErr);
      showError(`Server-side abstraction unavailable (${serverErr.message}); falling back to browser abstraction. Keep this tab open until the run finishes.`);
      markBrowserDriven(run, job);
    }
  }

  if (isAnalysisCanceled(run)) return;

  if (!usedServerAbstraction) {
    await safePatchAnalysisJob(job.id, {
      status: 'abstracting',
      completedDocuments: priorCount,
      failedDocuments: 0,
      currentPhase: `Starting analysis of ${newFiles.length} additional document${newFiles.length === 1 ? '' : 's'}`,
    });
    try {
      const readings = await runDocumentAbstraction(newFiles, priorCount, items, showAllProgress, `additional-${priorCount}`, job.id, run);
      const settled = settleBrowserReadings(job.id, newFiles, readings);
      newAbstracts = settled.abstracts;
      failedAddedDocuments = settled.unreadDocuments;
      unreadAdded = failedAddedDocuments.length;
      readHereIds = settled.readIds;
      sessionReadDocumentsByJob.set(job.id, new Set(readHereIds));
    } catch (e) {
      if (isAnalysisCanceled(run)) return;
      const completedTotal = completedDocumentsForJob(Math.max(priorCount, activeJobCompletedDocuments), totalAfter);
      await safePatchAnalysisJob(job.id, {
        status: 'failed',
        completedDocuments: completedTotal,
        failedDocuments: failedDocumentsForJob(totalAfter - completedTotal, completedTotal, totalAfter),
        currentPhase: 'abstracting',
        errorMessage: e.message,
      });
      const hasRetryablePdf = newFiles.some(f => isPdfFile(f) && (f.sourceOriginalFile || f.sourceFile));
      if (hasRetryablePdf && !hasRenderedPages) {
        lastFailedAbstractionContext = { mode: 'additional', files: newFiles.slice(), priorAbstracts };
        showError(
          e.message,
          '<div style="margin-top:.55rem"><button type="button" class="btn-secondary" id="highDpiRetryBtn" data-action="retry-failed-high-dpi">Re-read as high-DPI page images</button></div>'
        );
      } else {
        lastFailedAbstractionContext = null;
        showError(e.message);
      }
      clearProgressTimer();
      stopJobPolling();
      document.getElementById('progressSection').style.display = 'none';
      document.getElementById('addDocsSection').style.display = 'block';
      document.getElementById('addDocsBtn').disabled = false;
      refreshJobViewIfCurrent(job.id);
      return;
    }
  }

  let allAbstracts;
  if (usedServerAbstraction && importedContinuation) {
    const latest = await readServerState(() => fetchServerAbstracts(job.id), run).catch(err => {
      console.warn('Could not re-read server abstracts; using the list read after abstraction', err);
      return null;
    });
    if (isAnalysisCanceled(run)) return;
    allAbstracts = latest ? groupAbstractsBySourceDocument(latest) : newAbstracts;
  } else {
    allAbstracts = groupAbstractsBySourceDocument([...priorAbstracts, ...newAbstracts]);
  }
  sessionAbstractsByJob.set(job.id, allAbstracts.slice());
  // The server already counts unread documents itself.
  if (usedServerAbstraction) {
    earlierUnread = 0;
    earlierUnreadDocuments = [];
  }
  // A partly read document has a reading but is still unread, so it must not count as completed too.
  const partlyRead = usedServerAbstraction
    ? allAbstracts.filter(item => serverUnreadIds.includes(item.documentId)).length
    : Math.max(0, earlierUnread - unreadExtra);
  serverAbstractionFailedCount += earlierUnread + unreadAdded;

  const addedAbstractCount = (usedServerAbstraction && importedContinuation)
    ? Math.max(0, allAbstracts.length - priorCount)
    : newAbstracts.length;
  const completedTotalAfter = completedDocumentsForJob(allAbstracts.length - partlyRead, totalAfter);
  const failedTotalAfter = failedDocumentsForJob(serverAbstractionFailedCount, completedTotalAfter, totalAfter);

  if (activeProgressTimer) activeProgressTimer.phase = 'synthesis';
  items[items.length - 1].status = 'active';
  updateProgress(88, 'Updating chain of title with all documents combined...', items);
  const synthesisInput = buildAbstractInput(
    allAbstracts,
    tract,
    ctx,
    `You have previously analyzed ${priorCount} documents. I am now providing ${addedAbstractCount} additional documents. Re-synthesize the complete chain of title based on ALL ${allAbstracts.length} documents combined.`
  );

  try {
    let synthesis = null;
    let usedServerSynthesis = false;
    let exportResult = null;
    if (usedServerAbstraction && importedContinuation) {
      try {
        const serverResult = await runServerSynthesis(job.id, totalAfter, items, (pct, label) => {
          updateProgress(pct, label, items);
        }, run);
        synthesis = serverResult.result.finalTitleOpinion;
        exportResult = serverResult.result;
        usedServerSynthesis = true;
        if (serverResult.result.warnings?.length) {
          showError(`Server synthesis completed with warnings: ${serverResult.result.warnings.slice(0, 3).join('; ')}.`);
        }
      } catch (serverErr) {
        if (isAnalysisCanceled(run)) return;
        if (!serverErr.browserFallback) return showServerRunUnconfirmed(job.id, serverErr);
        showError(`Server-side synthesis unavailable (${serverErr.message}); falling back to browser synthesis. Keep this tab open until the run finishes.`);
        markBrowserDriven(run, job);
      }
    }
    if (isAnalysisCanceled(run)) return;
    if (!usedServerSynthesis) {
      await safePatchAnalysisJob(job.id, {
        status: 'synthesizing',
        completedDocuments: completedTotalAfter,
        failedDocuments: failedTotalAfter,
        currentPhase: 'Updating chain of title with all documents combined',
      });
      let synthStep = 0;
      const synthSteps = Math.max(1, Math.ceil(allAbstracts.length / SYNTHESIS_CHUNK_SIZE) + 1);
      synthesis = await hierarchicalSynthesis(allAbstracts, tract, ctx, status => {
        if (isAnalysisCanceled(run)) return;
        synthStep += 1;
        if (activeProgressTimer) activeProgressTimer.synthesisStep = synthStep;
        updateProgress(Math.min(99, 88 + Math.round((synthStep / synthSteps) * 10)), status, items);
        safePatchAnalysisJob(job.id, {
          status: 'synthesizing',
          completedDocuments: completedTotalAfter,
          failedDocuments: failedTotalAfter,
          currentPhase: status,
        });
      }, run);
      if (isAnalysisCanceled(run)) return;
      const unreadNow = serverAbstractionFailedCount - earlierUnread - unreadAdded;
      const omitted = [
        ...(unreadNow ? [`${unreadNow} document(s) could not be fully read; the unread pages were omitted from browser synthesis.`] : []),
        ...(earlierUnread ? [`${earlierUnread} document(s) were not fully read in the earlier run; the unread pages were omitted from browser synthesis.`] : []),
        ...(unreadAdded ? [`${unreadAdded} added document(s) had no usable reading and were omitted from browser synthesis.`] : []),
      ];
      exportResult = {
        status: omitted.length ? 'partial_failed' : 'complete',
        finalTitleOpinion: synthesis,
        warnings: omitted,
        failedDocuments: markPartlyRead([...earlierUnreadDocuments, ...serverUnreadDocuments, ...failedAddedDocuments], allAbstracts),
        readDocumentIds: readHereIds,
        modelUsed: SYNTHESIS_MODEL,
        synthesisDriver: 'browser',
      };
      exportResult = withOpinionChecks(exportResult, allAbstracts);
      exportResult = await saveBrowserResultOrWarn(job.id, exportResult) || { ...exportResult, status: null };
    }
    if (isAnalysisCanceled(run)) return;
    items[items.length - 1].status = 'done';
    updateProgress(100, `Analysis updated — ${allAbstracts.length} total documents processed`, items);
    clearProgressTimer();
    stopJobPolling();
    refreshJobViewIfCurrent(job.id);

    documentAbstracts = allAbstracts;
    newFiles.forEach(freeFileMemory);
    additionalFiles = [];

    conversationHistory.push({
      role: 'user',
      content: synthesisInput,
      displayText: `Added ${addedAbstractCount} more document(s) — re-analyzed all ${allAbstracts.length} together`,
      kind: 'analysis-input',
    });
    conversationHistory.push({
      role: 'assistant',
      content: synthesis,
      kind: 'title-opinion',
      sourceJobId: usedServerSynthesis ? job.id : null,
      exportContext: homeRunExportContext(job.id, tract, totalAfter, completedTotalAfter, serverAbstractionFailedCount, exportResult, Math.max(0, serverAbstractionFailedCount - partlyRead)),
    });

    setTimeout(() => {
      if (isAnalysisCanceled(run) || isStale()) return;
      document.getElementById('progressSection').style.display = 'none';
      document.getElementById('fileList2').innerHTML = '';
      document.getElementById('followupSection').style.display = 'block';
      renderResults();
    }, 600);
  } catch (e) {
    if (isAnalysisCanceled(run)) return;
    await safePatchAnalysisJob(job.id, {
      status: 'failed',
      completedDocuments: completedTotalAfter,
      failedDocuments: failedDocumentsForJob(serverAbstractionFailedCount || Math.max(0, newFiles.length - addedAbstractCount), completedTotalAfter, totalAfter),
      currentPhase: 'synthesizing',
      errorMessage: e.message,
    });
    showError('Update failed: ' + e.message);
    clearProgressTimer();
    stopJobPolling();
    document.getElementById('progressSection').style.display = 'none';
    document.getElementById('addDocsSection').style.display = 'block';
    document.getElementById('addDocsBtn').disabled = false;
    refreshJobViewIfCurrent(job.id);
  }
  } finally {
    endAnalysisRun(run);
  }
}

function rdDecodeEntities(text) {
  return String(text).replace(/&(amp|lt|gt|quot|#39|#x27|nbsp);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", nbsp: ' ' })[e]);
}

const JSPDF_SRC = '/vendor/jspdf/jspdf.umd.min.js';
const JSPDF_INTEGRITY = 'sha384-qovJwSBbRDPP5cEjCp8S0UP66wrvnjaa60XMOGzTNanrThcrGfXfnZkvgY8N1KT3';
const PDF_UNAVAILABLE = 'PDF export could not load. Check your connection and try again.';
let pendingPdfExport = null;

function pdfNoticeEl(options = {}) {
  const jobRoot = document.getElementById('jobResults');
  return document.getElementById(options.rootElement && options.rootElement === jobRoot ? 'jobExportNotice' : 'exportNotice');
}

function showPdfNotice(options, message, retry) {
  const el = pdfNoticeEl(options);
  if (!el) return;
  el.innerHTML = `<div class="error-msg export-notice" role="alert"><span>${esc(message)}</span>${retry ? ' <button type="button" class="btn-secondary" data-pdf-retry>Retry</button>' : ''}</div>`;
  el.onclick = e => {
    const target = e && e.target;
    if (target && typeof target.closest === 'function' && target.closest('[data-pdf-retry]')) retryPdfExport();
  };
}

function clearPdfNotice(options) {
  const el = pdfNoticeEl(options);
  if (el) el.innerHTML = '';
}

let jsPdfLoad = null;

function jsPdfReady() {
  return typeof window !== 'undefined' && Boolean(window.jspdf) && typeof window.jspdf.jsPDF === 'function';
}

function removeScriptTag(el) {
  if (!el) return;
  try {
    if (typeof el.remove === 'function') el.remove();
    else if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
  } catch {}
}

function loadJsPdfScript(done) {
  if (jsPdfLoad) return false;
  const parent = document.head || document.body;
  if (!parent || typeof document.createElement !== 'function') { done(false); return false; }
  const stale = typeof document.querySelectorAll === 'function' ? Array.from(document.querySelectorAll('script')) : [];
  stale.filter(el => el && (el.src === JSPDF_SRC || (typeof el.getAttribute === 'function' && el.getAttribute('src') === JSPDF_SRC)))
    .forEach(removeScriptTag);
  const script = document.createElement('script');
  script.src = JSPDF_SRC;
  script.integrity = JSPDF_INTEGRITY;
  script.crossOrigin = 'anonymous';
  if (typeof script.setAttribute === 'function') {
    script.setAttribute('integrity', JSPDF_INTEGRITY);
    script.setAttribute('crossorigin', 'anonymous');
  }
  const settle = ok => {
    if (!jsPdfLoad || jsPdfLoad.script !== script) return;
    jsPdfLoad = null;
    if (!ok) removeScriptTag(script);
    done(ok);
  };
  script.onload = () => settle(jsPdfReady());
  script.onerror = () => settle(false);
  jsPdfLoad = { script };
  parent.appendChild(script);
  return true;
}

function retryPdfExport() {
  const opts = pendingPdfExport || {};
  if (jsPdfReady()) return downloadPDF(opts);
  if (jsPdfLoad) return;
  const started = loadJsPdfScript(ok => {
    if (ok) downloadPDF(opts);
    else showPdfNotice(opts, PDF_UNAVAILABLE, true);
  });
  if (!started) return;
  const el = pdfNoticeEl(opts);
  if (el && jsPdfLoad) el.innerHTML = '<div class="info-msg export-notice" role="status">Loading the PDF tool…</div>';
}

// jsPDF's standard Helvetica is WinAnsi-encoded; other code points render as wrong glyphs.
const PDF_WINANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
function pdfSafeText(text, counter) {
  let s = String(text == null ? '' : text);
  try { s = s.normalize('NFC'); } catch {}
  s = s.replace(/\u2192/g, '->');
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c === 9 || c === 10 || (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || PDF_WINANSI_EXTRA.has(ch)) {
      out += ch;
    } else {
      out += '?';
      if (counter) counter.count += 1;
    }
  }
  return out;
}

function pdfUnshownNotice(n) {
  return `${n} character${n === 1 ? '' : 's'} in this opinion could not be shown in this PDF and ${n === 1 ? 'appears' : 'appear'} as ?. Check owner names against the on-screen opinion or the source documents.`;
}

function homeExportContext() {
  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    const m = conversationHistory[i];
    if (m && m.role === 'assistant' && m.kind === 'title-opinion') return m.exportContext || null;
  }
  return null;
}

function homeRunExportContext(jobId, subjectTract, totalDocuments, completedDocuments, failedDocuments, result, whollyUnread) {
  // The server may have added unread documents to the list when it saved the opinion.
  const entries = failedDocumentList(result?.failedDocuments).filter(doc => doc?.errorType !== 'synthesis_segment_failed');
  const unread = Math.max(failedDocumentCount(failedDocuments), unreadDocumentsFrom(entries).length);
  // Only a browser-written list says which documents were partly read.
  const neverRead = result?.synthesisDriver === 'browser' ? unreadDocumentsFrom(entries.filter(doc => !doc.partlyRead)).length : 0;
  return {
    job: {
      id: jobId,
      subjectTract,
      status: result?.status,
      totalDocuments,
      completedDocuments: Math.min(completedDocuments, Math.max(0, totalDocuments - unread)),
      failedDocuments: unread,
      whollyUnread: Number.isInteger(whollyUnread) ? Math.max(whollyUnread, neverRead) : whollyUnread,
    },
    result: {
      warnings: Array.isArray(result?.warnings) ? result.warnings.slice() : [],
      failedDocuments: Array.isArray(result?.failedDocuments) ? result.failedDocuments.slice() : [],
      ...(result?.synthesisDriver ? { synthesisDriver: result.synthesisDriver } : {}),
    },
  };
}

function pdfReadCard(acDiv) {
  const blocks = [];
  const nodes = acDiv && acDiv.childNodes ? Array.from(acDiv.childNodes) : [];
  nodes.forEach(node => {
    const isText = typeof Node !== 'undefined' && node.nodeType === Node.TEXT_NODE;
    const text = String(node.textContent || node.innerText || '');
    if (!text.trim()) return;
    if (isText) {
      blocks.push({ kind: 'p', text: text.replace(/\s+/g, ' ').trim() });
      return;
    }
    const tag = node.tagName?.toLowerCase();
    if (tag === 'h3') blocks.push({ kind: 'h3', text: text.trim().toUpperCase() });
    else if (tag === 'h2') blocks.push({ kind: 'h2', text: text.trim() });
    else if (tag === 'p' && typeof node.innerHTML === 'string') {
      blocks.push({ kind: 'p', text: rdDecodeEntities(node.innerHTML.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).trim() });
    } else if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(node.querySelectorAll('li')).map(li => String(li.textContent || li.innerText || '').trim()).filter(Boolean);
      blocks.push({ kind: 'ul', items: items.length ? items : [text.trim()] });
    } else if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr')).map(tr => ({
        header: tr.querySelector('th') !== null,
        cells: Array.from(tr.querySelectorAll('th, td')).map(c => String(c.textContent || '').replace(/\s+/g, ' ').trim()),
      })).filter(r => r.cells.length);
      if (rows.length) blocks.push({ kind: 'table', rows });
    } else {
      blocks.push({ kind: 'p', text: text.replace(/\s+/g, ' ').trim() });
    }
  });
  return blocks;
}

function pdfCardLabel(card, root) {
  let top = card;
  while (top?.parentElement && top.parentElement !== root) top = top.parentElement;
  let prev = top?.parentElement === root ? top.previousElementSibling : null;
  if (prev?.classList?.contains('rd-incomplete')) prev = prev.previousElementSibling;
  const text = prev?.classList?.contains('q-card') ? String(prev.textContent || '').replace(/\s+/g, ' ').trim() : '';
  if (!text) return 'Updated Analysis';
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

function downloadPDF(options = {}) {
  if (typeof window === 'undefined' || !window.jspdf || typeof window.jspdf.jsPDF !== 'function') {
    pendingPdfExport = options;
    showPdfNotice(options, PDF_UNAVAILABLE, true);
    return false;
  }
  const { jsPDF } = window.jspdf;
  const homeRoot = document.getElementById('results');
  const rootElement = options.rootElement || homeRoot;
  const analysisCards = rootElement && typeof rootElement.querySelectorAll === 'function'
    ? Array.from(rootElement.querySelectorAll('.analysis-card')) : [];
  if (analysisCards.length === 0) {
    showPdfNotice(options, 'There is no opinion to download yet.', false);
    return false;
  }
  clearPdfNotice(options);
  pendingPdfExport = null;
  const jobRoot = document.getElementById('jobResults');
  const exportCtx = rootElement === jobRoot && rdLatestJob.jobId
    ? rdLatestJob
    : (rootElement === homeRoot ? homeExportContext() : null);
  const unshown = { count: 0 };
  const notices = (exportCtx ? rdCompletenessNotices(exportCtx.job, exportCtx.result) : [])
    .map(n => ({ ...n, text: pdfSafeText(n.text, unshown) }));
  const docsLine = exportCtx ? rdDocumentsAnalyzedLine(exportCtx.job, exportCtx.result) : '';
  const jobTract = String(exportCtx?.job?.subjectTract || exportCtx?.job?.tractDescription || '').trim();
  const tractText = pdfSafeText(jobTract, unshown);

  const closedRawOpinions = Array.from(rootElement.querySelectorAll('details.rd-raw:not([open])'));
  closedRawOpinions.forEach(d => { d.open = true; });
  let cards;
  try {
    cards = analysisCards.map(card => {
      const acDiv = card.querySelector('.ac');
      return acDiv ? pdfReadCard(acDiv) : null;
    });
  } finally {
    closedRawOpinions.forEach(d => { d.open = false; });
  }
  const cardLabels = analysisCards.map(card => pdfSafeText(pdfCardLabel(card, rootElement), unshown));
  cards.forEach(blocks => (blocks || []).forEach(b => {
    if (b.text != null) b.text = pdfSafeText(b.text, unshown);
    if (b.items) b.items = b.items.map(t => pdfSafeText(t, unshown));
    if (b.rows) b.rows.forEach(r => { r.cells = r.cells.map(c => pdfSafeText(c, unshown)); });
  }));
  if (unshown.count) notices.push({ kind: 'unshown_characters', text: pdfUnshownNotice(unshown.count) });

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
  const margin = 20;
  const pageW = () => doc.internal.pageSize.getWidth();
  const pageH = () => doc.internal.pageSize.getHeight();
  const contentW = () => pageW() - margin * 2;
  let orientation = 'portrait';
  let y = margin;

  const startPage = (next = 'portrait') => {
    doc.addPage('letter', next);
    orientation = next;
    doc.setFillColor(184, 99, 30);
    doc.rect(0, 0, pageW(), 12, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.text('Mineral Ownership Builder — Title Research Tool', margin, 8);
    y = 20;
  };

  doc.setFillColor(184, 99, 30);
  doc.rect(0, 0, pageW(), 18, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text('Mineral Ownership Builder', margin, 12);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text('Title Research Tool', pageW() - margin, 12, { align: 'right' });

  y = 28;
  doc.setTextColor(120, 80, 40);
  doc.setFontSize(8);
  doc.text('Generated: ' + new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }), margin, y);
  if (docsLine && !notices.length) doc.text(docsLine, pageW() - margin, y, { align: 'right' });
  y += 8;

  doc.setFillColor(255, 248, 235);
  doc.setDrawColor(200, 169, 110);
  doc.rect(margin, y, contentW(), 10, 'FD');
  doc.setTextColor(107, 52, 16);
  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'bold');
  doc.text('AI-ASSISTED ANALYSIS — NOT A LEGAL OPINION. Verify all facts against source documents before any action.', margin + 3, y + 6.5);
  y += 16;

  if (notices.length) {
    doc.setFontSize(8.5);
    doc.setFont('helvetica', 'normal');
    const inner = contentW() - 8;
    const lh = 8.5 * 0.3528 * 1.25;
    const rows = [];
    for (const n of notices) {
      for (const line of doc.splitTextToSize(`• ${n.text}`, inner)) rows.push({ line, h: lh });
      rows[rows.length - 1].h += 1;
    }
    const onlyUnshown = notices.every(n => n.kind === 'unshown_characters');
    let first = true;
    while (rows.length) {
      const headH = first ? 5 + (docsLine ? 4.5 : 0) : 0;
      const room = pageH() - margin - y - 8 - headH;
      let take = 0;
      for (let used = 0; take < rows.length && used + rows[take].h <= room; take += 1) used += rows[take].h;
      if (!take) {
        startPage();
        continue;
      }
      const boxRows = rows.splice(0, take);
      const height = 6 + headH + boxRows.reduce((sum, row) => sum + row.h, 0) + 2;
      doc.setFillColor(255, 247, 230);
      doc.setDrawColor(217, 119, 6);
      doc.rect(margin, y, contentW(), height, 'FD');
      let ny = y + 6;
      if (first) {
        doc.setTextColor(146, 64, 14);
        doc.setFontSize(9);
        doc.setFont('helvetica', 'bold');
        doc.text(onlyUnshown ? 'Some characters could not be shown' : 'This result may be incomplete', margin + 4, ny);
        ny += 5;
        doc.setFontSize(8.5);
        if (docsLine) {
          doc.text(docsLine, margin + 4, ny);
          ny += 4.5;
        }
      }
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(120, 53, 15);
      boxRows.forEach(row => { doc.text(row.line, margin + 4, ny); ny += row.h; });
      y += height + 6;
      first = false;
      if (rows.length) startPage();
    }
  }

  function addText(text, fontSize, isBold, color, indent) {
    doc.setFontSize(fontSize);
    doc.setFont('helvetica', isBold ? 'bold' : 'normal');
    doc.setTextColor(color[0], color[1], color[2]);
    const lines = doc.splitTextToSize(text, contentW() - (indent || 0));
    lines.forEach(line => {
      if (y + fontSize * 0.4 > pageH() - margin) {
        startPage('portrait');
        doc.setFontSize(fontSize);
        doc.setFont('helvetica', isBold ? 'bold' : 'normal');
        doc.setTextColor(color[0], color[1], color[2]);
      }
      doc.text(line, margin + (indent || 0), y);
      y += fontSize * 0.45;
    });
    y += fontSize * 0.15;
  }

  function wrapCell(text, width) {
    const out = [];
    doc.splitTextToSize(text, width).forEach(line => {
      if (typeof doc.getTextWidth !== 'function' || doc.getTextWidth(line) <= width + 0.01) { out.push(line); return; }
      let cur = '';
      for (const ch of String(line)) {
        if (cur && doc.getTextWidth(cur + ch) > width) { out.push(cur); cur = ch; } else cur += ch;
      }
      if (cur) out.push(cur);
    });
    return out;
  }

  function drawTable(sourceRows) {
    const rows = sourceRows.map(r => ({ header: r.header, cells: r.cells.slice() }));
    if (!rows.length) return;
    const cols = Math.max(...rows.map(r => r.cells.length));
    rows.forEach(r => { while (r.cells.length < cols) r.cells.push(''); });
    const head = rows[0].header ? rows[0] : null;
    const body = head ? rows.slice(1) : rows;
    const pad = 1.6;
    const MIN_COL = 14;
    const COMPACT = 30;
    const measure = (text, fs, bold) => {
      doc.setFont('helvetica', bold ? 'bold' : 'normal');
      doc.setFontSize(fs);
      return typeof doc.getTextWidth === 'function' ? doc.getTextWidth(text) : String(text).length * fs * 0.19;
    };
    const sum = list => list.reduce((a, b) => a + b, 0);
    const numeric = Array.from({ length: cols }, (_, i) => body.length > 0
      && body.every(r => !r.cells[i] || /\d/.test(r.cells[i])));
    const tiny = Array.from({ length: cols }, (_, i) => rows.every(r => r.cells[i].length <= 4));
    const plan = (fs, avail, keepCompact) => {
      const nat = Array(cols).fill(0);
      const word = Array(cols).fill(0);
      rows.forEach(r => r.cells.forEach((c, i) => {
        nat[i] = Math.max(nat[i], measure(c, fs, r.header) + pad * 2);
        c.split(' ').forEach(w => { word[i] = Math.max(word[i], measure(w, fs, r.header) + pad * 2); });
      }));
      const min = nat.map((n, i) => Math.max(tiny[i] ? 9 : MIN_COL, keepCompact && numeric[i] && n <= COMPACT ? n : word[i]));
      const natural = nat.map((n, i) => Math.max(n, min[i]));
      if (sum(min) > avail) return null;
      if (sum(natural) <= avail) return natural.map(n => n + (avail - sum(natural)) * n / sum(natural));
      const flex = natural.map((n, i) => n - min[i]);
      const spare = avail - sum(min);
      return min.map((m, i) => m + (sum(flex) ? spare * flex[i] / sum(flex) : spare / cols));
    };
    const portraitW = 215.9 - margin * 2;
    const landscapeW = 279.4 - margin * 2;
    let layout = null;
    for (const [fs, keep, orient] of [[7.5, true, 'portrait'], [7, true, 'portrait'], [7, false, 'portrait'], [7, false, 'landscape']]) {
      const widths = plan(fs, orient === 'landscape' ? landscapeW : portraitW, keep);
      if (widths) { layout = { fs, widths, orient }; break; }
    }
    if (!layout) {
      const capped = Array(cols).fill(9);
      rows.forEach(r => r.cells.forEach((c, i) => { capped[i] = Math.max(capped[i], Math.min(landscapeW, measure(c, 7, r.header) + pad * 2)); }));
      layout = { fs: 7, widths: capped.map(w => w * landscapeW / sum(capped)), orient: 'landscape' };
    }
    if (layout.orient !== orientation) startPage(layout.orient);
    const { fs, widths } = layout;
    const lh = fs * 0.3528 * 1.22;
    const baseline = fs * 0.3528 * 0.85;
    const split = (r) => r.cells.map((c, i) => {
      doc.setFont('helvetica', r.header ? 'bold' : 'normal');
      doc.setFontSize(fs);
      const lines = c ? wrapCell(c, Math.max(1, widths[i] - pad * 2)) : [''];
      return lines.length ? lines : [''];
    });
    const rowHeight = lines => Math.max(...lines.map(l => l.length)) * lh + pad * 2;
    const tableW = sum(widths);
    const bottom = () => pageH() - margin;
    const headLines = head ? split(head) : null;
    const headH = head ? rowHeight(headLines) : 0;
    const paint = (r, lines, from, count, idx) => {
      const h = count * lh + pad * 2;
      if (r.header) {
        doc.setFillColor(184, 99, 30);
        doc.rect(margin, y, tableW, h, 'F');
        doc.setTextColor(255, 255, 255);
      } else {
        if (idx % 2 === 1) {
          doc.setFillColor(250, 246, 238);
          doc.rect(margin, y, tableW, h, 'F');
        }
        doc.setDrawColor(232, 216, 184);
        doc.rect(margin, y, tableW, h, 'D');
        doc.setTextColor(74, 60, 40);
      }
      doc.setFont('helvetica', r.header ? 'bold' : 'normal');
      doc.setFontSize(fs);
      let x = margin;
      lines.forEach((cellLines, i) => {
        cellLines.slice(from, from + count).forEach((line, k) => {
          if (line) doc.text(line, x + pad, y + pad + baseline + k * lh);
        });
        x += widths[i];
      });
      y += h;
    };
    const drawHead = () => { if (head) paint(head, headLines, 0, Math.max(...headLines.map(l => l.length)), 0); };
    const freshPage = () => { startPage(orientation); drawHead(); };
    y += 2;
    const firstH = body.length ? rowHeight(split(body[0])) : 0;
    if (y + headH + Math.min(firstH, 40) > bottom()) startPage(orientation);
    drawHead();
    body.forEach((r, idx) => {
      const lines = split(r);
      const total = Math.max(...lines.map(l => l.length));
      const h = rowHeight(lines);
      if (y + h > bottom() && h <= bottom() - 20 - headH) freshPage();
      let from = 0;
      while (from < total) {
        let fit = Math.floor((bottom() - y - pad * 2) / lh);
        if (fit < 1) { freshPage(); fit = Math.floor((bottom() - y - pad * 2) / lh); }
        const count = Math.min(total - from, Math.max(1, fit));
        paint(r, lines, from, count, idx);
        from += count;
      }
    });
    y += 3;
  }

  if (tractText) {
    if (y + 12 > pageH() - margin) startPage('portrait');
    addText('LEGAL DESCRIPTION', 8.5, true, [184, 99, 30], 0);
    addText(tractText, 8.5, false, [74, 60, 40], 0);
    y += 4;
  }

  cards.forEach((blocks, cardIdx) => {
    if (!blocks) return;
    if (cardIdx > 0) {
      if (orientation !== 'portrait') startPage('portrait');
      y += 4;
      doc.setDrawColor(200, 169, 110);
      doc.line(margin, y, pageW() - margin, y);
      y += 6;
      const setLabelStyle = () => {
        doc.setFontSize(8);
        doc.setFont('helvetica', 'italic');
        doc.setTextColor(138, 111, 74);
      };
      setLabelStyle();
      const labelLines = doc.splitTextToSize(cardLabels[cardIdx], contentW());
      if (y + labelLines.length * 4 > pageH() - margin) {
        startPage('portrait');
        setLabelStyle();
      }
      labelLines.forEach(line => { doc.text(line, margin, y); y += 4; });
      y += 2;
    }
    blocks.forEach(b => {
      if (b.kind !== 'table' && orientation !== 'portrait') startPage('portrait');
      if (b.kind === 'h3') {
        if (y + 26 > pageH() - margin) startPage('portrait');
        y += 3;
        doc.setFillColor(240, 227, 200);
        doc.rect(margin, y - 5, contentW(), 7.5, 'F');
        addText(b.text, 8.5, true, [184, 99, 30], 0);
        y += 3;
      } else if (b.kind === 'h2') {
        y += 2;
        addText(b.text, 11, true, [107, 52, 16], 0);
      } else if (b.kind === 'p') {
        if (b.text) addText(b.text, 9, false, [74, 60, 40], 0);
      } else if (b.kind === 'ul') {
        b.items.forEach(item => addText('• ' + item, 8.5, false, [74, 60, 40], 4));
      } else if (b.kind === 'table') {
        drawTable(b.rows);
      }
    });
  });

  const totalPages = doc.internal.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    const w = pageW();
    const h = pageH();
    doc.setFontSize(7);
    doc.setTextColor(160, 138, 106);
    doc.setFont('helvetica', 'normal');
    doc.text('Page ' + p + ' of ' + totalPages, w / 2, h - 8, { align: 'center' });
    doc.text('Mineral Ownership Builder — Title Research Tool', margin, h - 8);
    doc.text('AI-assisted analysis — not a legal opinion', w - margin, h - 8, { align: 'right' });
  }

  const date = new Date().toISOString().slice(0, 10);
  const name = typeof options.tractOverride === 'string'
    ? options.tractOverride.trim()
    : exportCtx ? jobTract : document.getElementById('tractDescription')?.value?.trim() || '';
  const label = name.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 30);
  // Jobs can share a name, so the job ID keeps their files apart.
  const jobId = shortJobId(exportCtx?.job?.id);
  const filename = ['Title-Analysis', label, name === `Job ${jobId}` ? '' : jobId, date].filter(Boolean).join('-') + '.pdf';

  doc.save(filename);
  return true;
}

function resetAll() {
  files = []; lastCompletedSourceFiles = []; conversationHistory = []; documentAbstracts = []; additionalFiles = [];
  lastFailedAbstractionContext = null; highDpiRereadInFlight = false;
  ['tractDescription','contextNotes','followupInput'].forEach(id => document.getElementById(id).value = '');
  document.getElementById('results').innerHTML = '';
  const highDpiBar = document.getElementById('highDpiRereadBar');
  if (highDpiBar) highDpiBar.innerHTML = '';
  document.getElementById('fileList').innerHTML = '';
  document.getElementById('fileList2').innerHTML = '';
  document.getElementById('followupSection').style.display = 'none';
  document.getElementById('addDocsSection').style.display = 'none';
  document.getElementById('uploadSection').style.display = 'block';
  document.getElementById('progressSection').style.display = 'none';
  document.getElementById('analyzeBtn').disabled = true;
  document.getElementById('addDocsBtn').disabled = true;
  clearError();
  updateStagedSummary();
}
