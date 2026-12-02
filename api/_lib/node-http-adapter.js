import { publicRequestId, requireJobPassword, setJobSecurityHeaders } from './auth.js';

const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
const RESULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const METADATA_MAX_BODY_BYTES = 2 * 1024 * 1024;

function configuredMaxBodyBytes() {
  const raw = Number(process.env.CLOUD_RUN_MAX_BODY_BYTES || DEFAULT_MAX_BODY_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_BODY_BYTES;
}

export function maxBodyBytesForPath(pathname = '') {
  if (pathname === '/api/analyze' || pathname === '/api/ocr-compare') {
    return configuredMaxBodyBytes();
  }
  if (pathname.startsWith('/api/jobs/') && pathname.endsWith('/result')) {
    return Math.min(configuredMaxBodyBytes(), RESULT_MAX_BODY_BYTES);
  }
  if (pathname === '/api/jobs' || pathname.startsWith('/api/jobs/') || pathname === '/api/blob/upload') {
    return Math.min(configuredMaxBodyBytes(), METADATA_MAX_BODY_BYTES);
  }
  return configuredMaxBodyBytes();
}

function discardRequestBody(req) {
  if (typeof req.resume === 'function') req.resume();
}

// After the limit is hit, the rest of the body is read and thrown away, up to this many extra bytes
// and this long. Stopping sooner destroys the socket mid-upload and the client sees EPIPE.
const OVERSIZE_DRAIN_BYTES = 32 * 1024 * 1024;
const OVERSIZE_DRAIN_MS = 5000;

export async function readNodeRequestBody(req, maxBodyBytes = configuredMaxBodyBytes()) {
  const chunks = [];
  let total = 0;
  let timer;
  let oversize = false;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBodyBytes) {
        if (!oversize) {
          oversize = true;
          chunks.length = 0;
          timer = setTimeout(() => req.destroy(), OVERSIZE_DRAIN_MS);
        }
        if (total > maxBodyBytes + OVERSIZE_DRAIN_BYTES) break;
        continue;
      }
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
  }
  if (oversize) {
    // The caller answers 413 with Connection: close, so the client opens a fresh connection for its next request.
    const error = new Error('Request body too large.');
    error.statusCode = 413;
    error.closeConnection = true;
    error.expose = true;
    throw error;
  }
  if (!chunks.length) return undefined;
  const raw = Buffer.concat(chunks).toString('utf8');
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('application/json')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const error = new Error('Invalid JSON in request body.');
      error.statusCode = 400;
      error.expose = true;
      throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const error = new Error('JSON request body must be an object.');
      error.statusCode = 400;
      error.expose = true;
      throw error;
    }
    return parsed;
  }
  return raw;
}

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    const error = new Error('Malformed URL path.');
    error.statusCode = 400;
    error.expose = true;
    throw error;
  }
}

export function createApiRequest(req, url, body) {
  const query = Object.fromEntries(url.searchParams.entries());
  if (url.pathname.startsWith('/api/jobs/')) {
    query.path = url.pathname.slice('/api/jobs/'.length).split('/').filter(Boolean).map(decodePathSegment);
  }
  return {
    method: req.method,
    headers: req.headers,
    socket: req.socket,
    url: `${url.pathname}${url.search}`,
    query,
    body,
  };
}

export function createApiResponse(res) {
  return {
    statusCode: 200,
    setHeader(name, value) {
      res.setHeader(name, value);
    },
    getHeader(name) {
      return res.getHeader(name);
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      if (!res.headersSent) {
        res.statusCode = this.statusCode;
        res.setHeader('content-type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(body));
      return this;
    },
    send(body) {
      res.statusCode = this.statusCode;
      res.end(body);
      return this;
    },
  };
}

export async function callApiHandler(handler, req, res, url) {
  const apiRes = createApiResponse(res);
  setJobSecurityHeaders(apiRes);
  const requestId = publicRequestId(req.headers['x-request-id']);
  apiRes.setHeader('X-Request-Id', requestId);
  const preAuthReq = createApiRequest(req, url, undefined);
  if (typeof handler.beforeAuth === 'function' && (await handler.beforeAuth(preAuthReq, apiRes, requestId)) === false) {
    discardRequestBody(req);
    return;
  }
  if (!(await requireJobPassword(preAuthReq, apiRes, requestId))) {
    discardRequestBody(req);
    return;
  }
  preAuthReq._authenticated = true;
  const body = await readNodeRequestBody(req, maxBodyBytesForPath(url.pathname));
  const apiReq = createApiRequest(req, url, body);
  apiReq._authenticated = true;
  await handler(apiReq, apiRes);
}
