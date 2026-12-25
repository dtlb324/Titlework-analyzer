import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverTestFiles, parseRunnerArgs, runTestFiles } from '../scripts/run-tests.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeBufferStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
    },
    read() {
      return text;
    },
  };
}

test('discoverTestFiles finds sorted test/*.test.js and excludes helpers, fixtures, and smoke-server.js', () => {
  const files = discoverTestFiles('test');
  assert.ok(files.length >= 52, `Expected at least 52 test files, got ${files.length}`);
  assert.deepEqual(files, [...files].sort(), 'Expected sorted file list');
  assert.ok(files.includes('test/run-tests.test.js'), 'Expected test/run-tests.test.js to be discovered');
  assert.ok(files.includes('test/release.test.js'), 'Expected test/release.test.js to be discovered');
  assert.ok(!files.includes('test/smoke-server.js'), 'Expected smoke-server.js to be excluded');
  assert.ok(files.every(f => f.startsWith('test/') && f.endsWith('.test.js') && !f.includes('/helpers/') && !f.includes('/fixtures/')));
});

test('parseRunnerArgs handles default concurrency, env override, flags, and filters', () => {
  const expectedDefault = Math.max(1, availableParallelism());
  assert.deepEqual(parseRunnerArgs([], {}), {
    concurrency: expectedDefault,
    verbose: false,
    list: false,
    filters: [],
  });
  assert.equal(parseRunnerArgs([], { TEST_CONCURRENCY: '3' }).concurrency, 3);
  assert.equal(parseRunnerArgs(['--concurrency=2'], { TEST_CONCURRENCY: '5' }).concurrency, 2);
  assert.equal(parseRunnerArgs(['--concurrency', '4'], {}).concurrency, 4);
  assert.equal(parseRunnerArgs(['-j', '3'], {}).concurrency, 3);
  assert.deepEqual(parseRunnerArgs(['--verbose', '--list', 'jobs', 'worker'], {}), {
    concurrency: expectedDefault,
    verbose: true,
    list: true,
    filters: ['jobs', 'worker'],
  });
  assert.throws(() => parseRunnerArgs(['--concurrency=0'], {}), /positive integer/);
  assert.throws(() => parseRunnerArgs(['-j'], {}), /Missing value/);
});

test('runTestFiles runs concurrently, buffers output, and reports pass/fail counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  try {
    const passA = join(dir, 'pass-a.mjs');
    const passB = join(dir, 'pass-b.mjs');
    const failC = join(dir, 'fail-c.mjs');
    writeFileSync(passA, 'setTimeout(() => { console.log("out-a"); console.error("err-a"); }, 120);\n');
    writeFileSync(passB, 'setTimeout(() => { console.log("out-b"); }, 120);\n');
    writeFileSync(failC, 'console.log("before-fail"); console.error("boom-c"); process.exit(2);\n');

    const stdout = makeBufferStream();
    const stderr = makeBufferStream();
    const result = await runTestFiles([passA, passB, failC], {
      concurrency: 3,
      cwd: dir,
      stdout,
      stderr,
    });

    assert.equal(result.passed, 2);
    assert.equal(result.failed, 1);
    assert.equal(result.results.length, 3);
    assert.ok(result.totalMs < 2000, `Expected concurrent execution, took ${Math.round(result.totalMs)}ms`);
    assert.match(stdout.read(), /PASS .*pass-a\.mjs/);
    assert.match(stdout.read(), /PASS .*pass-b\.mjs/);
    assert.doesNotMatch(stdout.read(), /out-a/, 'Passing stdout should stay buffered unless --verbose');
    assert.match(stderr.read(), /FAIL .*fail-c\.mjs \(\d+ms, exit 2\)/);
    assert.match(stderr.read(), /before-fail/);
    assert.match(stderr.read(), /boom-c/);

    const verboseOut = makeBufferStream();
    const verboseErr = makeBufferStream();
    const verboseResult = await runTestFiles([passA], {
      concurrency: 1,
      cwd: dir,
      verbose: true,
      stdout: verboseOut,
      stderr: verboseErr,
    });
    assert.equal(verboseResult.passed, 1);
    assert.match(verboseOut.read(), /out-a/);
    assert.match(verboseErr.read(), /err-a/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`not ok - ${name}`);
    console.error(err);
    failed += 1;
  }
}
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
