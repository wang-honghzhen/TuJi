import type { AppSnapshot, Note, Task, Workspace } from '../domain';
import { queueNotebookNotices } from './taskNotices';
import { notebookUsage, notebookWorkspace } from '../notebook';
import { requireValue } from './errors';
import { id, now, transactionFor } from './repository';
import type { ColdSourceStore } from './coldStore';

const NOTEBOOK_SOFT_WATERMARK = 0.8;

export function writableNotebook(state: AppSnapshot, sessionId: string): Workspace {
  const session = state.sessions.find(s => s.id === sessionId && s.lifecycle === 'active');
  requireValue(session, '会话不存在或不可写', 'NOT_FOUND');
  const workspace = notebookWorkspace(state, session);
  requireValue(workspace && state.sessions.some(s => s.id === workspace.sessionId && s.lifecycle === 'active'),
    '当前没有可写的来源会话笔记，请先选择会话记录', 'NO_NOTEBOOK');
  return workspace;
}

export function assertNotebookCapacity(state: AppSnapshot, workspace: Workspace) {
  const usage = notebookUsage(state, workspace);
  requireValue(usage.used <= usage.limit, `AI 笔记超过 ${usage.limit} token 上限，请归档、编辑或删除笔记`, 'WORK_NOTES_LIMIT');
}

/** Tool failures become receipts inside the outer transaction, so note mutations need their own rollback. */
export function mutateNotebook<T>(state: AppSnapshot, sessionId: string, action: (workspace: Workspace) => T): T {
  const workspace = writableNotebook(state, sessionId), before = structuredClone(workspace);
  try { return action(workspace); }
  catch (error) {
    for (const key of Object.keys(workspace)) delete (workspace as unknown as Record<string, unknown>)[key];
    Object.assign(workspace, before); throw error;
  }
}

function indexArchivedNote(state: AppSnapshot, workspace: Workspace, note: Note, cold?: ColdSourceStore) {
  if (!cold) return;
  const owner = state.sessions.find(s => s.id === workspace.sessionId);
  if (!owner || owner.mode === 'temporary') return;
  cold.upsertHistoryFts({
    canvasId: owner.canvasId,
    sessionId: owner.id,
    taskId: note.originTaskId ?? '',
    recordId: note.id,
    kind: 'archived_note',
    text: note.text,
  });
}

