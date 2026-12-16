import { create } from 'zustand';
import type { AppSnapshot, Task, TaskStatus } from '@/ai/domain';

export const SESSION_SEEN_STORAGE_KEY = 'tuji:session-seen:v1';

export const RUNNING_INDICATOR_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'running',
  'queued',
  'waiting_resource',
  'waiting_retry',
  'waiting_reconcile',
  'waiting_presentation',
]);

export interface SessionSeenEntry {
  ms: number;
  stamp?: string;
}

export interface SessionSeenData {
  version: 1;
  initialized: boolean;
  baselineMs: number;
  seenBySession: Record<string, SessionSeenEntry>;
}

export interface SessionUnreadSignal {
  kind: 'waiting_user' | 'completed';
  ms: number;
  stamp: string;
  taskId: string;
}

export type SeenSnapshotSlice = Pick<AppSnapshot, 'sessions' | 'tasks'>;

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function completedTimestampMs(task: Task): number {
  return parseTimestamp(task.finishedAt) || parseTimestamp(task.updatedAt) || parseTimestamp(task.createdAt);
}

function emptySeenData(): SessionSeenData {
  return { version: 1, initialized: false, baselineMs: 0, seenBySession: {} };
}

function readStoredSeenData(): SessionSeenData {
  try {
    if (typeof localStorage === 'undefined') return emptySeenData();
    const raw = localStorage.getItem(SESSION_SEEN_STORAGE_KEY);
    if (!raw) return emptySeenData();
    const parsed = JSON.parse(raw) as Partial<SessionSeenData> | null;
    if (!parsed || parsed.version !== 1 || typeof parsed.baselineMs !== 'number' || !Number.isFinite(parsed.baselineMs)) {
      return emptySeenData();
    }
    const seenBySession: Record<string, SessionSeenEntry> = {};
    if (parsed.seenBySession && typeof parsed.seenBySession === 'object' && !Array.isArray(parsed.seenBySession)) {
      for (const [sessionId, entry] of Object.entries(parsed.seenBySession)) {
        if (!entry || typeof entry !== 'object') continue;
        const ms = (entry as SessionSeenEntry).ms;
        const stamp = (entry as SessionSeenEntry).stamp;
        if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
          seenBySession[sessionId] = typeof stamp === 'string' && stamp ? { ms, stamp } : { ms };
        }
      }
    }
    return {
      version: 1,
      initialized: true,
      baselineMs: Math.max(0, parsed.baselineMs),
      seenBySession,
    };
  } catch {
    return emptySeenData();
  }
}

function writeStoredSeenData(data: SessionSeenData): void {
  try {
    if (typeof localStorage === 'undefined' || !data.initialized) return;
    localStorage.setItem(SESSION_SEEN_STORAGE_KEY, JSON.stringify({
      version: 1,
      baselineMs: data.baselineMs,
      seenBySession: data.seenBySession,
    }));
  } catch { /* Optional browser storage; in-memory unread state continues working. */ }
}

