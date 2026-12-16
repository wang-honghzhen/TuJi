import { isDeepStrictEqual } from 'node:util';
import type { AppSnapshot, Artifact, SourceRef, Task } from '../domain';
import type { AttachmentCatalogEntry, AttachmentProtection } from '../attachments';
import { attachmentLimits } from '../attachments';
import { messageAttachments, sourceVisible, inputCapacity } from '../memory';
import { residentSessionTaskIds } from '../sessionContext';
import { estimateTokens } from '../tokens';
import { effectiveModelProvider } from './apiConfiguration';
import { requestTokens } from './providers';
import { toolDefinitions } from './tools';
import { isMinimalSession } from '../temporaryModes';
import { notebookWorkspace } from '../notebook';
import { requireValue } from './errors';
import { allRetainedCalls, isReceipted, originResultId } from './readVisibility';
import type { ContextStage } from '../contextState';
import { makeVersionKey } from '../sources';
import type { ColdSourceStore } from './coldStore';

export const attachmentKey = (row: { artifactId: string; version: number | string; versionKey?: string }) =>
  row.versionKey ?? `${row.artifactId}:${row.version}`;

function buildCatalogEntry(
  ref: SourceRef,
  artifact: Artifact | undefined,
  owners: Array<{ taskId: string; messageId?: string }>,
  imagesOnly: boolean,
): AttachmentCatalogEntry {
  const visual = artifact?.visualState === 'available' || artifact?.mimeType === 'application/pdf' || artifact?.mimeType.startsWith('image/');
  const versionKey = artifact?.versionKey ?? ref.versionKey;
  return {
    sourceId: ref.id,
    artifactId: ref.id,
    version: ref.version,
    ...(versionKey ? { versionKey } : {}),
    name: artifact?.name,
    mimeType: artifact?.mimeType,
    ...(artifact?.format ? { format: artifact.format } : {}),
    ...(artifact?.folderPath ? { folderPath: artifact.folderPath } : {}),
    ...(artifact?.brief ? { brief: artifact.brief } : {}),
    ...(artifact?.capabilities ? { capabilities: artifact.capabilities } : {}),
    size: artifact?.size,
    pages: artifact?.pages,
    ocrPages: artifact?.ocrPages,
    chunks: artifact ? (artifact.chunks.length || artifact.chunkCount || 0) : undefined,
    status: artifact?.status ?? 'unavailable',
    error: artifact?.error?.slice(0, 300),
    visualState: artifact?.visualState,
    owners,
    readWith: {
      tool: imagesOnly || artifact?.mimeType.startsWith('image/') ? 'workspace_view_source' : 'workspace_read_source',
      arguments: { sourceId: ref.id, version: ref.version, ...(versionKey ? { versionKey } : {}) },
    },
    ...(visual ? { viewWith: { tool: 'workspace_view_source' as const, arguments: { sourceId: ref.id, version: ref.version, ...(versionKey ? { versionKey } : {}) } } } : {}),
  };
}

/**
 * File authorization is independent of prompt residency; inherited sources remain frozen.
 * Under the Unified Canvas Axiom, all non-deleted, non-temporary sources on the same canvas
 * are read-authorized for sessions on that canvas (unless restricted by `taskIds` or minimal mode).
 */
