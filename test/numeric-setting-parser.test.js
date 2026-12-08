// Blank numeric settings are unset. Number('') is 0, so a copied clamp
// sticks them at the minimum. Read them with parseSetting or clampInt.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateAbstractPayloadBytes } from '../api/_lib/abstraction.js';
import { mergeUserCacheMinTokens } from '../api/_lib/anthropic-request.js';
import { listenPort } from '../api/_lib/config-utils.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function jsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}

test('a blank prompt-cache minimum stays the default, and a real value still clamps', () => {
  withEnv({ SYNTHESIS_MERGE_CACHE_MIN_TOKENS: undefined }, () => {
    assert.equal(mergeUserCacheMinTokens(), 1024);
  });
  withEnv({ SYNTHESIS_MERGE_CACHE_MIN_TOKENS: '' }, () => {
    assert.equal(mergeUserCacheMinTokens(), 1024);
  });
  withEnv({ SYNTHESIS_MERGE_CACHE_MIN_TOKENS: '   ' }, () => {
    assert.equal(mergeUserCacheMinTokens(), 1024);
  });
  withEnv({ SYNTHESIS_MERGE_CACHE_MIN_TOKENS: '100' }, () => {
    assert.equal(mergeUserCacheMinTokens(), 256);
  });
  withEnv({ SYNTHESIS_MERGE_CACHE_MIN_TOKENS: '4096' }, () => {
    assert.equal(mergeUserCacheMinTokens(), 4096);
  });
});

test('a blank listen port is 8080 and 0 still asks the kernel for a port', () => {
  assert.equal(listenPort(undefined), 8080);
  assert.equal(listenPort(''), 8080);
  assert.equal(listenPort('   '), 8080);
  assert.equal(listenPort('0'), 0);
  assert.equal(listenPort('8080'), 8080);
});

test('a blank or negative Gemini file minimum keeps the default PDF planning estimate', () => {
  const chunk = { mediaType: 'application/pdf', originalFilename: 'deed.pdf', sizeBytes: 100_000 };
  const bytes = value => withEnv({
    GEMINI_FILE_API_MIN_BYTES: value,
    ABSTRACTION_PDF_TEXT_FIRST: 'true',
  }, () => estimateAbstractPayloadBytes(chunk));
  const unset = bytes(undefined);
  assert.equal(bytes(''), unset);
  assert.equal(bytes('   '), unset);
  assert.equal(bytes('0'), unset);
  // Number('-5') is truthy, so the old `|| 1_500_000` fallback passed -5 through and planned every PDF as a whole file.
  assert.equal(bytes('-5'), unset);
  assert.notEqual(bytes('100'), unset);
});

test('production code does not parse numeric env with Number or parseInt', () => {
  const files = [...jsFiles('api'), 'server.js', 'worker.js'];
  const raw = files.filter(file => /(?<![A-Za-z])(?:Number|parseInt|parseFloat)\(\s*process\.env\./.test(readFileSync(file, 'utf8')));
  assert.deepEqual(raw, [], 'Read numeric settings with parseSetting or clampInt from api/_lib/config-utils.js. Number(\'\') is 0, so a blank value clamps to the minimum instead of the default.');
  const copies = files.filter(file => file !== 'api/_lib/config-utils.js' && /function clamp/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(copies, [], 'Use clampInt or clampNumber from api/_lib/config-utils.js. A copied clamp is how a blank setting gets stuck at the minimum.');
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(err);
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
