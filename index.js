/**
 * Host half of the dsh-session-delete bundle.
 *
 * The host module owns the only stateful capability the browser half cannot
 * provide: permanently removing a stored Session (log directory plus
 * workspace/global bookkeeping plus derived caches) on behalf of the sidebar.
 * It is exposed to the browser half over one authenticated route,
 * `/api/session-delete/*`, registered on the Web server.
 *
 * @module dsh-session-delete
 */
export { name, inject, apply } from './src/host/plugin.js';