export function computeInitialBaselineMs(tasks: readonly Task[]): number {
  let maxMs = 0;
  for (const task of tasks) {
    if (task.status !== 'completed') continue;
    const ms = completedTimestampMs(task);
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

/**
 * Determine whether a session currently has an attention/completion event eligible for the unread dot.
 * Actively spinning or paused sessions yield null so the spinner (or quiet paused state) takes precedence.
 */
export function computeSessionUnreadSignal(tasks: readonly Task[]): SessionUnreadSignal | null {
  if (!tasks.length) return null;
  let waitingTask: Task | undefined;
  let waitingMs = -1;
  let latestCompleted: Task | undefined;
  let latestCompletedMs = -1;
  let latestCompletedIndex = -1;
  let hasPaused = false;

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    if (RUNNING_INDICATOR_STATUSES.has(task.status)) return null;
    if (task.status === 'waiting_user') {
      const ms = parseTimestamp(task.updatedAt) || parseTimestamp(task.createdAt);
      if (!waitingTask || ms >= waitingMs) {
        waitingTask = task;
        waitingMs = ms;
      }
    } else if (task.status === 'paused') {
      hasPaused = true;
    } else if (task.status === 'completed') {
      const ms = completedTimestampMs(task);
      if (!latestCompleted || ms > latestCompletedMs || (ms === latestCompletedMs && i > latestCompletedIndex)) {
        latestCompleted = task;
        latestCompletedMs = ms;
        latestCompletedIndex = i;
      }
    }
  }

  if (waitingTask) {
    const stampTime = waitingTask.updatedAt || waitingTask.createdAt;
    return {
      kind: 'waiting_user',
      ms: Math.max(0, waitingMs),
      stamp: `wait:${waitingTask.id}:${waitingTask.interaction?.id ?? ''}:${waitingTask.interaction?.version ?? 0}:${stampTime}`,
      taskId: waitingTask.id,
    };
  }
  if (hasPaused || !latestCompleted) return null;
  const doneTime = latestCompleted.finishedAt ?? latestCompleted.updatedAt ?? latestCompleted.createdAt;
  return {
    kind: 'completed',
    ms: Math.max(0, latestCompletedMs),
    stamp: `done:${latestCompleted.id}:${doneTime}`,
    taskId: latestCompleted.id,
  };
}

export function isSessionSignalUnread(
  signal: SessionUnreadSignal | null,
  sessionId: string,
  seenData: SessionSeenData,
): boolean {
  if (!signal) return false;
  const seen = seenData.seenBySession[sessionId];
  if (signal.kind === 'waiting_user') {
    // Active waiting_user tasks still need the user's answer until this exact interaction version is viewed.
    if (!seen) return true;
    if (seen.stamp === signal.stamp) return false;
    return signal.ms >= seen.ms;
  }
  if (!seenData.initialized) return false;
  if (signal.ms <= seenData.baselineMs) return false;
  if (!seen) return true;
  if (seen.stamp === signal.stamp) return false;
  return signal.ms >= seen.ms;
}

interface SessionSeenStore {
  data: SessionSeenData;
  syncBaseline: (snapshot: SeenSnapshotSlice | null) => void;
  markSessionSeen: (sessionId: string | undefined, snapshot: SeenSnapshotSlice | null) => void;
}

export const useSessionSeenStore = create<SessionSeenStore>((set, get) => ({
  data: readStoredSeenData(),
  syncBaseline: (snapshot) => {
    if (!snapshot) return;
    const current = get().data;
    if (current.initialized) return;
    const next: SessionSeenData = {
      version: 1,
      initialized: true,
      baselineMs: computeInitialBaselineMs(snapshot.tasks),
      seenBySession: current.seenBySession,
    };
    writeStoredSeenData(next);
    set({ data: next });
  },
  markSessionSeen: (sessionId, snapshot) => {
    if (!sessionId || !snapshot) return;
    const current = get().data;
    const baselineMs = current.initialized ? current.baselineMs : computeInitialBaselineMs(snapshot.tasks);
    const sessionTasks = snapshot.tasks.filter(task => task.sessionId === sessionId);
    const signal = computeSessionUnreadSignal(sessionTasks);
    let maxTaskMs = 0;
    for (const task of sessionTasks) {
      const ms = Math.max(parseTimestamp(task.finishedAt), parseTimestamp(task.updatedAt), parseTimestamp(task.createdAt));
      if (ms > maxTaskMs) maxTaskMs = ms;
    }
    const prev = current.seenBySession[sessionId];
    const nextMs = Math.max(prev?.ms ?? 0, signal?.ms ?? 0, maxTaskMs);
    const nextStamp = signal?.stamp ?? prev?.stamp;
    const entryChanged = !prev || prev.ms !== nextMs || prev.stamp !== nextStamp;

    if (current.initialized && !entryChanged) return;

    const liveSessionIds = new Set(snapshot.sessions.filter(s => s.lifecycle !== 'deleted').map(s => s.id));
    const seenBySession: Record<string, SessionSeenEntry> = {};
    for (const [id, entry] of Object.entries(current.seenBySession)) {
      if (id === sessionId || liveSessionIds.has(id)) seenBySession[id] = entry;
    }
    if (nextMs > 0 || nextStamp) {
      seenBySession[sessionId] = nextStamp ? { ms: nextMs, stamp: nextStamp } : { ms: nextMs };
    }
    const next: SessionSeenData = {
      version: 1,
      initialized: true,
      baselineMs,
      seenBySession,
    };
    writeStoredSeenData(next);
    set({ data: next });
  },
}));
