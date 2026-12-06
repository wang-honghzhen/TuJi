import type { AppSnapshot, ChatMessage, MemorySnapshot, Note, Session, Task, Workspace } from '../domain';
import { TERMINAL_TASK_STATUSES } from '../domain';
import { requireValue } from './errors';

export type HistoryReadScope = 'session' | 'canvas_sessions';

export interface AuthorizedHistoryView {
  scope: HistoryReadScope;
  readerSession: Session;
  readerWorkspace: Workspace;
  /** Explicit session filter requested by caller, if any. */
  requestedSessionIds?: Set<string>;
  /** Sessions whose records may be discovered in search results (excludes deleted sessions). */
  discoverableSessionIds: Set<string>;
  /** Sessions whose completed records may be read by ID (includes inherited/archived normal sessions). */
  readableSessionIds: Set<string>;
  /** Tasks belonging directly to the reader workspace. */
  localTaskIds: Set<string>;
  /** Tasks accessible via reader's unrevoked inherited snapshots. */
  inheritedTaskIds: Set<string>;
  /** Completed tasks from OTHER normal sessions on the same canvas (read-only). */
  crossSessionTaskIds: Set<string>;
  /** All task IDs readable under the requested scope. */
  allowedTaskIds: Set<string>;
  /** Map from taskId -> owning Session (for live local or cross-session tasks). */
  taskSessionById: Map<string, Session>;
  /** Unrevoked inherited snapshots of the reader workspace. */
  memories: MemorySnapshot[];
}

/**
 * Single authoritative authorization resolver for session & cross-session history reads.
 *
 * Unified Canvas Axiom:
 * - Normal sessions on the same canvas share read-only access to completed normal-session tasks.
 * - Temporary sessions are strictly isolated: they NEVER expose their tasks to other sessions,
 *   and cross-session reads NEVER mutate the reader's `snapshotIds` or `residentTaskIds`.
 * - Soft-deleted sessions are hidden from discovery (`context_search_history`), while inherited
 *   snapshots or explicit historical citations remain readable by ID.
 */
