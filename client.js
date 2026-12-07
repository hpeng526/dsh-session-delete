/**
 * Browser half of the dsh-session-delete bundle.
 *
 * Adds a destructive "Delete session" row to the sidebar session menu, a
 * sidebar footer cell that cleans every archived session at once, a shared
 * confirmation modal, and result toasts. Deletion itself is performed by the
 * host routes `POST /api/session-delete/delete` and
 * `POST /api/session-delete/delete-archived`; this module only drives the
 * flows.
 *
 * The module is loaded through the shell's module loader so its externals
 * (React, the workspace and primitives packages) resolve to the very copies
 * the shell uses.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives');

    /** Locale namespace for every string this plugin contributes. */
    const NS = 'sessionDelete';

    /** Embedded dictionaries; registered with the locale service on apply. */
    const zh = {
      'menu.delete': '删除会话',
      'delete.title': '删除会话',
      'delete.desc': '确定要永久删除会话“{title}”吗？此操作无法撤销。',
      'delete.cancel': '取消',
      'delete.confirm': '永久删除',
      'delete.close': '关闭',
      'delete.note': '会话记录、投影缓存和搜索索引都会被一并移除。',
      'delete.pending': '正在删除…',
      'delete.done': '会话已删除',
      'delete.failed': '删除失败：{message}',
      'menu.clean': '清理已归档会话',
      'bulk.title': '清理已归档会话',
      'bulk.desc': '将永久删除全部 {count} 个已归档会话。此操作无法撤销。',
      'bulk.confirm': '全部删除',
      'bulk.done': '已删除 {count} 个已归档会话',
      'bulk.partial': '已删除 {deleted} 个，另有 {failed} 个删除失败',
      'bulk.empty': '没有可清理的已归档会话',
      'bulk.failed': '清理失败：{message}',
      'error.invalid': '会话 ID 无效。',
      'error.not-found': '该会话已不存在。',
      'error.active': '会话正在运行，无法删除。',
      'error.unavailable': '会话服务不可用，无法删除。',
      'error.workspace': '工作区拒绝删除该会话。',
      'error.failed': '删除失败：{message}',
    };
    const en = {
      'menu.delete': 'Delete session',
      'delete.title': 'Delete session',
      'delete.desc': 'Permanently delete session “{title}”? This cannot be undone.',
      'delete.cancel': 'Cancel',
      'delete.confirm': 'Delete permanently',
      'delete.close': 'Close',
      'delete.note': 'The session log, projection cache and search indexes will all be removed.',
      'delete.pending': 'Deleting…',
      'delete.done': 'Session deleted',
      'delete.failed': 'Delete failed: {message}',
      'menu.clean': 'Clean archived sessions',
      'bulk.title': 'Clean archived sessions',
      'bulk.desc': 'Permanently delete all {count} archived sessions? This cannot be undone.',
      'bulk.confirm': 'Delete all',
      'bulk.done': 'Deleted {count} archived sessions',
      'bulk.partial': 'Deleted {deleted}, {failed} could not be deleted',
      'bulk.empty': 'No archived sessions to clean',
      'bulk.failed': 'Cleanup failed: {message}',
      'error.invalid': 'The session id is invalid.',
      'error.not-found': 'That session no longer exists.',
      'error.active': 'The session is running and cannot be deleted.',
      'error.unavailable': 'The session service is unavailable; nothing was deleted.',
      'error.workspace': 'The workspace refused to delete this session.',
      'error.failed': 'Delete failed: {message}',
    };

    /** Host error code -> dictionary key. */
    const ERROR_KEYS = Object.freeze({
      'session/invalid': 'error.invalid',
      'session/not-found': 'error.not-found',
      'session/active': 'error.active',
      'service/unavailable': 'error.unavailable',
      'workspace/refused': 'error.workspace',
    });

    /**
     * Minimal snapshot store (getSnapshot/subscribe/set) used as an observable
     * source for slot hooks.
     * @param initial - initial value.
     * @returns observable snapshot store.
     */
    function createStore(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        set(next) {
          value = next;
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch (error) {
              console.error('[session-delete] store listener failed:', error);
            }
          }
        },
      };
    }

    /** Injected stylesheet id; injected once per shell load. */
    const STYLE_ID = 'dsh-session-delete-style';

    /**
     * Styles for the footer cleanup cell. The sidebar footer row is a plain
     * flex container holding the built-in CordisPanel layer (full width), so
     * an extra sibling would overflow instead of wrapping. The first rule lets
     * the container wrap onto a second line — but only while our cell is
     * mounted, and the [class*=] form survives the CSS-module hash prefix.
     */
    const STYLE_TEXT = [
      '[class*="footerActions"]:has(> .sds-cell) { flex-wrap: wrap; row-gap: 4px; }',
      '.sds-cell { flex: none; width: 100%; }',
      '.sds-archived-btn {',
      '  display: inline-flex; align-items: center; gap: 8px; width: 100%; height: 36px;',
      '  padding: 0 10px 0 8px; border: none; border-radius: 12px; background: transparent;',
      '  color: var(--dsw-alias-label-primary); font-size: 14px; font-family: inherit;',
      '  cursor: pointer; text-align: left;',
      '}',
      '.sds-archived-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.sds-archived-btn .sds-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.sds-archived-btn .sds-count {',
      '  margin-left: auto; color: var(--dsw-alias-label-tertiary); font-size: 12px;',
      '  font-variant-numeric: tabular-nums;',
      '}',
      '.sds-cell-rail { width: auto; display: flex; justify-content: center; }',
      '.sds-cell-rail .sds-archived-btn {',
      '  width: 28px; height: 28px; padding: 0; justify-content: center; border-radius: 50%;',
      '}',
    ].join('\n');

    /**
     * Append the plugin stylesheet once. Safe to call on every apply.
     */
    function ensureStyle() {
      if (typeof document === 'undefined') return;
      if (document.getElementById(STYLE_ID) !== null) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = STYLE_TEXT;
      document.head.appendChild(style);
    }

    /**
     * Call the authenticated host delete route. Never throws for transport or
     * business failures; the caller decides how to present the code.
     * @param {string} sessionId - stored session identity.
     * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>} the result.
     */
    async function callDeleteSession(sessionId) {
      let response;
      try {
        response = await fetch('/api/session-delete/delete', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
      } catch (error) {
        return { ok: false, code: 'delete/failed', message: error instanceof Error ? error.message : String(error) };
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      if (response.ok && payload !== null && typeof payload === 'object' && payload.ok === true) return { ok: true };
      const error =
        payload !== null && typeof payload === 'object' && payload.error !== null && typeof payload.error === 'object'
          ? payload.error
          : undefined;
      const code = error !== undefined && typeof error.code === 'string' ? error.code : response.ok ? 'delete/failed' : 'http/' + response.status;
      const message = error !== undefined && typeof error.message === 'string' ? error.message : 'HTTP ' + response.status;
      return { ok: false, code, message };
    }

    /**
     * Ask the host to purge every archived session. Never throws; on success
     * the payload carries the per-session outcome lists.
     * @returns {Promise<{ ok: true, deleted: string[], failed: Array } | { ok: false, code: string, message: string }>} the result.
     */
    async function callDeleteArchived() {
      let response;
      try {
        response = await fetch('/api/session-delete/delete-archived', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      } catch (error) {
        return { ok: false, code: 'delete/failed', message: error instanceof Error ? error.message : String(error) };
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      if (response.ok && payload !== null && typeof payload === 'object' && payload.ok === true) {
        return {
          ok: true,
          deleted: Array.isArray(payload.deleted) ? payload.deleted : [],
          failed: Array.isArray(payload.failed) ? payload.failed : [],
        };
      }
      const error =
        payload !== null && typeof payload === 'object' && payload.error !== null && typeof payload.error === 'object'
          ? payload.error
          : undefined;
      const code = error !== undefined && typeof error.code === 'string' ? error.code : response.ok ? 'delete/failed' : 'http/' + response.status;
      const message = error !== undefined && typeof error.message === 'string' ? error.message : 'HTTP ' + response.status;
      return { ok: false, code, message };
    }

    /**
     * One row in the session "..." menu. Dismisses the owner menu through the
     * slot-level hook before raising the shared confirmation request.
     * @param props - row identity, menu-open hook, injected request callback, t.
     * @returns the destructive menu row.
     */
    function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, requestDelete, t }) {
      const [, setMenuOpen] = useMenuOpenState();
      return h(
        primitives.MenuItemButton,
        {
          danger: true,
          separatorBefore: true,
          icon: h(primitives.IconTrashOutlineRegular, { size: 16 }),
          onSelect: () => {
            setMenuOpen(false);
            requestDelete(sessionId, displayTitle === undefined || displayTitle === null ? '' : String(displayTitle));
          },
        },
        t('menu.delete'),
      );
    }

    /**
     * Sidebar footer cell: the bulk cleanup action, mounted only while at
     * least one session is archived. Wide mode renders a full-width row
     * button (icon, label, live count); the collapsed rail renders a compact
     * circular icon button.
     * @param props - column state hook, request callback, t.
     * @returns the cleanup button or null when nothing is archived.
     */
    function ArchivedCleanupCell({ wide, useWorkspaces, requestBulkDelete, t }) {
      const count = useWorkspaces((state) => {
        const ids = state === null || state === undefined ? undefined : state.archivedSessionIds;
        return Array.isArray(ids) ? ids.length : 0;
      });
      if (count === 0) return null;
      const label = t('menu.clean');
      const icon = h(primitives.IconArchiveOutlineRegular, { size: wide ? 16 : 14 });
      if (!wide) {
        return h(
          'div',
          { className: 'sds-cell sds-cell-rail' },
          h(
            'button',
            { type: 'button', className: 'sds-archived-btn', title: label, 'aria-label': label, onClick: () => requestBulkDelete(count) },
            icon,
          ),
        );
      }
      return h(
        'div',
        { className: 'sds-cell' },
        h(
          'button',
          { type: 'button', className: 'sds-archived-btn', onClick: () => requestBulkDelete(count) },
          icon,
          h('span', { className: 'sds-label' }, label),
          h('span', { className: 'sds-count' }, String(count)),
        ),
      );
    }

    /**
     * Confirmation modal plus result toast, mounted once in the shell overlay.
     * Hosts both flows: the per-session delete request and the bulk cleanup of
     * all archived sessions.
     * @param props - injected request/toast/bulk hooks and behavior callbacks.
     * @returns portal tree or null.
     */
    function DeleteSessionOverlay({ useRequest, useToast, useBulk, dismissToast, cancelDelete, confirmDelete, cancelBulkDelete, confirmBulkDelete, t }) {
      const request = useRequest((pending) => pending);
      const toast = useToast((current) => current);
      const bulk = useBulk((pending) => pending);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [bulkBusy, setBulkBusy] = React.useState(false);
      const [bulkError, setBulkError] = React.useState(null);

      React.useEffect(() => {
        setBusy(false);
        setError(null);
      }, [request === null ? null : request.seq]);

      React.useEffect(() => {
        setBulkBusy(false);
        setBulkError(null);
      }, [bulk === null ? null : bulk.seq]);

      const close = () => {
        if (busy) return;
        cancelDelete();
      };

      const closeBulk = () => {
        if (bulkBusy) return;
        cancelBulkDelete();
      };

      const modal =
        request === null
          ? null
          : h(
              primitives.Modal,
              {
                open: true,
                onClose: close,
                closeLabel: t('delete.close'),
                title: t('delete.title'),
                description: t('delete.desc', { title: request.displayTitle === '' ? request.sessionId : request.displayTitle }),
                footer: [
                  h(
                    primitives.Button,
                    { key: 'cancel', variant: 'outline', disabled: busy, onClick: close, 'data-modal-autofocus': true },
                    t('delete.cancel'),
                  ),
                  h(
                    primitives.Button,
                    {
                      key: 'confirm',
                      variant: 'outline',
                      danger: true,
                      disabled: busy,
                      onClick: () => {
                        if (busy) return;
                        setBusy(true);
                        setError(null);
                        Promise.resolve()
                          .then(() => confirmDelete(request))
                          .then((result) => {
                            if (result !== undefined && result !== null && result.ok === false) {
                              setError(messageForCode(result, t));
                              return;
                            }
                            cancelDelete();
                          })
                          .catch((reason) => {
                            setError(t('delete.failed', { message: reason instanceof Error ? reason.message : String(reason) }));
                          })
                          .finally(() => {
                            setBusy(false);
                          });
                      },
                    },
                    t('delete.confirm'),
                  ),
                ],
              },
              h('p', { className: 'sds-dialog-note' }, t('delete.note')),
              busy ? h('p', { className: 'sds-dialog-status', role: 'status' }, t('delete.pending')) : null,
              error === null ? null : h('p', { className: 'sds-dialog-error', role: 'alert' }, error),
            );

      const bulkModal =
        bulk === null
          ? null
          : h(
              primitives.Modal,
              {
                open: true,
                onClose: closeBulk,
                closeLabel: t('delete.close'),
                title: t('bulk.title'),
                description: t('bulk.desc', { count: bulk.count }),
                footer: [
                  h(
                    primitives.Button,
                    { key: 'cancel', variant: 'outline', disabled: bulkBusy, onClick: closeBulk, 'data-modal-autofocus': true },
                    t('delete.cancel'),
                  ),
                  h(
                    primitives.Button,
                    {
                      key: 'confirm',
                      variant: 'outline',
                      danger: true,
                      disabled: bulkBusy,
                      onClick: () => {
                        if (bulkBusy) return;
                        setBulkBusy(true);
                        setBulkError(null);
                        Promise.resolve()
                          .then(() => confirmBulkDelete())
                          .then((result) => {
                            if (result !== undefined && result !== null && result.ok === false) {
                              setBulkError(messageForCode(result, t));
                              return;
                            }
                            cancelBulkDelete();
                          })
                          .catch((reason) => {
                            setBulkError(t('bulk.failed', { message: reason instanceof Error ? reason.message : String(reason) }));
                          })
                          .finally(() => {
                            setBulkBusy(false);
                          });
                      },
                    },
                    t('bulk.confirm'),
                  ),
                ],
              },
              h('p', { className: 'sds-dialog-note' }, t('delete.note')),
              bulkBusy ? h('p', { className: 'sds-dialog-status', role: 'status' }, t('delete.pending')) : null,
              bulkError === null ? null : h('p', { className: 'sds-dialog-error', role: 'alert' }, bulkError),
            );

      const banner =
        toast === null
          ? null
          : h(primitives.Toast, {
              key: toast.seq,
              text: toast.text,
              tone: toast.tone,
              holdMs: 3200,
              onDone: dismissToast,
            });

      if (modal === null && bulkModal === null && banner === null) return null;
      return h(React.Fragment, null, modal, bulkModal, banner);
    }

    /**
     * Localize one host failure result.
     * @param result - { ok:false, code, message } from the host route.
     * @param t - namespace translate function.
     * @returns user-facing text.
     */
    function messageForCode(result, t) {
      const key = typeof result.code === 'string' ? ERROR_KEYS[result.code] : undefined;
      if (key === 'error.failed') return t(key, { message: result.message === undefined ? '' : result.message });
      if (key !== undefined) return t(key);
      return t('delete.failed', { message: result.message === undefined ? '' : result.message });
    }

    /** Services the browser half consumes. */
    const inject = ['slots', 'locale', 'sessions', 'workspaces'];

    /**
     * Client plugin body.
     * @param ctx - client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-delete: dictionaries');
      ensureStyle();

      const requestStore = createStore(null);
      const toastStore = createStore(null);
      const bulkStore = createStore(null);
      let requestSeq = 0;
      let toastSeq = 0;
      let bulkSeq = 0;

      let t;
      try {
        t = ctx.locale.bind(NS);
      } catch {
        t = (key) => key;
      }

      const requestDelete = (sessionId, displayTitle) => {
        requestStore.set({ sessionId, displayTitle, seq: ++requestSeq });
      };

      const cancelDelete = () => requestStore.set(null);
      const dismissToast = () => toastStore.set(null);
      const showToast = (text, tone) => toastStore.set({ text, tone, seq: ++toastSeq });

      /**
       * Capture the owning workspace and whether this session is the main
       * view, then ask the host to purge the session. On success, a deleted
       * main view is replaced with a fresh session in the same workspace.
       * @param request - pending confirmation request.
       * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>} the result.
       */
      const confirmDelete = async (request) => {
        const sessionId = request.sessionId;
        let workspaceId;
        let wasCurrent = false;
        try {
          const workspaces = ctx.get('workspaces');
          const workspaceSnapshot = workspaces === undefined ? undefined : workspaces.list.getSnapshot();
          const owner =
            workspaceSnapshot === undefined
              ? undefined
              : workspaceSnapshot.items.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId));
          workspaceId = owner === undefined ? undefined : owner.workspaceId;
          const sessions = ctx.get('sessions');
          const summary = sessions === undefined ? undefined : sessions.list.getSnapshot().byId[sessionId];
          wasCurrent = summary !== undefined && (summary.retainedBy?.mainView ?? 0) > 0;
        } catch {
          workspaceId = undefined;
          wasCurrent = false;
        }

        const result = await callDeleteSession(sessionId);
        if (result.ok !== true) return result;

        showToast(t('delete.done'), 'success');
        if (wasCurrent) {
          try {
            const uiWorkspace = ctx.get('uiWorkspace');
            if (uiWorkspace !== undefined && typeof uiWorkspace.startSession === 'function') uiWorkspace.startSession(workspaceId);
          } catch (error) {
            console.warn('[session-delete] reopening a fresh session after deletion failed:', error);
          }
        }
        return { ok: true };
      };

      const requestBulkDelete = (count) => {
        bulkStore.set({ count, seq: ++bulkSeq });
      };

      const cancelBulkDelete = () => bulkStore.set(null);

      /**
       * Ask the host to purge every archived session, then report the outcome
       * as one toast: all deleted -> success; any failure -> warning; nothing
       * left to clean -> plain. Never throws.
       * @returns {Promise<{ ok: true, deleted: string[], failed: Array } | { ok: false, code: string, message: string }>} the result.
       */
      const confirmBulkDelete = async () => {
        const result = await callDeleteArchived();
        if (result.ok !== true) return result;
        const deleted = result.deleted.length;
        const failed = result.failed.length;
        if (failed === 0 && deleted > 0) showToast(t('bulk.done', { count: deleted }), 'success');
        else if (failed > 0) showToast(t('bulk.partial', { deleted, failed }), 'warning');
        else showToast(t('bulk.empty'), 'plain');
        return result;
      };

      ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
        ctx.slots.register(
          {
            name: 'sidebar.workspaces.session.menu.item',
            id: 'session-delete',
            order: 500,
            locale: NS,
            inject: () => ({ requestDelete }),
          },
          DeleteSessionMenuItem,
        ),
      );

      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'session-delete-archived',
            order: 50,
            locale: NS,
            inject: () => ({ requestBulkDelete }),
          },
          ArchivedCleanupCell,
        ),
      );

      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'session-delete',
            locale: NS,
            inject: () => ({
              hooks: { request: requestStore, toast: toastStore, bulk: bulkStore },
              dismissToast,
              cancelDelete,
              confirmDelete,
              cancelBulkDelete,
              confirmBulkDelete,
            }),
          },
          DeleteSessionOverlay,
        ),
      );
    }

    return { inject, apply };
  },
});
