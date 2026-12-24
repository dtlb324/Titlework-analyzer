#!/usr/bin/env node
import { execFile } from 'child_process';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

export const REQUIRED_ENV_GROUPS = [
  { label: 'database URL', names: ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL'] },
  { label: 'GCS bucket', names: ['GCS_BUCKET', 'GOOGLE_CLOUD_STORAGE_BUCKET', 'STORAGE_BUCKET'] },
  { label: 'Gemini API key', names: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] },
  { label: 'Anthropic API key', names: ['ANTHROPIC_API_KEY'] },
  { label: 'app password', names: ['APP_PASSWORD'] },
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function readPackageVersion() {
  return JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')).version;
}

function digestFromString(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/sha256:[A-Za-z0-9._-]+/);
  return match ? match[0] : null;
}

function firstContainer(service) {
  return service?.spec?.template?.spec?.containers?.[0]
    || service?.template?.spec?.containers?.[0]
    || service?.containers?.[0]
    || {};
}

export function extractImageDigest(serviceOrRevision) {
  return digestFromString(serviceOrRevision?.status?.imageDigest)
    || digestFromString(serviceOrRevision?.status?.containerStatuses?.[0]?.imageDigest)
    || digestFromString(firstContainer(serviceOrRevision).image)
    || digestFromString(serviceOrRevision?.image);
}

export function extractEnvNames(service) {
  return new Set((firstContainer(service).env || [])
    .map(entry => entry?.name)
    .filter(Boolean));
}

function envEntryIsConfigured(entry) {
  if (!entry?.name) return false;
  if (entry.valueFrom) return true;
  return typeof entry.value === 'string' && entry.value.trim().length > 0;
}

export function validateRequiredEnv(service, { role = 'api' } = {}) {
  const envEntries = firstContainer(service).env || [];
  const providerEntry = envEntries.find(entry => entry?.name === 'MODEL_PROVIDER');
  const usesOpenRouter = typeof providerEntry?.value === 'string'
    && providerEntry.value.trim().toLowerCase() === 'openrouter';
  let groups = usesOpenRouter
    ? [
        ...REQUIRED_ENV_GROUPS.filter(group => group.label !== 'Gemini API key' && group.label !== 'Anthropic API key'),
        { label: 'OpenRouter API key', names: ['OPENROUTER_API_KEY'] },
      ]
    : REQUIRED_ENV_GROUPS;
  if (role === 'worker') {
    groups = [...groups, { label: 'internal drain token', names: ['INTERNAL_DRAIN_TOKEN'] }];
  }
  const missing = groups
    .filter(group => !group.names.some(name => envEntryIsConfigured(envEntries.find(entry => entry?.name === name))))
    .map(group => group.label);
  return { valid: missing.length === 0, missing };
}

export function validateLockfileParity(rootDir = ROOT_DIR) {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(rootDir, 'package-lock.json'), 'utf8'));
  if (lock.version !== pkg.version) {
    return { valid: false, error: `package-lock.json version (${lock.version}) does not match package.json (${pkg.version}).` };
  }
  const rootPkgVersion = lock.packages?.['']?.version;
  if (lock.packages?.[''] && rootPkgVersion !== pkg.version) {
    return { valid: false, error: `package-lock.json packages[""].version (${rootPkgVersion}) does not match package.json (${pkg.version}).` };
  }
  return { valid: true, version: pkg.version };
}

export function compareServiceParity(api, worker) {
  const errors = [];
  if (!api.digest) errors.push(`${api.name || 'api'} is missing an image digest`);
  if (!worker.digest) errors.push(`${worker.name || 'worker'} is missing an image digest`);
  if (api.digest && worker.digest && api.digest !== worker.digest) {
    errors.push(`API digest ${api.digest} does not match worker digest ${worker.digest}`);
  }
  return { valid: errors.length === 0, errors };
}

export function validateTagVersion(tag, packageVersion) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag || '')) {
    return { valid: false, error: `Release tags must use lowercase semver, for example v${packageVersion}.` };
  }
  const tagVersion = tag.slice(1);
  if (tagVersion !== packageVersion) {
    return { valid: false, error: `Tag ${tag} does not match package.json version ${packageVersion}.` };
  }
  return { valid: true, version: tagVersion };
}

async function gcloudJson(args) {
  const { stdout } = await execFileAsync('gcloud', [...args, '--format=json'], { maxBuffer: 10 * 1024 * 1024 });
  return JSON.parse(stdout);
}

