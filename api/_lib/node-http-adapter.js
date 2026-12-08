import { publicRequestId, requireJobPassword, setJobSecurityHeaders } from './auth.js';
import { parseSetting } from './config-utils.js';

const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
const RESULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const METADATA_MAX_BODY_BYTES = 2 * 1024 * 1024;

function configuredMaxBodyBytes() {
  const value = parseSetting(process.env.CLOUD_RUN_MAX_BODY_BYTES);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_BODY_BYTES;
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

// A body over the limit is answered 413 with Connection: close, and none of the rest is read. A client
// that is still writing may see a transport error. That is accepted: it costs the server nothing.
function bodyTooLarge() {
  const error = new Error('Request body too large.');
  error.statusCode = 413;
  error.closeConnection = true;
  error.expose = true;
  return error;
}

export async function readNodeRequestBody(req, maxBodyBytes = configuredMaxBodyBytes()) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBodyBytes) throw bodyTooLarge();
  const chunks = [];
  let total = 0;
  // destroyOnReturn:false keeps the socket alive so the 413 can be written before it closes.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBodyBytes) throw bodyTooLarge();
    chunks.push(chunk);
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
