import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as state from '../src/state.js';
import * as timerSync from '../src/timer-sync.js';
import { KEYS, createLocalAdapter, readLocalSnapshot } from '../src/storage/local.js';
import { normalizeTask } from '../src/util/task.js';
import { parseBackup } from '../src/backup.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
const fakeCloud = (over = {}) => ({
  id: 'fake', isCloud: true, uid: 'u1',
  load: async () => ({ tasks: [{ id: 'c1', name: 'cloud' }], members: ['Me'], activities: [] }),
  saveTasks: vi.fn(async () => {}), saveMembers: async () => {}, saveActivities: vi.fn(async () => {}),
  ...over
});
const running = (id) => ({
  id, name: id, timer: { totalSeconds: 10, isRunning: true, lastStartTime: Date.now() - 60000 }
});

beforeEach(async () => {
  await state.useAdapter(fakeCloud({ load: async () => ({ tasks: [], members: [], activities: [] }) }));
  localStorage.clear();
});

describe('storage adapter swaps', () => {
  it('a failed cloud load never redirects guest tasks into the cloud', async () => {
    localStorage.setItem(KEYS.tasks, JSON.stringify([{ id: 'g1', name: 'guest' }]));
    await state.useAdapter(createLocalAdapter());
    const broken = fakeCloud({ load: async () => { throw new Error('offline'); } });
    await expect(state.useAdapter(broken)).rejects.toThrow('offline');
    state.addTask({ name: 'after failure' });
    await tick();
    expect(broken.saveTasks).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(KEYS.tasks))).toHaveLength(2);
  });

  it('a slow load cannot overwrite a newer session', async () => {
    let release;
    const slow = fakeCloud({ load: () => new Promise((r) => { release = r; }) });
    const pending = state.useAdapter(slow);
    const local = createLocalAdapter();
    await state.useAdapter(local);
    release({ tasks: [{ id: 'private', name: 'x' }], members: [], activities: [] });
    await pending;
    expect(state.getAdapter()).toBe(local);
    expect(state.findTask('private')).toBeNull();
  });

  it('banks a guest timer on sign-in instead of leaving it running in storage', async () => {
    await state.useAdapter(createLocalAdapter());
    state.replaceTasks([running('g1')]);
    await state.useAdapter(fakeCloud());
    await tick();
    const [saved] = JSON.parse(localStorage.getItem(KEYS.tasks));
    expect(saved.timer.isRunning).toBe(false);
    expect(saved.timer.totalSeconds).toBeGreaterThanOrEqual(70);
  });
});

describe('persistence queue', () => {
  it('never runs two cloud saves at once', async () => {
    let active = 0;
    let peak = 0;
    await state.useAdapter(fakeCloud({
      saveTasks: async () => { peak = Math.max(peak, ++active); await tick(); active--; }
    }));
    state.addTask({ name: 'a' });
    state.addTask({ name: 'b' });
    await state.whenSaved();
    expect(peak).toBe(1);
  });

  it('keeps every log entry when two are written back to back', async () => {
    const a = fakeCloud();
    await state.useAdapter(a);
    state.logActivity('one');
    state.logActivity('two');
    await state.whenSaved();
    expect(a.saveActivities.mock.calls.map(([x]) => x[0].msg)).toEqual(['one', 'two']);
  });

  it('reports a failing save once, not on every edit', async () => {
    const onError = vi.fn();
    state.setPersistErrorHandler(onError);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await state.useAdapter(fakeCloud({ saveTasks: async () => { throw new Error('denied'); } }));
    state.addTask({ name: 'a' });
    state.addTask({ name: 'b' });
    await state.whenSaved();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('closing the tab while signed in with a timer running', () => {
  it('leaves the guest board alone and carries the time to the next session', async () => {
    const guest = JSON.stringify([{ id: 'g1', name: 'guest' }]);
    localStorage.setItem(KEYS.tasks, guest);
    const load = async () => ({ tasks: [{ id: 'c1', name: 'cloud', timer: { totalSeconds: 10 } }], members: [], activities: [] });
    await state.useAdapter(fakeCloud({ load }));
    Object.assign(state.findTask('c1').timer, running('c1').timer);
    timerSync.installUnloadHandler();
    window.dispatchEvent(new Event('beforeunload'));
    expect(localStorage.getItem(KEYS.tasks)).toBe(guest);

    await state.useAdapter(fakeCloud({ load, uid: 'someone-else' }));
    timerSync.applyTimerCarry();
    expect(state.findTask('c1').timer.totalSeconds).toBe(10);

    await state.useAdapter(fakeCloud({ load }));
    timerSync.applyTimerCarry();
    expect(state.findTask('c1').timer.totalSeconds).toBeGreaterThanOrEqual(70);
  });
});

describe('untrusted task data', () => {
  it('replaces ids that would break a Firestore path', () => {
    for (const id of ['a/b', '..', '__x__', 'x'.repeat(200)]) expect(normalizeTask({ id }).id).not.toBe(id);
    expect(normalizeTask({ id: 't1700000000000-ab' }).id).toBe('t1700000000000-ab');
  });
  it('dedupes tags, which are a primary key in Postgres', () => {
    expect(normalizeTask({ tags: ['a', 'a', 'b'] }).tags).toEqual(['a', 'b']);
  });
  it('gives duplicate ids in a backup their own identity', () => {
    const { tasks } = parseBackup({ tasks: [{ id: 'a' }, { id: 'a' }] });
    expect(new Set(tasks.map((t) => t.id)).size).toBe(2);
  });
  it('normalizes the guest snapshot before upload', () => {
    localStorage.setItem(KEYS.tasks, JSON.stringify([{ id: 'old', name: 'legacy' }, null]));
    expect(readLocalSnapshot().tasks).toEqual([normalizeTask({ id: 'old', name: 'legacy' })]);
  });
});
