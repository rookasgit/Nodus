// Durable per-user storage for the Claude artifact build, on the artifact
// runtime's `db` capability. Each viewer's data lives under their private
// `data/users/<id>/` subtree (not visible to other viewers, owner included).
// Outside the artifact build every function is a no-op and IndexedDB stays the
// only store.

import { IS_CLAUDE_ARTIFACT, useCapability } from './platform';

const MAX_DOC_BYTES = 240 * 1024; // db documents cap at 256 KiB
const SAVE_DEBOUNCE_MS = 1500;
const LOAD_TIMEOUT_MS = 10000;

type Store = { db: any; uid: string };
let storePromise: Promise<Store | null> | null = null;

function getStore(): Promise<Store | null> {
  if (!IS_CLAUDE_ARTIFACT) return Promise.resolve(null);
  if (!storePromise) {
    storePromise = (async () => {
      const [db, user] = await Promise.all([useCapability('db'), useCapability('user')]);
      if (!db || !user) return null;
      try {
        const uid = await user.id();
        return uid ? { db, uid } : null;
      } catch {
        return null;
      }
    })();
  }
  return storePromise;
}

const docPath = (uid: string, key: string) => `data/users/${uid}/${key}`;

function withTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), LOAD_TIMEOUT_MS))]);
}

/** Drop inline binaries (attachments, generated images) so a session fits in one document. */
function slim(value: any): any | null {
  let json = JSON.stringify(value);
  if (json.length <= MAX_DOC_BYTES) return JSON.parse(json);
  json = JSON.stringify(value, (key, v) => {
    if (key === 'data' && typeof v === 'string' && v.length > 1000) return undefined;
    if (typeof v === 'string' && v.startsWith('data:') && v.length > 1000) return undefined;
    return v;
  });
  if (json.length <= MAX_DOC_BYTES) return JSON.parse(json);
  return null;
}

// One pending value and one in-flight write per document: writes are coalesced
// and never overlap, as the db capability requires.
const pending = new Map<string, any>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inflight = new Map<string, Promise<void>>();

async function flushKey(key: string): Promise<void> {
  const timer = timers.get(key);
  if (timer) { clearTimeout(timer); timers.delete(key); }
  if (!pending.has(key)) return;
  const prior = inflight.get(key);
  if (prior) await prior.catch(() => {});
  if (!pending.has(key)) return;
  const value = pending.get(key);
  pending.delete(key);

  const write = (async () => {
    const store = await getStore();
    if (!store) return;
    const ref = store.db.doc(docPath(store.uid, key));
    if (value === null) {
      await ref.delete();
      return;
    }
    const body = slim(value);
    if (!body) {
      console.warn(`Session ${key} is too large to sync; it is kept in this browser only.`);
      return;
    }
    await ref.set(body);
  })().catch((e) => console.warn('Cloud save failed:', e?.code || e));

  inflight.set(key, write);
  await write;
  if (inflight.get(key) === write) inflight.delete(key);
}

function schedule(key: string, value: any) {
  if (!IS_CLAUDE_ARTIFACT) return;
  pending.set(key, value);
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  timers.set(key, setTimeout(() => { void flushKey(key); }, SAVE_DEBOUNCE_MS));
}

if (IS_CLAUDE_ARTIFACT && typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      for (const key of Array.from(pending.keys())) void flushKey(key);
    }
  });
}

const sessionKey = (id: string) => `s_${id}`;

export const CloudStore = {
  enabled: IS_CLAUDE_ARTIFACT,

  saveSession(session: { sessionId: string }) {
    schedule(sessionKey(session.sessionId), session);
  },

  deleteSession(sessionId: string) {
    schedule(sessionKey(sessionId), null);
    void flushKey(sessionKey(sessionId));
  },

  async loadSession<T>(sessionId: string): Promise<T | undefined> {
    const store = await getStore();
    if (!store) return undefined;
    try {
      const snap = await withTimeout<any>(store.db.doc(docPath(store.uid, sessionKey(sessionId))).get(), null);
      return snap?.exists ? (snap.data() as T) : undefined;
    } catch {
      return undefined;
    }
  },

  async listSessions<T>(): Promise<T[]> {
    const store = await withTimeout(getStore(), null);
    if (!store) return [];
    try {
      const snap = await withTimeout<any>(store.db.collection(`data/users/${store.uid}`).get(), null);
      if (!snap) return [];
      return snap.docs
        .filter((d: any) => d.exists && d.id.startsWith('s_'))
        .map((d: any) => structuredClone(d.data()) as T);
    } catch (e: any) {
      console.warn('Cloud load failed:', e?.code || e);
      return [];
    }
  },

  saveSettings(settings: unknown) {
    schedule('settings', { value: settings });
  },

  /** App preferences outside the per-role settings (e.g. the opening mode). */
  savePrefs(prefs: Record<string, unknown>) {
    schedule('prefs', { value: prefs });
  },

  async loadPrefs(): Promise<Record<string, unknown> | undefined> {
    const store = await withTimeout(getStore(), null);
    if (!store) return undefined;
    try {
      const snap = await withTimeout<any>(store.db.doc(docPath(store.uid, 'prefs')).get(), null);
      return snap?.exists ? (snap.data()?.value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  },

  async loadSettings<T>(): Promise<T | undefined> {
    const store = await withTimeout(getStore(), null);
    if (!store) return undefined;
    try {
      const snap = await withTimeout<any>(store.db.doc(docPath(store.uid, 'settings')).get(), null);
      return snap?.exists ? (snap.data()?.value as T) : undefined;
    } catch {
      return undefined;
    }
  },
};
