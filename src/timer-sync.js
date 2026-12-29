/**
 * Keeps work timers honest across sessions.
 *
 * A running timer persists an absolute `lastStartTime`. Read back naively,
 * every hour the tab spent closed is credited to the task. So while any timer
 * runs we stamp a heartbeat; on boot we finalize running timers as of that
 * heartbeat rather than as of now, and on unload we bank the time cleanly.
 */

import { safeStorageGet, rawStorageSet, storageRemove } from './util/storage.js';
import {
  HEARTBEAT_KEY, finalizeAllTimers, getTasks, findTask, getAdapter, commit,
  flushTasks, stopHeartbeat, whenSaved
} from './state.js';
import { KEYS } from './storage/local.js';

const CARRY_KEY = 'v14_timer_carry';

export function writeHeartbeat(ts) {
  rawStorageSet(HEARTBEAT_KEY, ts);
}

export function lastHeartbeat() {
  const seen = Number(safeStorageGet(HEARTBEAT_KEY, 0));
  return Number.isFinite(seen) && seen > 0 ? seen : null;
}

/** Call once after state is loaded. Returns true if any timer was closed out. */
export function reconcileTimersOnBoot() {
  const cutoff = lastHeartbeat() ?? Date.now();
  const touched = finalizeAllTimers(cutoff);
  if (touched) flushTasks();
  return touched;
}

export function installUnloadHandler() {
  window.addEventListener('beforeunload', () => {
    const ids = getTasks().filter((t) => t.timer?.isRunning).map((t) => t.id);
    if (!finalizeAllTimers(Date.now())) return;
    stopHeartbeat();
    const adapter = getAdapter();
    // Raw write: safeStorageSet's alert() is useless during unload.
    if (!adapter?.isCloud) {
      rawStorageSet(KEYS.tasks, getTasks());
      return;
    }
    // An async cloud write would never complete here, and KEYS.tasks belongs to
    // the guest board, so park just the totals for this user's next session.
    rawStorageSet(CARRY_KEY, {
      uid: adapter.uid,
      seconds: ids.map((id) => [id, findTask(id).timer.totalSeconds])
    });
  });
}

/** Call after a cloud board loads: credits time parked by the unload handler. */
export function applyTimerCarry() {
  const adapter = getAdapter();
  const carry = safeStorageGet(CARRY_KEY, null);
  if (!adapter?.isCloud || carry?.uid !== adapter.uid || !Array.isArray(carry.seconds)) return;
  storageRemove(CARRY_KEY);
  let touched = false;
  carry.seconds.forEach(([id, seconds]) => {
    const t = findTask(id);
    if (!t || !(seconds > t.timer.totalSeconds)) return;
    t.timer.totalSeconds = seconds;
    touched = true;
  });
  if (touched) commit();
}

/** Bank timers and let pending saves land while the session can still write. */
export async function flushBeforeSignOut() {
  if (finalizeAllTimers(Date.now())) commit();
  stopHeartbeat();
  // Offline, a Firestore write never settles; don't trap the user signed in.
  await Promise.race([whenSaved(), new Promise((r) => setTimeout(r, 3000))]);
}
