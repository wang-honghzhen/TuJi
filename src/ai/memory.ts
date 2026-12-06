import type { AppSnapshot, Artifact, ChatMessage, SourceRef, Task } from './domain';
import { TERMINAL_TASK_STATUSES } from './domain';
import { historyTurns, residentHistoryTurns } from './history';
import { residentSessionTaskIds } from './sessionContext';
import { contextCapacity } from './contextCapacity';
import { resolveNoteReference } from './noteReferences';
import { requireValue } from './server/errors';

// Preserve the former defaults' relative sizes; every region scales with available input.
export const DEFAULT_CONTEXT_WEIGHTS = { fixed_requirements: 8, canvas: 12, references: 32, work_notes: 4, history: 24, progress: 24 } as const;
export const HANDOFF_LIMIT = 800;
export const READ_PAGE_BUDGET = 1200;
export const inputCapacity = (state: AppSnapshot) => contextCapacity(state.provider).inputCapacity;
export function sectionBudgets(state: AppSnapshot) {
  const capacity = Math.max(0, inputCapacity(state));
  const total = Object.values(DEFAULT_CONTEXT_WEIGHTS).reduce((sum, weight) => sum + weight, 0);
  const share = (weight: number) => Math.floor(capacity * weight / total);
  return { fixed_requirements: share(DEFAULT_CONTEXT_WEIGHTS.fixed_requirements), canvas: share(DEFAULT_CONTEXT_WEIGHTS.canvas),
    references: share(DEFAULT_CONTEXT_WEIGHTS.references), work_notes: state.provider.workNotesPercent === undefined
      ? share(DEFAULT_CONTEXT_WEIGHTS.work_notes) : Math.floor(capacity * state.provider.workNotesPercent / 100),
    history: share(DEFAULT_CONTEXT_WEIGHTS.history), progress: share(DEFAULT_CONTEXT_WEIGHTS.progress) };
}