export function resolveAuthorizedHistory(
  state: AppSnapshot,
  readerTask: Task,
  scope: HistoryReadScope = 'canvas_sessions',
  filterSessionIds?: string[],
): AuthorizedHistoryView {
  const readerSession = state.sessions.find(s => s.id === readerTask.sessionId);
  requireValue(readerSession, '当前会话不存在', 'NOT_FOUND');
  const readerWorkspace = state.workspaces.find(w => w.id === readerTask.workspaceId);
  requireValue(readerWorkspace, '当前工作区不存在', 'NOT_FOUND');

  const memories = state.snapshots.filter(s => readerWorkspace.snapshotIds.includes(s.id) && !s.revoked);
  const localTaskIds = new Set(state.tasks.filter(t => t.workspaceId === readerWorkspace.id).map(t => t.id));
  localTaskIds.add(readerTask.id);
  const inheritedTaskIds = new Set(memories.flatMap(m => m.sourceTaskIds));
  const crossSessionTaskIds = new Set<string>();
  const discoverableSessionIds = new Set<string>([readerSession.id]);
  const readableSessionIds = new Set<string>([readerSession.id, ...memories.map(m => m.sourceSessionId)]);
  const taskSessionById = new Map<string, Session>();

  for (const t of state.tasks) {
    if (localTaskIds.has(t.id)) taskSessionById.set(t.id, readerSession);
  }

  // Only normal sessions (and canvas-scoped non-minimal temporary sessions) may read same-canvas normal sessions.
  const canReadCanvasSessions = scope === 'canvas_sessions'
    && state.graph?.canvases.some(c => c.canvasId === readerTask.canvasId)
    && !(readerSession.mode === 'temporary' && readerSession.temporaryContext?.mode === 'minimal');

  if (canReadCanvasSessions) {
    const peerSessions = state.sessions.filter(s =>
      s.id !== readerSession.id
      && s.canvasId === readerTask.canvasId
      && s.mode !== 'temporary',
    );
    const peerById = new Map(peerSessions.map(s => [s.id, s]));
    for (const peer of peerSessions) {
      readableSessionIds.add(peer.id);
      if (peer.lifecycle !== 'deleted') discoverableSessionIds.add(peer.id);
    }
    for (const t of state.tasks) {
      const peer = peerById.get(t.sessionId);
      if (!peer) continue;
      if (!TERMINAL_TASK_STATUSES.includes(t.status)) continue; // Cross-session reads require completed tasks!
      if (!localTaskIds.has(t.id) && !inheritedTaskIds.has(t.id)) {
        crossSessionTaskIds.add(t.id);
      }
      taskSessionById.set(t.id, peer);
    }
  }

  let allowedTaskIds = new Set<string>([...localTaskIds, ...inheritedTaskIds, ...crossSessionTaskIds]);
  let requestedSessionIds: Set<string> | undefined;

  if (filterSessionIds?.length) {
    requestedSessionIds = new Set(filterSessionIds);
    for (const sid of requestedSessionIds) {
      requireValue(readableSessionIds.has(sid), '请求的会话不在当前画布授权范围内', 'OUT_OF_SCOPE');
    }
    allowedTaskIds = new Set([...allowedTaskIds].filter(tid => {
      const owner = taskSessionById.get(tid);
      if (owner) return requestedSessionIds!.has(owner.id);
      const mem = memories.find(m => m.sourceTaskIds.includes(tid));
      return Boolean(mem && requestedSessionIds!.has(mem.sourceSessionId));
    }));
  }

  return {
    scope,
    readerSession,
    readerWorkspace,
    ...(requestedSessionIds ? { requestedSessionIds } : {}),
    discoverableSessionIds,
    readableSessionIds,
    localTaskIds,
    inheritedTaskIds,
    crossSessionTaskIds,
    allowedTaskIds,
    taskSessionById,
    memories,
  };
}

export interface SearchableHistoryItem {
  recordId: string;
  sessionId: string;
  sessionRef?: string;
  sessionTitle: string;
  taskId: string;
  kind: 'message' | 'progress' | 'tool_call' | 'archived_note';
  text: string;
  createdAt: string;
  hasAttachments?: boolean;
  crossSession: boolean;
}

