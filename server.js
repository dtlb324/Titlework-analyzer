import { createReadStream, existsSync } from 'fs';
import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import { createServer as createHttpServer } from 'http';
import { extname, isAbsolute, join, normalize, relative, sep } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { createGzip } from 'zlib';
import { callApiHandler } from './api/_lib/node-http-adapter.js';
import analyzeHandler from './api/analyze.js';
import jobsHandler from './api/jobs.js';
import jobPathHandler from './api/jobs/[...path].js';
import blobUploadHandler from './api/blob/upload.js';
import { JobApiError } from './api/_lib/validators.js';
import { redactSecrets } from './api/_lib/config-utils.js';
import { drainBackgroundWork } from './api/_lib/queue.js';
import { getRuntimeInfo } from './api/_lib/runtime-info.js';
import { createOcrCompareHandler } from './api/ocr-compare.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');

function resolveVendorAssetPath(urlPath, nodeModulesSegments) {
  const trimmedPath = join(__dirname, ...urlPath.replace(/^\/+/, '').split('/'));
  if (existsSync(trimmedPath)) return trimmedPath;
  return join(__dirname, 'node_modules', ...nodeModulesSegments);
}

const VENDOR_FILES = new Map([
  ['/vendor/jspdf/jspdf.umd.min.js', resolveVendorAssetPath('/vendor/jspdf/jspdf.umd.min.js', ['jspdf', 'dist', 'jspdf.umd.min.js'])],
  ['/vendor/pdf-lib/pdf-lib.min.js', resolveVendorAssetPath('/vendor/pdf-lib/pdf-lib.min.js', ['pdf-lib', 'dist', 'pdf-lib.min.js'])],
  ...['pdf.mjs', 'pdf.worker.mjs'].map(name => [
    `/vendor/pdfjs/${name}`,
    resolveVendorAssetPath(`/vendor/pdfjs/${name}`, ['pdfjs-dist', 'build', name]),
  ]),
]);
// Scanned PDFs may need JBIG2/JPEG2000 decoders. Expose only known browser
// assets, never a general node_modules directory or user-controlled file path.
const PDFJS_ASSETS = {
  wasm: ['jbig2.wasm', 'jbig2_nowasm_fallback.js', 'openjpeg.wasm', 'openjpeg_nowasm_fallback.js', 'qcms_bg.wasm'],
  iccs: ['CGATS001Compat-v2-micro.icc'],
  standard_fonts: ['FoxitDingbats.pfb', 'FoxitFixed.pfb', 'FoxitFixedBold.pfb', 'FoxitFixedBoldItalic.pfb', 'FoxitFixedItalic.pfb', 'FoxitSerif.pfb', 'FoxitSerifBold.pfb', 'FoxitSerifBoldItalic.pfb', 'FoxitSerifItalic.pfb', 'FoxitSymbol.pfb', 'LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf', 'LiberationSans-BoldItalic.ttf', 'LiberationSans-Italic.ttf'],
};
for (const [directory, names] of Object.entries(PDFJS_ASSETS)) {
  for (const name of names) {
    const urlPath = `/vendor/pdfjs/${directory}/${name}`;
    VENDOR_FILES.set(urlPath, resolveVendorAssetPath(urlPath, ['pdfjs-dist', directory, name]));
  }
}

const STATIC_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "worker-src 'self' blob:",
  "connect-src 'self' https://storage.googleapis.com https://*.storage.googleapis.com",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

function publicHealth(serviceName) {
  const info = getRuntimeInfo();
  return {
    ok: true,
    service: serviceName,
    release: { version: info.version },
  };
}

function staticSecurityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': STATIC_CSP,
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  };
}

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
]);

function sendJson(res, statusCode, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

export function safePublicPath(pathname, publicDir = PUBLIC_DIR) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const relativePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolved = normalize(join(publicDir, relativePath));
  const fromRoot = relative(publicDir, resolved);
  if (!fromRoot || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) return null;
  return resolved;
}

function streamFile(req, res, filePath) {
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(filePath);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on('close', cleanup);
  stream.on('error', () => {
    cleanup();
    if (!res.destroyed) res.destroy();
  });
  stream.pipe(res);
}

// gzip is allowed when Accept-Encoding gives it q>0, or gives * q>0 and does not name gzip with q=0.
function acceptsGzip(header) {
  let gzipQ = null;
  let starQ = null;
  for (const part of String(header || '').split(',')) {
    const [coding, ...params] = part.trim().toLowerCase().split(';').map(v => v.trim());
    const qParam = params.find(v => v.startsWith('q='));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (!Number.isFinite(q)) continue;
    if (coding === 'gzip') gzipQ = q;
    else if (coding === '*') starQ = q;
  }
  return (gzipQ ?? starQ ?? 0) > 0;
}

function normalizeEtag(value) {
  return String(value || '').trim().replace(/^W\//, '');
}

// Content hash per file. The cache key includes ctime, which a write always moves (utimes cannot
// restore it), so a file rewritten with the same size and mtime is hashed again.
const contentHashes = new Map();

function contentHash(filePath, fileStat) {
  const stamp = `${fileStat.size}:${fileStat.mtimeMs}:${fileStat.ctimeMs}:${fileStat.ino}`;
  const cached = contentHashes.get(filePath);
  if (cached?.stamp === stamp) return cached.hash;
  const hash = readFile(filePath).then(bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16));
  contentHashes.set(filePath, { stamp, hash });
  hash.catch(() => { if (contentHashes.get(filePath)?.hash === hash) contentHashes.delete(filePath); });
  return hash;
}

