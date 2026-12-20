import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import vm from 'node:vm';
import { createServer } from '../server.js';
import { createOcrCompareHandler } from '../api/ocr-compare.js';
import { spawnSync } from 'node:child_process';

process.env.NODE_ENV = 'test';
delete process.env.K_SERVICE;
delete process.env.DATABASE_URL;
process.env.APP_PASSWORD = 'ocr-test-password';
process.env.OCR_COMPARE_ENABLED = 'true';

async function withServer(fn, options = {}) {
  const server = createServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

async function request(base, options = {}) {
  return fetch(`${base}/api/ocr-compare`, {
    headers: { 'x-app-password': 'ocr-test-password', 'content-type': 'application/json' },
    ...options,
  });
}

test('OCR lab metadata reports current Gemini, Gemini 4 Hydrogen and Haiku 5.5 without starting model calls', async () => {
  await withServer(async base => {
    const response = await request(base);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/json/);
    const config = await response.json();
    assert.deepEqual(config.models.map(model => model.id), ['gemini-helium', 'gemini-4-hydrogen', 'claude-haiku-5-5']);
    assert.equal(config.models[1].thinkingLevel, 'medium');
    assert.equal(config.models[2].label, 'Claude Haiku 5.5');
    assert.equal(config.models[2].effort, 'medium');
    assert.equal(config.models[2].thinkingLevel, 'adaptive, effort medium');
    assert.deepEqual(config.models.map(model => model.maxTokens), [16000, 16000, 16000], 'lab limit is shared and larger than production\'s 2,000');
    assert.equal(config.maxPages, 60);
    assert.equal(config.maxBytes, 12_000_000);
    assert.deepEqual(config.models.map(model => model.effortLevels), [['minimal', 'low', 'medium', 'high', 'xhigh'], ['low', 'medium', 'high', 'xhigh'], ['low', 'medium', 'high', 'xhigh', 'max']], 'Helium supports five levels; Hydrogen has xhigh and no minimal; Haiku 5.5 takes five levels');
    assert.deepEqual(config.models.map(model => model.effort), ['low', 'medium', 'medium']);
  });
});

test('per-model efforts from the browser reach each provider call and the report', async () => {
  const calls = [];
  await withServer(async base => {
    const response = await request(base, { method: 'POST', body: JSON.stringify({ ...document, efforts: ['low', 'xhigh', 'max'] }) });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(calls.find(call => call.model === 'gemini-helium').thinkingLevel, 'low');
    assert.equal(calls.find(call => call.model === 'gemini-4-hydrogen').thinkingLevel, 'xhigh');
    const haiku = calls.find(call => call.model === 'claude-haiku-5-5');
    assert.equal(haiku.effort, 'max');
    assert.equal(haiku.thinkingLevel, undefined);
    assert.deepEqual(report.models.map(model => model.effort), ['low', 'xhigh', 'max']);
    assert.equal(report.models[2].thinkingLevel, 'adaptive, effort max');
  }, { ocrCompareModelClient: async call => { calls.push(call); return { text: 'GRANTOR: Test' }; } });
});

test('a configured baseline thinking level is preselected without a separate default option', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { createOcrCompareHandler } from './api/ocr-compare.js'; const res={setHeader(){},status(code){this.code=code;return this;},json(body){console.log(JSON.stringify(body.models[0]));}}; await createOcrCompareHandler()({method:'GET',headers:{'x-app-password':'ocr-test-password'},socket:{}},res);`], { encoding: 'utf8', env: { ...process.env, GEMINI_THINKING_LEVEL: 'minimal' } });
  assert.equal(result.status, 0, result.stderr);
  const baseline = JSON.parse(result.stdout);
  assert.equal(baseline.effort, 'minimal');
  assert.deepEqual(baseline.effortLevels, ['minimal', 'low', 'medium', 'high', 'xhigh']);
});

test('baselines that reject minimal get no minimal button', () => {
  const levels = model => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { createOcrCompareHandler } from './api/ocr-compare.js'; const res={setHeader(){},status(code){this.code=code;return this;},json(body){console.log(JSON.stringify(body.models[0].effortLevels));}}; await createOcrCompareHandler()({method:'GET',headers:{'x-app-password':'ocr-test-password'},socket:{}},res);`], { encoding: 'utf8', env: { ...process.env, ABSTRACT_MODEL: model, GEMINI_THINKING_LEVEL: '' } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  for (const model of ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.1-pro-preview', 'gemini-3-pro-preview']) assert.ok(!levels(model).includes('minimal'), model);
  for (const model of ['gemini-3.8-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash']) assert.ok(levels(model).includes('minimal'), model);
});

