import type { AppSnapshot, ChatMessage, Session, Task, TaskStatus } from '@/ai/domain';
import { TASK_LABELS } from '@/ai/client';
import { SESSION_ICON_SIZE, SESSION_NODE_HEIGHT, type PositionedSession } from './sessionGraphLayout';
import {
  computeSessionUnreadSignal,
  isSessionSignalUnread,
  RUNNING_INDICATOR_STATUSES,
  type SessionSeenData,
} from './sessionSeenStore';

export const DEFAULT_ACTIVE_SESSION_LIMIT = 24;

export type SessionIndicator = 'running' | 'unread' | 'none';

export interface ActiveSessionItem {
  session: Session;
  indicator: SessionIndicator;
  indicatorTitle: string;
  unreadKind?: 'waiting_user' | 'completed';
  isCurrent: boolean;
  summary: string;
  lastActiveAt: string;
  lastActiveMs: number;
  taskStatus?: TaskStatus;
}

type SessionSnapshotSlice = Pick<AppSnapshot, 'tasks' | 'messages' | 'events'>;

const EMPTY_SEEN: SessionSeenData = { version: 1, initialized: false, baselineMs: 0, seenBySession: {} };

const RUNNING_TASK_RANK: Record<TaskStatus, number> = {
  running: 0,
  waiting_reconcile: 1,
  waiting_presentation: 2,
  waiting_retry: 3,
  waiting_resource: 4,
  queued: 5,
  waiting_user: 6,
  paused: 7,
  completed: 99,
};

const INDICATOR_TIER: Record<SessionIndicator, number> = {
  running: 0,
  unread: 1,
  none: 2,
};

export function comparablePreview(text: string): string {
  return text.trim().replace(/\s+/g, ' ').replace(/[。！？!?，,；;：:….]+$/u, '');
}