export function authorizedAttachments(state: AppSnapshot, task: Task, taskIds?: Iterable<string>) {
  const workspace = state.workspaces.find(w => w.id === task.workspaceId)!;
  const session = state.sessions.find(s => s.id === task.sessionId);
  const imagesOnly = isMinimalSession(session);
  const localTasks = new Set(state.tasks.filter(t => t.workspaceId === workspace.id).map(t => t.id));
  localTasks.add(task.id);
  const memories = state.snapshots.filter(s => workspace.snapshotIds.includes(s.id) && !s.revoked);
  const allowed = new Set([...localTasks, ...memories.flatMap(m => m.sourceTaskIds)]);
  const requested = taskIds ? new Set(taskIds) : allowed;
  if (taskIds) {
    // Allow cross-session same-canvas completed normal tasks when reading task attachments!
    for (const tid of requested) {
      if (allowed.has(tid)) continue;
      const peerTask = state.tasks.find(t => t.id === tid && t.canvasId === task.canvasId && t.status === 'completed');
      const peerSession = peerTask ? state.sessions.find(s => s.id === peerTask.sessionId && s.mode !== 'temporary') : undefined;
      requireValue(Boolean(peerTask && peerSession), '任务不在本会话授权附件范围', 'OUT_OF_SCOPE');
      allowed.add(tid);
    }
  }
  const found = new Map<string, { entry: AttachmentCatalogEntry; artifact?: Artifact; ref: SourceRef }>();
  const add = (ref: SourceRef, taskId: string, messageId: string | undefined, files: Artifact[]) => {
    if (ref.kind !== 'artifact') return;
    const matchArt = (a: Artifact) =>
      a.id === ref.id && a.version === ref.version && a.status !== 'deleted'
      && (!ref.versionKey || !a.versionKey || a.versionKey === ref.versionKey);
    const artifact = files.find(matchArt)
      ?? state.artifacts.find(a => matchArt(a) && !a.temporary && a.canvasId === task.canvasId)
      ?? (!ref.versionKey ? files.find(a => a.id === ref.id && a.version === ref.version && a.status !== 'deleted') : undefined);
    if (imagesOnly && !artifact?.mimeType.startsWith('image/')) return;
    const versionKey = ref.versionKey ?? artifact?.versionKey;
    const key = versionKey ?? `${ref.id}:${ref.version}`;
    const owner = { taskId, ...(messageId ? { messageId } : {}) };
    const old = found.get(key);
    if (old) {
      if (taskId && !old.entry.owners.some(o => o.taskId === taskId && o.messageId === messageId)) old.entry.owners.push(owner);
      return;
    }
    found.set(key, {
      ref: { ...ref, ...(versionKey ? { versionKey } : {}) },
      artifact,
      entry: buildCatalogEntry(ref, artifact, taskId ? [owner] : [], imagesOnly),
    });
  };
  const canvasAndLocalFiles = state.artifacts.filter(a =>
    a.workspaceId === workspace.id || (!a.temporary && a.canvasId === task.canvasId),
  );
  for (const m of state.messages.filter(m => requested.has(m.taskId) && (m.workspaceId === workspace.id || (!imagesOnly && state.tasks.some(t => t.id === m.taskId && t.canvasId === task.canvasId && t.status === 'completed')))))
    if (sourceVisible(state, task, m.sourceRefs)) for (const ref of messageAttachments(m, state)) add(ref, m.taskId, m.id, canvasAndLocalFiles);
  for (const memory of memories) for (const m of memory.messages)
    if (requested.has(m.taskId) && memory.sourceTaskIds.includes(m.taskId) && !localTasks.has(m.taskId) && sourceVisible(state, task, m.sourceRefs))
      for (const ref of messageAttachments(m)) add(ref, m.taskId, m.id, (memory.artifacts ?? []).filter(a => !a.temporary));
  for (const t of state.tasks.filter(t => localTasks.has(t.id) && requested.has(t.id))) {
    const root = state.messages.find(m => m.id === t.rootUserMessageId);
    if (root && (root.attachments !== undefined || !sourceVisible(state, task, root.sourceRefs))) continue;
    const bound = new Set(state.messages.filter(m => m.taskId === t.id && m.workspaceId === workspace.id)
      .flatMap(m => messageAttachments(m, state)).map(ref => `${ref.id}:${ref.version}`));
    for (const id of t.inputBindings.artifactIds) {
      const version = t.inputBindings.artifactVersions[id];
      const versionKey = t.inputBindings.artifactVersionKeys?.[id];
      if (!bound.has(`${id}:${version}`)) add({ kind: 'artifact', id, version, ...(versionKey ? { versionKey } : {}) }, t.id, undefined, canvasAndLocalFiles);
    }
  }
  // When not restricted to specific tasks, include all active canvas-library sources & workspace anchors.
  if (!taskIds) {
    for (const anchor of workspace.activeSources ?? []) {
      const artifact = canvasAndLocalFiles.find(a =>
        a.id === anchor.sourceId && a.version === anchor.version && a.status !== 'deleted'
        && (!anchor.versionKey || !a.versionKey || a.versionKey === anchor.versionKey));
      if (!artifact) continue;
      add({ kind: 'artifact', id: artifact.id, version: artifact.version, versionKey: artifact.versionKey },
        anchor.anchorTaskId ?? task.id, undefined, canvasAndLocalFiles);
    }
    if (!imagesOnly && state.graph?.canvases.some(c => c.canvasId === task.canvasId)) {
      for (const artifact of state.artifacts) {
        if (artifact.status === 'deleted' || artifact.temporary || artifact.canvasId !== task.canvasId) continue;
        add({ kind: 'artifact', id: artifact.id, version: artifact.version, versionKey: artifact.versionKey },
          '', undefined, canvasAndLocalFiles);
      }
    }
  }
  return [...found.values()];
}

