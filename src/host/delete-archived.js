/**
 * Bulk cleanup of archived Sessions.
 *
 * Enumerates the registry-global archived set
 * (`workspaceRegistry.archivedSessionIds`) and deletes every listed Session
 * with the very same guarded flow as a single deletion: trust fence already
 * passed, agent stop, activity waterfall, workspace detach, directory removal,
 * derived-artifact cleanup, and the `api-session/removed` event.
 *
 * The sweep is deliberately best-effort per Session: one refusal (an
 * unexpectedly active Session, a vanished record, a workspace veto) is
 * recorded in `failed` and the sweep continues, so a single bad record can
 * never stall or abort the whole cleanup. A listed Session whose stored record
 * has already vanished (`session/not-found`) is not a failure: the sweep prunes
 * its stale workspace bookkeeping and counts it as deleted, so a ghost archive
 * entry can never make every cleanup retry fail forever. The answer is always
 * `{ ok: true, deleted, failed }`; only infrastructure refusals
 * (`service/unavailable`) surface as an error answer.
 *
 * @module dsh-session-delete/host/delete-archived
 */

import { deleteSession, detachWorkspaceBookkeeping } from './delete-session.js';
import { SessionDeleteError, messageOf } from './errors.js';

/**
 * Delete every archived Session.
 *
 * @param {object} ctx - host plugin context.
 * @param {{ rm?: Function, sleep?: Function, stopTimeoutMs?: number }} [internals] - test seams passed through to `deleteSession`.
 * @returns {Promise<{ deleted: string[], failed: { sessionId: string, code: string, message: string }[] }>
 *   the deleted ids (including pruned ghosts whose record was already gone) and
 *   the per-Session failures (code + message).
 * @throws {SessionDeleteError} `service/unavailable` when the workspace
 *   registry cannot list the archived set; nothing is deleted then.
 */
export async function deleteArchivedSessions(ctx, internals = {}) {
  const registry = readRegistry(ctx);
  if (registry === undefined) {
    throw new SessionDeleteError(
      'service/unavailable',
      'the workspace registry is unavailable, so archived sessions cannot be listed',
      { details: { service: 'workspaceRegistry' } },
    );
  }

  let archived;
  try {
    archived = registry.archivedSessionIds;
  } catch (error) {
    throw new SessionDeleteError(
      'service/unavailable',
      `the archived session set could not be read: ${messageOf(error)}`,
      { details: { service: 'workspaceRegistry' }, cause: error },
    );
  }
  if (!Array.isArray(archived)) {
    throw new SessionDeleteError(
      'service/unavailable',
      'the workspace registry does not expose an archived session set',
      { details: { service: 'workspaceRegistry' } },
    );
  }

  // Snapshot the ids first: deleteSession detaches each session from the
  // registry bookkeeping (including its archive flag) as it goes, so the
  // live getter would mutate under us mid-sweep.
  const ids = [...archived];
  const deleted = [];
  const failed = [];

  for (const sessionId of ids) {
    try {
      await deleteSession(ctx, sessionId, internals);
      deleted.push(sessionId);
    } catch (error) {
      if (error instanceof SessionDeleteError && error.code === 'session/not-found') {
        // The stored artifact is already gone; only the workspace record is
        // left. Prune it (workspace membership + archive/pin flags) so the
        // archive set self-heals, then count it as handled.
        await detachWorkspaceBookkeeping(ctx, sessionId);
        logNote(ctx, 'session-delete: archived session ' + JSON.stringify(sessionId) + ' has no stored record; pruned its workspace bookkeeping');
        deleted.push(sessionId);
        continue;
      }
      failed.push(failureOf(sessionId, error));
    }
  }

  return { deleted, failed };
}

/** Log an informational line when the host exposes a logger; never throws. */
function logNote(ctx, message) {
  try {
    ctx?.logger?.info?.(message);
  } catch {
    // logging must never break the sweep
  }
}

/** Normalize one sweep failure into the wire shape; never throws. */
function failureOf(sessionId, error) {
  if (error instanceof SessionDeleteError) {
    return { sessionId, code: error.code, message: error.message };
  }
  return { sessionId, code: 'delete/failed', message: messageOf(error) };
}

/** The workspace registry service, or undefined when absent/throwing. */
function readRegistry(ctx) {
  if (typeof ctx?.get !== 'function') return undefined;
  try {
    const registry = ctx.get('workspaceRegistry');
    return registry !== null && typeof registry === 'object' ? registry : undefined;
  } catch {
    return undefined;
  }
}