/** Caller owns the repository transaction, including tool receipt and capacity rejection. */
export function writeAiNote(state: AppSnapshot, task: Task, input: {
  noteId?: string; expectedVersion?: number; text: string; type: Note['type'];
  lifecycle: Note['lifecycle']; receiptId: string;
  archiveNoteIds?: string[]; expectedArchiveVersions?: Record<string, number>;
}, cold?: ColdSourceStore) {
  const session = state.sessions.find(s => s.id === task.sessionId)!;
  const live = writableNotebook(state, session.id);
  if (session.mode === 'temporary') {
    requireValue(task.notebookBinding?.id === live.id
      && task.notebookBinding.revision === session.temporaryContext?.revision, '来源选择已变化，本次笔记未保存', 'SOURCE_CHANGED');
  }
  // Pre-check idempotency BEFORE mutating or archiving anything!
  const previousReceipt = live.noteWriteReceipts?.[input.receiptId];
  if (previousReceipt) return { status: 'ok', ...previousReceipt, replayed: true };
  requireValue(input.lifecycle !== 'current_task', '当前任务用到的笔记请通过workspace_update_handoff追加到任务进度', 'NOTE_LIFECYCLE');

  const workspace = structuredClone(live);
  const archiveIds = [...new Set(input.archiveNoteIds ?? [])];
  if (input.noteId) requireValue(!archiveIds.includes(input.noteId), '不能在同一调用中同时编辑并归档同一条笔记', 'INVALID_ARGUMENT');

  const archivedNotes: Note[] = [];
  for (const targetId of archiveIds) {
    const idx = workspace.workNotes.findIndex(n => n.id === targetId);
    requireValue(idx >= 0, `待归档笔记 ${targetId} 不存在或已归档`, 'NOT_FOUND');
    const target = workspace.workNotes[idx];
    const expected = input.expectedArchiveVersions?.[targetId];
    if (expected !== undefined) {
      requireValue(target.version === expected, `待归档笔记 ${targetId} 版本已变化，请核对后重试`, 'VERSION_CONFLICT',
        { noteId: targetId, currentVersion: target.version, executed: false, nextAction: 'review_latest_note_before_retry' });
    }
    (workspace.noteVersions ??= []).push(structuredClone(target));
    const archived: Note = { ...target, status: 'archived', archivedAt: now(), updatedAt: now() };
    workspace.workNotes.splice(idx, 1);
    (workspace.archivedWorkNotes ??= []).push(archived);
    archivedNotes.push(archived);
  }

  const previous = input.noteId ? workspace.workNotes.find(n => n.id === input.noteId) : undefined;
  if (input.noteId) {
    requireValue(previous && previous.version === input.expectedVersion, '工作笔记版本已变化', 'VERSION_CONFLICT',
      { noteId: input.noteId, currentVersion: previous?.version ?? null, executed: false, nextAction: 'review_latest_note_before_retry' });
  }
  const note: Note = {
    id: previous?.id ?? id('note:'),
    text: input.text,
    type: previous?.type ?? input.type,
    version: (previous?.version ?? 0) + 1,
    status: 'active',
    sourceRefs: [],
    createdAt: previous?.createdAt ?? now(),
    updatedAt: now(),
    originTaskId: previous?.originTaskId ?? task.id,
    author: previous?.author ?? 'ai',
    lifecycle: 'multi_task',
    ...(previous?.copiedFrom ? { copiedFrom: structuredClone(previous.copiedFrom) } : {}),
    ...(previous?.authoredBySessionTitle ? { authoredBySessionTitle: previous.authoredBySessionTitle } : { authoredBySessionTitle: session.title }),
    ...(previous?.clientRequestId ? { clientRequestId: previous.clientRequestId } : {}),
  };
  if (previous) {
    (workspace.noteVersions ??= []).push(structuredClone(previous));
    workspace.workNotes[workspace.workNotes.indexOf(previous)] = note;
  } else {
    workspace.workNotes.push(note);
  }

  const usage = notebookUsage(state, workspace);
  requireValue(usage.used <= usage.limit,
    `笔记未保存：当前 ${notebookUsage(state, live).used}，上限 ${usage.limit}，候选 ${usage.used} token；可用 archiveNoteIds 归档旧笔记释放容量`,
    'WORK_NOTES_LIMIT');

  const receipt = { noteId: note.id, version: note.version, storage: 'original' as const };
  (workspace.noteWriteReceipts ??= {})[input.receiptId] = receipt;
  const beforeNotes = live.workNotes;
  transactionFor(state)?.touch('workspaces', live);
  Object.assign(live, workspace);
  for (const archived of archivedNotes) indexArchivedNote(state, live, archived, cold);
  queueNotebookNotices(state, live, 'work', beforeNotes, session.id);

  const ratio = usage.limit > 0 ? usage.used / usage.limit : 0;
  return {
    status: 'ok',
    ...receipt,
    lifecycle: 'multi_task',
    ...(archivedNotes.length ? { archivedNoteIds: archivedNotes.map(n => n.id) } : {}),
    usage: { used: usage.used, limit: usage.limit, percent: Math.round(ratio * 100) },
    ...(ratio >= NOTEBOOK_SOFT_WATERMARK ? {
      capacityNotice: `会话笔记容量已使用 ${Math.round(ratio * 100)}%（${usage.used}/${usage.limit} token），建议及时用 archiveNoteIds 或 workspace_archive_work_notes 归档不再活跃的旧笔记（归档后仍可检索查阅）。`,
    } : {}),
  };
}

