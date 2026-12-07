/**
 * Stable error codes and the HTTP status each maps to, so the browser half
 * can localize a failure without parsing prose.
 *
 * @module dsh-session-delete/host/errors
 */

/** Code -> HTTP status. Unknown codes fall back to 500. */
const STATUS_BY_CODE = Object.freeze({
  'session/invalid': 400,
  'request/invalid-body': 400,
  'request/invalid-json': 400,
  'request/unsupported-media-type': 415,
  'request/too-large': 413,
  'session/not-found': 404,
  'session/active': 409,
  'workspace/refused': 409,
  'service/unavailable': 503,
  'delete/failed': 500,
});

/**
 * A deletion failure with a stable machine-readable code and an HTTP status.
 * Nothing else is ever thrown out of the route handler.
 */
export class SessionDeleteError extends Error {
  /**
   * @param {string} code - stable error code (see {@link STATUS_BY_CODE}).
   * @param {string} message - human-readable detail for logs.
   * @param {{ status?: number, details?: object, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SessionDeleteError';
    this.code = code;
    this.status = typeof options.status === 'number' ? options.status : (STATUS_BY_CODE[code] ?? 500);
    this.details = options.details;
  }
}

/**
 * Render any thrown value as a short message string.
 * @param {unknown} error - the thrown value.
 * @returns {string} a one-line message.
 */
export function messageOf(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message.length > 0) return error.message;
  return String(error);
}