test('legacy Flash-Lite can still use the provider default; Helium uses low', () => {
  const legacy = baselineWireScenario('gemini-3.1-flash-lite', '', [{ method: 'POST', efforts: ['default', 'medium', 'medium'] }]);
  assert.equal(legacy.responses[0].code, 200);
  assert.equal(legacy.calls[0].body.generationConfig.thinkingConfig, undefined);
  assert.equal(legacy.responses[0].body.models[0].costUsd, (10 * 0.25 + 5 * 1.5) / 1_000_000);
  const invalid = baselineWireScenario('gemini-3.1-flash-lite', '', [{ method: 'POST', efforts: ['xhigh', 'high', 'medium'] }]);
  assert.equal(invalid.responses[0].code, 400);
  assert.equal(invalid.calls.length, 0);
  const helium = baselineWireScenario('', '', [{ method: 'POST' }]);
  assert.equal(helium.responses[0].code, 200);
  assert.match(helium.calls[0].url, /gemini-helium:generateContent$/);
  assert.deepEqual(helium.calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
});

test('unsupported or malformed efforts are rejected before any provider call', async () => {
  let calls = 0;
  await withServer(async base => {
    for (const efforts of [['minimal', 'minimal', 'medium'], ['low', 'medium', 'ultra'], ['low', 'medium'], 'high', ['low', 'medium', null], ['default', 'default', 'medium']]) {
      const response = await request(base, { method: 'POST', body: JSON.stringify({ ...document, efforts }) });
      assert.equal(response.status, 400, JSON.stringify(efforts));
    }
    assert.equal(calls, 0);
  }, { ocrCompareModelClient: async () => { calls++; return {}; } });
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1kAAAAASUVORK5CYII=';
const document = { filename: 'deed.png', pages: [{ mediaType: 'image/png', data: PNG }] };

function baselineWireScenario(model, configured, requests) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createOcrCompareHandler } from './api/ocr-compare.js';
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      if (String(url).startsWith('https://generativelanguage.googleapis.com/')) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'GRANTOR: Wire Fixture' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }));
      }
      if (String(url) === 'https://api.anthropic.com/v1/messages') {
        return new Response(JSON.stringify({ model: body.model, content: [{ type: 'text', text: 'GRANTOR: Wire Fixture' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
      }
      throw new Error('Unexpected network target blocked: ' + url);
    };
    const handler = createOcrCompareHandler();
    const responses = [];
    for (const request of ${JSON.stringify(requests)}) {
      const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { responses.push({ code: this.code, body, calls: calls.length }); } };
      await handler({ method: request.method, headers: { 'x-app-password': 'ocr-test-password' }, socket: {}, body: { ...${JSON.stringify(document)}, ...(request.efforts === undefined ? {} : { efforts: request.efforts }) } }, res);
    }
    console.log(JSON.stringify({ responses, calls }));
  `], { encoding: 'utf8', env: { ...process.env, ABSTRACT_MODEL: model, GEMINI_THINKING_LEVEL: configured, GEMINI_THINKING_BUDGET: '', GEMINI_INCLUDE_THOUGHTS: '', OCR_COMPARE_MAX_TOKENS: '8000', GEMINI_API_KEY: 'synthetic-no-network', ANTHROPIC_API_KEY: 'synthetic-no-network', MODEL_PROVIDER: 'openrouter', OPENROUTER_API_KEY: '' } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// https://ai.google.dev/gemini-api/docs/generate-content/thinking lists only minimal/high for Flash-Lite Image.
test('Flash-Lite Image metadata offers exactly minimal/high plus default only when unset', () => {
  for (const configured of ['', 'minimal', 'high']) {
    const { responses: [response], calls } = baselineWireScenario('gemini-3.1-flash-lite-image', configured, [{ method: 'GET' }]);
    assert.equal(response.code, 200);
    assert.deepEqual(response.body.models[0].effortLevels, configured ? ['minimal', 'high'] : ['default', 'minimal', 'high']);
    assert.equal(response.body.models[0].effort, configured || 'default');
    assert.equal(response.body.models[0].thinkingLevel, configured || 'default');
    assert.deepEqual(calls, []);
  }
});

test('Flash-Lite Image rejects low/medium before any inference', () => {
  const { responses, calls } = baselineWireScenario('gemini-3.1-flash-lite-image', '', ['low', 'medium'].map(effort => ({ method: 'POST', efforts: [effort, 'medium', 'max'] })));
  for (const response of responses) {
    assert.equal(response.code, 400);
    assert.match(response.body.error, /Current Gemini does not support effort/);
    assert.equal(response.calls, 0);
  }
  assert.deepEqual(calls, []);
});

test('Flash with configured minimal rejects metadata and old/explicit clients before any inference', () => {
  const { responses, calls } = baselineWireScenario('gemini-3.8-flash', 'minimal', [{ method: 'GET' }, { method: 'POST' }, { method: 'POST', efforts: ['high', 'medium', 'max'] }]);
  for (const response of responses) {
    assert.equal(response.code, 503);
    assert.match(response.body.error, /GEMINI_THINKING_LEVEL/);
    assert.match(response.body.error, /gemini-3\.8-flash/);
    assert.equal(response.body.models, undefined);
    assert.equal(response.calls, 0);
  }
  assert.deepEqual(calls, []);
});

test('unrecognized configured thinking levels fail closed instead of becoming provider default', () => {
  for (const configured of ['slow', 'default', '__proto__']) {
    const { responses, calls } = baselineWireScenario('gemini-3.8-flash', configured, [{ method: 'GET' }, { method: 'POST' }]);
    for (const response of responses) {
      assert.equal(response.code, 503, configured);
      assert.match(response.body.error, /GEMINI_THINKING_LEVEL/);
      assert.equal(response.body.models, undefined);
      assert.equal(response.calls, 0);
    }
    assert.deepEqual(calls, []);
  }
});

test('model-specific invalid configured defaults reject all slots before inference', () => {
  for (const [model, configured] of [['gemini-3.1-flash-lite-image', 'low'], ['gemini-3.1-flash-lite-image', 'medium'], ['gemini-3.1-pro-preview', 'minimal']]) {
    const { responses, calls } = baselineWireScenario(model, configured, [{ method: 'GET' }, { method: 'POST' }, { method: 'POST', efforts: ['high', 'medium', 'max'] }]);
    for (const response of responses) {
      assert.equal(response.code, 503, `${model}/${configured}`);
      assert.match(response.body.error, /GEMINI_THINKING_LEVEL/);
      assert.equal(response.calls, 0);
    }
    assert.deepEqual(calls, []);
  }
});

test('Flash-Lite Image supported efforts reach direct wire builders and accurate reports', () => {
  const { responses, calls } = baselineWireScenario('gemini-3.1-flash-lite-image', '', ['default', 'minimal', 'high'].map(effort => ({ method: 'POST', efforts: [effort, 'high', 'max'] })));
  assert.equal(calls.length, 9, 'one direct call per slot per comparison, without retries');
  for (const [index, effort] of ['default', 'minimal', 'high'].entries()) {
    const response = responses[index];
    assert.equal(response.code, 200);
    const [baseline, candidate, haiku] = calls.slice(index * 3, index * 3 + 3);
    assert.match(baseline.url, /gemini-3\.1-flash-lite-image:generateContent$/);
    assert.deepEqual(baseline.body.generationConfig.thinkingConfig, effort === 'default' ? undefined : { thinkingLevel: effort });
    assert.match(candidate.url, /gemini-4-hydrogen:generateContent$/);
    assert.deepEqual(candidate.body.generationConfig.thinkingConfig, { thinkingLevel: 'high' });
    assert.equal(haiku.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(haiku.body.model, 'claude-haiku-5-5');
    assert.deepEqual(haiku.body.output_config, { effort: 'max' });
    assert.deepEqual(baseline.body.contents, candidate.body.contents);
    assert.ok(!('thinking' in haiku.body) && !('temperature' in haiku.body));
    assert.deepEqual(response.body.models.map(model => model.effort), [effort, 'high', 'max']);
    assert.deepEqual(response.body.models.map(model => model.thinkingLevel), [effort, 'high', 'adaptive, effort max']);
    assert.deepEqual(response.body.models[0].effortLevels, ['default', 'minimal', 'high']);
    assert.equal(response.body.models[0].costUsd, null, 'an unpriced baseline must not inherit Flash-Lite pricing');
    assert.ok(response.body.models.every(model => model.text === 'GRANTOR: Wire Fixture' && model.error === undefined));
    assert.ok(!JSON.stringify(response.body).includes(PNG));
  }
});

test('valid configured defaults and omitted efforts preserve old clients and fixed candidate settings', () => {
  for (const [model, configured, expected] of [
    ['gemini-3.1-flash-lite-image', 'minimal', 'minimal'],
    ['gemini-3.1-flash-lite-image', ' HIGH ', 'high'],
    ['gemini-3.8-flash', 'low', 'low'],
    ['gemini-3.8-flash', 'medium', 'medium'],
    ['gemini-3.8-flash', 'high', 'high'],
    ['gemini-3.1-pro-preview', 'medium', 'medium'],
    ['gemini-3.1-flash-lite', 'minimal', 'minimal'],
    ['gemini-helium', '', 'low'],
    ['gemini-helium', 'medium', 'medium'],
    ['gemini-3.8-flash', '   ', 'default'],
  ]) {
    const { responses: [metadata, report], calls } = baselineWireScenario(model, configured, [{ method: 'GET' }, { method: 'POST' }]);
    assert.equal(metadata.code, 200, `${model}/${configured}`);
    assert.equal(metadata.calls, 0);
    assert.equal(metadata.body.models[0].effort, expected);
    assert.equal(metadata.body.models[0].effortLevels.includes('default'), expected === 'default');
    assert.deepEqual(metadata.body.models[1].effortLevels, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(metadata.body.models[2].effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(report.code, 200);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, expected === 'default' ? undefined : { thinkingLevel: expected });
    assert.deepEqual(calls[1].body.generationConfig.thinkingConfig, { thinkingLevel: 'medium' });
    assert.deepEqual(calls[2].body.output_config, { effort: 'medium' });
    assert.deepEqual(report.body.models.map(model => model.effort), [expected, 'medium', 'medium']);
    assert.deepEqual(report.body.models.map(model => model.thinkingLevel), [expected, 'medium', 'adaptive, effort medium']);
  }
});

test('PDF renderer serves allowlisted local modules and image decoders, not arbitrary package files', async () => {
  await withServer(async base => {
    for (const name of ['pdf.mjs', 'pdf.worker.mjs']) {
      const response = await fetch(`${base}/vendor/pdfjs/${name}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /javascript/);
      assert.match(await response.text(), /pdfjs/);
    }
    const wasm = await fetch(`${base}/vendor/pdfjs/wasm/jbig2.wasm`);
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    const bytes = new Uint8Array(await wasm.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], [0, 97, 115, 109]);
    const denied = await fetch(`${base}/vendor/pdfjs/package.json`);
    assert.equal(denied.status, 404);
  });
});