async function sendStaticFile(req, res, filePath, fileStat, contentType, cacheControl = 'no-cache') {
  const etag = `W/"${fileStat.size}-${await contentHash(filePath, fileStat)}"`;
  const lastModified = fileStat.mtime.toUTCString();
  const baseHeaders = {
    'content-type': contentType,
    etag,
    'last-modified': lastModified,
    'vary': 'Accept-Encoding',
    ...(cacheControl ? { 'cache-control': cacheControl } : {}),
    ...staticSecurityHeaders(),
  };
  const normalizedEtag = normalizeEtag(etag);
  const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
  if (ifNoneMatch && ifNoneMatch.split(',').map(v => v.trim()).some(v => v === '*' || normalizeEtag(v) === normalizedEtag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }
  const compressible = /^(?:text\/|application\/(?:json|javascript|wasm)|image\/svg\+xml)/i.test(contentType);
    if (compressible && acceptsGzip(req.headers['accept-encoding']) && fileStat.size >= 1024 && req.method !== 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'content-encoding': 'gzip' });
    const stream = createReadStream(filePath);
    const gzip = createGzip({ level: 6 });
    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
      if (!gzip.destroyed) gzip.destroy();
    };
    res.on('close', cleanup);
    stream.on('error', () => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
    gzip.on('error', () => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
    stream.pipe(gzip).pipe(res);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'content-length': fileStat.size });
  return streamFile(req, res, filePath);
}

async function serveStatic(req, res, url) {
  const filePath = safePublicPath(url.pathname);
  if (!filePath) return sendJson(res, 403, { error: 'Forbidden.' });
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/') {
      return serveStatic(req, res, new URL('/', url));
    }
    return sendJson(res, 404, { error: 'Not found.' });
  }
  if (!fileStat.isFile()) return sendJson(res, 404, { error: 'Not found.' });
  const contentType = MIME_TYPES.get(extname(filePath).toLowerCase()) || 'application/octet-stream';
  return await sendStaticFile(req, res, filePath, fileStat, contentType);
}

export function createServer({ ocrCompareModelClient } = {}) {
  const ocrCompareHandler = createOcrCompareHandler({ modelClient: ocrCompareModelClient });
  return createHttpServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendJson(res, 400, { error: 'Invalid request URL.' });
    }
    try {
      if (url.pathname === '/healthz' || url.pathname === '/api/healthz') {
        return sendJson(res, 200, publicHealth('title-analyzer'), {
          'cache-control': 'no-store',
          ...staticSecurityHeaders(),
        });
      }
      if (url.pathname === '/api/analyze') return await callApiHandler(analyzeHandler, req, res, url);
      if (url.pathname === '/api/ocr-compare') return await callApiHandler(ocrCompareHandler, req, res, url);
      if (url.pathname === '/api/jobs') return await callApiHandler(jobsHandler, req, res, url);
      if (url.pathname.startsWith('/api/jobs/')) return await callApiHandler(jobPathHandler, req, res, url);
      if (url.pathname === '/api/blob/upload') return await callApiHandler(blobUploadHandler, req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed.' });
      if (url.pathname === '/vendor' || url.pathname.startsWith('/vendor/')) {
        const filePath = VENDOR_FILES.get(url.pathname);
        if (!filePath) return sendJson(res, 404, { error: 'Not found.' });
        const fileStat = await stat(filePath);
        const contentType = /\.(mjs|js)$/.test(filePath) ? 'text/javascript; charset=utf-8' : filePath.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
        return await sendStaticFile(req, res, filePath, fileStat, contentType, 'no-cache');
      }
      return await serveStatic(req, res, url);
    } catch (err) {
      // A late throw after the response started cannot be answered; writing again would throw inside this catch.
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const statusCode = err?.statusCode || 500;
      if (statusCode >= 500) {
        console.error(JSON.stringify({
          event: 'cloud_run_server_error',
          path: url.pathname,
          reason: redactSecrets(err),
        }));
      }
      const exposedMessage = statusCode < 500 && (err instanceof JobApiError || err?.expose === true);
      return sendJson(res, statusCode, {
        error: exposedMessage ? err.message : (statusCode < 500 ? 'Request failed.' : 'Internal server error.'),
      }, err?.closeConnection ? { connection: 'close' } : {});
    }
  });
}

export async function startServer() {
  await stat(join(PUBLIC_DIR, 'index.html'));
  const port = Number(process.env.PORT || 8080);
  const server = createServer();
  server.requestTimeout = 1_800_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  // A bind failure (EADDRINUSE, EACCES) is an 'error' event, not a callback; reject so the caller logs it.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });
  console.log(JSON.stringify({ event: 'server_listening', port }));
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startServer()
    .then(server => {
      let shuttingDown = false;
      const shutdown = signal => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(JSON.stringify({ event: 'server_shutdown_start', signal }));
        server.close(() => {
          drainBackgroundWork()
            .catch(() => {})
            .finally(() => process.exit(0));
        });
        setTimeout(() => process.exit(0), 25_000).unref();
      };
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch(err => {
      console.error(JSON.stringify({ event: 'server_start_error', reason: redactSecrets(err) }));
      process.exit(1);
    });
}
