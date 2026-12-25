import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

function parsePositiveInt(raw, label) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer, got "${raw}".`);
  }
  return value;
}

export function discoverTestFiles(testDir = 'test') {
  return readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => `test/${entry.name}`)
    .sort();
}

export function parseRunnerArgs(argv, env = process.env) {
  let concurrency = env.TEST_CONCURRENCY
    ? parsePositiveInt(env.TEST_CONCURRENCY, 'TEST_CONCURRENCY')
    : Math.max(1, availableParallelism());
  let verbose = false;
  let list = false;
  const filters = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verbose' || arg === '-v') {
      verbose = true;
    } else if (arg === '--list') {
      list = true;
    } else if (arg === '--concurrency' || arg === '-j') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`Missing value for ${arg}.`);
      concurrency = parsePositiveInt(next, arg);
      i += 1;
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parsePositiveInt(arg.slice('--concurrency='.length), '--concurrency');
    } else if (arg.startsWith('-j=')) {
      concurrency = parsePositiveInt(arg.slice('-j='.length), '-j');
    } else {
      filters.push(arg);
    }
  }

  return { concurrency, verbose, list, filters };
}

function runSingleTestFile(file, { cwd, env, nodeExecPath }) {
  return new Promise(resolveResult => {
    const startedAt = performance.now();
    const child = spawn(nodeExecPath, [file], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));

    let settled = false;
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      const durationMs = performance.now() - startedAt;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8') + (error ? `\n${error.stack || error.message}\n` : '');
      resolveResult({
        file,
        passed: !error && code === 0 && !signal,
        code,
        signal,
        durationMs,
        stdout,
        stderr,
      });
    };

    child.on('error', err => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

export async function runTestFiles(
  files,
  {
    concurrency = Math.max(1, availableParallelism()),
    cwd = process.cwd(),
    env = process.env,
    verbose = false,
    nodeExecPath = process.execPath,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  const startedAt = performance.now();
  const workerCount = Math.min(Math.max(1, concurrency), files.length);
  const results = new Array(files.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < files.length) {
      const index = nextIndex;
      nextIndex += 1;
      const file = files[index];
      const result = await runSingleTestFile(file, { cwd, env, nodeExecPath });
      results[index] = result;

      const ms = Math.round(result.durationMs);
      if (result.passed) {
        stdout.write(`PASS ${file} (${ms}ms)\n`);
        if (verbose) {
          if (result.stdout) stdout.write(result.stdout);
          if (result.stderr) stderr.write(result.stderr);
        }
      } else {
        const reason = result.signal ? `signal ${result.signal}` : `exit ${result.code ?? 'error'}`;
        stderr.write(`FAIL ${file} (${ms}ms, ${reason})\n`);
        if (result.stdout) stderr.write(result.stdout);
        if (result.stderr) stderr.write(result.stderr);
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const totalMs = performance.now() - startedAt;
  const passed = results.filter(r => r.passed).length;
  const failed = results.length - passed;
  return { passed, failed, totalMs, results };
}

async function main() {
  const { concurrency, verbose, list, filters } = parseRunnerArgs(process.argv.slice(2));
  const allFiles = discoverTestFiles('test');
  const files = filters.length
    ? allFiles.filter(file => {
        const lower = file.toLowerCase();
        return filters.some(filter => lower.includes(filter.toLowerCase()));
      })
    : allFiles;

  if (files.length === 0) {
    process.stderr.write(`No test files matched filters: ${filters.join(', ')}\n`);
    process.exitCode = 1;
    return;
  }

  if (list) {
    for (const file of files) process.stdout.write(`${file}\n`);
    return;
  }

  const effectiveConcurrency = Math.min(concurrency, files.length);
  const { passed, failed, totalMs, results } = await runTestFiles(files, {
    concurrency: effectiveConcurrency,
    verbose,
  });

  process.stdout.write(
    `\nRan ${files.length} test files (${passed} passed, ${failed} failed) in ${(totalMs / 1000).toFixed(2)}s (concurrency=${effectiveConcurrency})\n`,
  );

  if (files.length > 1) {
    const slowest = [...results]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 5);
    process.stdout.write('Slowest files:\n');
    for (const item of slowest) {
      process.stdout.write(`  ${Math.round(item.durationMs)}ms  ${item.file}\n`);
    }
  }

  if (failed > 0) {
    process.stderr.write('\nFailed files:\n');
    for (const item of results.filter(r => !r.passed)) {
      process.stderr.write(`  ${item.file}\n`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    process.stderr.write(`${err.stack || err.message}\n`);
    process.exitCode = 1;
  });
}