test('index.html serves pinned jsPDF and pdf-lib locally with verified SRI hashes and no external script host', async () => {
  await withServer(async base => {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.doesNotMatch(html, /cdnjs\.cloudflare\.com/);
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=["']https?:/i);
    assert.match(html, /http-equiv="Content-Security-Policy"[^>]*script-src 'self' 'wasm-unsafe-eval'(?=;|")/);

    const externalScripts = [...html.matchAll(/<script\b([^>]*\bsrc="([^"]+)"[^>]*)><\/script>/g)];
    assert.deepEqual(externalScripts.map(m => m[2]), ['/vendor/jspdf/jspdf.umd.min.js', '/vendor/pdf-lib/pdf-lib.min.js', '/app.js']);

    const hashes = new Map();
    for (const [, attrs, src] of externalScripts.filter(([, , src]) => src.startsWith('/vendor/'))) {
      const integrity = attrs.match(/\bintegrity="(sha384-[A-Za-z0-9+/=]+)"/)?.[1];
      assert.ok(integrity, `${src} must carry a sha384 integrity attribute`);
      assert.match(attrs, /\bcrossorigin="anonymous"/);
      const res = await fetch(`${base}${src}`);
      assert.equal(res.status, 200, `${src} must return 200`);
      assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const bytes = Buffer.from(await res.arrayBuffer());
      if (res.headers.get('content-encoding') !== 'gzip') {
        assert.equal(Number(res.headers.get('content-length')), bytes.byteLength);
      }
      const actual = `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
      assert.equal(actual, integrity, `${src} bytes must match its SRI attribute`);
      hashes.set(src, { integrity, bytes });
      const head = await fetch(`${base}${src}`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(Number(head.headers.get('content-length')), bytes.byteLength);
    }

    const appJsRes = await fetch(`${base}/app.js`);
    assert.equal(appJsRes.status, 200);
    const appJsText = await appJsRes.text();
    assert.match(appJsText, /const JSPDF_SRC = '\/vendor\/jspdf\/jspdf\.umd\.min\.js';/);
    const retryHash = appJsText.match(/const JSPDF_INTEGRITY = '([^']+)';/)?.[1];
    assert.equal(retryHash, hashes.get('/vendor/jspdf/jspdf.umd.min.js').integrity);

    const ctx = {
      window: {}, self: {}, navigator: { userAgent: 'Mozilla/5.0' },
      document: { createElement: () => ({ getContext: () => ({}) }) },
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
      Float32Array, Float64Array, BigInt64Array, BigUint64Array,
      ArrayBuffer, DataView, TextEncoder, TextDecoder, URL, Blob, console,
    };
    ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
    vm.runInNewContext(hashes.get('/vendor/jspdf/jspdf.umd.min.js').bytes.toString('utf8'), ctx);
    assert.equal(typeof ctx.window.jspdf?.jsPDF, 'function');
    const doc = new ctx.window.jspdf.jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
    doc.text('Mineral Ownership Builder', 20, 20);
    assert.equal(Buffer.from(doc.output('arraybuffer')).subarray(0, 5).toString(), '%PDF-');

    for (const deniedPath of ['/vendor', '/vendor/', '/vendor/jspdf/package.json', '/vendor/pdf-lib/package.json', '/vendor/unknown.js']) {
      const denied = await fetch(`${base}${deniedPath}`);
      assert.equal(denied.status, 404, `${deniedPath} must return 404, never index.html`);
      assert.match(denied.headers.get('content-type'), /application\/json/);
    }
  });
});

test('one upload starts all models concurrently with identical visual input and production prompt', async () => {
  const calls = [];
  const releases = [];
  await withServer(async base => {
    const pending = request(base, { method: 'POST', body: JSON.stringify(document) });
    for (let i = 0; i < 50 && calls.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
    try {
      assert.equal(calls.length, 3, 'All providers must start before any completes');
      assert.deepEqual(calls.map(call => call.model), ['gemini-helium', 'gemini-4-hydrogen', 'claude-haiku-5-5']);
      assert.deepEqual(calls[0].messages, calls[1].messages);
      assert.deepEqual(calls[0].messages, calls[2].messages);
      assert.equal(calls[0].system, calls[2].system);
      assert.equal(calls[2].effort, 'medium');
      assert.equal(calls[2].thinkingLevel, undefined, 'Claude uses effort, not a Gemini thinking level');
      assert.equal(calls[0].system, calls[1].system);
      assert.match(calls[0].system, /expert oil and gas title attorney/);
      assert.equal(calls[0].messages[0].content[0].source.data, PNG);
      assert.equal(calls[1].thinkingLevel, 'medium');
    } finally { releases.forEach(resolve => resolve()); }
    const response = await pending;
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.inputMode, 'rendered_images');
    assert.equal(report.pageCount, 1);
    assert.equal(report.models[0].fields.GRANTOR, 'Sample Owner');
    assert.equal(report.models[0].usage.thinking_tokens, 20);
    assert.equal(report.models[0].costUsd, (100 * 1.5 + 70 * 7.5) / 1_000_000);
    assert.equal(report.models.length, 3);
    assert.equal(report.models[2].costUsd, (100 * 0.1 + 50 * 0.5) / 1_000_000, 'Haiku output_tokens already include thinking');
    assert.equal(report.models[2].costRates.source, 'https://platform.claude.com/docs/en/about-claude/pricing');
    assert.ok(report.models.every(model => Number.isFinite(model.latencyMs)));
    assert.ok(!JSON.stringify(report).includes(PNG), 'Report must not retain uploaded bytes');
  }, { ocrCompareModelClient: async call => {
    calls.push(call);
    await new Promise(resolve => releases.push(resolve));
    return { text: 'GRANTOR: Sample Owner\nGRANTEE: Test Buyer', usage: call.model.startsWith('claude-') ? { input_tokens: 100, output_tokens: 50 } : { input_tokens: 100, output_tokens: 50, thinking_tokens: 20 }, stopReason: 'STOP', model: `${call.model}-version` };
  } });
});

test('disabled lab and unauthorized requests never call providers', async () => {
  let calls = 0;
  await withServer(async base => {
    process.env.OCR_COMPARE_ENABLED = 'false';
    try { assert.equal((await request(base, { method: 'POST', body: JSON.stringify(document) })).status, 404); }
    finally { process.env.OCR_COMPARE_ENABLED = 'true'; }
    const denied = await request(base, { method: 'POST', headers: { 'x-app-password': 'wrong', 'content-type': 'application/json' }, body: JSON.stringify(document) });
    assert.equal(denied.status, 401);
    assert.equal(calls, 0);
  }, { ocrCompareModelClient: async () => { calls++; return {}; } });
});

test('rendered PDF pages are all sent as images despite the original .pdf filename', async () => {
  const calls = [];
  await withServer(async base => {
    const response = await request(base, { method: 'POST', body: JSON.stringify({ filename: 'deed.pdf', pages: [document.pages[0], document.pages[0]] }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).filename, 'deed.pdf');
    for (const call of calls) {
      assert.deepEqual(call.messages, [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
        { type: 'text', text: 'Abstract the following document as DOCUMENT #1 (deed.pdf (rendered pages)). Label the section clearly as DOCUMENT #1:. Extract every relevant fact. Do not guess at anything illegible.' },
      ] }]);
      assert.equal(call.messages[0].content.filter(block => block.type === 'image').length, 2);
      assert.ok(call.messages[0].content.every(block => block.type !== 'document'));
      assert.ok(call.messages[0].content.filter(block => block.type === 'image').every(block => block.source.media_type === 'image/png'));
    }
    assert.equal(calls.length, 3);
  }, { ocrCompareModelClient: async call => { calls.push(call); return { text: 'GRANTOR: Test' }; } });
});

test('accepts 60 rendered pages and rejects 61 without calling providers', async () => {
  const calls = [];
  await withServer(async base => {
    const ok = await request(base, { method: 'POST', body: JSON.stringify({ filename: 'long.pdf', pages: Array.from({ length: 60 }, () => document.pages[0]) }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).pageCount, 60);
    assert.equal(calls.length, 3);
    for (const call of calls) assert.equal(call.messages[0].content.filter(block => block.type === 'image').length, 60);
    const tooMany = await request(base, { method: 'POST', body: JSON.stringify({ filename: 'long.pdf', pages: Array.from({ length: 61 }, () => document.pages[0]) }) });
    assert.equal(tooMany.status, 400);
    assert.equal(calls.length, 3);
  }, { ocrCompareModelClient: async call => { calls.push(call); return { text: 'GRANTOR: Test' }; } });
});

// Direct handler call with a stub model client: no network, no provider keys.
// Each call gets its own client address so the failed-password lockout never carries between calls.
let labClient = 0;
async function callLab(method, { env = {}, headers = {}, body } = {}) {
  const saved = { ...process.env };
  const calls = [];
  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(payload) { this.body = payload; return this; } };
  for (const [key, value] of Object.entries({ NODE_ENV: 'test', K_SERVICE: undefined, ...env })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  try {
    await createOcrCompareHandler({ modelClient: async call => { calls.push(call); return { text: 'GRANTOR: Local Owner', usage: { input_tokens: 1, output_tokens: 1 }, stopReason: 'STOP', model: call.model }; } })({ method, headers, socket: { remoteAddress: `203.0.113.${++labClient % 250}` }, body }, res);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    for (const key of ['NODE_ENV', 'K_SERVICE']) if (!(key in saved)) delete process.env[key];
  }
  return { code: res.code, body: res.body, calls };
}

test('local use without APP_PASSWORD needs no password for GET and POST, and says so in the metadata', async () => {
  for (const env of [{ APP_PASSWORD: undefined }, { APP_PASSWORD: undefined, NODE_ENV: undefined }]) {
    const metadata = await callLab('GET', { env });
    assert.equal(metadata.code, 200);
    assert.equal(metadata.body.passwordRequired, false);
    assert.equal(metadata.body.models.length, 3);
    const run = await callLab('POST', { env, body: document });
    assert.equal(run.code, 200);
    assert.equal(run.calls.length, 3, 'the stub client ran all three columns');
    assert.equal(run.body.models[0].fields.GRANTOR, 'Local Owner');
  }
});

test('production without APP_PASSWORD stays closed for NODE_ENV=production and for K_SERVICE', async () => {
  for (const env of [{ APP_PASSWORD: undefined, NODE_ENV: 'production' }, { APP_PASSWORD: undefined, K_SERVICE: 'titlework' }, { APP_PASSWORD: '', K_SERVICE: 'titlework' }]) {
    for (const method of ['GET', 'POST']) {
      const response = await callLab(method, { env, body: document });
      assert.equal(response.code, 503, `${JSON.stringify(env)} ${method}`);
      assert.match(response.body.error, /APP_PASSWORD/);
      assert.equal(response.calls.length, 0);
    }
  }
});

test('with APP_PASSWORD set the password is still required, locally and in production', async () => {
  for (const extra of [{}, { NODE_ENV: 'production' }, { K_SERVICE: 'titlework' }]) {
    const env = { APP_PASSWORD: 'ocr-test-password', ...extra };
    for (const method of ['GET', 'POST']) {
      const missing = await callLab(method, { env, body: document });
      assert.equal(missing.code, 401, `${JSON.stringify(extra)} ${method} without header`);
      assert.equal(missing.calls.length, 0);
      const wrong = await callLab(method, { env, headers: { 'x-app-password': 'wrong' }, body: document });
      assert.equal(wrong.code, 401);
    }
    const metadata = await callLab('GET', { env, headers: { 'x-app-password': 'ocr-test-password' } });
    assert.equal(metadata.code, 200);
    assert.equal(metadata.body.passwordRequired, true);
    const run = await callLab('POST', { env, headers: { 'x-app-password': 'ocr-test-password' }, body: document });
    assert.equal(run.code, 200);
    assert.equal(run.calls.length, 3);
  }
});

test('a disabled lab is still 404 with no password in local mode', async () => {
  const response = await callLab('GET', { env: { APP_PASSWORD: undefined, OCR_COMPARE_ENABLED: 'false' } });
  assert.equal(response.code, 404);
});

test('a failed model is sanitized and does not discard the other output or retry', async () => {
  let calls = 0;
  await withServer(async base => {
    const response = await request(base, { method: 'POST', body: JSON.stringify(document) });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.models[0].text, 'GRANTOR: Verified Fixture');
    assert.match(report.models[1].error, /REDACTED/);
    assert.ok(!report.models[1].error.includes('AIzaABCDEFGHIJKLMNOPQRSTUV'));
    assert.equal(calls, 3);
    assert.equal(report.models[0].costUsd, null, 'Missing usage must not become a zero cost estimate');
    assert.equal(report.models[2].costUsd, null, 'Missing Claude usage must not become a zero cost estimate');
  }, { ocrCompareModelClient: async ({ model }) => {
    calls++;
    if (model === 'gemini-4-hydrogen') throw new Error('provider error key=AIzaABCDEFGHIJKLMNOPQRSTUV');
    return { text: 'GRANTOR: Verified Fixture' };
  } });
});

test('invalid, non-image and excessive page inputs are rejected before provider calls', async () => {
  let calls = 0;
  await withServer(async base => {
    const invalid = [null, {}, { ...document, filename: '' }, { ...document, pages: [] }, { ...document, pages: Array(61).fill(document.pages[0]) }, { ...document, pages: [{ mediaType: 'application/pdf', data: PNG }] }, { ...document, pages: [{ mediaType: 'image/png', data: 'not base64' }] }, { ...document, pages: [{ mediaType: 'image/png', data: Buffer.from('plain text').toString('base64') }] }];
    for (const body of invalid) assert.equal((await request(base, { method: 'POST', body: JSON.stringify(body) })).status, 400);
    assert.equal(calls, 0);
  }, { ocrCompareModelClient: async () => { calls++; return {}; } });
});

test('overlapping requests are rejected and the slot is released after provider failure', async () => {
  const releases = [];
  let calls = 0;
  await withServer(async base => {
    const pending = request(base, { method: 'POST', body: JSON.stringify(document) });
    for (let i = 0; i < 50 && calls < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const response = await request(base, { method: 'POST', body: JSON.stringify(document) });
    try {
      assert.equal(response.status, 429);
      assert.equal(calls, 3);
    } finally { releases.forEach(resolve => resolve()); }
    await pending;
    const next = await request(base, { method: 'POST', body: JSON.stringify(document) });
    assert.equal(next.status, 200);
    assert.equal(calls, 6);
  }, { ocrCompareModelClient: async () => {
    calls++;
    if (calls <= 3) await new Promise(resolve => releases.push(resolve));
    throw new Error('synthetic provider failure');
  } });
});

test('the lab uses direct Gemini and direct Anthropic even when production provider is OpenRouter', async () => {
  const nativeFetch = globalThis.fetch;
  const providerCalls = [];
  const anthropicCalls = [];
  process.env.GEMINI_API_KEY = 'synthetic-test-key';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-synthetic-test-key';
  delete process.env.OPENROUTER_API_KEY;
  process.env.MODEL_PROVIDER = 'openrouter';
  process.env.GEMINI_THINKING_LEVEL = 'minimal';
  process.env.OCR_COMPARE_MAX_TOKENS = '8000';
  globalThis.fetch = async (url, options) => {
    if (String(url) === 'https://api.anthropic.com/v1/messages') {
      anthropicCalls.push({ headers: options.headers, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'scratch' }, { type: 'text', text: 'GRANTOR: Claude Fixture' }], usage: { input_tokens: 200, output_tokens: 40 } }), { status: 200 });
    }
    if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return nativeFetch(url, options);
    providerCalls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'GRANTOR: API Fixture' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 10 } }), { status: 200 });
  };
  try {
    await withServer(async base => {
      const response = await request(base, { method: 'POST', body: JSON.stringify(document) });
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(providerCalls.length, 2, 'two Gemini calls; Haiku goes to Anthropic');
      assert.match(providerCalls[1].url, /gemini-4-hydrogen:generateContent$/);
      assert.equal(providerCalls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'minimal');
      assert.equal(providerCalls[1].body.generationConfig.thinkingConfig.thinkingLevel, 'medium');
      assert.deepEqual(providerCalls[0].body.contents, providerCalls[1].body.contents);
      assert.equal(report.models[0].text, 'GRANTOR: API Fixture');
      assert.equal(anthropicCalls.length, 1);
      const [claude] = anthropicCalls;
      assert.equal(claude.headers['x-api-key'], 'sk-ant-synthetic-test-key');
      assert.equal(claude.body.model, 'claude-haiku-5-5');
      assert.deepEqual(claude.body.output_config, { effort: 'medium' });
      assert.equal(claude.body.max_tokens, report.models[2].maxTokens);
      assert.ok(!('thinking' in claude.body) && !('temperature' in claude.body), 'Haiku 5.5 rejects sampling overrides');
      assert.equal(claude.body.messages[0].content[0].type, 'image');
      assert.equal(claude.body.messages[0].content[0].source.data, PNG);
      assert.equal(report.models[2].text, 'GRANTOR: Claude Fixture', 'thinking blocks are not part of the output text');
      assert.equal(report.models[2].error, undefined);
      assert.equal(report.models[2].costUsd, (200 * 0.1 + 40 * 0.5) / 1_000_000);
      assert.ok(!JSON.stringify(report).includes('sk-ant-synthetic-test-key'));
    });
  } finally {
    globalThis.fetch = nativeFetch;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.MODEL_PROVIDER;
    delete process.env.GEMINI_THINKING_LEVEL;
    delete process.env.OCR_COMPARE_MAX_TOKENS;
  }
});

test('Gemini 2.5 baseline with a thinking budget rejects metadata and comparisons before provider calls', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createOcrCompareHandler } from './api/ocr-compare.js';
    let calls = 0;
    const handler = createOcrCompareHandler({ modelClient: async () => { calls++; return { text: 'fixture' }; } });
    const responses = [];
    for (const method of ['GET', 'POST']) {
      const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { responses.push({ code: this.code, body }); } };
      await handler({ method, headers: { 'x-app-password': 'ocr-test-password' }, socket: {}, body: ${JSON.stringify(document)} }, res);
    }
    console.log(JSON.stringify({ responses, calls }));
  `], { encoding: 'utf8', env: { ...process.env, ABSTRACT_MODEL: 'gemini-2.5-flash', GEMINI_THINKING_BUDGET: '1024', GEMINI_THINKING_LEVEL: '' } });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  for (const response of report.responses) {
    assert.equal(response.code, 503);
    assert.match(response.body.error, /Gemini 3-series ABSTRACT_MODEL/);
    assert.equal(response.body.models, undefined, 'Unsupported baseline must not return misleading thinking metadata');
  }
  assert.equal(report.calls, 0, 'Unsupported baseline must not start either provider');
});

test('current-model metadata follows server ABSTRACT_MODEL override', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { createOcrCompareHandler } from './api/ocr-compare.js'; const res={setHeader(){},status(code){this.code=code;return this;},json(body){console.log(JSON.stringify({code:this.code,body}));}}; await createOcrCompareHandler()({method:'GET',headers:{'x-app-password':'ocr-test-password'},socket:{}},res);`], { encoding: 'utf8', env: { ...process.env, ABSTRACT_MODEL: 'gemini-3.5-flash' } });
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout);
  assert.equal(response.code, 200);
  assert.equal(response.body.models[0].id, 'gemini-3.5-flash');
});

test('a missing ANTHROPIC_API_KEY fails only the Haiku column and leaves Gemini results intact', async () => {
  const nativeFetch = globalThis.fetch;
  let anthropicRequests = 0;
  process.env.GEMINI_API_KEY = 'synthetic-test-key';
  delete process.env.ANTHROPIC_API_KEY;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://api.anthropic.com/')) { anthropicRequests++; return new Response('{}', { status: 500 }); }
    if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return nativeFetch(url, options);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'GRANTOR: Gemini Fixture' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }), { status: 200 });
  };
  try {
    await withServer(async base => {
      const response = await request(base, { method: 'POST', body: JSON.stringify(document) });
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(report.models[0].text, 'GRANTOR: Gemini Fixture');
      assert.equal(report.models[0].costUsd, (10 * 1.5 + 5 * 7.5) / 1_000_000, 'absent Gemini thoughtsTokenCount means zero thinking tokens');
      assert.match(report.models[2].error, /ANTHROPIC_API_KEY is required/);
      assert.equal(anthropicRequests, 0);
    });
  } finally { globalThis.fetch = nativeFetch; delete process.env.GEMINI_API_KEY; }
});

test('Haiku cost uses the long-prompt tier and cache rates, and never fabricates a zero', async () => {
  const usages = [
    { input_tokens: 150_000, output_tokens: 1000 },
    { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000, output_tokens: 100 },
    { input_tokens: 1000 },
  ];
  const costs = [];
  for (const usage of usages) {
    await withServer(async base => {
      const report = await (await request(base, { method: 'POST', body: JSON.stringify(document) })).json();
      costs.push(report.models[2]);
    }, { ocrCompareModelClient: async call => ({ text: 'GRANTOR: X', usage: call.model.startsWith('claude-') ? usage : {} }) });
  }
  assert.equal(costs[0].costUsd, (150_000 * 0.5 + 1000 * 2.5) / 1_000_000);
  assert.equal(costs[0].costRates.input, 0.5);
  assert.equal(costs[1].costUsd, (1000 * 0.1 + 2000 * 0.125 + 3000 * 0.01 + 100 * 0.5) / 1_000_000);
  assert.equal(costs[2].costUsd, null);
});

test('OCR_COMPARE_MAX_TOKENS overrides the shared limit and invalid values fall back to the default', () => {
  const run = value => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { createOcrCompareHandler } from './api/ocr-compare.js'; const res={setHeader(){},status(code){this.code=code;return this;},json(body){console.log(JSON.stringify(body.models.map(m=>m.maxTokens)));}}; await createOcrCompareHandler()({method:'GET',headers:{'x-app-password':'ocr-test-password'},socket:{}},res);`], { encoding: 'utf8', env: { ...process.env, OCR_COMPARE_MAX_TOKENS: value } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(run('4096'), [4096, 4096, 4096]);
  assert.deepEqual(run('32000'), [32000, 32000, 32000]);
  for (const bad of ['100', '32001', 'abc', '']) assert.deepEqual(run(bad), [16000, 16000, 16000], `value ${bad}`);
});

test('Claude is streamed with effort above the 8192 non-streaming limit, and sent non-streaming at or below it', async () => {
  const run = async maxTokens => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createOcrCompareHandler } from './api/ocr-compare.js';
      const sse = events => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(events.join('\\n\\n') + '\\n\\n')); c.close(); } }), { status: 200 });
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (String(url).includes('anthropic')) { console.log('CLAUDE ' + JSON.stringify({ stream: body.stream === true, effort: body.output_config?.effort, max: body.max_tokens })); if (body.stream) return sse(['event: message_start\\ndata: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":100}}}', 'event: content_block_delta\\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"GRANTOR: S"}}', 'event: message_delta\\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}', 'event: message_stop\\ndata: {"type":"message_stop"}']); return new Response(JSON.stringify({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'GRANTOR: S' }], usage: { input_tokens: 100, output_tokens: 9 } }), { status: 200 }); }
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'GRANTOR: S' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }), { status: 200 });
      };
      const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(b) { if (b.models?.[2]?.usage) console.log('USAGE ' + JSON.stringify(b.models[2].usage)); } };
      await createOcrCompareHandler()({ method: 'POST', headers: { 'x-app-password': 'ocr-test-password', 'content-type': 'application/json' }, socket: {}, body: { filename: 'a.png', pages: [{ mediaType: 'image/png', data: '${PNG}' }] } }, res);
    `], { encoding: 'utf8', env: { ...process.env, OCR_COMPARE_MAX_TOKENS: String(maxTokens), ANTHROPIC_API_KEY: 'test-key', GEMINI_API_KEY: 'test-key', APP_PASSWORD: 'ocr-test-password', OCR_COMPARE_ENABLED: 'true' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const streamed = await run(16000);
  assert.match(streamed, /CLAUDE \{"stream":true,"effort":"medium","max":16000\}/);
  assert.match(streamed, /USAGE \{[^}]*"input_tokens":100[^}]*"output_tokens":9/, 'streamed usage keeps input tokens for cost');
  assert.match(await run(8192), /CLAUDE \{"stream":false,"effort":"medium","max":8192\}/);
});

test('Haiku thinking tokens are shown from output_tokens_details without being billed twice', async () => {
  await withServer(async base => {
    const report = await (await request(base, { method: 'POST', body: JSON.stringify(document) })).json();
    const haiku = report.models[2];
    assert.equal(haiku.usage.thinking_tokens, 1700);
    assert.equal(haiku.usage.output_tokens, 2853);
    assert.equal(haiku.costUsd, (25199 * 0.1 + 728 * 0.125 + 2853 * 0.5) / 1_000_000, 'thinking is already inside output_tokens');
    assert.equal(report.models[0].usage.thinking_tokens, undefined, 'Gemini usage is untouched');
  }, { ocrCompareModelClient: async call => ({ text: 'GRANTOR: X', usage: call.model.startsWith('claude-')
    ? { input_tokens: 25199, cache_creation_input_tokens: 728, cache_read_input_tokens: 0, output_tokens: 2853, output_tokens_details: { thinking_tokens: 1700 } }
    : { input_tokens: 10, output_tokens: 5 } }) });
});

test('Gemini 4 Hydrogen gets thinkingLevel on the wire, including xhigh, never thinkingBudget or sampling', () => {
  const { responses, calls } = baselineWireScenario('gemini-3.1-flash-lite', '', [
    { method: 'POST', efforts: ['default', 'high', 'medium'] },
    { method: 'POST', efforts: ['default', 'xhigh', 'medium'] },
    { method: 'POST', efforts: ['default', 'low', 'medium'] },
    { method: 'POST' },
  ]);
  assert.deepEqual(responses.map(response => response.code), [200, 200, 200, 200]);
  const hydrogen = calls.filter(call => /gemini-4-hydrogen:generateContent$/.test(call.url));
  assert.deepEqual(hydrogen.map(call => call.body.generationConfig.thinkingConfig), [{ thinkingLevel: 'high' }, { thinkingLevel: 'xhigh' }, { thinkingLevel: 'low' }, { thinkingLevel: 'medium' }], 'an omitted efforts list uses the medium default');
  for (const call of hydrogen) {
    assert.equal(call.body.generationConfig.maxOutputTokens, 8000);
    assert.ok(!('thinkingBudget' in call.body.generationConfig.thinkingConfig));
    for (const key of ['temperature', 'topP', 'topK', 'top_p', 'top_k']) assert.ok(!(key in call.body.generationConfig), key);
  }
  assert.deepEqual(responses.map(response => response.body.models[1].thinkingLevel), ['high', 'xhigh', 'low', 'medium']);
  assert.deepEqual(responses[1].body.models[1].effortLevels, ['low', 'medium', 'high', 'xhigh']);
});

test('Hydrogen metadata offers low, medium, high, xhigh with medium preselected', async () => {
  await withServer(async base => {
    const { models } = await (await request(base)).json();
    const hydrogen = models.find(model => model.id === 'gemini-4-hydrogen');
    assert.equal(hydrogen.label, 'Gemini 4 Hydrogen');
    assert.deepEqual(hydrogen.effortLevels, ['low', 'medium', 'high', 'xhigh']);
    assert.equal(hydrogen.effort, 'medium');
    assert.equal(hydrogen.thinkingLevel, 'medium');
  });
});

test('a POST selecting low or medium for Hydrogen sends that thinkingLevel to the model client and the Gemini wire', async () => {
  for (const level of ['low', 'medium']) {
    const calls = [];
    await withServer(async base => {
      const response = await request(base, { method: 'POST', body: JSON.stringify({ ...document, efforts: ['low', level, 'medium'] }) });
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(calls.length, 3);
      const hydrogen = calls.find(call => call.model === 'gemini-4-hydrogen');
      assert.equal(hydrogen.thinkingLevel, level);
      assert.equal(report.models[1].effort, level);
      assert.equal(report.models[1].thinkingLevel, level);
    }, { ocrCompareModelClient: async call => { calls.push(call); return { text: 'GRANTOR: Test' }; } });
    const wire = baselineWireScenario('gemini-3.1-flash-lite', '', [{ method: 'POST', efforts: ['default', level, 'medium'] }]);
    assert.equal(wire.responses[0].code, 200);
    const [hydrogenCall] = wire.calls.filter(call => /gemini-4-hydrogen:generateContent$/.test(call.url));
    assert.deepEqual(hydrogenCall.body.generationConfig.thinkingConfig, { thinkingLevel: level });
  }
});

test('Gemini 4 Hydrogen rejects minimal and max before any provider call, and Helium also accepts xhigh', async () => {
  let calls = 0;
  await withServer(async base => {
    for (const efforts of [['low', 'minimal', 'medium'], ['low', 'max', 'medium'], ['low', 'default', 'medium']]) {
      const response = await request(base, { method: 'POST', body: JSON.stringify({ ...document, efforts }) });
      assert.equal(response.status, 400, JSON.stringify(efforts));
      assert.match((await response.json()).error, /Gemini 4 Hydrogen does not support effort/);
    }
    assert.equal(calls, 0);
    assert.equal((await request(base, { method: 'POST', body: JSON.stringify({ ...document, efforts: ['low', 'xhigh', 'medium'] }) })).status, 200);
    assert.equal(calls, 3);
    // Helium supports xhigh, unlike legacy Gemini 3 baselines.
    const baselineXhigh = await request(base, { method: 'POST', body: JSON.stringify({ ...document, efforts: ['xhigh', 'high', 'medium'] }) });
    assert.equal(baselineXhigh.status, 200);
    assert.equal(calls, 6);
  }, { ocrCompareModelClient: async () => { calls++; return { text: 'GRANTOR: Test' }; } });
});

test('Gemini 4 Hydrogen cost uses $1.50 input and $7.50 output, with thinking billed as output', async () => {
  await withServer(async base => {
    const report = await (await request(base, { method: 'POST', body: JSON.stringify(document) })).json();
    const hydrogen = report.models[1];
    assert.equal(hydrogen.id, 'gemini-4-hydrogen');
    assert.equal(hydrogen.costUsd, (1000 * 1.5 + (500 + 200) * 7.5) / 1_000_000);
    assert.deepEqual({ input: hydrogen.costRates.input, output: hydrogen.costRates.output }, { input: 1.5, output: 7.5 });
    assert.equal(hydrogen.costRates.source, 'https://ai.google.dev/gemini-api/docs/pricing');
    assert.equal(report.models[0].costUsd, (1000 * 1.5 + 700 * 7.5) / 1_000_000, 'Helium includes thinking tokens');
  }, { ocrCompareModelClient: async call => ({ text: 'GRANTOR: X', usage: call.model.startsWith('claude-') ? { input_tokens: 1, output_tokens: 1 } : { input_tokens: 1000, output_tokens: 500, thinking_tokens: 200 } }) });
  await withServer(async base => {
    const report = await (await request(base, { method: 'POST', body: JSON.stringify(document) })).json();
    assert.equal(report.models[1].costUsd, (1000 * 1.5 + 500 * 7.5) / 1_000_000, 'absent thinking tokens count as zero');
    assert.equal(report.models[1].costUsd, 0.00525);
  }, { ocrCompareModelClient: async call => ({ text: 'GRANTOR: X', usage: call.model.startsWith('claude-') ? { input_tokens: 1, output_tokens: 1 } : { input_tokens: 1000, output_tokens: 500 } }) });
});

test('direct Gemini lab calls send MEDIA_RESOLUTION_HIGH by default and honor GEMINI_PDF_MEDIA_RESOLUTION, while Claude omits it', () => {
  const scenario = (envOverride = {}) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createOcrCompareHandler } from './api/ocr-compare.js';
      const calls = [];
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), body });
        if (String(url).startsWith('https://generativelanguage.googleapis.com/')) {
          return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'GRANTOR: Res Fixture' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }));
        }
        if (String(url) === 'https://api.anthropic.com/v1/messages') {
          return new Response(JSON.stringify({ model: body.model, content: [{ type: 'text', text: 'GRANTOR: Res Fixture' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
        }
        throw new Error('Unexpected network target blocked: ' + url);
      };
      const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
      await createOcrCompareHandler()({ method: 'POST', headers: { 'x-app-password': 'ocr-test-password' }, socket: {}, body: ${JSON.stringify(document)} }, res);
      console.log(JSON.stringify({ code: res.code, calls }));
    `], { encoding: 'utf8', env: { ...process.env, GEMINI_API_KEY: 'synthetic-no-network', ANTHROPIC_API_KEY: 'synthetic-no-network', MODEL_PROVIDER: '', OPENROUTER_API_KEY: '', ...envOverride } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const defaultRun = scenario({ GEMINI_PDF_MEDIA_RESOLUTION: '' });
  assert.equal(defaultRun.code, 200);
  const [dBaseline, dHydrogen, dHaiku] = defaultRun.calls;
  assert.equal(dBaseline.body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
  assert.equal(dHydrogen.body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
  assert.ok(!('mediaResolution' in dHaiku.body));

  const mediumRun = scenario({ GEMINI_PDF_MEDIA_RESOLUTION: 'medium' });
  assert.equal(mediumRun.code, 200);
  assert.equal(mediumRun.calls[0].body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
  assert.equal(mediumRun.calls[1].body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
  assert.ok(!('mediaResolution' in mediumRun.calls[2].body));

  const disabledRun = scenario({ GEMINI_PDF_MEDIA_RESOLUTION: 'false' });
  assert.equal(disabledRun.code, 200);
  assert.ok(!('mediaResolution' in disabledRun.calls[0].body.generationConfig));
  assert.ok(!('mediaResolution' in disabledRun.calls[1].body.generationConfig));
});

test('OpenRouter lab mode does not attach mediaResolution to modelClient calls', async () => {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createOcrCompareHandler } from './api/ocr-compare.js';
    const seen = [];
    const handler = createOcrCompareHandler({ modelClient: async call => { seen.push(call); return { text: 'GRANTOR: Test' }; } });
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ method: 'POST', headers: { 'x-app-password': 'ocr-test-password' }, socket: {}, body: ${JSON.stringify(document)} }, res);
    console.log(JSON.stringify({ code: res.code, hasMediaRes: seen.map(c => 'mediaResolution' in c) }));
  `], { encoding: 'utf8', env: { ...process.env, OCR_COMPARE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'synthetic-key' } });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.code, 200);
  assert.deepEqual(parsed.hasMediaRes, [false, false, false]);
});