async function describeService({ project, region, service }) {
  return await gcloudJson(['run', 'services', 'describe', service, '--project', project, '--region', region]);
}

async function describeRevision({ project, region, revision }) {
  return await gcloudJson(['run', 'revisions', 'describe', revision, '--project', project, '--region', region]);
}

async function collectServiceFacts({ project, region, service, name, describeServiceFn = describeService, describeRevisionFn = describeRevision }) {
  const serviceJson = await describeServiceFn({ project, region, service });
  // Cloud Run's latestCreatedRevisionName can name a revision that never became ready.
  const revisionName = serviceJson?.status?.latestReadyRevisionName;
  const revisionJson = revisionName ? await describeRevisionFn({ project, region, revision: revisionName }) : null;
  return {
    name,
    service,
    revision: revisionName || null,
    digest: extractImageDigest(revisionJson) || extractImageDigest(serviceJson),
    env: validateRequiredEnv(serviceJson, { role: name }),
    candidateUrl: serviceJson?.status?.traffic?.find(target => target.tag === 'candidate' && target.revisionName === revisionName)?.url || null,
  };
}

export async function verifyHealth(url, expected, fetchImpl = globalThis.fetch) {
  if (!url) return { valid: false, error: 'API service URL is required for health verification.' };
  if (!fetchImpl) return { valid: false, error: 'fetch is required for health verification.' };
  const healthUrl = new URL('/api/healthz', url);
  const response = await fetchImpl(healthUrl);
  if (!response.ok) return { valid: false, error: `${healthUrl} returned ${response.status}` };
  const body = await response.json();
  const release = body.release || {};
  const errors = [];
  if (expected.version && release.version !== expected.version) errors.push(`health version ${release.version} did not match ${expected.version}`);
  return { valid: errors.length === 0, errors, body };
}

export async function verifyRelease(options) {
  const packageVersion = options.packageVersion || readPackageVersion();
  if (!options.packageVersion) {
    const lockParity = validateLockfileParity(options.rootDir || ROOT_DIR);
    if (!lockParity.valid) throw new Error(lockParity.error);
  }
  const tagCheck = validateTagVersion(options.tag, packageVersion);
  if (!tagCheck.valid) throw new Error(tagCheck.error);

  const api = await collectServiceFacts({
    project: options.project,
    region: options.region,
    service: options.apiService,
    name: 'api',
    describeServiceFn: options.describeService,
    describeRevisionFn: options.describeRevision,
  });
  const worker = await collectServiceFacts({
    project: options.project,
    region: options.region,
    service: options.workerService,
    name: 'worker',
    describeServiceFn: options.describeService,
    describeRevisionFn: options.describeRevision,
  });

  const errors = [];
  for (const service of [api, worker]) {
    if (!service.revision) errors.push(`${service.name} has no ready revision`);
    if (!service.env.valid) errors.push(`${service.name} is missing required env: ${service.env.missing.join(', ')}`);
  }
  const parity = compareServiceParity(api, worker);
  errors.push(...parity.errors);
  if (options.expectedDigest && api.digest !== options.expectedDigest) {
    errors.push(`Deployed digest ${api.digest} did not match expected ${options.expectedDigest}`);
  }

  // The new revision has no traffic yet, so the service URL would answer from the old one.
  const health = await verifyHealth(options.apiUrl || api.candidateUrl, {
    version: options.tag,
    gitSha: options.gitSha,
    imageDigest: api.digest,
    revision: api.revision,
  }, options.fetchImpl);
  if (health.valid === false) errors.push(...(health.errors || [health.error]));

  if (errors.length) {
    throw new Error(errors.join('\n'));
  }
  return { api, worker };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const options = {
    project: args.project || process.env.GCP_PROJECT_ID,
    region: args.region || process.env.GCP_REGION,
    apiService: args['api-service'] || process.env.API_SERVICE,
    workerService: args['worker-service'] || process.env.WORKER_SERVICE,
    tag: args.tag || process.env.RELEASE_VERSION || process.env.GITHUB_REF_NAME,
    gitSha: args.sha || process.env.GITHUB_SHA,
    expectedDigest: args['expected-digest'] || process.env.IMAGE_DIGEST,
    apiUrl: args['api-url'] || process.env.API_URL,
  };
  for (const [key, value] of Object.entries(options)) {
    if (['gitSha', 'expectedDigest', 'apiUrl'].includes(key)) continue;
    if (!value) throw new Error(`Missing required option: ${key}`);
  }
  const result = await verifyRelease(options);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message || String(err));
    process.exit(1);
  });
}
