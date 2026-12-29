/**
 * Single source of truth for tasks, members and activities.
 *
 * Reads are synchronous against in-memory arrays so renderers stay simple.
 * Writes are optimistic: mutate memory, notify listeners immediately, then
 * persist through whichever storage adapter is active (localStorage when
 * signed out, Postgres when signed in). A failed persist is reported but never
 * blocks the UI.
 */

import { normalizeTask, finalizeTimer } from './util/task.js';
import { localeTag } from './i18n.js';
import { clampStr } from './util/dom.js';

const MAX_ACTIVITIES = 50;

const state = {
  tasks: [],
  members: ['Me'],
  activities: []
};

let adapter = null;
let swapSeq = 0;
let saveQueue = Promise.resolve();
let persistFailing = false;
let onPersistError = () => {};
const listeners = new Set();

export const getTasks = () => state.tasks;
export const getMembers = () => state.members;
export const getActivities = () => state.activities;
export const findTask = (id) => state.tasks.find((t) => t.id === id) || null;

/** Subscribe to any change. Returns an unsubscribe function. */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify() {
  listeners.forEach((fn) => {
    try {
      fn(state);
    } catch (e) {
      console.error('[state] listener failed', e);
    }
  });
}

/* ---------- adapter wiring ---------- */

export function getAdapter() {
  return adapter;
}

/**
 * Swap the persistence backend and reload everything from it.
 * Called on boot and again whenever auth state changes.
 */
export async function useAdapter(next) {
  const seq = ++swapSeq;
  // Already on the guest board (e.g. auth resolving to "signed out" on boot).
  if (next.id === 'local' && adapter?.id === 'local') return;

  // Load before switching: if this throws, edits must keep going to the store
  // they came from, not into an account whose contents we never saw.
  const loaded = await next.load();
  if (seq !== swapSeq) return; // a newer session took over while this one loaded

  if (finalizeAllTimers(Date.now())) persistTasks();
  stopHeartbeat();

  adapter = next;
  // Fresh queue: a stalled cloud write must not hold up the next backend.
  saveQueue = Promise.resolve();
  persistFailing = false;
  state.tasks = (loaded.tasks || []).map(normalizeTask).filter(Boolean);
  state.members = (loaded.members || []).filter((m) => typeof m === 'string' && m);
  if (!state.members.length) state.members = ['Me'];
  state.activities = (loaded.activities || []).filter((a) => a && typeof a === 'object');
  notify();
}

/** Called when saving starts to fail; again only after a save has succeeded. */
export function setPersistErrorHandler(fn) {
  onPersistError = fn;
}

/**
 * Saves run strictly one after another. The cloud adapters diff against what
 * they last wrote, so overlapping saves could resurrect a deleted task or
 * insert child rows twice.
 */
function persist(method, data) {
  const target = adapter;
  if (!target) return;
  saveQueue = saveQueue
    .then(() => target[method](data))
    .then(
      () => {
        if (target === adapter) persistFailing = false;
      },
      (e) => {
        console.error(`[state] ${method} failed`, e);
        if (target !== adapter || persistFailing) return;
        persistFailing = true;
        onPersistError(e);
      }
    );
}

/** Resolves once every save queued so far has settled. */
export function whenSaved() {
  return saveQueue;
}

function persistTasks() {
  persist('saveTasks', state.tasks);
}
function persistMembers() {
  persist('saveMembers', [...state.members]);
}
function persistActivities() {
  // Copied: adapters append activities[0], which must still be this entry
  // by the time the queue reaches it.
  persist('saveActivities', [...state.activities]);
}

/** Persist the current task array without re-rendering — for background writes. */
export function flushTasks() {
  persistTasks();
}

/* ---------- mutations ---------- */

export function commit() {
  persistTasks();
  notify();
}

export function addTask(fields) {
  const task = normalizeTask(fields);
  if (!task) return null;
  state.tasks.push(task);
  commit();
  return task;
}

export function replaceTasks(next) {
  state.tasks = (next || []).map(normalizeTask).filter(Boolean);
  commit();
}

export function removeTask(id) {
  state.tasks = state.tasks.filter((t) => t.id !== id);
  commit();
}

export function setMembers(next) {
  state.members = (next || []).filter((m) => typeof m === 'string' && m);
  if (!state.members.length) state.members = ['Me'];
  persistMembers();
  notify();
}

export function addMember(name) {
  if (!name || state.members.includes(name)) return false;
  state.members.push(name);
  persistMembers();
  notify();
  return true;
}

export function removeMember(name) {
  state.members = state.members.filter((m) => m !== name);
  persistMembers();
  notify();
}

export function logActivity(msg) {
  state.activities.unshift({
    msg: clampStr(msg, 500),
    time: new Date().toLocaleString(localeTag())
  });
  while (state.activities.length > MAX_ACTIVITIES) state.activities.pop();
  persistActivities();
}

export function setActivities(next) {
  state.activities = (next || []).slice(0, MAX_ACTIVITIES);
  persistActivities();
}

export function clearActivities() {
  state.activities = [];
  persistActivities();
}

/* ---------- timer reconciliation ---------- */

export const HEARTBEAT_KEY = 'v13_last_seen';
const HEARTBEAT_MS = 5000;
let heartbeatHandle = null;

export function anyTimerRunning() {
  return state.tasks.some((t) => t.timer?.isRunning);
}

/**
 * Stop every running timer as of `at`.
 *
 * On boot `at` is the last heartbeat, not now — a timer left running when the
 * tab closed must not be credited with the intervening hours.
 */
export function finalizeAllTimers(at) {
  let touched = false;
  state.tasks.forEach((t) => {
    if (finalizeTimer(t, at)) touched = true;
  });
  return touched;
}

export function startHeartbeat(write) {
  if (heartbeatHandle) return;
  write(Date.now());
  heartbeatHandle = setInterval(() => {
    if (!anyTimerRunning()) {
      stopHeartbeat();
      return;
    }
    write(Date.now());
  }, HEARTBEAT_MS);
}

export function stopHeartbeat() {
  if (heartbeatHandle) {
    clearInterval(heartbeatHandle);
    heartbeatHandle = null;
  }
}
