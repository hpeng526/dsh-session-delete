/**
 * The permanent Session deletion flow.
 *
 * Order matters: validate the id, prove the stored record exists, stop any
 * running Agent, refuse while the session is active, detach workspace
 * bookkeeping, remove the session directory, then remove the derived
 * artifacts (projection cache record + search indexes) so a stale record
 * cannot resurrect the session after a restart. Finally broadcast
 * `api-session/removed` so every client drops the row.
 *
 * Every destructive step is contained: the id must pass a strict grammar,
 * the located directory must be inside the sessions root, and the derived
 * cleanup only touches a directory proven to be DSH's storages tree.
 *
 * @module dsh-session-delete/host/delete-session
 */

import { readdir, rm as removePath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { encodeSegment, sessionDir } from './paths.js';
import { SessionDeleteError, messageOf } from './errors.js';

/** Accepted session id grammar: optional prefix + canonical UUID. */
export const SESSION_ID_PATTERN = /^(?:(?:session-|sess_))?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Entries that prove a directory is DSH's `<home>/storages` tree. */
const STORAGES_MARKERS = Object.freeze(['session_projcache', 'workspace.json', 'schedule.json']);

/** Derived search-index files (SQLite) and their WAL sidecars. */
const SEARCH_INDEX_PATTERN = /\.(?:db|sqlite|sqlite3)$/i;

/** How long to wait for a cancelled Agent to leave `running`. */
const STOP_TIMEOUT_MS = 8000;

/** Poll interval while waiting for the Agent to stop. */
const STOP_POLL_INTERVAL_MS = 120;

/** True on Windows, where path comparisons fold case. */
const CASE_INSENSITIVE_PATHS = process.platform === 'win32';

/**
 * @param {unknown} value - candidate session id.
 * @returns {boolean} true when the value is a well-formed session id.
 */
export function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/**
 * Whether `target` resolves to a path inside `root` (or equal to it).
 * @param {string} root - containment root.
 * @param {string} target - candidate path.
 * @returns {boolean} true when contained.
 */
export function isPathContained(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith(sep));
}

/** Resolve one path for comparison, folding case on case-insensitive filesystems. */
function comparablePath(value) {
  const resolved = resolve(value);
  return CASE_INSENSITIVE_PATHS ? resolved.toLowerCase() : resolved;
}

/** True when a filesystem error means the path does not exist. */
function isMissingPathError(error) {
  return error !== null && typeof error === 'object' && error.code === 'ENOENT';
}