export function archiveNotebookEntries(
  state: AppSnapshot,
  workspace: Workspace,
  targets: Array<{ id: string; expectedVersion?: number }>,
  cold?: ColdSourceStore,
  aiSessionId?: string,
): Note[] {
  const beforeNotes = structuredClone(workspace.workNotes);
  const candidate = structuredClone(workspace);
  const archived: Note[] = [];
  for (const target of targets) {
    const idx = candidate.workNotes.findIndex(n => n.id === target.id);
    requireValue(idx >= 0, `笔记 ${target.id} 不存在或已归档`, 'NOT_FOUND');
    const note = candidate.workNotes[idx];
    if (target.expectedVersion !== undefined) {
      requireValue(note.version === target.expectedVersion, `笔记 ${target.id} 版本已变化`, 'VERSION_CONFLICT',
        { noteId: target.id, currentVersion: note.version, executed: false, nextAction: 'review_latest_note_before_retry' });
    }
    (candidate.noteVersions ??= []).push(structuredClone(note));
    const entry: Note = { ...note, status: 'archived', archivedAt: now(), updatedAt: now() };
    candidate.workNotes.splice(idx, 1);
    (candidate.archivedWorkNotes ??= []).push(entry);
    archived.push(entry);
  }
  transactionFor(state)?.touch('workspaces', workspace);
  Object.assign(workspace, candidate);
  for (const entry of archived) indexArchivedNote(state, workspace, entry, cold);
  queueNotebookNotices(state, workspace, 'work', beforeNotes, aiSessionId);
  return archived;
}

export function restoreArchivedNotebookEntry(state: AppSnapshot, workspace: Workspace, noteId: string, cold?: ColdSourceStore): Note {
  const beforeNotes = structuredClone(workspace.workNotes);
  const candidate = structuredClone(workspace);
  const idx = (candidate.archivedWorkNotes ?? []).findIndex(n => n.id === noteId);
  requireValue(idx >= 0, '归档笔记不存在', 'NOT_FOUND');
  const archived = candidate.archivedWorkNotes![idx];
  const restored: Note = { ...archived, status: 'active', version: archived.version + 1, updatedAt: now() };
  delete restored.archivedAt;
  candidate.archivedWorkNotes!.splice(idx, 1);
  candidate.workNotes.push(restored);
  assertNotebookCapacity(state, candidate);
  transactionFor(state)?.touch('workspaces', workspace);
  Object.assign(workspace, candidate);
  if (cold) cold.deleteHistoryFtsRecord(workspace.sessionId, 'archived_note', noteId);
  queueNotebookNotices(state, workspace, 'work', beforeNotes);
  return restored;
}

export function editNotebookContent(state: AppSnapshot, workspace: Workspace, input: {
  id: string; text: string; expectedVersion: number;
}) {
  requireValue(input.text.trim(), '内容不能为空');
  const note = workspace.workNotes.find(value => value.id === input.id);
  requireValue(note && note.version === input.expectedVersion, '笔记版本已变化', 'VERSION_CONFLICT');
  const candidate = structuredClone(workspace), replacement = { ...note, text: input.text, version: note.version + 1, updatedAt: now() };
  candidate.workNotes[candidate.workNotes.findIndex(value => value.id === note.id)] = replacement;
  assertNotebookCapacity(state, candidate);
  transactionFor(state)?.touch('workspaces', workspace);
  (workspace.noteVersions ??= []).push(structuredClone(note)); Object.assign(note, replacement);
}

export function deleteNotebookEntry(state: AppSnapshot, workspace: Workspace, key: string, expectedVersion: number) {
  const note = workspace.workNotes.find(value => value.id === key);
  requireValue(note, '笔记不存在', 'NOT_FOUND');
  requireValue(note.version === expectedVersion, '笔记版本已变化', 'VERSION_CONFLICT');
  transactionFor(state)?.touch('workspaces', workspace);
  (workspace.noteVersions ??= []).push(structuredClone(note));
  workspace.workNotes = workspace.workNotes.filter(value => value.id !== key);
}
