/**
 * The authenticated HTTP surface of dsh-session-delete.
 *
 * `GET  /api/session-delete/health` — a cheap readiness probe.
 * `POST /api/session-delete/delete` — permanently remove one stored Session.
 * `POST /api/session-delete/delete-archived` — permanently remove every
 * archived Session (best effort per session; failures are reported, not fatal).
 *
 * Every request passes the host's request-trust fence
 * (`connection.requestRejection`) before any work happens, bodies are
 * capped, and only `application/json` is accepted. Answers are always
 * JSON: `{ ok: true, ... }` or `{ error: { code, message, ...details } }`.
 *
 * @module dsh-session-delete/host/http
 */

import { deleteArchivedSessions } from './delete-archived.js';
import { deleteSession } from './delete-session.js';
import { SessionDeleteError, messageOf } from './errors.js';

/** The route prefix registered on `ctx.webServer`. */
export const ROUTE_PREFIX = '/api/session-delete';

/** Request bodies larger than this are refused before parsing. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Build the route handler bound to one host context.
 * @param {object} ctx - host plugin context (the webServer owner).
 * @returns {(req: object, res: object) => void | Promise<void>} the handler.
 */
export function createSessionDeleteHandler(ctx) {
  return function handler(req, res) {
    return Promise.resolve()
      .then(() => {
        if (!authenticate(ctx, req, res)) return undefined;
        const endpoint = endpointOf(requestPath(req));
        if (endpoint === '') return handleHealth(req, res);
        if (endpoint === '/delete') return handleDelete(ctx, req, res);
        if (endpoint === '/delete-archived') return handleDeleteArchived(ctx, req, res);
        sendText(res, 404, 'not found');
        return undefined;
      })
      .catch((error) => {
        try {
          sendText(res, 500, 'internal error');
        } catch {
          /* the response may already be gone */
        }
      });
  };
}

/**
 * The request-trust fence. Writes a rejection response and returns false when
 * the request must not be served; returns true when it is trusted.
 */
function authenticate(ctx, req, res) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined;
  if (connection === undefined || typeof connection.requestRejection !== 'function') {
    // No trust service in this profile: the route is loopback-only anyway,
    // but fail closed rather than serving unauthenticated deletes.
    sendText(res, 503, 'service unavailable');
    return false;
  }

  let rejection;
  try {
    rejection = connection.requestRejection(req);
  } catch (error) {
    sendText(res, 403, 'forbidden');
    return false;
  }
  if (rejection === undefined) return true;
  if (typeof rejection === 'number' && rejection >= 400 && rejection <= 599) {
    sendText(res, rejection, rejection === 401 ? 'unauthorized' : 'forbidden');
  } else {
    sendText(res, 403, 'forbidden');
  }
  return false;
}

/** Parse the request target pathname; undefined for an unparsable target. */
function requestPath(req) {
  const raw = typeof req?.url === 'string' ? req.url : '/';
  try {
    return new URL(raw, 'http://dsh.internal').pathname;
  } catch {
    return undefined;
  }
}

/** Map a pathname to its endpoint under ROUTE_PREFIX; undefined when unmatched. */
function endpointOf(pathname) {
  if (pathname === undefined) return undefined;
  if (pathname === ROUTE_PREFIX) return '';
  if (pathname.startsWith(ROUTE_PREFIX + '/')) return pathname.slice(ROUTE_PREFIX.length);
  return undefined;
}

/** GET /api/session-delete/health */
function handleHealth(req, res) {
  if (req.method !== 'GET') {
    sendMethodNotAllowed(res, ['GET']);
    return;
  }
  sendJson(res, 200, { ok: true, plugin: 'session-delete' });
}