/** Read one service without treating a missing optional peer as fatal. */
function optionalService(ctx, name) {
  if (typeof ctx?.get !== 'function') return undefined;
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

/** Log an informational line when the host exposes a logger. */
function logInfo(ctx, message) {
  try {
    ctx?.logger?.info?.(message);
  } catch {
    /* logging must never break the flow */
  }
}

/** Log a warning line when the host exposes a logger. */
function logWarn(ctx, message) {
  try {
    ctx?.logger?.warn?.(message);
  } catch {
    /* logging must never break the flow */
  }
}

/**
 * Permanently delete one stored Session.
 *
 * @param {object} ctx - host plugin context.
 * @param {string} sessionId - well-formed session id.
 * @param {{ rm?: Function, sleep?: Function, stopTimeoutMs?: number }} [internals] - test seams.
 * @returns {Promise<{ sessionId: string }>} the deleted session id.
 * @throws {SessionDeleteError} on any refusal; nothing is deleted then.
 */
export async function deleteSession(ctx, sessionId, internals = {}) {
  if (!isValidSessionId(sessionId)) {
    throw new SessionDeleteError('session/invalid', `session id ${JSON.stringify(sessionId)} is not an accepted session id`, {
      details: { reason: 'malformed-session-id' },
    });
  }

  const persistence = optionalService(ctx, 'sessionPersistence');
  if (persistence === undefined || typeof persistence.stat !== 'function') {
    throw new SessionDeleteError('service/unavailable', 'session persistence is unavailable, so no stored session can be deleted', {
      details: { service: 'sessionPersistence' },
    });
  }

  let snapshot;
  try {
    snapshot = await statStoredSession(ctx, persistence, sessionId);
  } catch (error) {
    if (error instanceof SessionDeleteError && error.code === 'session/not-found') {
      // The stored record is already gone. The id may still linger in
      // workspace bookkeeping or derived caches (a ghost archive entry that
      // used to make every single/bulk retry fail with "session no longer
      // exists"). Prune those remnants idempotently and report success.
      return await pruneMissingSession(ctx, persistence, sessionId, internals);
    }
    throw error;
  }

  const cwd = storedCwd(snapshot, sessionId);
  const root = sessionsRoot(persistence, sessionId);
  const directory = await locateSessionDirectory(ctx, root, cwd, sessionId);
  return await purgeLocatedSession(ctx, sessionId, root, directory, internals, false);
}

/**
 * Idempotent purge for a session whose persistence record no longer exists.
 *
 * The stat miss is authoritative for the log record, but the directory scan
 * still runs so a half-removed tree (missing header/log while other files
 * remain) is removed as well. The same live-agent and activity guards apply,
 * then workspace bookkeeping and derived artifacts are pruned. Returns the
 * normal success shape plus `pruned: true`; both the single-delete route and
 * the archived sweep therefore treat a ghost entry as handled instead of a
 * permanent failure.
 */
async function pruneMissingSession(ctx, persistence, sessionId, internals) {
  logInfo(ctx, `session-delete: session "${sessionId}" has no stored record; pruning residual bookkeeping and derived artifacts`);
  let root;
  try {
    root = sessionsRoot(persistence, sessionId);
  } catch (error) {
    logWarn(ctx, `session-delete: cannot resolve the sessions root for ghost session "${sessionId}": ${messageOf(error)}`);
  }
  const directory = root === undefined ? undefined : await locateSessionDirectory(ctx, root, undefined, sessionId);
  return await purgeLocatedSession(ctx, sessionId, root, directory, internals, true);
}

/**
 * Shared destructive tail of a deletion: live guards, workspace detach,
 * directory removal, derived-artifact cleanup and the removed event.
 *
 * @param {boolean} pruned - true when the stored record was already absent.
 */
async function purgeLocatedSession(ctx, sessionId, root, directory, internals, pruned) {
  const live = readLiveServices(ctx, sessionId);
  const agentRunning = live.agent !== undefined && live.agent !== null && agentStatus(live.agent) === 'running';
  if (live.session !== undefined && live.session !== null) {
    logInfo(
      ctx,
      agentRunning
        ? `session-delete: session "${sessionId}" is attached and its agent is running; stopping it before deletion`
        : `session-delete: session "${sessionId}" is attached but idle; deleting without a restart`,
    );
  }
  await stopRunningAgent(ctx, sessionId, live.agent, internals);
  await assertNoActivity(ctx, sessionId);

  await detachWorkspaceBookkeeping(ctx, sessionId);

  const remove = typeof internals.rm === 'function' ? internals.rm : removePath;
  if (directory !== undefined) {
    try {
      await remove(directory, { recursive: true, force: true });
    } catch (error) {
      throw new SessionDeleteError('delete/failed', `cannot remove session "${sessionId}" from disk: ${messageOf(error)}`, {
        details: { sessionId },
        cause: error,
      });
    }
  }

  if (root !== undefined) {
    await removeDerivedArtifacts(ctx, root, sessionId, remove);
  }

  emitRemoved(ctx, sessionId);
  logInfo(
    ctx,
    pruned
      ? `session-delete: pruned ghost session "${sessionId}" (stored record already absent)`
      : `session-delete: deleted session "${sessionId}"`,
  );
  return pruned ? { sessionId, pruned: true } : { sessionId };
}

/** Read `sessionPersistence.stat(id)`, mapping not-found to the stable code. */
async function statStoredSession(ctx, persistence, sessionId) {
  let snapshot;
  try {
    snapshot = await persistence.stat(sessionId);
  } catch (error) {
    if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') {
      throw new SessionDeleteError('session/not-found', `no stored session "${sessionId}" exists`, {
        details: { sessionId },
        cause: error,
      });
    }
    throw new SessionDeleteError('delete/failed', `cannot read session "${sessionId}" from persistence: ${messageOf(error)}`, {
      details: { sessionId },
      cause: error,
    });
  }
  if (snapshot === undefined || snapshot === null) {
    throw new SessionDeleteError('session/not-found', `no stored session "${sessionId}" exists`, { details: { sessionId } });
  }
  if (typeof snapshot !== 'object' || typeof snapshot.header !== 'object' || snapshot.header === null) {
    throw new SessionDeleteError('delete/failed', `session persistence returned no header for session "${sessionId}"`, {
      details: { sessionId },
    });
  }
  return snapshot;
}