function collapseWhitespace(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function isRepeatedTitle(title: string, candidate: string): boolean {
  const titleKey = comparablePreview(title);
  const candidateKey = comparablePreview(candidate);
  if (!titleKey || !candidateKey) return false;
  return titleKey === candidateKey || (/(?:…|\.{3})$/.test(title.trim()) && candidateKey.startsWith(titleKey));
}

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareRunningTasks(a: Task, b: Task): number {
  const rankDiff = (RUNNING_TASK_RANK[a.status] ?? 99) - (RUNNING_TASK_RANK[b.status] ?? 99);
  if (rankDiff !== 0) return rankDiff;
  return (parseTimestamp(b.updatedAt) || parseTimestamp(b.createdAt)) - (parseTimestamp(a.updatedAt) || parseTimestamp(a.createdAt));
}

function trimSnippet(text: string, limit = 120): string {
  const clean = collapseWhitespace(text);
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

function messageRecency(message: ChatMessage, index: number): { ms: number; seq: number; index: number } {
  return {
    ms: parseTimestamp(message.createdAt),
    seq: typeof message.sequence === 'number' ? message.sequence : -1,
    index,
  };
}

function isNewerMessage(
  candidate: { ms: number; seq: number; index: number },
  current: { ms: number; seq: number; index: number } | undefined,
): boolean {
  if (!current) return true;
  if (candidate.seq >= 0 && current.seq >= 0 && candidate.seq !== current.seq) return candidate.seq > current.seq;
  if (candidate.ms !== current.ms) return candidate.ms > current.ms;
  return candidate.index > current.index;
}

/**
 * Derive current-canvas active session items with minimal status semantics:
 *   1. running (spinner beside title)
 *   2. unread (red dot beside title: newly completed or unviewed waiting_user)
 *   3. rest sorted by most recent activity descending
 */
export function buildActiveSessionItems(
  sessions: Session[],
  snapshot: SessionSnapshotSlice | null,
  currentSessionId?: string,
  seenData: SessionSeenData = EMPTY_SEEN,
): ActiveSessionItem[] {
  if (!sessions.length) return [];

  const sessionById = new Map<string, Session>();
  const sessionByWorkspace = new Map<string, Session>();
  const latestAtBySession = new Map<string, { iso: string; ms: number }>();

  const touch = (sessionId: string, iso: string | undefined) => {
    if (!iso) return;
    const ms = parseTimestamp(iso);
    const prev = latestAtBySession.get(sessionId);
    if (!prev || ms > prev.ms || (ms === prev.ms && iso > prev.iso)) {
      latestAtBySession.set(sessionId, { iso, ms });
    }
  };

  for (const session of sessions) {
    sessionById.set(session.id, session);
    sessionByWorkspace.set(session.workspaceId, session);
    latestAtBySession.set(session.id, { iso: session.createdAt, ms: parseTimestamp(session.createdAt) });
  }

  const tasksBySession = new Map<string, Task[]>();
  const runningTaskBySession = new Map<string, Task>();
  const waitingTaskBySession = new Map<string, Task>();
  const latestTaskBySession = new Map<string, { task: Task; ms: number; index: number }>();
  const tasks = snapshot?.tasks ?? [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const owner = sessionById.get(task.sessionId);
    if (!owner) continue;
    const list = tasksBySession.get(owner.id);
    if (list) list.push(task);
    else tasksBySession.set(owner.id, [task]);

    touch(owner.id, task.createdAt);
    touch(owner.id, task.updatedAt);
    touch(owner.id, task.finishedAt);

    if (RUNNING_INDICATOR_STATUSES.has(task.status)) {
      const existing = runningTaskBySession.get(owner.id);
      if (!existing || compareRunningTasks(task, existing) < 0) runningTaskBySession.set(owner.id, task);
    } else if (task.status === 'waiting_user') {
      const existing = waitingTaskBySession.get(owner.id);
      const taskMs = parseTimestamp(task.updatedAt) || parseTimestamp(task.createdAt);
      const prevMs = existing ? (parseTimestamp(existing.updatedAt) || parseTimestamp(existing.createdAt)) : -1;
      if (!existing || taskMs >= prevMs) waitingTaskBySession.set(owner.id, task);
    }

    const taskMs = Math.max(parseTimestamp(task.finishedAt), parseTimestamp(task.updatedAt), parseTimestamp(task.createdAt));
    const prevLatest = latestTaskBySession.get(owner.id);
    if (!prevLatest || taskMs > prevLatest.ms || (taskMs === prevLatest.ms && i > prevLatest.index)) {
      latestTaskBySession.set(owner.id, { task, ms: taskMs, index: i });
    }
  }

  const latestUserByWorkspace = new Map<string, { text: string; rank: { ms: number; seq: number; index: number } }>();
  const latestAssistantByWorkspace = new Map<string, { text: string; rank: { ms: number; seq: number; index: number } }>();
  const latestTaskAssistantById = new Map<string, { text: string; rank: { ms: number; seq: number; index: number } }>();
  const messageById = new Map<string, string>();

  const messages = snapshot?.messages ?? [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const owner = sessionByWorkspace.get(msg.workspaceId);
    if (!owner) continue;
    touch(owner.id, msg.createdAt);
    const text = collapseWhitespace(msg.text);
    if (!text) continue;
    messageById.set(msg.id, text);
    const rank = messageRecency(msg, i);
    if (msg.role === 'user') {
      const prev = latestUserByWorkspace.get(msg.workspaceId);
      if (isNewerMessage(rank, prev?.rank)) latestUserByWorkspace.set(msg.workspaceId, { text, rank });
    } else if (msg.role === 'assistant' && msg.phase !== 'status') {
      const prev = latestAssistantByWorkspace.get(msg.workspaceId);
      if (isNewerMessage(rank, prev?.rank)) latestAssistantByWorkspace.set(msg.workspaceId, { text, rank });
      if (runningTaskBySession.get(owner.id)?.id === msg.taskId) {
        const prevTaskMsg = latestTaskAssistantById.get(msg.taskId);
        if (isNewerMessage(rank, prevTaskMsg?.rank)) latestTaskAssistantById.set(msg.taskId, { text, rank });
      }
    }
  }

  for (const event of snapshot?.events ?? []) {
    const owner = sessionByWorkspace.get(event.workspaceId);
    if (owner) touch(owner.id, event.createdAt);
  }

  const items: ActiveSessionItem[] = [];
  for (const session of sessions) {
    const list = tasksBySession.get(session.id) ?? [];
    const runningTask = runningTaskBySession.get(session.id);
    const waitingTask = waitingTaskBySession.get(session.id);
    const latestTask = latestTaskBySession.get(session.id)?.task;
    const isCurrent = session.id === currentSessionId;
    const signal = computeSessionUnreadSignal(list);
    const unread = !isCurrent && isSessionSignalUnread(signal, session.id, seenData);

    if (session.lifecycle === 'archived' && !runningTask && !waitingTask && !unread) continue;

    let indicator: SessionIndicator = 'none';
    let indicatorTitle = '';
    let unreadKind: 'waiting_user' | 'completed' | undefined;

    if (runningTask) {
      indicator = 'running';
      indicatorTitle = runningTask.pauseRequested
        ? `${TASK_LABELS[runningTask.status]}（正在暂停）`
        : TASK_LABELS[runningTask.status];
    } else if (unread && signal) {
      indicator = 'unread';
      unreadKind = signal.kind;
      indicatorTitle = signal.kind === 'waiting_user' ? TASK_LABELS.waiting_user : '新完成，尚未查看';
    } else if (latestTask?.status === 'paused') {
      indicatorTitle = TASK_LABELS.paused;
    }

    const lastUser = latestUserByWorkspace.get(session.workspaceId)?.text;
    const lastAssistant = latestAssistantByWorkspace.get(session.workspaceId)?.text;
    const liveAssistant = runningTask ? latestTaskAssistantById.get(runningTask.id)?.text : undefined;
    const liveRootPrompt = runningTask ? messageById.get(runningTask.rootUserMessageId) : undefined;

    let rawSummary = '';
    if (waitingTask && !runningTask) {
      rawSummary = collapseWhitespace(waitingTask.interaction?.question) || collapseWhitespace(waitingTask.waitReason);
    } else if (runningTask?.status === 'waiting_retry') {
      rawSummary = collapseWhitespace(runningTask.waitReason) || collapseWhitespace(runningTask.error);
    }
    if (!rawSummary && runningTask) {
      rawSummary = liveAssistant
        || collapseWhitespace(runningTask.waitReason)
        || (liveRootPrompt && !isRepeatedTitle(session.title, liveRootPrompt) ? liveRootPrompt : '')
        || liveRootPrompt
        || '';
    }
    if (!rawSummary && lastUser && !isRepeatedTitle(session.title, lastUser)) {
      rawSummary = lastUser;
    }
    if (!rawSummary && lastAssistant && !isRepeatedTitle(session.title, lastAssistant)) {
      rawSummary = lastAssistant;
    }
    if (!rawSummary) {
      if (!lastUser && !lastAssistant) rawSummary = '尚未开始聊天';
      else if (latestTask?.error) rawSummary = collapseWhitespace(latestTask.error);
      else if (latestTask?.outcome === 'partial') rawSummary = '上次任务部分完成';
      else if (latestTask?.outcome === 'declined') rawSummary = '上次请求未执行';
      else rawSummary = lastAssistant || lastUser || '尚未开始聊天';
    }

    const activity = latestAtBySession.get(session.id) ?? { iso: session.createdAt, ms: parseTimestamp(session.createdAt) };
    items.push({
      session,
      indicator,
      indicatorTitle,
      unreadKind,
      isCurrent,
      summary: trimSnippet(rawSummary),
      lastActiveAt: activity.iso,
      lastActiveMs: activity.ms,
      taskStatus: runningTask?.status ?? waitingTask?.status ?? latestTask?.status,
    });
  }

  items.sort((a, b) => {
    const tierDiff = INDICATOR_TIER[a.indicator] - INDICATOR_TIER[b.indicator];
    if (tierDiff !== 0) return tierDiff;
    if (a.indicator === 'running' && b.indicator === 'running' && a.taskStatus && b.taskStatus) {
      const rankDiff = (RUNNING_TASK_RANK[a.taskStatus] ?? 99) - (RUNNING_TASK_RANK[b.taskStatus] ?? 99);
      if (rankDiff !== 0) return rankDiff;
    }
    if (a.indicator === 'unread' && b.indicator === 'unread' && a.unreadKind !== b.unreadKind) {
      return a.unreadKind === 'waiting_user' ? -1 : 1;
    }
    if (b.lastActiveMs !== a.lastActiveMs) return b.lastActiveMs - a.lastActiveMs;
    const createdDiff = parseTimestamp(b.session.createdAt) - parseTimestamp(a.session.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return a.session.id.localeCompare(b.session.id);
  });

  return items;
}

/** Always retain running, unread, and current sessions; cap trailing quiet sessions unless expanded. */
export function sliceActiveSessionItems(
  items: ActiveSessionItem[],
  showAll: boolean,
  limit = DEFAULT_ACTIVE_SESSION_LIMIT,
): { visible: ActiveSessionItem[]; hiddenCount: number } {
  if (showAll || items.length <= limit) return { visible: items, hiddenCount: 0 };
  const selected = new Set<number>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.indicator !== 'none' || item.isCurrent) selected.add(i);
  }
  for (let i = 0; i < items.length && selected.size < limit; i++) selected.add(i);
  const visible = items.filter((_item, index) => selected.has(index));
  return { visible, hiddenCount: items.length - visible.length };
}

function formatAbsoluteTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function formatRelativeSessionTime(iso: string, nowMs = Date.now()): string {
  const ms = parseTimestamp(iso);
  if (!ms) return '';
  const diffMs = nowMs - ms;
  if (diffMs < -60_000) return formatAbsoluteTime(iso);
  if (diffMs < 60_000) return '刚刚';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return formatAbsoluteTime(iso);
}

/** Pan offset that centers a session DAG node inside the visible stage below the active strip. */
export function computeLocateNodePan(
  node: Pick<PositionedSession, 'x' | 'y'>,
  viewport: { width: number; height: number },
  _topOffset = 0,
): { x: number; y: number } {
  const visualCenterY = node.y + (SESSION_NODE_HEIGHT - SESSION_ICON_SIZE) / 2;
  return {
    x: Math.round(viewport.width / 2 - 24 - node.x),
    y: Math.round(-visualCenterY),
  };
}