/** Collect discoverable history records for keyword/metadata search or FTS hydration. */
export function collectDiscoverableHistoryItems(
  state: AppSnapshot,
  auth: AuthorizedHistoryView,
  options: { kinds?: Array<'message' | 'progress' | 'tool_call' | 'archived_note'>; hasAttachments?: boolean } = {},
  cold?: import('./coldStore').ColdSourceStore,
): SearchableHistoryItem[] {
  const allowedKinds = new Set(options.kinds ?? ['message', 'progress', 'tool_call', 'archived_note']);
  const items: SearchableHistoryItem[] = [];
  const seen = new Set<string>();
  const sessionById = new Map(state.sessions.map(s => [s.id, s]));
  const workspaceBySession = new Map(state.workspaces.map(w => [w.sessionId, w]));

  const pushItem = (item: SearchableHistoryItem) => {
    if (seen.has(item.recordId)) return;
    if (!allowedKinds.has(item.kind)) return;
    if (options.hasAttachments !== undefined && Boolean(item.hasAttachments) !== options.hasAttachments) return;
    seen.add(item.recordId);
    items.push(item);
  };

  // Precompute direct + transitive taint for tool calls touching foreign temporary artifacts
  // so cross-session `context_search_history` NEVER leaks nested archive snippets of private temporary files.
  const foreignTempIds = new Set<string>([
    ...state.artifacts.filter(a => a.temporary && a.workspaceId !== auth.readerWorkspace.id).map(a => a.id),
    ...(cold ? cold.listCanvasSources(auth.readerSession.canvasId, true).filter(s => s.temporary && s.workspaceId !== auth.readerWorkspace.id).map(s => s.id) : []),
  ]);
  const crossTaintedCallIds = new Set<string>();
  // Scan BOTH live state.toolCalls AND snapshot toolCalls because `inheritedReadScope` may move
  // inherited calls out of `state.toolCalls` into `state.snapshots`, AND seed already-redacted
  // `"privateTemporaryOmitted":true` snapshots so multi-hop taint never stops propagating!
  const allCallsForTaint = [...state.toolCalls, ...state.snapshots.flatMap(s => s.toolCalls ?? [])];
  for (const c of allCallsForTaint) {
    let tainted = Boolean(c.result?.includes('"privateTemporaryOmitted":true'));
    if (!tainted && foreignTempIds.size) {
      const touchedIds = new Set<string>([
        ...(c.attachmentRead?.artifactIds ?? []),
        ...(c.resultSources?.filter(s => s.kind === 'artifact').map(s => s.id) ?? []),
        ...(c.resultImages?.map(i => i.artifactId) ?? []),
      ]);
      tainted = [...touchedIds].some(aid => foreignTempIds.has(aid));
      if (!tainted) {
        for (const aid of foreignTempIds) {
          if (c.arguments?.includes(aid) || c.result?.includes(aid)) { tainted = true; break; }
        }
      }
    }
    if (tainted) crossTaintedCallIds.add(c.id);
  }
  if (crossTaintedCallIds.size) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of allCallsForTaint) {
        if (crossTaintedCallIds.has(c.id)) continue;
        for (const tid of crossTaintedCallIds) {
          if (c.arguments?.includes(tid) || c.result?.includes(tid)) {
            crossTaintedCallIds.add(c.id);
            grew = true;
            break;
          }
        }
      }
    }
  }

  // 1. Live tasks in discoverable sessions (local + cross-session completed normal tasks)
  const sessionsToScan = [...auth.discoverableSessionIds];
  for (const sid of sessionsToScan) {
    const session = sessionById.get(sid);
    const workspace = workspaceBySession.get(sid);
    if (!session || !workspace) continue;
    const isCross = sid !== auth.readerSession.id;
    const sessionTasks = state.tasks.filter(t => t.sessionId === sid && auth.allowedTaskIds.has(t.id));
    const taskIds = new Set(sessionTasks.map(t => t.id));

    if (allowedKinds.has('message')) {
      for (const m of state.messages) {
        if (m.workspaceId !== workspace.id || !taskIds.has(m.taskId) || m.status !== 'complete' || (m.presentationCallId && m.phase !== 'final')) continue;
        const hasAtt = Boolean((m.attachments?.length ?? 0) > 0 || m.sourceRefs.some(r => r.kind === 'artifact'));
        pushItem({
          recordId: m.id, sessionId: sid, sessionRef: session.canvasRef, sessionTitle: session.title,
          taskId: m.taskId, kind: 'message', text: m.text, createdAt: m.createdAt,
          hasAttachments: hasAtt, crossSession: isCross,
        });
      }
    }
    if (allowedKinds.has('progress')) {
      for (const p of workspace.progressEvents ?? []) {
        if (!taskIds.has(p.taskId)) continue;
        pushItem({
          recordId: p.id, sessionId: sid, sessionRef: session.canvasRef, sessionTitle: session.title,
          taskId: p.taskId, kind: 'progress', text: p.text, createdAt: p.createdAt,
          hasAttachments: false, crossSession: isCross,
        });
      }
    }
    if (allowedKinds.has('tool_call')) {
      for (const c of state.toolCalls) {
        if (!taskIds.has(c.taskId) || c.result === undefined || !['completed', 'rejected'].includes(c.status)) continue;
        if (isCross && crossTaintedCallIds.has(c.id)) continue;
        pushItem({
          recordId: c.id, sessionId: sid, sessionRef: session.canvasRef, sessionTitle: session.title,
          taskId: c.taskId, kind: 'tool_call', text: `${c.name} ${c.arguments.slice(0, 400)} ${c.result.slice(0, 800)}`,
          createdAt: c.createdAt, hasAttachments: Boolean(c.attachmentRead || c.resultImages?.length), crossSession: isCross,
        });
      }
    }
    if (allowedKinds.has('archived_note') && !isCross && (!auth.requestedSessionIds || auth.requestedSessionIds.has(sid))) {
      const archived: Note[] = [
        ...(workspace.archivedWorkNotes ?? []),
        ...workspace.workNotes.filter(n => n.status === 'archived'),
      ];
      for (const note of archived) {
        pushItem({
          recordId: note.id, sessionId: sid, sessionRef: session.canvasRef, sessionTitle: session.title,
          taskId: note.originTaskId ?? '', kind: 'archived_note', text: note.text,
          createdAt: note.archivedAt ?? note.updatedAt, hasAttachments: note.sourceRefs.some(r => r.kind === 'artifact'),
          crossSession: false,
        });
      }
    }
  }

  // 2. Inherited snapshot records (use the task's ORIGINAL owning session so A->B->C resolves `h1:k1` cleanly!)
  for (const memory of auth.memories) {
    const fallbackSession = sessionById.get(memory.sourceSessionId);
    const originForTask = (taskId: string) => {
      const liveTask = state.tasks.find(t => t.id === taskId);
      const origSession = (liveTask ? sessionById.get(liveTask.sessionId) : undefined) ?? fallbackSession;
      return {
        sessionId: origSession?.id ?? memory.sourceSessionId,
        sessionRef: origSession?.canvasRef,
        sessionTitle: origSession?.title ?? memory.sourceTitle ?? '来源会话',
      };
    };
    if (allowedKinds.has('message')) {
      for (const m of memory.messages) {
        if (!auth.allowedTaskIds.has(m.taskId) || m.status !== 'complete' || (m.presentationCallId && m.phase !== 'final')) continue;
        const orig = originForTask(m.taskId);
        const hasAtt = Boolean((m.attachments?.length ?? 0) > 0 || m.sourceRefs.some(r => r.kind === 'artifact'));
        pushItem({
          recordId: m.id, sessionId: orig.sessionId, sessionRef: orig.sessionRef,
          sessionTitle: orig.sessionTitle, taskId: m.taskId, kind: 'message', text: m.text, createdAt: m.createdAt,
          hasAttachments: hasAtt, crossSession: orig.sessionId !== auth.readerSession.id,
        });
      }
    }
    if (allowedKinds.has('progress')) {
      for (const p of memory.progressEvents ?? []) {
        if (!auth.allowedTaskIds.has(p.taskId)) continue;
        const orig = originForTask(p.taskId);
        pushItem({
          recordId: p.id, sessionId: orig.sessionId, sessionRef: orig.sessionRef,
          sessionTitle: orig.sessionTitle, taskId: p.taskId, kind: 'progress', text: p.text, createdAt: p.createdAt,
          hasAttachments: false, crossSession: orig.sessionId !== auth.readerSession.id,
        });
      }
    }
  }

  return items;
}

/** Check if a message is readable for citation (including cross-session same-canvas completed normal messages). */
export function findAuthorizedMessage(state: AppSnapshot, readerTask: Task, messageId: string, version?: number): ChatMessage | undefined {
  const auth = resolveAuthorizedHistory(state, readerTask, 'canvas_sessions');
  for (const m of state.messages) {
    if (m.id !== messageId || (version !== undefined && m.version !== version)) continue;
    if (auth.allowedTaskIds.has(m.taskId) && m.status === 'complete') return m;
  }
  for (const memory of auth.memories) {
    const found = memory.messages.find(m => m.id === messageId && (version === undefined || m.version === version) && auth.allowedTaskIds.has(m.taskId));
    if (found) return found;
  }
  return undefined;
}