/** Shared provenance check: revoked or invalid sources cannot re-enter through derived notes or summaries. */
export function sourceVisible(state: AppSnapshot, task: Task, refs: SourceRef[], visiting = new Set<string>()): boolean {
  const workspace = state.workspaces.find(value => value.id === task.workspaceId)!;
  return refs.every(ref => {
    const key = `${ref.kind}:${ref.id}:${ref.version}`;
    if (visiting.has(key)) return false;
    const next = new Set(visiting); next.add(key);
    if (ref.kind === 'message') {
      const ownMessages = state.messages.filter(m => m.workspaceId === workspace.id);
      const snapMessages = state.snapshots
        .filter(s => workspace.snapshotIds.includes(s.id) && !s.revoked)
        .flatMap(s => s.messages);
      let record = [...ownMessages, ...snapMessages].find(message => message.id === ref.id && message.version === ref.version);
      if (!record) {
        // Unified Canvas Axiom: allow citing completed normal-session messages within the same canvas.
        const sameCanvasMsg = state.messages.find(message => message.id === ref.id && message.version === ref.version);
        if (sameCanvasMsg) {
          const msgSession = state.sessions.find(s => s.workspaceId === sameCanvasMsg.workspaceId);
          const msgTask = state.tasks.find(t => t.id === sameCanvasMsg.taskId);
          if (msgSession && msgSession.canvasId === task.canvasId && msgSession.mode !== 'temporary'
            && msgTask && TERMINAL_TASK_STATUSES.includes(msgTask.status) && sameCanvasMsg.status === 'complete'
            && (msgSession.lifecycle !== 'deleted' || ref.tracking === 'historical')) {
            record = sameCanvasMsg;
          }
        }
      }
      if (!record) return false;
      return sourceVisible(state, task, record.sourceRefs, next);
    }
    if (ref.kind === 'note') {
      const resolved = resolveNoteReference(state, task.sessionId, ref), note = resolved.note;
      if (resolved.status !== 'ok' || !note) return false;
      if(note?.lifecycle==='current_task'&&state.tasks.some(t=>t.id===note.taskId&&TERMINAL_TASK_STATUSES.includes(t.status)))return false;
      return !note || sourceVisible(state, task, note.sourceRefs, next);
    }
    if (ref.kind === 'snapshot') {
      const snapshot = state.snapshots.find(value => value.id === ref.id && value.contentHash === ref.version);
      return Boolean(snapshot && workspace.snapshotIds.includes(snapshot.id) && !snapshot.revoked
        && sourceVisible(state, task, snapshot.sourceRefs, next));
    }
    return true;
  });
}
export function selectedMessages(state: AppSnapshot, task: Task): ChatMessage[] {
  return [...residentHistoryTurns(state, task.sessionId, task.id).flatMap(turn => turn.messages),
    ...state.messages.filter(message => message.taskId === task.id && message.workspaceId === task.workspaceId)]
    .filter(message => sourceVisible(state, task, message.sourceRefs));
}
/** Only explicit user attachment bindings grant full files; citations grant their own ranges. */
export function messageAttachments(message: ChatMessage, state?: AppSnapshot): SourceRef[] {
  if (message.role !== 'user') return [];
  if (message.attachments) return message.attachments;
  const bound = state?.tasks.find(task => task.id === message.taskId)?.inputBindings;
  return message.sourceRefs.filter(ref => ref.kind === 'artifact' && ref.start === undefined && ref.end === undefined && ref.page === undefined
    && (!bound || bound.artifactIds.includes(ref.id) && bound.artifactVersions[ref.id] === ref.version));
}
export function effectiveArtifacts(state: AppSnapshot, task: Task, retainedTaskIds?: Iterable<string>): Array<{ ref: SourceRef; artifact?: Artifact }> {
  const workspace = state.workspaces.find(value => value.id === task.workspaceId)!;
  const memories = state.snapshots.filter(value => workspace.snapshotIds.includes(value.id) && !value.revoked);
  const resident = new Set(retainedTaskIds ?? residentSessionTaskIds(state, task.sessionId, task.id));
  const messages = [...historyTurns(state,task.sessionId).filter(t=>resident.has(t.taskId)).flatMap(t=>t.messages),
    ...state.messages.filter(m=>m.taskId===task.id&&resident.has(task.id))].filter(m=>sourceVisible(state,task,m.sourceRefs));
  const refs: SourceRef[] = [
    ...messages.flatMap(message => messageAttachments(message, state)),
    ...(resident.has(task.id) ? task.inputBindings.artifactIds.map(id => {
      const versionKey = task.inputBindings.artifactVersionKeys?.[id];
      return {
        kind: 'artifact' as const,
        id,
        version: task.inputBindings.artifactVersions[id],
        ...(versionKey ? { versionKey } : {}),
      };
    }) : []),
  ];
  const deduped = new Map<string, SourceRef>();
  for (const ref of refs) {
    const key = ref.versionKey ?? `${ref.id}:${ref.version}`;
    const existing = deduped.get(key);
    // Never overwrite a versionKey-pinned ref with a keyless ref for the same id:version.
    if (!existing) {
      if (!ref.versionKey && [...deduped.values()].some(r => r.id === ref.id && r.version === ref.version && r.versionKey)) continue;
      deduped.set(key, ref);
    }
  }
  return [...deduped.values()].map(ref => {
    const matchArt = (value: Artifact) => value.id === ref.id && value.version === ref.version && value.status !== 'deleted'
      && (!ref.versionKey || !value.versionKey || value.versionKey === ref.versionKey);
    const artifact = state.artifacts.find(matchArt)
      ?? memories.flatMap(value => (value.artifacts ?? []).filter(a => !a.temporary)).find(matchArt);
    return { ref, artifact };
  });
}
/** Keep original dependencies when a cited note block is later overwritten or cleaned. */
export function withNoteProvenance(state: AppSnapshot, refs: SourceRef[], sessionId: string): SourceRef[] {
  const found = new Map<string, SourceRef>(), visiting = new Set<string>();
  const visit = (ref: SourceRef) => {
    const key = JSON.stringify(ref);
    requireValue(!visiting.has(key), '笔记来源存在循环引用，请重新绑定独立来源。', 'INVALID_SOURCE', { executed: false, sourceId: ref.id });
    if (found.has(key)) return;
    found.set(key, ref); visiting.add(key);
    if (ref.kind === 'note') {
      const resolved = resolveNoteReference(state, sessionId, ref);
      requireValue(resolved.status === 'ok' && resolved.note,
        resolved.status === 'ambiguous' ? '笔记来源的分支版本存在歧义；请核对当前笔记，另存为独立笔记后引用新 ID，勿重试旧引用。' : '笔记来源不在当前会话允许范围或版本已不可用。',
        resolved.status === 'ambiguous' ? 'SOURCE_VERSION_AMBIGUOUS' : 'SOURCE_VERSION_UNAVAILABLE',
        { executed: false, sourceId: ref.id, nextAction: resolved.status === 'ambiguous' ? 'create_unambiguous_note_reference' : 'read_available_note_source',
          readWith: { tool: 'workspace_read_work_note', arguments: { noteId: ref.id } } });
      resolved.note.sourceRefs.forEach(child => visit(ref.tracking === 'historical' ? { ...child, tracking: 'historical' } : child));
    }
    visiting.delete(key);
  };
  refs.forEach(visit); return [...found.values()];
}