/** The stored header's cwd, which selects the fallback project directory. */
function storedCwd(snapshot, sessionId) {
  const { cwd } = snapshot.header;
  if (cwd === undefined) return undefined;
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new SessionDeleteError('delete/failed', `session "${sessionId}" carries an unusable project directory in its header`, {
      details: { sessionId },
    });
  }
  return cwd;
}

/** The JSONL backend's sessions root. */
function sessionsRoot(persistence, sessionId) {
  const root = persistence.root;
  if (typeof root !== 'string' || root.length === 0) {
    throw new SessionDeleteError('delete/failed', 'the session persistence backend exposes no sessions root, so its artifact cannot be located', {
      details: { sessionId },
    });
  }
  return resolve(root);
}

/**
 * Find the session directory. The directory listing is the authority: the
 * backend looks a Session up by scanning `<root>/<projectDir>/<encodeSegment(id)>`,
 * so the delete scans one workspace level deep for a child directory named
 * after the id (case-folded on Windows). That stays correct when the stored
 * header's cwd is stale. The deterministic path is the fallback for a
 * created-but-unmaterialized session.
 *
 * @param {string} root - sessions root.
 * @param {string | undefined} cwd - stored header cwd.
 * @param {string} sessionId - the session id.
 * @returns {Promise<string>} the contained absolute directory to remove.
 */
async function locateSessionDirectory(ctx, root, cwd, sessionId) {
  const scanned = await scanSessionsRoot(ctx, root, sessionId);
  if (scanned !== undefined) return assertContainedSessionDirectory(root, scanned, sessionId);
  const computed = sessionDir(root, cwd, sessionId);
  return assertContainedSessionDirectory(root, computed, sessionId);
}

/** Scan one workspace level deep for the session's directory; undefined when absent. */
async function scanSessionsRoot(ctx, root, sessionId) {
  const wanted = CASE_INSENSITIVE_PATHS ? encodeSegment(sessionId).toLowerCase() : encodeSegment(sessionId);
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw new SessionDeleteError('delete/failed', `cannot scan the sessions root to locate session "${sessionId}": ${messageOf(error)}`, {
      details: { sessionId },
      cause: error,
    });
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let children;
    try {
      children = await readdir(join(root, project.name), { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) continue;
      logWarn(ctx, `session-delete: cannot scan project directory "${project.name}" while locating session "${sessionId}": ${messageOf(error)}`);
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory()) continue;
      const name = CASE_INSENSITIVE_PATHS ? child.name.toLowerCase() : child.name;
      if (name === wanted) return join(root, project.name, child.name);
    }
  }
  return undefined;
}

/** Refuse to remove anything outside the sessions root. */
function assertContainedSessionDirectory(root, directory, sessionId) {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(directory);
  const inside =
    resolvedTarget === resolvedRoot ||
    resolvedTarget.startsWith(resolvedRoot + sep) ||
    (CASE_INSENSITIVE_PATHS && resolvedTarget.toLowerCase().startsWith(resolvedRoot.toLowerCase() + sep.toLowerCase()));
  if (!inside) {
    throw new SessionDeleteError('delete/failed', `refusing to delete session "${sessionId}": the located path is outside the sessions root`, {
      details: { sessionId, path: directory },
    });
  }
  return resolvedTarget;
}