/** POST /api/session-delete/delete */
async function handleDelete(ctx, req, res) {
  if (req.method !== 'POST') {
    sendMethodNotAllowed(res, ['POST']);
    return;
  }
  if (requestMediaType(req) !== 'application/json') {
    sendError(res, 415, 'request/unsupported-media-type', 'this endpoint accepts application/json bodies only', {
      expected: 'application/json',
    });
    return;
  }

  const read = await readRequestBody(req, MAX_BODY_BYTES);
  if (read.tooLarge === true) {
    sendError(res, 413, 'request/too-large', `the request body exceeds the ${String(MAX_BODY_BYTES)}-byte limit`, { limitBytes: MAX_BODY_BYTES });
    return;
  }
  if (read.aborted === true) return;
  if (read.error !== undefined) {
    sendError(res, 400, 'request/invalid-body', `the request body could not be read: ${messageOf(read.error)}`);
    return;
  }

  let payload;
  try {
    payload = JSON.parse(read.body.toString('utf8'));
  } catch {
    sendError(res, 400, 'request/invalid-json', 'the request body is not valid JSON', { expected: '{"sessionId":"..."}' });
    return;
  }
  const sessionId = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload.sessionId : undefined;
  if (typeof sessionId !== 'string' || !sessionId) {
    sendError(res, 400, 'session/invalid', 'the request body must be a JSON object with a well-formed sessionId', {
      reason: 'malformed-session-id',
    });
    return;
  }

  try {
    const result = await deleteSession(ctx, sessionId);
    sendJson(res, 200, { ok: true, sessionId: result.sessionId });
  } catch (error) {
    if (error instanceof SessionDeleteError) {
      sendError(res, error.status, error.code, error.message, error.details);
      return;
    }
    sendError(res, 500, 'delete/failed', `the session could not be deleted: ${messageOf(error)}`);
  }
}

/** POST /api/session-delete/delete-archived */
async function handleDeleteArchived(ctx, req, res) {
  if (req.method !== 'POST') {
    sendMethodNotAllowed(res, ['POST']);
    return;
  }
  if (requestMediaType(req) !== 'application/json') {
    sendError(res, 415, 'request/unsupported-media-type', 'this endpoint accepts application/json bodies only', {
      expected: 'application/json',
    });
    return;
  }

  const read = await readRequestBody(req, MAX_BODY_BYTES);
  if (read.tooLarge === true) {
    sendError(res, 413, 'request/too-large', `the request body exceeds the ${String(MAX_BODY_BYTES)}-byte limit`, { limitBytes: MAX_BODY_BYTES });
    return;
  }
  if (read.aborted === true) return;
  if (read.error !== undefined) {
    sendError(res, 400, 'request/invalid-body', `the request body could not be read: ${messageOf(read.error)}`);
    return;
  }

  // The endpoint takes no input; an empty body is fine, but any non-empty
  // body must still be valid JSON so the fence stays uniform.
  if (read.body.length > 0) {
    try {
      JSON.parse(read.body.toString('utf8'));
    } catch {
      sendError(res, 400, 'request/invalid-json', 'the request body is not valid JSON', { expected: '{}' });
      return;
    }
  }

  try {
    const result = await deleteArchivedSessions(ctx);
    sendJson(res, 200, { ok: true, deleted: result.deleted, failed: result.failed });
  } catch (error) {
    if (error instanceof SessionDeleteError) {
      sendError(res, error.status, error.code, error.message, error.details);
      return;
    }
    sendError(res, 500, 'delete/failed', `the archived sessions could not be deleted: ${messageOf(error)}`);
  }
}

/** Read a request body up to `limit` bytes; flags overflow without buffering it. */
function readRequestBody(req, limit) {
  return new Promise((resolvePromise) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish({ tooLarge: true });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ body: Buffer.concat(chunks) }));
    req.on('error', (error) => finish({ error }));
    req.on('aborted', () => finish({ aborted: true }));
  });
}

/** Request content type without parameters, lowercased; '' when absent. */
function requestMediaType(req) {
  const raw = req?.headers?.['content-type'];
  if (typeof raw !== 'string') return '';
  return raw.split(';', 1)[0].trim().toLowerCase();
}

/** Send a JSON answer with the given status. */
function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(body.length));
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

/** Send a structured error answer. */
function sendError(res, status, code, message, details) {
  const error = { code, message };
  if (details !== undefined && details !== null) Object.assign(error, details);
  sendJson(res, status, { ok: false, error });
}

/** Send a bare text answer. */
function sendText(res, status, text) {
  const body = Buffer.from(text, 'utf8');
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', String(body.length));
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

/** Answer 405 with an Allow header. */
function sendMethodNotAllowed(res, methods) {
  res.setHeader('allow', methods.join(', '));
  sendText(res, 405, 'method not allowed');
}
