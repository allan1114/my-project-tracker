import { describe, it, expect, beforeEach, vi } from 'vitest';

let fire;
vi.mock('../src/auth/firebase.js', () => ({
  watchAuth: async (cb) => { fire = cb; }
}));
vi.mock('../src/storage/firestore.js', () => ({
  createFirestoreAdapter: async (u) => ({ id: 'firestore', isCloud: true, uid: u.uid, isEmpty: async () => false })
}));

import { initAuth } from '../src/auth/index.js';

beforeEach(() => {
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'k');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'p');
  vi.stubGlobal('alert', vi.fn());
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.body.innerHTML = '<div id="auth-box"></div>';
});

describe('auth session', () => {
  it('renders a hostile display name as text', async () => {
    await initAuth({ onAdapterChange: async () => {} });
    await fire({ uid: 'u', displayName: '<img src=x onerror=alert(1)>' });
    expect(document.querySelector('#auth-box img')).toBeNull();
    expect(document.querySelector('#auth-box').textContent).toContain('<img src=x');
    expect(document.querySelector('.sync-dot.cloud')).not.toBeNull();
  });

  it('falls back to local storage, and says so, when the cloud board will not load', async () => {
    const seen = [];
    await initAuth({
      onAdapterChange: async (a) => { seen.push(a.id); if (a.isCloud) throw new Error('denied'); }
    });
    await fire({ uid: 'u', displayName: 'A' });
    expect(seen).toEqual(['firestore', 'local']);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.sync-dot.cloud')).toBeNull();
  });
});