/** Read the live Session and Agent services for this process, defensively. */
function readLiveServices(ctx, sessionId) {
  const sessions = optionalService(ctx, 'sessions');
  const agents = optionalService(ctx, 'agents');
  let session;
  let agent;
  try {
    session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
  } catch {
    session = undefined;
  }
  try {
    agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
  } catch {
    agent = undefined;
  }
  return { session, agent };
}

/** The Agent's status, defensively read. */
function agentStatus(agent) {
  try {
    return agent.status;
  } catch {
    return undefined;
  }
}

/**
 * Cancel a running Agent and wait (bounded) for it to leave `running`.
 * A still-running Agent refuses deletion.
 */
async function stopRunningAgent(ctx, sessionId, agent, internals) {
  if (agent === undefined || agent === null) return;
  if (agentStatus(agent) !== 'running') return;

  logInfo(ctx, `session-delete: stopping the running agent for session "${sessionId}" before deletion`);
  const cancel = cancellationCall(agent);
  if (cancel === undefined) {
    throw activeAgentError(sessionId, 'the live agent exposes no cancellation method');
  }
  try {
    cancel();
  } catch (error) {
    logWarn(ctx, `session-delete: cancelling the agent for session "${sessionId}" threw: ${messageOf(error)}`);
  }

  const timeoutMs = stopTimeoutMs(internals);
  const sleep = typeof internals.sleep === 'function' ? internals.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  if (!(await waitForAgentIdle(agent, timeoutMs, sleep))) {
    throw activeAgentError(sessionId, `the agent was still running ${String(timeoutMs)} ms after it was cancelled`);
  }
  logInfo(ctx, `session-delete: agent for session "${sessionId}" stopped`);
}

/** The Agent's cancellation lever, normalized across the shipped Agent API. */
function cancellationCall(agent) {
  if (typeof agent.cancel === 'function') return () => agent.cancel({ kind: 'user' }, { keepInbox: false });
  if (typeof agent.abort === 'function') return () => agent.abort();
  if (typeof agent.interrupt === 'function') return () => agent.interrupt();
  return undefined;
}

/** Poll the Agent's status until it leaves `running` or the budget elapses. */
async function waitForAgentIdle(agent, timeoutMs, sleep) {
  if (agentStatus(agent) !== 'running') return true;
  if (!(timeoutMs > 0)) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(STOP_POLL_INTERVAL_MS);
    if (agentStatus(agent) !== 'running') return true;
  }
  return agentStatus(agent) !== 'running';
}

/** The stop budget: test seam first, then the default. */
function stopTimeoutMs(internals) {
  if (typeof internals.stopTimeoutMs === 'number' && Number.isFinite(internals.stopTimeoutMs) && internals.stopTimeoutMs >= 0) {
    return internals.stopTimeoutMs;
  }
  return STOP_TIMEOUT_MS;
}

/** Build the `session/active` failure for an Agent that could not be stopped. */
function activeAgentError(sessionId, reason) {
  return new SessionDeleteError('session/active', `session "${sessionId}" is running and could not be stopped (${reason}); nothing was deleted`, {
    details: { sessionId, activity: [{ kind: 'agent' }], reason },
  });
}

/** Refuse deletion while any `workspace/session-activity` provider reports work. */
async function assertNoActivity(ctx, sessionId) {
  if (typeof ctx?.waterfall !== 'function') return;
  let activity;
  try {
    activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]));
  } catch (error) {
    throw new SessionDeleteError('delete/failed', `cannot determine whether session "${sessionId}" is active: ${messageOf(error)}`, {
      details: { sessionId },
      cause: error,
    });
  }
  if (Array.isArray(activity) && activity.length > 0) {
    throw new SessionDeleteError('session/active', `session "${sessionId}" is active; nothing was deleted`, {
      details: { sessionId, activity },
    });
  }
}

