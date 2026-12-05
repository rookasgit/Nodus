import { get, set, del, entries } from 'idb-keyval';
import { CloudStore } from './cloudStore';
import { safeStorage } from './platform';

export type RetrospectiveStatus = 'SATISFIED' | 'UNSATISFIED' | 'NEEDS_MORE';

export interface SessionRetrospective {
  status: RetrospectiveStatus;
  answers: {
    question: string;
    answer: string;
  }[];
  createdAt: number;
}

export interface WarRoomState {
  sessionId: string;
  title: string;
  lastModified: number;
  payload: any; // Context: The full Conversation object
  retrospective?: SessionRetrospective;
}

export const SessionManager = {
  // IndexedDB is the local store in every build. The Claude artifact build also
  // syncs each session to the artifact's per-user db (CloudStore), because
  // browser storage inside a sandboxed artifact frame isn't guaranteed to last.
  async saveSession(session: WarRoomState): Promise<void> {
    CloudStore.saveSession(session);
    try {
      await set(`session_${session.sessionId}`, session);
    } catch (e) {
      if (!CloudStore.enabled) throw e;
    }
  },

  async loadSession(sessionId: string): Promise<WarRoomState | undefined> {
    let local: WarRoomState | undefined;
    try { local = await get(`session_${sessionId}`); } catch { /* unavailable */ }
    if (local || !CloudStore.enabled) return local;
    return CloudStore.loadSession<WarRoomState>(sessionId);
  },

  async deleteSession(sessionId: string): Promise<void> {
    CloudStore.deleteSession(sessionId);
    try {
      await del(`session_${sessionId}`);
    } catch (e) {
      if (!CloudStore.enabled) throw e;
    }
  },

  async getAllSessions(): Promise<WarRoomState[]> {
    let local: WarRoomState[] = [];
    try {
      const allEntries = await entries();
      local = allEntries
        .filter(([key]) => (key as string).startsWith('session_'))
        .map(([_, value]) => value as WarRoomState);
    } catch (e) {
      if (!CloudStore.enabled) throw e;
    }

    // Merge in cloud copies (Claude build), keeping the newest of each session.
    const byId = new Map<string, WarRoomState>();
    const remote = CloudStore.enabled ? await CloudStore.listSessions<WarRoomState>() : [];
    for (const session of [...remote, ...local]) {
      if (!session?.sessionId) continue;
      const existing = byId.get(session.sessionId);
      if (!existing || (session.lastModified || 0) > (existing.lastModified || 0)) {
        byId.set(session.sessionId, session);
      }
    }

    return Array.from(byId.values()).sort((a, b) => b.lastModified - a.lastModified);
  },

  // Helper for one-time migration from localStorage
  async migrateFromLocalStorage(): Promise<void> {
    const STORAGE_KEY = 'the-council-conversations';
    const lsData = safeStorage.getItem(STORAGE_KEY);
    if (lsData) {
      try {
        const parsed = JSON.parse(lsData);
        if (Array.isArray(parsed)) {
          for (const conv of parsed) {
            const session: WarRoomState = {
              sessionId: conv.id,
              title: conv.title || 'Legacy Conversation',
              lastModified: conv.createdAt || Date.now(),
              payload: conv
            };
            // Only migrate if it doesn't already exist in IDB
            const existing = await this.loadSession(session.sessionId);
            if (!existing) {
              await this.saveSession(session);
            }
          }
        }
      } catch (e) {
        console.error('Failed to migrate from localStorage', e);
      }
      safeStorage.removeItem(STORAGE_KEY); // Clean up after successful migration
    }
  }
};
