#!/usr/bin/env node

import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { buildMergeUserMessageContent } from '../api/_lib/anthropic-request.js';
import { getJobStore } from '../api/_lib/jobs.js';
import { invokeModel } from '../api/_lib/model-client.js';
import { shouldUseOpenRouter } from '../api/_lib/openrouter-request.js';
import { isGemini3SeriesModel, isGemini4SeriesModel, resolveGeminiThinkingConfig } from '../api/_lib/gemini-request.js';
import {
  SYNTHESIS_PROMPT,
  buildAbstractInput,
  finalMergeMaxTokens,
  getSynthesisConfig,
  groupAbstractsByDocument,
  planSynthesisSegments,
} from '../api/_lib/synthesis.js';

function parseArgs(argv) {
  const args = { jobId: null, outDir: null, geminiModel: 'gemini-2.5-pro', sonnetModel: 'claude-sonnet-5-5', geminiThinkingLevel: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--job-id') args.jobId = argv[++i];
    else if (a === '--out-dir') args.outDir = argv[++i];
    else if (a === '--gemini-model') args.geminiModel = argv[++i];
    else if (a === '--sonnet-model') args.sonnetModel = argv[++i];
    else if (a === '--gemini-thinking-level') args.geminiThinkingLevel = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function usage() {
  console.log(`Compare final title opinions (Sonnet vs Gemini) on frozen abstracts.

Required env: DATABASE_URL, GEMINI_API_KEY, ANTHROPIC_API_KEY

Options:
  --job-id <id>                 Completed or abstracted job (abstracts required)
  --out-dir <path>              Output directory (default: eval/compare/<jobId>-<ts>)
  --gemini-model <id>           Default: gemini-2.5-pro
  --sonnet-model <id>           Default: claude-sonnet-5-5
  --gemini-thinking-level <lvl> Gemini 3: minimal|low|medium|high (default minimal).
                                gemini-helium: minimal|low|medium|high|xhigh (default low).
                                Gemini 4: low|medium|high, plus xhigh on gemini-4-hydrogen only
                                (default: model default, high on Hydrogen, medium on Carbon/Argon).
                                Or set GEMINI_THINKING_LEVEL.
`);
}

function normalizeAbstracts(rows) {
  return groupAbstractsByDocument(
    rows
      .filter(row => String(row.abstractText || row.abstract || '').trim())
      .map(row => ({
        id: row.id,
        chunkId: row.chunkId,
        documentId: row.documentId,
        chunkOrder: row.chunkOrder,
        pageStart: row.pageStart,
        pageEnd: row.pageEnd,
        filename: row.sourceFilename || row.originalFilename || row.filename || row.chunkId,
        abstract: row.abstractText || row.abstract || '',
      })),
  );
}

function buildSegmentBlock(summaries) {
  let block = '';
  for (const summary of summaries) {
    block += `### ${summary.filename}\n\n${summary.abstract}\n\n---\n\n`;
  }
  return block;
}

async function loadJobContext(store, jobId) {
  const job = await store.getJob(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  const rawAbstracts = await store.listDocumentAbstracts(jobId);
  const abstracts = normalizeAbstracts(rawAbstracts);
  if (!abstracts.length) {
    throw new Error('No completed abstracts on this job. Run abstraction first.');
  }
  const tract = job.subjectTract || '';
  const contextNotes = job.contextNotes || '';
  const planId = await store.getCurrentSynthesisPlanId?.(jobId);
  let segmentSummaries = [];
  let storedSegmentCount = 0;
  if (planId && store.listSynthesisSegments) {
    const segments = await store.listSynthesisSegments(jobId, planId);
    storedSegmentCount = segments.length;
    segmentSummaries = segments
      .filter(seg => seg.status === 'complete' && String(seg.summaryText || '').trim())
      .sort((a, b) => a.segmentIndex - b.segmentIndex)
      .map(seg => ({
        segmentIndex: seg.segmentIndex,
        startSequenceIndex: seg.startSequenceIndex,
        endSequenceIndex: seg.endSequenceIndex,
        filename: `Segment ${seg.segmentIndex + 1} (Documents ${seg.startSequenceIndex + 1}-${seg.endSequenceIndex + 1})`,
        abstract: seg.summaryText,
      }));
  }
  const { segments: planned } = planSynthesisSegments(abstracts, tract, contextNotes);
  return { job, abstracts, tract, contextNotes, segmentSummaries, storedSegmentCount, plannedSegmentCount: planned.length };
}

export function resolveMode(ctx) {
  // A merge of only the finished segments would silently drop the rest while the preamble claims full coverage.
  const stored = ctx.storedSegmentCount ?? ctx.segmentSummaries.length;
  if (stored > 1) {
    if (ctx.segmentSummaries.length === stored) return 'merge';
    throw new Error(
      `Only ${ctx.segmentSummaries.length} of ${stored} synthesis segments are complete. `
      + 'Finish server synthesis on this job first.',
    );
  }
  if (ctx.plannedSegmentCount === 1 || ctx.segmentSummaries.length === 1) return 'single-pass';
  throw new Error(
    `Job has ${ctx.plannedSegmentCount} planned segments but no completed segment summaries. `
    + 'Finish server synthesis on this job first, or use a smaller job that fits single-pass.',
  );
}

// Per-model thinking params for one arm. Gemini 3 defaults to minimal, Gemini 2.5 to a dynamic budget (-1).
// Use levels, never budgets, on Gemini 4. Helium defaults to low; numbered Gemini 4
// models keep their provider default when no level is requested.
export function resolveFinalOpinionThinking(rawModel, thinkingLevel) {
  // OpenRouter slugs (google/gemini-...) are the same models.
  const model = String(rawModel || '').replace(/^google\//i, '');
  const isGemini = /^gemini-/i.test(model);
  if (isGemini4SeriesModel(model)) {
    return { thinkingLevel: resolveGeminiThinkingConfig(model, { thinkingLevel })?.thinkingLevel, thinkingBudget: undefined };
  }
  if (isGemini3SeriesModel(model) && !thinkingLevel) {
    return { thinkingLevel: 'minimal', thinkingBudget: undefined };
  }
  if (isGemini && !isGemini3SeriesModel(model) && process.env.GEMINI_THINKING_BUDGET == null) {
    return { thinkingLevel: thinkingLevel || undefined, thinkingBudget: -1 };
  }
  return { thinkingLevel: thinkingLevel || undefined, thinkingBudget: undefined };
}

export async function generateFinalOpinion({ mode, ctx, model, thinkingLevel: requestedLevel, invokeModelFn = invokeModel }) {
  const config = getSynthesisConfig({ model });
  const maxTokens = mode === 'merge' ? finalMergeMaxTokens() : config.maxTokens;
  const started = Date.now();
  const { thinkingLevel, thinkingBudget } = resolveFinalOpinionThinking(model, requestedLevel);
  let messages;

  if (mode === 'single-pass') {
    const preamble = `Below are ${ctx.abstracts.length} document abstracts. Synthesize into a complete title opinion.`;
    messages = [{
      role: 'user',
      content: buildAbstractInput(ctx.abstracts, ctx.tract, ctx.contextNotes, preamble),
    }];
  } else {
    const total = ctx.abstracts.length;
    const preamble = `Below are ${ctx.segmentSummaries.length} partial chain-of-title segments covering all ${total} documents. Merge them into one complete title opinion.`;
    const content = buildMergeUserMessageContent({
      preamble,
      tract: ctx.tract,
      contextNotes: ctx.contextNotes,
      segmentBlock: buildSegmentBlock(ctx.segmentSummaries),
      cacheSegments: true,
    });
    messages = [{ role: 'user', content }];
  }

  const response = await invokeModelFn({
    model: config.model,
    maxTokens,
    system: SYNTHESIS_PROMPT,
    messages,
    thinkingLevel: thinkingLevel || undefined,
    thinkingBudget: thinkingBudget !== undefined ? thinkingBudget : undefined,
    // OpenRouter ignores the Gemini thinking fields and reads its unified reasoning effort instead.
    ...(thinkingLevel && shouldUseOpenRouter(config.model) ? { reasoningEffort: thinkingLevel } : {}),
  });

  if (response?.stopReason === 'max_tokens') {
    const err = new Error(`Model ${model} output was truncated at max_tokens (${maxTokens}).`);
    err.code = 'output_truncated';
    throw err;
  }

  return {
    model: response.model || model,
    text: response.text || '',
    usage: response.usage || {},
    stopReason: response.stopReason || null,
    thoughtSummaries: response.thoughtSummaries,
    latencyMs: Date.now() - started,
    mode,
  };
}

function escHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderInlineMarkdown(str) {
  return escHtml(str).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length >= 2 && cells.every(cell => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')));
}

function isTableStart(lines, index) {
  return lines[index]?.trim().startsWith('|') && isTableSeparator(lines[index + 1] || '');
}

function renderTable(lines, startIndex) {
  const headers = splitTableRow(lines[startIndex]);
  const rows = [];
  let index = startIndex + 2;

  while (index < lines.length && lines[index].trim().startsWith('|')) {
    rows.push(splitTableRow(lines[index]));
    index++;
  }

  const head = headers.map(cell => `<th>${renderInlineMarkdown(cell)}</th>`).join('');
  const body = rows
    .map(row => `<tr>${row.map(cell => `<td>${renderInlineMarkdown(cell)}</td>`).join('')}</tr>`)
    .join('');

  return {
    html: `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`,
    nextIndex: index,
  };
}

export function mdToHtml(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const output = [];
  let paragraph = [];

  function flushParagraph() {
    const text = paragraph.join('\n').trim();
    paragraph = [];
    if (text) {
      output.push(`<p>${renderInlineMarkdown(text).replace(/\n/g, '<br>')}</p>`);
    }
  }

  for (let i = 0; i < lines.length;) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      flushParagraph();
      i++;
      continue;
    }

    if (trimmed === '---') {
      flushParagraph();
      output.push('<hr>');
      i++;
      continue;
    }

    if (trimmed.startsWith('### ')) {
      flushParagraph();
      output.push(`<h3>${renderInlineMarkdown(trimmed.slice(4))}</h3>`);
      i++;
      continue;
    }

    if (trimmed.startsWith('## ')) {
      flushParagraph();
      output.push(`<h2>${renderInlineMarkdown(trimmed.slice(3))}</h2>`);
      i++;
      continue;
    }

    if (trimmed.startsWith('# ')) {
      flushParagraph();
      output.push(`<h1>${renderInlineMarkdown(trimmed.slice(2))}</h1>`);
      i++;
      continue;
    }

    if (isTableStart(lines, i)) {
      flushParagraph();
      const table = renderTable(lines, i);
      output.push(table.html);
      i = table.nextIndex;
      continue;
    }

    paragraph.push(lines[i]);
    i++;
  }

  flushParagraph();
  return output.join('\n');
}

function slugifyModel(id) {
  return String(id || 'model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function buildComparisonHtml(meta, sonnetText, geminiText) {
  const sonnetArmId = meta.armIds?.sonnet || 'sonnet';
  const geminiArmId = meta.armIds?.gemini || 'gemini';
  const sonnetArm = meta.arms?.[sonnetArmId] || {};
  const geminiArm = meta.arms?.[geminiArmId] || {};
  const sonnetLabel = meta.armLabels?.sonnet || 'Claude Sonnet 5';
  const geminiLabel = meta.armLabels?.gemini || 'Gemini';

  function fmtStats(arm) {
    const latency = arm.latencyMs != null ? `${(arm.latencyMs / 1000).toFixed(1)}s` : '—';
    const tokens = arm.usage?.output_tokens != null
      ? `${Number(arm.usage.output_tokens).toLocaleString()} tok out`
      : '—';
    return `${latency} · ${tokens}`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Model Comparison — ${escHtml(meta.jobId)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Georgia, serif; background: #f5f5f0; color: #1a1a1a; }
  .top-bar {
    position: sticky; top: 0; z-index: 10;
    background: #1a1a1a; color: #f5f5f0;
    padding: 10px 20px; font-family: monospace; font-size: 13px;
    display: flex; gap: 24px; align-items: center; flex-wrap: wrap;
  }
  .top-bar strong { color: #f0c040; }
  .columns {
    display: grid; grid-template-columns: 1fr 1fr;
    height: calc(100vh - 40px);
  }
  .col { display: flex; flex-direction: column; border-right: 1px solid #ccc; }
  .col:last-child { border-right: none; }
  .col-header {
    background: #2d2d2d; color: #fff;
    padding: 10px 16px; font-family: monospace; font-size: 13px;
    border-bottom: 3px solid;
    flex-shrink: 0;
  }
  .col:first-child .col-header { border-color: #4a9eff; }
  .col:last-child  .col-header { border-color: #34c97e; }
  .col-name  { font-weight: bold; font-size: 14px; }
  .col-stats { color: #aaa; font-size: 12px; margin-top: 3px; }
  .col-body  { padding: 24px; overflow-y: auto; flex: 1; line-height: 1.75; }
  h1 { font-size: 1.25em; margin: 0 0 0.5em; }
  h2 { font-size: 1.05em; margin: 1.5em 0 0.4em; border-bottom: 1px solid #ddd; padding-bottom: 4px; }
  h3 { font-size: 1em; margin: 1.2em 0 0.3em; color: #444; }
  p  { margin: 0.65em 0; }
  hr { border: none; border-top: 1px solid #ddd; margin: 1.2em 0; }
  strong { font-weight: bold; }
  .table-wrap { margin: 0.8em 0 1.2em; overflow-x: auto; border: 1px solid #d8d8d0; background: #fff; }
  table { width: 100%; min-width: 760px; border-collapse: collapse; font-size: 13px; line-height: 1.35; }
  th, td { padding: 7px 9px; border: 1px solid #ddd; vertical-align: top; }
  th { position: sticky; top: 0; background: #eee9dc; text-align: left; z-index: 1; }
  tbody tr:nth-child(even) { background: #fafaf7; }
</style>
</head>
<body>
<div class="top-bar">
  <span><strong>Job:</strong> ${escHtml(meta.jobId)}</span>
  ${meta.tract ? `<span><strong>Tract:</strong> ${escHtml(meta.tract)}</span>` : ''}
  <span><strong>Mode:</strong> ${escHtml(meta.mode)}</span>
  <span><strong>Abstracts:</strong> ${escHtml(String(meta.abstractCount ?? '—'))}</span>
</div>
<div class="columns">
  <div class="col">
    <div class="col-header">
      <div class="col-name">${escHtml(sonnetLabel)}</div>
      <div class="col-stats">${escHtml(fmtStats(sonnetArm))}</div>
    </div>
    <div class="col-body">${mdToHtml(sonnetText)}</div>
  </div>
  <div class="col">
    <div class="col-header">
      <div class="col-name">${escHtml(geminiLabel)}</div>
      <div class="col-stats">${escHtml(fmtStats(geminiArm))}</div>
    </div>
    <div class="col-body">${mdToHtml(geminiText)}</div>
  </div>
</div>
</body>
</html>`;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.jobId) {
    usage();
    process.exit(args.help ? 0 : 1);
  }

  if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL && !process.env.POSTGRES_PRISMA_URL) {
    console.error('DATABASE_URL is required.');
    process.exit(1);
  }

  const thinkingLevel = args.geminiThinkingLevel || process.env.GEMINI_THINKING_LEVEL || null;
  // Validate the same name resolveFinalOpinionThinking uses: an OpenRouter google/ slug is the same model.
  const geminiModelName = String(args.geminiModel || '').replace(/^google\//i, '');
  if (thinkingLevel && isGemini4SeriesModel(geminiModelName)
    && !resolveGeminiThinkingConfig(geminiModelName, { thinkingLevel })) {
    console.error(`Thinking level "${thinkingLevel}" is not supported by ${args.geminiModel}. Gemini 4 takes low|medium|high, plus xhigh on gemini-4-hydrogen only. gemini-helium takes minimal|low|medium|high|xhigh.`);
    process.exit(1);
  }
  if (thinkingLevel) process.env.GEMINI_THINKING_LEVEL = thinkingLevel;

  const store = getJobStore();
  const ctx = await loadJobContext(store, args.jobId);
  const mode = resolveMode(ctx);

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = args.outDir || join('eval', 'compare', `${args.jobId}-${ts}`);
  await mkdir(outDir, { recursive: true });

  console.log(`Job: ${args.jobId}`);
  console.log(`Mode: ${mode} (${ctx.abstracts.length} abstracts, ${ctx.segmentSummaries.length} segment summaries)`);
  console.log(`Output: ${outDir}\n`);

  const sonnetArmId = slugifyModel(args.sonnetModel);
  const geminiArmId = slugifyModel(args.geminiModel);
  const arms = [
    { id: sonnetArmId, label: args.sonnetModel, model: args.sonnetModel },
    { id: geminiArmId, label: args.geminiModel, model: args.geminiModel, thinkingLevel },
  ];

  const results = {};
  const opinionTexts = {};
  for (const arm of arms) {
    console.log(`Running ${arm.label} (${arm.model})...`);
    const result = await generateFinalOpinion({
      mode,
      ctx,
      model: arm.model,
      thinkingLevel: arm.thinkingLevel,
    });
    const opinionPath = join(outDir, `${arm.id}-opinion.md`);
    await writeFile(opinionPath, result.text, 'utf8');
    opinionTexts[arm.id] = result.text;
    if (result.thoughtSummaries?.length) {
      await writeFile(
        join(outDir, `${arm.id}-thoughts.md`),
        result.thoughtSummaries.join('\n\n---\n\n'),
        'utf8',
      );
    }
    results[arm.id] = {
      model: result.model,
      mode: result.mode,
      stopReason: result.stopReason,
      latencyMs: result.latencyMs,
      usage: result.usage,
      opinionFile: opinionPath,
    };
    console.log(`  Wrote ${opinionPath} (${result.latencyMs} ms)\n`);
  }

  const baseline = await store.getJobResult?.(args.jobId);
  const meta = {
    jobId: args.jobId,
    tract: ctx.tract,
    abstractCount: ctx.abstracts.length,
    segmentSummaryCount: ctx.segmentSummaries.length,
    mode,
    geminiThinkingLevel: thinkingLevel,
    productionBaseline: baseline
      ? {
          modelUsed: baseline.modelUsed,
          inputTokens: baseline.inputTokens,
          outputTokens: baseline.outputTokens,
          synthesisDurationMs: baseline.synthesisDurationMs,
        }
      : null,
    arms: results,
    armIds: { sonnet: sonnetArmId, gemini: geminiArmId },
    armLabels: { sonnet: args.sonnetModel, gemini: args.geminiModel },
  };
  await writeFile(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  const html = buildComparisonHtml(meta, opinionTexts[sonnetArmId] || '', opinionTexts[geminiArmId] || '');
  const htmlPath = join(outDir, 'comparison.html');
  await writeFile(htmlPath, html, 'utf8');

  if (baseline?.finalTitleOpinion) {
    await writeFile(join(outDir, 'production-baseline-opinion.md'), baseline.finalTitleOpinion, 'utf8');
  }

  console.log(`Done. Open ${htmlPath} in a browser to compare side by side.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(err => {
    console.error(err.message || err);
    process.exit(1);
  });
}