/**
 * Detach the session from every workspace entity and clear archive/pin flags.
 *
 * Never throws; each registry call is best-effort and logged. Works for both
 * live sessions and ghost entries whose stored record is gone: the real
 * `WorkspaceRegistry.list()` returns the entity array directly (a `{ items }`
 * projection is tolerated), and each entity's `detachSession` is idempotent.
 * Detaching is attempted for every entity because the entity `sessionIds`
 * getter is filtered by the canonical-cwd header index, which hides a ghost
 * id even though its raw accounting slot still lists it.
 */
export async function detachWorkspaceBookkeeping(ctx, sessionId) {
  const registry = optionalService(ctx, 'workspaceRegistry');
  if (registry === undefined) return;

  let listed;
  try {
    listed = typeof registry.list === 'function' ? await registry.list() : undefined;
  } catch (error) {
    logWarn(ctx, `session-delete: cannot list workspace entities for session "${sessionId}": ${messageOf(error)}`);
    return;
  }
  const items = Array.isArray(listed) ? listed : Array.isArray(listed?.items) ? listed.items : [];
  for (const entity of items) {
    if (typeof entity?.detachSession !== 'function') continue;
    try {
      await entity.detachSession(sessionId);
    } catch (error) {
      logWarn(ctx, `session-delete: cannot detach session "${sessionId}" from workspace entity: ${messageOf(error)}`);
    }
  }

  for (const [method, label] of [['unarchiveSession', 'archive flag'], ['unpinSession', 'pin flag']]) {
    if (typeof registry[method] !== 'function') continue;
    try {
      await registry[method](sessionId);
    } catch (error) {
      logWarn(ctx, `session-delete: cannot clear the ${label} of session "${sessionId}": ${messageOf(error)}`);
    }
  }
}

/**
 * Remove the derived artifacts that must not outlive the session log:
 * the projection-cache record and the SQLite search indexes (plus WAL
 * sidecars). Only a directory proven to be DSH's storages tree is touched.
 */
async function removeDerivedArtifacts(ctx, root, sessionId, remove) {
  const storages = join(dirname(resolve(root)), 'storages');
  if (comparablePath(storages) === comparablePath(root)) return;

  let entries;
  try {
    entries = await readdir(storages, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) {
      logInfo(ctx, `session-delete: no DSH storages directory beside the sessions root; skipping derived cleanup for "${sessionId}"`);
    } else {
      logWarn(ctx, `session-delete: cannot scan the storages directory for derived artifacts of "${sessionId}": ${messageOf(error)}`);
    }
    return;
  }

  if (!entries.some((entry) => STORAGES_MARKERS.includes(entry.name))) {
    logInfo(ctx, `session-delete: the directory beside the sessions root is not a DSH storages tree; skipping derived cleanup for "${sessionId}"`);
    return;
  }

  const cacheFile = join(storages, 'session_projcache', 'sessions', `${sessionId}.json`);
  if (isPathContained(storages, cacheFile) && resolve(cacheFile) !== resolve(storages)) {
    await removeOne(ctx, remove, cacheFile, 'projection cache record');
  }

  for (const entry of entries) {
    if (!entry.isFile() || !SEARCH_INDEX_PATTERN.test(entry.name)) continue;
    const indexFile = join(storages, entry.name);
    if (!isPathContained(storages, indexFile) || resolve(indexFile) === resolve(storages)) continue;
    const removed = await removeOne(ctx, remove, indexFile, 'derived search index');
    if (!removed) continue;
    for (const suffix of ['-wal', '-shm']) {
      await removeOne(ctx, remove, `${indexFile}${suffix}`, 'derived search index sidecar');
    }
  }
}

/** Remove one derived artifact; returns true when it existed and was removed. */
async function removeOne(ctx, remove, path, label) {
  try {
    await remove(path, { force: true });
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    logWarn(ctx, `session-delete: cannot remove the ${label} for the deleted session: ${messageOf(error)}`);
    return false;
  }
}

/** Broadcast the removal so every client drops the session row. */
function emitRemoved(ctx, sessionId) {
  try {
    ctx?.emit?.('api-session/removed', sessionId);
  } catch (error) {
    logWarn(ctx, `session-delete: cannot broadcast the removal of session "${sessionId}": ${messageOf(error)}`);
  }
}