/** Persist an active working-desk anchor in the session workspace so pulled sources survive across turns until their anchor task exits. */
export function anchorActiveSource(
  state: AppSnapshot,
  task: Task,
  artifact: Artifact,
  via: 'uploaded' | 'user_mentioned' | 'ai_pulled',
): void {
  const workspace = state.workspaces.find(w => w.id === task.workspaceId);
  if (!workspace) return;
  const anchors = workspace.activeSources ??= [];
  const versionKey = artifact.versionKey ?? makeVersionKey(artifact.id, artifact.version, artifact.parseGeneration ?? 0);
  const ts = new Date().toISOString();
  const existing = anchors.find(a => a.versionKey === versionKey || (a.sourceId === artifact.id && a.version === artifact.version));
  if (existing) {
    existing.versionKey = versionKey;
    existing.parseGeneration = artifact.parseGeneration;
    existing.anchorTaskId = task.id;
    existing.lastUsedAt = ts;
    if (via === 'ai_pulled') existing.protectedInTaskId = task.id;
  } else {
    anchors.push({
      sourceId: artifact.id,
      version: artifact.version,
      parseGeneration: artifact.parseGeneration,
      versionKey,
      anchorTaskId: task.id,
      via,
      ...(via === 'ai_pulled' ? { protectedInTaskId: task.id } : {}),
      addedAt: ts,
      lastUsedAt: ts,
    });
  }
}

/** Active working-desk sources ONLY: resident tasks' attachments + anchored activeSources + protected entries. */
export function activeSessionSources(state: AppSnapshot, task: Task, retainedTaskIds?: Iterable<string>) {
  const workspace = state.workspaces.find(w => w.id === task.workspaceId)!;
  const residentList = [...(retainedTaskIds ?? residentAttachmentTasks(state, task))];
  const residentSet = new Set(residentList);
  const fromResidentTasks = authorizedAttachments(state, task, residentList);
  const byKey = new Map(fromResidentTasks.map(f => [attachmentKey(f.entry), f]));

  const allAuthorized = authorizedAttachments(state, task);
  const allByKey = new Map(allAuthorized.map(f => [attachmentKey(f.entry), f]));
  const allByIdVer = new Map(allAuthorized.map(f => [`${f.ref.id}:${f.ref.version}`, f]));

  // Include active working-desk anchors whose anchorTaskId is resident (or freshly uploaded before any task)
  for (const anchor of workspace.activeSources ?? []) {
    if (anchor.anchorTaskId && !residentSet.has(anchor.anchorTaskId) && anchor.anchorTaskId !== task.id) continue;
    const hit = (anchor.versionKey ? allByKey.get(anchor.versionKey) : undefined)
      ?? allByIdVer.get(`${anchor.sourceId}:${anchor.version}`);
    if (!hit || !hit.artifact || hit.artifact.status === 'deleted') continue;
    const key = attachmentKey(hit.entry);
    if (!byKey.has(key)) byKey.set(key, hit);
  }
  return [...byKey.values()];
}

