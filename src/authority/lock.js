// The one lock every change of the authority goes through: the same process-safe file lock the ledger uses
// (withLockSync, src/store.js). Whatever runs under it must be synchronous and short: no network, no prompt.

import { withLockSync } from "../store.js";

export const LOCK_NAME = "authority";

/** Run `fn` as the only writer of the authority, across every process that uses this kit home. */
export const withAuthorityLock = (fn) => withLockSync(fn, { name: LOCK_NAME });