export const residentAttachmentTasks = (state: AppSnapshot, task: Task) => residentSessionTaskIds(state, task.sessionId, task.id);
export function resolveAttachment(state: AppSnapshot, task: Task, id: unknown, version?: unknown, versionKey?: unknown, cold?: ColdSourceStore) {
  requireValue(typeof id === 'string', '需要附件代指', 'INVALID_ARGUMENT');
  const all = authorizedAttachments(state, task);
  if (typeof versionKey === 'string' && versionKey) {
    const exact = all.find(a => a.ref.id === id && (a.artifact?.versionKey === versionKey || a.ref.versionKey === versionKey) && a.artifact);
    if (exact?.artifact) return exact.artifact;
    // Cold-store historical generation fallback MUST verify either an active authorized canvas source
    // OR an explicit hold on THIS EXACT `versionKey` owned by an authorized task/workspace/notebook!
    if (cold) {
      const ver = cold.getSourceVersion(versionKey);
      if (ver && ver.sourceId === id && ver.canvasId === task.canvasId && ver.status !== 'deleted'
        && (version === undefined || ver.version === version)) {
        const workspace = state.workspaces.find(w => w.id === task.workspaceId)!;
        const session = state.sessions.find(s => s.id === task.sessionId);
        const notebook = notebookWorkspace(state, session);
        const memories = state.snapshots.filter(s => workspace.snapshotIds.includes(s.id) && !s.revoked);
        const ownTaskIds = new Set<string>([
          ...state.tasks.filter(t => t.workspaceId === workspace.id).map(t => t.id),
          task.id,
        ]);
        const inheritedTaskIds = memories.flatMap(m => m.sourceTaskIds);
        const allowedWorkspaceIds = [workspace.id, ...(notebook ? [notebook.id] : [])];
        const allowedSnapshotIds = memories.map(m => m.id);
        const coldSource = cold.listCanvasSources(task.canvasId, true).find(s => s.id === id);
        // Temporary/private sources MUST NEVER inherit authorization through a parent task's `task_binding`!
        const allowedTaskIds = coldSource?.temporary ? ownTaskIds : new Set<string>([...ownTaskIds, ...inheritedTaskIds]);
        const exactAuthorizedHold = cold.hasAuthorizedVersionHold(versionKey, allowedTaskIds, allowedWorkspaceIds, allowedSnapshotIds);
        if (coldSource?.temporary && coldSource.workspaceId !== workspace.id && !exactAuthorizedHold) {
          requireValue(false, '临时资料仅归属原工作区', 'OUT_OF_SCOPE');
        }
        const activeCanvasSource = Boolean(
          coldSource && coldSource.lifecycle !== 'deleted' && !coldSource.temporary
          && (coldSource.currentVersionKey === versionKey || cold.hasAnyHold('version', versionKey)),
        );
        if (activeCanvasSource || exactAuthorizedHold) {
          const reconstructed: Artifact = {
            id: ver.sourceId,
            sourceId: ver.sourceId,
            canvasId: ver.canvasId,
            workspaceId: coldSource?.workspaceId ?? task.workspaceId,
            ...(coldSource?.temporary ? { temporary: true } : {}),
            name: ver.name,
            mimeType: ver.mimeType,
            format: ver.format,
            ingestPhase: ver.ingestPhase,
            capabilities: ver.capabilities,
            brief: ver.brief,
            encoding: ver.encoding,
            version: ver.version,
            parseGeneration: ver.parseGeneration,
            versionKey: ver.versionKey,
            createdAt: ver.createdAt,
            status: ver.status,
            size: ver.size,
            hash: ver.sourceHash,
            visualState: ver.visualState,
            width: ver.width,
            height: ver.height,
            firstFrameOnly: ver.firstFrameOnly,
            pages: ver.pages,
            ocrPages: ver.ocrPages,
            failedPages: ver.failedPages,
            error: ver.error,
            chunks: [],
            chunkCount: ver.metrics.chunks,
          };
          return reconstructed;
        }
      }
    }
    requireValue(false, '指定版本的资料不可用或不在授权范围', 'OUT_OF_SCOPE');
  }
  const candidates = all.filter(a => a.ref.id === id && (version === undefined || a.ref.version === version) && a.artifact);
  if (candidates.length === 1) return candidates[0].artifact!;
  if (candidates.length > 1 && version === undefined) {
    // Prefer latest version/parseGeneration when caller intentionally omits version on canvas library read.
    const latest = [...candidates].sort((a, b) => (b.artifact!.version - a.artifact!.version) || ((b.artifact!.parseGeneration ?? 0) - (a.artifact!.parseGeneration ?? 0)))[0];
    return latest.artifact!;
  }
  requireValue(false, '附件版本不可用或不在授权范围，请从资料清单选择版本', 'OUT_OF_SCOPE');
}
export function activeAttachmentProtections(state: AppSnapshot, task: Task, onlyReceipted = false) {
  if (task.status === 'completed') return [];
  return allRetainedCalls(state).filter(c => c.taskId === task.id && c.attachmentProtection?.ownerTaskId === task.id
    && c.status !== 'rejected' && (!onlyReceipted || isReceipted(state, c)));
}
export function mergeCatalogEntries(entries: AttachmentCatalogEntry[]): AttachmentCatalogEntry[] {
  const result = new Map<string, AttachmentCatalogEntry>();
  for (const value of entries) {
    const key = attachmentKey(value), old = result.get(key);
    if (!old) result.set(key, structuredClone(value));
    else old.owners = [...new Map([...old.owners, ...value.owners].map(o => [JSON.stringify(o), o])).values()];
  }
  return [...result.values()];
}
export function protectedAttachmentEntries(state: AppSnapshot, task: Task, onlyReceipted = true) {
  const authorized = new Map(authorizedAttachments(state, task).filter(r => r.artifact).map(r => [attachmentKey(r.entry),r.entry]));
  const rows=mergeCatalogEntries(activeAttachmentProtections(state, task, onlyReceipted).flatMap(c => c.attachmentProtection!.entries));
  if(isMinimalSession(state.sessions.find(s=>s.id===task.sessionId)))
    return rows.flatMap(row=>{const current=authorized.get(attachmentKey(row));return current?[{...current,owners:row.owners}]:[];});
  return rows.map(row => authorized.has(attachmentKey(row)) ? row : { ...row, status: 'unavailable' as const, error: '附件已删除或授权已撤销' });
}
/** Admission reserves irreducible context; ordinary history may be evicted to honor an accepted pin. */
export function assertProtectionCapacity(state: AppSnapshot, task: Task, protection: AttachmentProtection) {
  const rows = mergeCatalogEntries([...protectedAttachmentEntries(state, task, false), ...protection.entries]);
  const stage = state.workspaces.find(w => w.id === task.workspaceId)?.contextStage;
  const mandatory = stage?.entries.filter(e => !['history', 'references', 'progress'].includes(e.category)) ?? [];
  let tools=toolDefinitions({write:true,graph:true});
  if(stage?.lastRequest?.serialized)try{tools=JSON.parse(stage.lastRequest.serialized).tools??tools;}catch{/* Use the conservative complete registry. */}
  const required = requestTokens(effectiveModelProvider(state.provider,task.modelSelection),{messages:mandatory.flatMap(e=>e.wireMessages??e.messages),tools}) + 512;
  const limit = attachmentLimits(state), reserve = Math.min(limit.maxReadTokens, inputCapacity(state) * .17);
  requireValue(required + estimateTokens(JSON.stringify(rows)) + reserve <= inputCapacity(state),
    '受保护清单与必要上下文超过模型输入容量；已有保护保持，请缩小清单读取范围或提高容量后重试', 'ATTACHMENT_PROTECTION_CAPACITY');
}
/** Receipt and replacement region must be installed by the same transaction. */
export function validateAttachmentRelocations(state: AppSnapshot, task: Task, stage: ContextStage) {
  if (task.status === 'completed') return;
  const receipts = new Set(stage.retentionDraft?.receiptIds ?? []);
  const body = stage.entries.filter(e => e.id.startsWith('attachment-catalog:')).flatMap(e => {
    try { return JSON.parse(e.messages[0].content).attachmentCatalog.items as AttachmentCatalogEntry[]; } catch { return []; }
  });
  const rows = new Map(body.map(row=>[attachmentKey(row),row]));
  const expected = new Map(protectedAttachmentEntries(state,task,false).map(row=>[attachmentKey(row),row]));
  const complete = (row: AttachmentCatalogEntry) => {
    const actual=rows.get(attachmentKey(row)), wanted=expected.get(attachmentKey(row));
    if(!actual||!wanted)return false;
    const {owners:actualOwners,...actualBody}=actual, {owners:wantedOwners,...wantedBody}=wanted;
    return isDeepStrictEqual(actualBody,JSON.parse(JSON.stringify(wantedBody)))&&wantedOwners.every(owner=>actualOwners.some(o=>isDeepStrictEqual(o,owner)));
  };
  for (const call of activeAttachmentProtections(state, task)) if (receipts.has(originResultId(call)) || isReceipted(state, call))
    requireValue(stage.attachmentProtectionCalls?.includes(originResultId(call))
      && call.attachmentProtection!.entries.every(complete),
    '受保护附件清单尚未完整迁入附件区域，未提交回执化', 'PROTECTED_ATTACHMENT');
}
