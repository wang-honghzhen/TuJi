import { modeOf } from '@/v3/design';
import { TEMPORARY_LIMIT, DESKTOP_TEMPORARY_CANVAS, GLOBAL_TEMPORARY_CANVAS, isDesktopTemporary, isIndependentTemporary,
  hasUnfinishedTask, touchTemporary, nextTemporaryNumber, normalizeTemporaryNumbers, temporaryMode as sessionTemporaryMode } from '../temporaryModes';
import type { TemporaryMode } from '../domain';
import { installPromptFork, stageReferencedSummaryIds } from './promptFork';
import { canvasGraphReferences, sessionGraphReferences } from './graphReferences';
import { ensureSessionContext, residentSessionTaskIds, type OrderedTaskSelection } from '../sessionContext';
import { assembleCreatedSession, type SessionCreationAssembler } from './sessionCreationAssembler';
import { copySelectedSummaries, snapshotEvidence } from './historyRepresentations';
import type { AppSnapshot, Artifact, ChangeSet, ChatMessage, MemorySnapshot, Note, ToolCallRecord,
  Session, SessionMode, SourceRef, Task, Workspace } from '../domain';
import { SESSION_TITLE_LIMIT, TERMINAL_TASK_STATUSES } from '../domain';
import { canvasMemberIds } from '../canvasScope';
import { requireValue, text } from './errors';
import { Repository, hash, id, now, transactionFor } from './repository';
import type { Collection, RepositoryRecord } from './repositoryTransaction';
import type { ColdSourceStore } from './coldStore';
import { inputCapacity, messageAttachments, withNoteProvenance, sectionBudgets } from '../memory';
import { isReferenceOnlyInheritance, measureReferenceHistoryTokens, referenceHistoryCapTokens, referenceInheritedTaskIds } from './inheritedReadScope';
import { estimateTokens } from '../tokens';
import { historyTurns, isCompletedHistoryTask } from '../history';
import { writableNotebook, assertNotebookCapacity, editNotebookContent, deleteNotebookEntry, archiveNotebookEntries, restoreArchivedNotebookEntry } from './notebooks';
import { notebookWorkspace } from '../notebook';
import { resolveNoteReference } from '../noteReferences';
import { queueNotebookNotices } from './taskNotices';

function collectReferencedNoteVersions(source: Workspace, roots: Note[]): Note[] {
  const keyOf = (noteId: string, version: number) => `${noteId}:${version}`;
  const versions = source.noteVersions ?? [];
  const visited = new Set<string>(roots.map(n => keyOf(n.id, n.version)));
  const collected = new Map<string, Note>();
  const queue: Note[] = [...roots];
  for (const root of roots) {
    const exact = versions.find(v => v.id === root.id && v.version === root.version);
    if (exact) collected.set(keyOf(exact.id, exact.version), exact);
  }
  while (queue.length) {
    const current = queue.pop()!;
    for (const ref of current.sourceRefs) {
      if (ref.kind !== 'note') continue;
      const matches = typeof ref.version === 'number'
        ? versions.filter(v => v.id === ref.id && v.version === ref.version)
        : versions.filter(v => v.id === ref.id);
      for (const v of matches) {
        const key = keyOf(v.id, v.version);
        if (visited.has(key)) continue;
        visited.add(key);
        collected.set(key, v);
        queue.push(v);
      }
    }
  }
  return copy([...collected.values()]);
}

function initializeInheritance(state: AppSnapshot, session: Session, selection: OrderedTaskSelection[], inheritNotes?: boolean): void {
  const workspace = state.workspaces.find(w => w.id === session.workspaceId)!;
  const context = ensureSessionContext(state, workspace);
  context.taskOrder = selection.map(t => t.taskId);
  context.residentTaskIds = [...context.taskOrder];
  context.excludedTaskIds = [];
  const noticeIds = new Set([...(workspace.taskNotices ?? []), ...state.snapshots
    .filter(snapshot => workspace.snapshotIds.includes(snapshot.id) && !snapshot.revoked)
    .flatMap(snapshot => snapshot.taskNotices ?? [])].map(notice => notice.id));
  const receiptedNoticeIds = new Set(context.receiptedNoticeIds);
  for (const selected of selection) {
    const source = state.workspaces.find(w => w.sessionId === selected.sessionId)?.sessionContext;
    context.historicalSummaryCounts[selected.taskId] = source?.historicalSummaryCounts[selected.taskId] ?? 0;
    (context.countedSummaryRounds ??= {})[selected.taskId] = [...source?.countedSummaryRounds?.[selected.taskId] ?? []];
    for (const id of source?.receiptedNoticeIds ?? []) receiptedNoticeIds.add(id);
  }
  if (receiptedNoticeIds.size || selection.length) context.receiptedNoticeIds = [...receiptedNoticeIds].filter(id => noticeIds.has(id));
  const sources = [...new Set(selection.map(t => t.sessionId))];
  const isSingleParent = sources.length === 1;
  const shouldCopyNotes = session.mode !== 'temporary' && (isSingleParent ? inheritNotes !== false : inheritNotes === true);
  if (shouldCopyNotes && sources.length >= 1) {
    if (isSingleParent) {
      const parentSession = state.sessions.find(s => s.id === sources[0]);
      const source = state.workspaces.find(w => w.sessionId === sources[0])!;
      // Copy-on-Write: preserve original note.id & version AND copy referenced noteVersions closure
      // so PromptFork stays valid on first turn with zero SOURCE_CHANGED errors!
      workspace.workNotes = copy(source.workNotes).map(note => ({
        ...note,
        copiedFrom: note.copiedFrom ?? {
          notebookId: source.id,
          sessionId: sources[0],
          sessionTitle: parentSession?.title,
          noteId: note.id,
          version: note.version,
        },
        authoredBySessionTitle: note.authoredBySessionTitle ?? parentSession?.title,
      }));
      workspace.archivedWorkNotes = copy(source.archivedWorkNotes ?? []);
      workspace.pinnedNotes = copy(source.pinnedNotes);
      const closure = collectReferencedNoteVersions(source, [...workspace.workNotes, ...(workspace.archivedWorkNotes ?? []), ...workspace.pinnedNotes]);
      if (closure.length) workspace.noteVersions = closure;
    } else {
      // Multi-parent explicit opt-in: copy unique notes with fresh IDs and structured copiedFrom metadata.
      const merged: Note[] = [];
      for (const sid of sources) {
        const parentSession = state.sessions.find(s => s.id === sid);
        const source = state.workspaces.find(w => w.sessionId === sid);
        if (!source) continue;
        for (const note of source.workNotes) {
          merged.push({
            ...copy(note),
            id: id('note:'),
            version: 1,
            copiedFrom: { notebookId: source.id, sessionId: sid, sessionTitle: parentSession?.title, noteId: note.id, version: note.version },
            authoredBySessionTitle: note.authoredBySessionTitle ?? parentSession?.title,
          });
        }
      }
      workspace.workNotes = merged;
    }
  }
}

export interface ProvenancePath { source: SourceRef; viaSessionId: string; viaSnapshotIds: string[] }
export interface FrozenTaskState { id: string; status: Task['status']; instructionRevision: number; rootUserMessageId?:string }
export interface SnapshotMaterial extends MemorySnapshot {
  sourceTaskStates: FrozenTaskState[];
  provenancePaths: ProvenancePath[];
}
interface InheritanceMaterial {
  orderedTasks: OrderedTaskSelection[];
  messages: ChatMessage[];
  operations: ChangeSet[];
  notes: Note[];
  artifacts: Artifact[]; toolCalls: ToolCallRecord[];
  sourceRefs: SourceRef[];
  sourceTaskStates: FrozenTaskState[];
  provenancePaths: ProvenancePath[];
  parents: SnapshotMaterial[];
  contentHash: string;
  possibleConflicts: Array<{ sourceId: string; reason: string }>;
}
export interface InheritanceOutcome {
  residentTaskIds: string[];
  excludedTaskIds: string[];
  historicalSummaryCounts: Record<string, number>;
  contentFingerprint: string;
  assemblyFingerprint: string;
  promptReuse: { eligible: boolean; reused: boolean; fingerprint?: string; reason?: string };
  readonly referenceOnly: boolean;
  readonly reusedSummaryTaskIds: string[];
  readonly receiptedCallCount: number;
  readonly referenceHistoryTokens: number;
  readonly referenceHistoryCapTokens: number;
}
export interface InheritancePreview extends InheritanceMaterial, InheritanceOutcome {}
export interface CreateSessionResult extends Session { inheritance: InheritanceOutcome }
export interface CreateSessionInput { canvasId: string; mode?: SessionMode; title?: string; parentSessionId?: string; orderedTasks?: OrderedTaskSelection[]; inheritNotes?: boolean; expectedPreviewHash?: string; sourceSessionId?: string; temporaryMode?: TemporaryMode; expectedForkFingerprint?: string }
interface ConfigureTemporaryInput {
  sessionId: string; mode: TemporaryMode; sourceSessionId?: string; currentSessionId?: string;
  orderedTasks?: OrderedTaskSelection[]; expectedRevision: number;
}
export interface UpdateSessionInput { sessionId: string; title?: string; lifecycle?: Session['lifecycle'] }
export interface SaveNoteInput { sessionId: string; kind: 'pinned' | 'work'; text: string; sourceRefs?: SourceRef[];
  noteId?: string; expectedVersion?: number; type?: Note['type']; lifecycle?: Note['lifecycle']; taskId?: string; clientRequestId?: string }

/** Fixed requirements are live user instructions, including while a response is in flight. */
function invalidateRequirementResponses(state: AppSnapshot, workspace: Workspace): void {
  const tx = transactionFor(state);
  const readers = new Set(state.sessions.filter(s => notebookWorkspace(state, s)?.id === workspace.id).map(s => s.workspaceId));
  for (const task of state.tasks.filter(t => readers.has(t.workspaceId) && !TERMINAL_TASK_STATUSES.includes(t.status))) {
    tx?.touch('tasks', task);
    task.instructionRevision++; task.updatedAt = now();
  }
}

const sourceKey = (source: SourceRef) => JSON.stringify([source.kind, source.id, source.version, source.versionKey ?? null, source.start ?? null, source.end ?? null, source.page ?? null, source.tracking ?? null]);
const uniqueSources = (sources: SourceRef[]): SourceRef[] => [...new Map(sources.map(source => [sourceKey(source), {
  kind: source.kind, id: source.id, version: source.version,
  ...(source.versionKey ? { versionKey: source.versionKey } : {}),
  ...(source.parseGeneration !== undefined ? { parseGeneration: source.parseGeneration } : {}),
  ...(source.tracking ? { tracking: source.tracking } : {}),
  ...(source.start === undefined ? {} : { start: source.start, end: source.end }),
  ...(source.page === undefined ? {} : { page: source.page }),
}])).values()];
const copy = <T>(value: T): T => structuredClone(value);
const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

function sessionOf(state: AppSnapshot, sessionId: string, includeDeleted = false): Session {
  const session = state.sessions.find(value => value.id === sessionId);
  requireValue(session && (includeDeleted || session.lifecycle !== 'deleted'), '会话不存在或已删除', 'NOT_FOUND');
  return session;
}
function workspaceOf(state: AppSnapshot, session: Session): Workspace {
  const workspace = state.workspaces.find(value => value.id === session.workspaceId && value.sessionId === session.id);
  requireValue(workspace, '会话工作区不存在', 'NOT_FOUND'); return workspace;
}
function canvasExists(state: AppSnapshot, canvasId: string) {
  requireValue(state.graph?.canvases.some(canvas => canvas.canvasId === canvasId), '画布不存在', 'NOT_FOUND');
}
function inheritedOf(state: AppSnapshot, workspace: Workspace): SnapshotMaterial[] {
  return workspace.snapshotIds.map(snapshotId => state.snapshots.find(snapshot => snapshot.id === snapshotId))
    .filter((snapshot): snapshot is SnapshotMaterial => Boolean(snapshot && !snapshot.revoked));
}

function buildPreview(state: AppSnapshot, canvasId: string, orderedTasks: OrderedTaskSelection[], cold?: ColdSourceStore): InheritanceMaterial {
  canvasExists(state, canvasId);
  requireValue(Array.isArray(orderedTasks) && orderedTasks.length <= 10000, '任务选择无效');
  requireValue(orderedTasks.every(t => t && typeof t.sessionId === 'string' && typeof t.taskId === 'string'), '任务选择无效');
  requireValue(new Set(orderedTasks.map(t => t.taskId)).size === orderedTasks.length, '同一任务不能重复继承', 'DUPLICATE_SELECTION');
  const sources = [...new Set(orderedTasks.map(t => t.sessionId))];
  requireValue(sources.length <= 64, '来源会话过多');
  const parents: SnapshotMaterial[] = [];
  for (const sourceId of sources) {
    const parent = sessionOf(state, sourceId);
    requireValue(parent.canvasId === canvasId, '父子会话必须属于同一画布', 'CROSS_CANVAS_INHERITANCE');
    requireValue(parent.mode !== 'temporary', '临时会话不能产生子会话', 'TEMPORARY_PARENT');
    const workspace = workspaceOf(state, parent), memories = inheritedOf(state, workspace);
    const sourceTaskIds = orderedTasks.filter(t => t.sessionId === sourceId).map(t => t.taskId);
    const referenceIds = referenceInheritedTaskIds(state, workspace);
    const referenceTaskIds = sourceTaskIds.filter(id => referenceIds.has(id));
    const turns = historyTurns(state, sourceId);
    for (const taskId of sourceTaskIds) requireValue(isCompletedHistoryTask(state, sourceId, taskId) && turns.some(t => t.taskId === taskId),
      '只能继承当前来源可访问的已完成任务', 'INCOMPLETE_TASK');
    const messages = sourceTaskIds.flatMap(taskId => copy(turns.find(t => t.taskId === taskId)!.messages.filter(m => m.status === 'complete')));
    const ids = new Set(sourceTaskIds), messageIds = new Set(messages.map(m => m.id));
    const localIds = new Set(state.tasks.filter(t => t.workspaceId === workspace.id).map(t => t.id));
    const temporaryArtifactIds = new Set<string>([
      ...state.artifacts.filter(a => a.temporary).map(a => a.id),
      ...(cold ? cold.listCanvasSources(canvasId, true).filter(s => s.temporary).map(s => s.id) : []),
    ]);
    const rawToolCalls = [...new Map([...state.toolCalls.filter(c => localIds.has(c.taskId)), ...memories.flatMap(m => m.toolCalls ?? [])]
      .filter(c => ids.has(c.taskId) && ['completed', 'rejected'].includes(c.status))
      .map(c => [c.id, copy(c)] as const)).values()];
    // Compute direct + transitive temporary-artifact taint across ALL live & snapshot tool calls
    // (identical to taskArchive & historyAuth) so even cross-session indirect chains are redacted on fork!
    const allTaintCalls = [...state.toolCalls, ...state.snapshots.flatMap(m => m.toolCalls ?? [])];
    const taintedCallIds = new Set<string>();
    const directTouchesTemp = (c: ToolCallRecord): boolean => {
      if (c.result?.includes('"privateTemporaryOmitted":true')) return true;
      if (!temporaryArtifactIds.size) return false;
      for (const aid of c.attachmentRead?.artifactIds ?? []) if (temporaryArtifactIds.has(aid)) return true;
      for (const entry of c.attachmentProtection?.entries ?? []) if (entry.artifactId && temporaryArtifactIds.has(entry.artifactId)) return true;
      for (const s of c.resultSources ?? []) if (s.kind === 'artifact' && temporaryArtifactIds.has(s.id)) return true;
      for (const img of c.resultImages ?? []) if (temporaryArtifactIds.has(img.artifactId)) return true;
      for (const aid of temporaryArtifactIds) {
        if (c.arguments?.includes(aid) || c.result?.includes(aid)) return true;
      }
      return false;
    };
    for (const c of allTaintCalls) if (directTouchesTemp(c)) taintedCallIds.add(c.id);
    if (taintedCallIds.size) {
      let grew = true;
      while (grew) {
        grew = false;
        for (const c of allTaintCalls) {
          if (taintedCallIds.has(c.id)) continue;
          for (const tid of taintedCallIds) {
            if (c.arguments?.includes(tid) || c.result?.includes(tid)) {
              taintedCallIds.add(c.id);
              grew = true;
              break;
            }
          }
        }
      }
    }
    const toolCalls = rawToolCalls.map(cloned => {
      if (taintedCallIds.has(cloned.id)) {
        cloned.arguments = '{}';
        cloned.result = JSON.stringify({ status: 'omitted', bodyOmitted: true, privateTemporaryOmitted: true });
        delete cloned.resultImages;
        cloned.resultSources = [];
        delete cloned.attachmentRead;
        delete cloned.attachmentProtection;
      }
      return cloned;
    });
    const operations = [...new Map(sourceTaskIds.flatMap(taskId => turns.find(t => t.taskId === taskId)!.operations).map(c => [c.id, copy(c)])).values()];
    const attachmentRefs = uniqueSources(messages.flatMap(m => messageAttachments(m, state)));
    const excludedTempArtifactIds = new Set<string>();
    const isTemporaryArtifactId = (artId: string) =>
      state.artifacts.some(a => a.id === artId && a.temporary)
      || Boolean(cold?.listCanvasSources(canvasId, true).some(s => s.id === artId && s.temporary));
    const artifacts = attachmentRefs.flatMap(ref => {
      // When `ref.versionKey` is missing (e.g. a legacy v3 task whose original g1 was lost), NEVER
      // bind a newer parseGeneration (`g2+`) as fake historical evidence!
      const matchArt = (a: Artifact) =>
        a.id === ref.id && a.version === ref.version && a.status !== 'deleted' && !a.temporary
        && (ref.versionKey ? a.versionKey === ref.versionKey : (a.parseGeneration ?? 1) <= 1);
      let artifact = state.artifacts.find(matchArt)
        ?? memories.flatMap(m => (m.artifacts ?? []).filter(a => !a.temporary)).find(matchArt);
      if (!artifact && cold && ref.versionKey) {
        // Hot state.artifacts may have advanced to a newer parseGeneration (e.g. g2) while
        // completed tasks still hold the immutable prior generation (g1) in cold SQLite.
        const ver = cold.getSourceVersion(ref.versionKey);
        const coldSource = cold.listCanvasSources(canvasId, true).find(s => s.id === ref.id);
        const authorized = Boolean(
          ver && ver.sourceId === ref.id && ver.version === ref.version
          && ver.canvasId === canvasId && ver.status !== 'deleted'
          && !coldSource?.temporary
          && (
            cold.hasAuthorizedVersionHold(ref.versionKey, sourceTaskIds, [workspace.id], memories.map(m => m.id))
            || (coldSource && coldSource.lifecycle !== 'deleted' && coldSource.currentVersionKey === ref.versionKey)
          ),
        );
        if (authorized && ver) {
          artifact = {
            id: ver.sourceId,
            workspaceId: coldSource?.workspaceId ?? workspace.id,
            canvasId: ver.canvasId,
            sourceId: ver.sourceId,
            version: ver.version,
            parseGeneration: ver.parseGeneration,
            versionKey: ver.versionKey,
            folderPath: coldSource?.folderPath ?? '/',
            name: ver.name,
            mimeType: ver.mimeType,
            size: ver.size,
            hash: ver.sourceHash,
            status: ver.status,
            ingestPhase: ver.ingestPhase,
            capabilities: ver.capabilities,
            brief: ver.brief,
            lifecycle: coldSource?.lifecycle ?? 'active',
            visualState: ver.visualState,
            width: ver.width,
            height: ver.height,
            firstFrameOnly: ver.firstFrameOnly,
            pages: ver.pages,
            ocrPages: ver.ocrPages,
            failedPages: ver.failedPages,
            error: ver.error,
            chunkCount: cold.getChunkIdsByArtifact({ id: ver.sourceId, version: ver.version, parseGeneration: ver.parseGeneration, versionKey: ver.versionKey, chunks: [] }).length,
            chunks: [],
            createdAt: ver.createdAt,
          };
        }
      }
      if (!artifact) {
        // Temporary delivery-only files are intentionally excluded from child inheritance snapshots.
        if (isTemporaryArtifactId(ref.id)) {
          excludedTempArtifactIds.add(ref.id);
          return [];
        }
        requireValue(artifact, '所选任务的附件版本不可用', 'MISSING_DEPENDENCY');
      }
      return [copy(artifact!)];
    });
    for (const m of messages) {
      for (const s of m.sourceRefs) {
        if (s.kind === 'artifact' && isTemporaryArtifactId(s.id)) excludedTempArtifactIds.add(s.id);
      }
      if (excludedTempArtifactIds.size) {
        if (m.attachments?.length) {
          m.attachments = m.attachments.filter(a => !(a.kind === 'artifact' && excludedTempArtifactIds.has(a.id)));
        }
        if (m.sourceRefs.length) {
          m.sourceRefs = m.sourceRefs.filter(s => !(s.kind === 'artifact' && excludedTempArtifactIds.has(s.id)));
        }
      }
    }
    const progressEvents = [...new Map([...(workspace.progressEvents ?? []), ...memories.flatMap(m => m.progressEvents ?? [])]
      .filter(p => ids.has(p.taskId)).map(p => [p.id, copy(p)])).values()];
    const taskNotices = [...new Map([...(workspace.taskNotices ?? []), ...memories.flatMap(m => m.taskNotices ?? [])].filter(n => n.taskId && ids.has(n.taskId)).map(n => [n.id, copy(n)])).values()];
    const extraSummaryRoots = [
      ...stageReferencedSummaryIds(workspace.contextStage),
      ...(workspace.promptFork?.requiredSummaries.map(s => s.id) ?? []),
    ];
    const summaries = copySelectedSummaries([...(workspace.summaries ?? []), ...memories.flatMap(m => m.summaries ?? [])],
      snapshotEvidence(messages, toolCalls, progressEvents, [], sourceTaskIds.at(-1) ?? '', state,taskNotices), artifacts, extraSummaryRoots, cold);
    const boundIds = new Set([...messageIds, ...toolCalls.flatMap(c => [c.id, c.operationId, c.stepId]),
      ...progressEvents.map(p => p.id),...taskNotices.map(n=>n.id), ...summaries.map(s => s.id),
      ...artifacts.flatMap(a => [a.id, ...(cold ? cold.getChunkIdsByArtifact(a) : a.chunks.map(c => c.id))])]);
    const completedStepGroups=[...new Map([
      ...state.steps.filter(s=>localIds.has(s.taskId)&&ids.has(s.taskId)&&s.purpose==='agent'&&s.status==='completed')
        .map(s=>({id:s.id,taskId:s.taskId,ordinal:s.ordinal,order:s.completedSequence??messages.find(m=>m.stepId===s.id)?.sequence
          ??toolCalls.find(c=>c.stepId===s.id)?.sequence??Date.parse(s.createdAt)})),
      ...memories.flatMap(m=>m.completedStepGroups??[]).filter(s=>ids.has(s.taskId)),
    ].filter(g=>toolCalls.some(c=>c.stepId===g.id)||messages.some(m=>m.stepId===g.id)).map(g=>[g.id,copy(g)])).values()];
    const presentationParts = [...new Map([...state.presentationParts ?? [], ...memories.flatMap(m => m.presentationParts ?? [])]
      .filter(p => ids.has(p.taskId)).map(p => [p.id, copy(p)])).values()];
    if (taintedCallIds.size) {
      for (const part of presentationParts) {
        for (const ev of part.events ?? []) {
          for (const embedded of ev.calls ?? []) {
            if (!taintedCallIds.has(embedded.id)) continue;
            embedded.arguments = '{}';
            embedded.result = JSON.stringify({ status: 'omitted', bodyOmitted: true, privateTemporaryOmitted: true });
            delete embedded.resultImages;
            embedded.resultSources = [];
            delete embedded.attachmentRead;
            delete embedded.attachmentProtection;
          }
        }
      }
    }
    const sourceRefs = uniqueSources(
      messages
        .flatMap(m => [{ kind: 'message' as const, id: m.id, version: m.version }, ...m.sourceRefs])
        .filter(s => !(s.kind === 'artifact' && excludedTempArtifactIds.has(s.id))),
    );
    const sourceTaskStates = sourceTaskIds.map(taskId => ({ id:taskId, status:'completed' as const,
      instructionRevision:Math.max(1,...messages.filter(m => m.taskId === taskId).map(m => m.instructionRevision ?? 1)),
      rootUserMessageId:state.tasks.find(t=>t.id===taskId)?.rootUserMessageId??memories.flatMap(m=>m.sourceTaskStates??[]).find(t=>t.id===taskId)?.rootUserMessageId }));
    const material = { sourceSessionId: parent.id, sourceTitle: parent.title, sourceTaskIds, messages, operations, notes: [], toolCalls, taskNotices,
      ...(referenceTaskIds.length ? { referenceTaskIds } : {}),
      artifacts, summaries, progressEvents, completedStepGroups, presentationParts, sourceTaskStates, sourceRefs,
      sourceReferenceAliases: Object.fromEntries(Object.entries(sessionGraphReferences(state,parent.id)?.aliases ?? {}).filter(([,raw]) => boundIds.has(raw))),
      provenancePaths: sourceRefs.map(source => ({ source, viaSessionId:parent.id, viaSnapshotIds:[] })),
      cutoffSeq: state.events.filter(e => e.workspaceId === workspace.id).reduce((n,e) => Math.max(n,e.seq),0) };
    parents.push({ id:'', createdAt:'', ...material, contentHash:hash(material) });
  }
  const messages = orderedTasks.flatMap(t => parents.find(p => p.sourceSessionId === t.sessionId)!.messages.filter(m => m.taskId === t.taskId));
  const artifacts = [...new Map(parents.flatMap(p => p.artifacts ?? []).map(a => [`${a.id}:${a.version}:${a.versionKey ?? ''}`, a])).values()];
  return { orderedTasks: copy(orderedTasks), messages, notes:[], artifacts, operations:parents.flatMap(p => p.operations), toolCalls:parents.flatMap(p => p.toolCalls ?? []),
    sourceRefs:uniqueSources(parents.flatMap(p => p.sourceRefs)), sourceTaskStates:parents.flatMap(p => p.sourceTaskStates),
    provenancePaths:parents.flatMap(p => p.provenancePaths), parents, possibleConflicts:[],
    contentHash:hash([orderedTasks, parents.map(p => p.contentHash), sources.map(id => {
      const w = state.workspaces.find(w => w.sessionId === id)!; return [id,w.contextStage,w.pinnedNotes,w.workNotes,w.sessionContext];
    })]) };
}



function covers(existing: SourceRef, source: SourceRef): boolean {
  return existing.kind === source.kind && existing.id === source.id && existing.version === source.version
    && (source.kind !== 'artifact' || source.versionKey === undefined || existing.versionKey === source.versionKey)
    && (source.page === undefined ? existing.page === undefined : source.page === existing.page)
    && (source.start === undefined ? existing.start === undefined : (existing.start !== undefined && source.start >= existing.start && source.end! <= existing.end!));
}

function validateNoteSources(state: AppSnapshot, session: Session, sources: SourceRef[], cold?: import('./coldStore').ColdSourceStore): SourceRef[] {
  requireValue(Array.isArray(sources) && sources.length <= 500, '笔记来源列表无效');
  const workspace = workspaceOf(state, session), memories = inheritedOf(state, workspace);
  const inheritedSources = memories.flatMap(memory => memory.sourceRefs);
  const graph = state.graph;
  const graphRefs = graph ? canvasMemberIds(graph, session.canvasId) : new Set<string>();
  const normalizedSources: SourceRef[] = [];
  for (const rawSource of sources) {
    let source = rawSource;
    requireValue(source && ['message', 'artifact', 'node', 'document', 'edge', 'note', 'snapshot'].includes(source.kind)
      && typeof source.id === 'string' && source.id.length > 0 && source.id.length <= 1000
      && (positiveInteger(source.version) || (typeof source.version === 'string' && source.version.length > 0 && source.version.length <= 1000)), '笔记来源的类型、ID 或版本无效');
    requireValue((source.start === undefined && source.end === undefined)
      || (Number.isSafeInteger(source.start) && Number.isSafeInteger(source.end) && source.start! >= 0 && source.end! > source.start!), '来源片段范围无效');
    requireValue(source.page === undefined || positiveInteger(source.page), '来源页码无效');
    requireValue(source.page === undefined || source.kind === 'artifact', '页码只能用于附件来源');
    requireValue(source.tracking === undefined || ['current','historical'].includes(source.tracking), '来源跟踪方式无效');
    // Non-artifact inherited sources can short-circuit via `covers`; artifacts ALWAYS pass through
    // exact version resolution & private-temporary authorization so excluded private files or
    // omitted `versionKey` refs never bypass isolation or silently drift to newer generations.
    if (source.kind !== 'artifact' && inheritedSources.some(existing => covers(existing, source))) {
      normalizedSources.push(source);
      continue;
    }
    if (source.kind === 'message') {
      let message = [...state.messages.filter(message => message.workspaceId === workspace.id), ...memories.flatMap(memory => memory.messages)]
        .find(message => message.id === source.id && message.version === source.version);
      if (!message) {
        // Unified Canvas Axiom: work notes may cite completed normal-session messages on the same canvas (historical).
        const peerWs = new Set(state.sessions.filter(s => s.canvasId === session.canvasId && s.mode !== 'temporary').map(s => s.workspaceId));
        message = state.messages.find(m =>
          m.id === source.id && m.version === source.version
          && peerWs.has(m.workspaceId) && m.status === 'complete'
          && state.tasks.some(t => t.id === m.taskId && TERMINAL_TASK_STATUSES.includes(t.status)));
      }
      requireValue(message, '消息来源不属于当前画布或版本不存在', 'OUT_OF_SCOPE');
      if (source.end !== undefined) requireValue(source.end <= message.text.length, '消息来源片段范围不存在', 'VERSION_CONFLICT');
    } else if (source.kind === 'note') {
      const resolved = resolveNoteReference(state, session.id, source), note = resolved.note;
      requireValue(resolved.status !== 'ambiguous', '笔记来源的分支版本存在歧义，请核对后另存为独立笔记并引用新 ID', 'SOURCE_VERSION_AMBIGUOUS');
      requireValue(note, '笔记来源不属于当前工作区或版本不存在', 'OUT_OF_SCOPE');
      if (source.end !== undefined) requireValue(source.end <= note.text.length, '笔记来源片段范围不存在', 'VERSION_CONFLICT');
    } else if (source.kind === 'snapshot') {
      requireValue(memories.some(memory => memory.id === source.id && memory.contentHash === source.version), '快照来源不属于当前工作区或版本不存在', 'OUT_OF_SCOPE');
    } else if (source.kind === 'artifact') {
      const coldSource = cold?.listCanvasSources(session.canvasId, true).find(s => s.id === source.id);
      const hotTemp = state.artifacts.find(a => a.id === source.id && a.temporary);
      const isTemporary = Boolean(coldSource?.temporary || hotTemp?.temporary);
      const tempOwnerWs = coldSource?.workspaceId ?? hotTemp?.workspaceId;
      const ownTaskIds = new Set<string>(state.tasks.filter(t => t.workspaceId === workspace.id).map(t => t.id));
      const allowedTaskIds = isTemporary
        ? ownTaskIds
        : new Set<string>([...ownTaskIds, ...memories.flatMap(m => m.sourceTaskIds)]);

      // Normalize legacy versionKey-less artifact inputs against bound/inherited/held evidence so saved notes
      // stay pinned to the exact bound generation (e.g. g1) instead of drifting to live g2 on preview,
      // including legitimate `note_delivery` recipients whose temporary source session has not yet closed.
      if (!source.versionKey) {
        const isAuthorizedCandidateVk = (vk: string) =>
          !isTemporary
          || tempOwnerWs === workspace.id
          || Boolean(cold?.hasAuthorizedVersionHold(vk, ownTaskIds, [workspace.id], workspace.snapshotIds));
        const boundVks = new Set<string>();
        for (const m of memories) {
          for (const a of m.artifacts ?? []) {
            if (a.id === source.id && a.version === source.version && a.versionKey && isAuthorizedCandidateVk(a.versionKey)) {
              boundVks.add(a.versionKey);
            }
          }
          for (const r of m.sourceRefs) {
            if (r.kind === 'artifact' && r.id === source.id && r.version === source.version && r.versionKey && isAuthorizedCandidateVk(r.versionKey)) {
              boundVks.add(r.versionKey);
            }
          }
        }
        for (const anchor of workspace.activeSources ?? []) {
          if (anchor.sourceId === source.id && anchor.version === source.version && anchor.versionKey && isAuthorizedCandidateVk(anchor.versionKey)) {
            boundVks.add(anchor.versionKey);
          }
        }
        for (const msg of state.messages) {
          if (msg.workspaceId !== workspace.id) continue;
          for (const r of [...(msg.attachments ?? []), ...msg.sourceRefs]) {
            if (r.kind === 'artifact' && r.id === source.id && r.version === source.version && r.versionKey && isAuthorizedCandidateVk(r.versionKey)) {
              boundVks.add(r.versionKey);
            }
          }
        }
        if (isTemporary && cold) {
          for (const vk of cold.listSourceVersionKeysForSource(source.id)) {
            const ver = cold.getSourceVersion(vk);
            if (ver && ver.version === source.version && ver.status !== 'deleted' && ver.canvasId === session.canvasId
              && cold.hasAuthorizedVersionHold(vk, ownTaskIds, [workspace.id], workspace.snapshotIds)) {
              boundVks.add(vk);
            }
          }
        }
        if (boundVks.size > 1) {
          requireValue(false, '该附件存在多个候选解析版本，请显式指定 versionKey', 'SOURCE_VERSION_AMBIGUOUS');
        }
        if (boundVks.size === 1) {
          source = { ...source, versionKey: [...boundVks][0] };
        }
      }

      const attached = new Set([...workspace.artifactIds, ...state.tasks.filter(task => task.workspaceId === workspace.id).flatMap(task => task.inputBindings.artifactIds)]);
      let artifact = [
        ...state.artifacts.filter(value => value.workspaceId === workspace.id || (!value.temporary && value.canvasId === session.canvasId)),
        ...memories.flatMap(memory => (memory.artifacts ?? []).filter(value => !value.temporary || value.workspaceId === workspace.id)),
      ].find(value =>
        value.id === source.id && value.version === source.version && value.status !== 'deleted'
        && (!isTemporary || value.workspaceId === workspace.id)
        && (!source.versionKey || value.versionKey === source.versionKey));
      for (const memory of memories) {
        for (const file of memory.artifacts ?? []) {
          if (!file.temporary || file.workspaceId === workspace.id) attached.add(file.id);
        }
      }
      if (!artifact && cold && source.versionKey) {
        const ver = cold.getSourceVersion(source.versionKey);
        const exactHold = cold.hasAuthorizedVersionHold(source.versionKey, allowedTaskIds, [workspace.id], workspace.snapshotIds);
        const authorized = Boolean(
          ver && ver.sourceId === source.id && ver.version === source.version
          && ver.canvasId === session.canvasId && ver.status !== 'deleted'
          && (!isTemporary || tempOwnerWs === workspace.id || exactHold)
          && (
            exactHold
            || (coldSource && coldSource.lifecycle !== 'deleted' && !coldSource.temporary && coldSource.currentVersionKey === source.versionKey)
          ),
        );
        if (authorized && ver) {
          artifact = {
            id: ver.sourceId, workspaceId: coldSource?.workspaceId ?? workspace.id, canvasId: ver.canvasId,
            sourceId: ver.sourceId, version: ver.version, parseGeneration: ver.parseGeneration, versionKey: ver.versionKey,
            name: ver.name, mimeType: ver.mimeType, size: ver.size, hash: ver.sourceHash, status: ver.status,
            visualState: ver.visualState, pages: ver.pages, chunks: [], createdAt: ver.createdAt,
            ...(isTemporary ? { temporary: true } : {}),
          };
          attached.add(ver.sourceId);
        }
      }
      requireValue(artifact && (attached.has(source.id) || (!artifact.temporary && artifact.canvasId === session.canvasId)), '附件来源不属于当前画布或版本不存在', 'OUT_OF_SCOPE');
      if (!source.versionKey && artifact.versionKey) {
        source = { ...source, versionKey: artifact.versionKey };
      }
      const coveredByInherited = !isTemporary && inheritedSources.some(existing => covers(existing, source));
      if (!coveredByInherited) {
        const chunks = cold ? cold.getChunksByArtifact(artifact) : artifact.chunks;
        if (source.start !== undefined) requireValue(chunks.some(chunk => source.start! >= chunk.start && source.end! <= chunk.end && (source.page === undefined || source.page === chunk.page)), '附件片段未解析或范围不存在', 'VERSION_CONFLICT');
        if (source.page !== undefined) requireValue(chunks.some(chunk => chunk.page === source.page)
          || source.start === undefined && artifact.visualState === 'available' && source.page <= (artifact.pages ?? 0), '附件页未成功解析', 'VERSION_CONFLICT');
      }
    } else {
      requireValue(graph && graphRefs.has(source.id), '图内容来源不在当前画布范围', 'OUT_OF_SCOPE');
      const value = source.kind === 'node' ? graph.nodes[source.id] : source.kind === 'document' ? graph.documents[source.id] : graph.edges.find(edge => edge.edgeId === source.id && !edge.removed);
      requireValue(value && hash(value) === source.version, '图内容来源版本不存在或已经改变', 'VERSION_CONFLICT');
      if (source.end !== undefined) {
        const content = source.kind === 'node' ? graph.nodes[source.id].content : source.kind === 'document' ? graph.documents[source.id].metadata.description ?? '' : graph.edges.find(edge => edge.edgeId === source.id)!.edgeContent;
        requireValue(source.end <= content.length, '图内容来源片段范围不存在', 'VERSION_CONFLICT');
      }
    }
    normalizedSources.push(source);
  }
  return uniqueSources(normalizedSources);
}


/** Monotonically allocate canvas-level session handle (`h1`, `h2`, ...); never reused. */
export function ensureSessionCanvasRef(state: AppSnapshot, session: Session): string | undefined {
  if (session.mode === 'temporary') return undefined;
  if (session.canvasRef) {
    const table = canvasGraphReferences(state, session.canvasId, false);
    if (table && !Object.hasOwn(table.aliases, session.canvasRef)) {
      transactionFor(state)?.touchMeta('canvasGraphReferences');
      table.aliases[session.canvasRef] = session.id;
    }
    return session.canvasRef;
  }
  const hasCanvas = state.graph?.canvases.some(canvas => canvas.canvasId === session.canvasId);
  if (!hasCanvas) return undefined;
  const tx = transactionFor(state);
  if (tx?.rows.get('sessions', session.id) === session) tx.touch('sessions', session);
  const table = canvasGraphReferences(state, session.canvasId, true)!;
  const existingAlias = Object.entries(table.aliases).find(([alias, raw]) => alias.startsWith('h') && raw === session.id)?.[0];
  if (existingAlias) {
    session.canvasRef = existingAlias;
    return existingAlias;
  }
  tx?.touchMeta('canvasGraphReferences');
  let alias: string;
  do {
    alias = `h${table.next.h++}`;
  } while (Object.hasOwn(table.aliases, alias));
  table.aliases[alias] = session.id;
  session.canvasRef = alias;
  return alias;
}

/** Organization edges carry no memory; repair the current session graph only. */
export function reconcileSessionRoots(repo: Repository): void {
  const tx = repo.tx;
  for (const canvas of repo.state.graph?.canvases ?? []) {
    const allNormal = repo.state.sessions
      .filter(session => session.mode !== 'temporary' && session.canvasId === canvas.canvasId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const s of allNormal) ensureSessionCanvasRef(repo.state, s);
    const sessions = allNormal.filter(session => session.lifecycle !== 'deleted');
    if (!sessions.length) continue;
    const ids = new Set(sessions.map(session => session.id));
    const children = new Set(repo.state.inheritanceEdges.filter(edge => ids.has(edge.parentSessionId) && ids.has(edge.childSessionId)).map(edge => edge.childSessionId));
    const roots = sessions.filter(session => !children.has(session.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    let root = roots.find(session => session.mode === modeOf(canvas));
    if (!root) {
      root = { id: id('session:'), canvasId: canvas.canvasId, workspaceId: id('workspace:'), mode: modeOf(canvas), title: `新建会话${repo.state.sessions.filter(s => s.canvasId === canvas.canvasId).length + 1}（发送第一条消息后改名）`, titleSource: 'pending', lifecycle: 'active', createdAt: now() };
      ensureSessionCanvasRef(repo.state, root);
      tx.add('sessions', root);
      tx.add('workspaces', { id: root.workspaceId, sessionId: root.id, workNotes: [], pinnedNotes: [], snapshotIds: [], artifactIds: [] });
      repo.event(root.workspaceId, 'session.root_repaired', { sessionId: root.id, canvasId: canvas.canvasId });
    }
    for (const formerRoot of roots) if (formerRoot.id !== root.id) {
      tx.add('inheritanceEdges', { id: id('inheritance:'), canvasId: canvas.canvasId, parentSessionId: root.id, childSessionId: formerRoot.id, snapshotIds: [], createdAt: now(), structuralOnly: true });
      repo.event(formerRoot.workspaceId, 'session.root_organized', { rootSessionId: root.id, memoryInherited: false });
    }
  }
}

/** Fresh destination identities do not change the fingerprint of the visible content. */
function inheritanceOutcome(state: AppSnapshot, session: Session, dependencyFingerprint: string): InheritanceOutcome {
  const workspace = workspaceOf(state, session), context = ensureSessionContext(state, workspace);
  const stage = workspace.contextStage ?? workspace.promptFork?.stage;
  const canonicalIds = [[session.id, '$created-session'], [session.workspaceId, '$created-workspace'],
    ...workspace.snapshotIds.map((id, index) => [id, `$created-snapshot-${index}`])];
  let content = JSON.stringify({ entries: stage?.entries.map(entry => ({ category: entry.category,
    taskId: entry.taskId, coverage: entry.coverage, representation: entry.representation,
    messages: entry.wireMessages ?? entry.messages })),
    workNotes: notebookWorkspace(state, session)?.workNotes ?? [], pinnedNotes: notebookWorkspace(state, session)?.pinnedNotes ?? [] });
  for (const [id, marker] of canonicalIds) content = content.replaceAll(id, marker);
  const contentFingerprint = hash(content);
  const residentTaskIds = [...context.residentTaskIds], excludedTaskIds = [...context.excludedTaskIds];
  const historicalSummaryCounts = { ...context.historicalSummaryCounts };
  const promptReuse = { eligible: !!workspace.promptFork, reused: workspace.promptFork?.reused === true,
    ...(workspace.promptFork ? { fingerprint: workspace.promptFork.fingerprint } : {}),
    ...(workspace.inheritanceStatus?.reason ? { reason: workspace.inheritanceStatus.reason } : {}) };
  const refTaskIds = referenceInheritedTaskIds(state, workspace);
  const readRetention = workspace.readRetention;
  const receiptedCalls = new Set<string>();
  for (const table of [readRetention?.receipts, readRetention?.writeReceipts]) {
    for (const [id, entry] of Object.entries(table ?? {})) if (refTaskIds.has(entry.taskId)) receiptedCalls.add(id);
  }
  return { residentTaskIds, excludedTaskIds, historicalSummaryCounts, contentFingerprint, promptReuse,
    referenceOnly: isReferenceOnlyInheritance(state, workspace),
    reusedSummaryTaskIds: [...new Set((stage?.entries ?? []).flatMap(entry =>
      entry.representation === 'summary' ? entry.coverage.map(coverage => coverage.taskId) : []))],
    receiptedCallCount: receiptedCalls.size,
    referenceHistoryTokens: measureReferenceHistoryTokens(stage, refTaskIds),
    referenceHistoryCapTokens: referenceHistoryCapTokens(inputCapacity(state)),
    assemblyFingerprint: hash([dependencyFingerprint, residentTaskIds, excludedTaskIds, historicalSummaryCounts, contentFingerprint, promptReuse]) };
}

/** User session and note commands. Every mutation and its event share a repository commit. */
export class SessionService {
  constructor(private readonly repo: Repository, public creationAssembler?: SessionCreationAssembler) {
    repo.transaction((state, tx) => {
      if (normalizeTemporaryNumbers(state.sessions, session => tx.touch('sessions', session))) repo.event('system', 'temporary.numbers_initialized', {});
    });
  }

  createDesktopTemporary(): Session {
    return this.createIndependentTemporary('desktop');
  }

  createGlobalTemporary(): Session {
    return this.createIndependentTemporary('global');
  }

  private createIndependentTemporary(scope: 'global' | 'desktop'): Session {
    return this.repo.transaction((state, tx) => {
      requireValue(state.sessions.filter(s => s.mode === 'temporary' && s.temporaryContext?.scope === scope && s.lifecycle === 'active').length < TEMPORARY_LIMIT,
        scope === 'desktop' ? '最多保留三个悬浮会话，请先删除一个。' : '最多保留三个全局极简会话，请先删除一个。', 'TEMPORARY_LIMIT');
      const number = nextTemporaryNumber(state.sessions, scope === 'desktop' ? 'desktop' : 'minimal');
      const session: Session = { id: id('session:'), canvasId: scope === 'desktop' ? DESKTOP_TEMPORARY_CANVAS : GLOBAL_TEMPORARY_CANVAS, workspaceId: id('workspace:'),
        mode: 'temporary', title: `${scope === 'desktop' ? '悬浮窗' : '极简'}${number}`, titleSource: 'pending', lifecycle: 'active', createdAt: now(),
        temporaryContext: { revision: 1, mode: 'minimal', scope, number } };
      touchTemporary(session);
      tx.add('sessions', session);
      tx.add('workspaces', { id: session.workspaceId, sessionId: session.id, workNotes: [], pinnedNotes: [], snapshotIds: [], artifactIds: [],
        readRetention: { version: 1, revision: 0, receipts: {} } });
      initializeInheritance(state, session, []);
      assembleCreatedSession(state, session, this.creationAssembler);
      this.repo.event(session.workspaceId, 'session.created', { sessionId: session.id, mode: session.mode, scope, number });
      return copy(session);
    });
  }

  ensure(canvasId: string): Session {
    return this.repo.transaction(state => {
      canvasExists(state, canvasId); reconcileSessionRoots(this.repo);
      const existing = state.sessions.filter(session => session.mode !== 'temporary' && session.canvasId === canvasId && session.lifecycle !== 'deleted');
      const root = existing.find(session => !state.inheritanceEdges.some(edge => edge.childSessionId === session.id && existing.some(parent => parent.id === edge.parentSessionId)));
      return root ? copy(root) : this.create({ canvasId });
    });
  }

  private assembleNewSession(state: AppSnapshot, payload: CreateSessionInput, persistHolds = true): { session: Session; preview: InheritancePreview } {
    requireValue(payload && typeof payload === 'object', '会话创建参数无效');
    requireValue(!('parents' in payload)&&!('messageIds' in payload),'记忆选择协议已更新，请刷新界面','SELECTION_PROTOCOL_CHANGED');
    const canvas = state.graph?.canvases.find(c => c.canvasId === payload.canvasId);
    requireValue(canvas, '画布不存在', 'NOT_FOUND');
    const mode = payload.mode ?? modeOf(canvas);
    requireValue(mode === 'temporary' || mode === modeOf(canvas), '普通会话必须沿用所属画布的模式', 'UNSUPPORTED_MODE');
    const canvasId = text(payload.canvasId, '画布 ID', 1000);
    const tx = transactionFor(state);
    const add = <K extends Collection>(kind: K, row: RepositoryRecord<K>) => {
      if (tx) tx.add(kind, row); else (state[kind] as RepositoryRecord<K>[]).push(row);
    };
    let parent: Session | undefined;
    if (payload.parentSessionId !== undefined) {
      parent = sessionOf(state, text(payload.parentSessionId, '父会话 ID', 1000));
      requireValue(mode !== 'temporary' && parent.mode !== 'temporary', '临时会话不能参与普通会话的父子关系', 'TEMPORARY_PARENT');
      requireValue(parent.canvasId === canvasId, '父子会话必须属于同一画布', 'CROSS_CANVAS_INHERITANCE');
    }
    const title = text(payload.title ?? '', '会话标题', 1000).trim();
    requireValue(Array.from(title).length <= SESSION_TITLE_LIMIT, `会话名称最多 ${SESSION_TITLE_LIMIT} 个字符`);
    let orderedTasks = payload.orderedTasks ?? [];
    let temporaryMode: TemporaryMode | undefined;
    if (mode === 'temporary') {
      requireValue(state.sessions.filter(s=>s.canvasId===canvasId&&s.mode==='temporary'&&!isDesktopTemporary(s)&&s.lifecycle==='active').length<TEMPORARY_LIMIT,'每个画布最多保留三个临时会话，请先关闭一个。','TEMPORARY_LIMIT');
      requireValue(new Set(orderedTasks.map(t => t.sessionId)).size <= 1, '临时会话只能选择一个来源会话', 'SINGLE_SOURCE_REQUIRED');
      const sourceId=payload.sourceSessionId??orderedTasks[0]?.sessionId;
      const source=sourceId?sessionOf(state,sourceId):undefined;
      requireValue(!source||source.canvasId===canvasId&&source.mode!=='temporary','请选择当前画布的普通会话','INVALID_SOURCE');
      temporaryMode=payload.temporaryMode??(payload.orderedTasks?.length?'custom':source&&!hasUnfinishedTask(state,source.id)?'branch':'minimal');
      requireValue(['minimal','branch','custom'].includes(temporaryMode),'临时模式无效');
      if(temporaryMode==='minimal')orderedTasks=[];
      else {
        requireValue(source,'请先进入一个普通会话','SOURCE_REQUIRED');
        requireValue(orderedTasks.every(t=>t.sessionId===source.id),'临时会话只能选择当前来源任务','SINGLE_SOURCE_REQUIRED');
        if(temporaryMode==='branch'){
          requireValue(!hasUnfinishedTask(state,source.id),'来源会话的任务尚未结束，暂不能创建分支','SOURCE_BUSY');
          orderedTasks=residentSessionTaskIds(state,source.id).map(taskId=>({sessionId:source.id,taskId}));
        }

      }
    }
    const preview = buildPreview(state, canvasId, orderedTasks, this.repo.cold);
    // Capture all assembly inputs before reserving new identities or installing projections.
    const dependencyFingerprint = hash([preview.contentHash, mode, temporaryMode, payload.sourceSessionId, ...(parent ? [parent.id] : []),
      state.provider, state.graph, state.directoryVersions, state.canvasGraphReferences, state.sessionReferences,
      state.changes, state.reviewChanges,
      temporaryMode && temporaryMode !== 'minimal' ? state.workspaces.find(w => w.sessionId === payload.sourceSessionId) : undefined]);
    const session: Session = { id: id('session:'), canvasId, workspaceId: id('workspace:'), mode,
      title: title || `新建会话${state.sessions.filter(s => s.canvasId === canvasId).length + 1}（发送第一条消息后改名）`, titleSource: title ? 'manual' : 'pending',
      lifecycle: 'active', createdAt: now(),
      ...(mode === 'temporary' ? { temporaryContext: { revision: 1, mode:temporaryMode, scope: 'canvas', number: nextTemporaryNumber(state.sessions, temporaryMode!),
        sourceSessionId: temporaryMode!=='minimal' ? payload.sourceSessionId??orderedTasks[0]?.sessionId : undefined } } : {}) };
    ensureSessionCanvasRef(state, session);
    touchTemporary(session);
    const workspace: Workspace = { canvasSeen:{},lastSeenGraphRev:state.graphRevision, id: session.workspaceId, sessionId: session.id, workNotes: [], pinnedNotes: [], snapshotIds: [], artifactIds: [] };
    workspace.readRetention={version:1,revision:0,receipts:{}};
    const source = preview.parents.length===1 ? state.sessions.find(s => s.id === preview.parents[0].sourceSessionId) : undefined;
    // Temporary sessions keep their own isolated session reference table so `tmp:*` never mutates parent counters.
    if(source && session.mode !== 'temporary'){
      if (source.referenceFamilyId == null) { tx?.touch('sessions', source); source.referenceFamilyId = source.id; }
      session.referenceFamilyId=source.referenceFamilyId;sessionGraphReferences(state,source.id,true);
    }
    if(source && session.mode === 'temporary'){sessionGraphReferences(state,source.id,true);}
    if (source) workspace.canvasView = copy(state.workspaces.find(w => w.id === source.workspaceId)?.canvasView);
    for (const material of preview.parents) {
      const snapshot = { ...copy(material), id: id('snapshot:'), createdAt: now() };
      add('snapshots', snapshot); workspace.snapshotIds.push(snapshot.id);
      if (persistHolds) this.holdSnapshotArtifacts(snapshot);
      if (session.mode !== 'temporary') add('inheritanceEdges', { id: id('inheritance:'), canvasId, parentSessionId: material.sourceSessionId, childSessionId: session.id,
        snapshotIds: [snapshot.id], createdAt: now() });
    }
    if (!parent && !preview.parents.length && session.mode !== 'temporary') {
      const existing = state.sessions.filter(candidate => candidate.canvasId === canvasId && candidate.lifecycle !== 'deleted');
      const children = new Set(state.inheritanceEdges.filter(edge => edge.canvasId === canvasId && existing.some(candidate => candidate.id === edge.parentSessionId)).map(edge => edge.childSessionId));
      parent = existing.find(candidate => candidate.mode === modeOf(canvas) && !children.has(candidate.id));
    }
    // A parent determines the position in the session graph. Only selected tasks grant history access.
    if (parent && !preview.parents.some(material => material.sourceSessionId === parent.id)) {
      add('inheritanceEdges', { id: id('inheritance:'), canvasId, parentSessionId: parent.id, childSessionId: session.id, snapshotIds: [], createdAt: now(), structuralOnly: true });
    }
    add('sessions', session); add('workspaces', workspace);
    initializeInheritance(state, session, orderedTasks, payload.inheritNotes);
    if(source&&preview.parents[0]){
      installPromptFork(state,workspace,source,preview.parents[0],temporaryMode==='branch',payload.inheritNotes,this.repo.cold);
    }
    assembleCreatedSession(state, session, this.creationAssembler);
    const outcome = inheritanceOutcome(state, session, dependencyFingerprint);
    return { session, preview: { ...preview, ...outcome, contentHash: outcome.assemblyFingerprint } };
  }

  create(payload: CreateSessionInput): CreateSessionResult {
    return this.repo.transaction(state => {
      reconcileSessionRoots(this.repo);
      const { session, preview } = this.assembleNewSession(state, payload);
      if (payload.expectedPreviewHash !== undefined) requireValue(payload.expectedPreviewHash === preview.contentHash,
        '继承预览之后来源、容量或装配结果发生变化，请重新预览', 'VERSION_CONFLICT');
      if (payload.expectedForkFingerprint !== undefined) requireValue(preview.promptReuse.fingerprint === payload.expectedForkFingerprint,
        '来源提示词已更新，请重新预览', 'VERSION_CONFLICT');
      const workspace = workspaceOf(state, session);
      this.repo.event(workspace.id, 'session.created', { sessionId: session.id, mode: session.mode, snapshotIds: [...workspace.snapshotIds] });
      const { residentTaskIds, excludedTaskIds, historicalSummaryCounts, contentFingerprint, assemblyFingerprint, promptReuse,
        referenceOnly, reusedSummaryTaskIds, receiptedCallCount, referenceHistoryTokens, referenceHistoryCapTokens } = preview;
      return { ...copy(session), inheritance: copy({ residentTaskIds, excludedTaskIds, historicalSummaryCounts, contentFingerprint, assemblyFingerprint, promptReuse,
        referenceOnly, reusedSummaryTaskIds, receiptedCallCount, referenceHistoryTokens, referenceHistoryCapTokens }) };
    });
  }

  private holdSnapshotArtifacts(snapshot: MemorySnapshot) {
    for (const artifact of snapshot.artifacts ?? []) {
      const key = artifact.versionKey ?? `${artifact.id}@v${artifact.version}#g${artifact.parseGeneration ?? 0}`;
      try {
        this.repo.cold.addHold('snapshot', snapshot.id, 'version', key);
        if (artifact.hash) this.repo.cold.addHold('snapshot', snapshot.id, 'object', artifact.hash);
      } catch { /* Best-effort snapshot hold. */ }
    }
  }

  configureTemporary(payload: ConfigureTemporaryInput) {
    return this.repo.transaction(state => {
      const { session } = this.assembleTemporaryConfiguration(state, payload, true);
      this.repo.event(session.workspaceId, 'temporary.mode_changed', { mode: payload.mode, revision: session.temporaryContext!.revision });
      return copy(session);
    });
  }

  private assembleTemporaryConfiguration(state: AppSnapshot, payload: ConfigureTemporaryInput, persistHolds: boolean) {
    requireValue(payload&&typeof payload==='object'&&!('parents' in payload)&&!('messageIds' in payload),'记忆选择协议已更新，请刷新界面','SELECTION_PROTOCOL_CHANGED');
    const session=sessionOf(state,payload.sessionId),workspace=workspaceOf(state,session);
    requireValue(session.mode==='temporary','仅临时会话可配置模式');
    requireValue(!isIndependentTemporary(session), '独立临时会话固定使用极简模式', 'MODE_LOCKED');
    requireValue(!session.temporaryContext?.lockedAt&&!state.tasks.some(t=>t.sessionId===session.id),'发送第一条消息后不能更换模式或记忆','MODE_LOCKED');
    requireValue(payload.expectedRevision===(session.temporaryContext?.revision??1),'模式设置已更新，请重新打开','VERSION_CONFLICT');
    requireValue(['minimal','branch','custom'].includes(payload.mode),'临时模式无效');
    const source=payload.mode==='minimal'?undefined:state.sessions.find(s=>s.id===payload.sourceSessionId&&s.id===payload.currentSessionId&&s.mode!=='temporary'&&s.lifecycle==='active'&&s.canvasId===session.canvasId);
    requireValue(payload.mode==='minimal'||source,'请先进入来源主会话','SOURCE_NOT_CURRENT');
    if(payload.mode==='branch')requireValue(!hasUnfinishedTask(state,source!.id),'来源会话任务尚未结束，暂不能创建分支','SOURCE_BUSY');
    const orderedTasks=payload.mode==='branch'?residentSessionTaskIds(state,source!.id).map(taskId=>({sessionId:source!.id,taskId})):payload.orderedTasks??[];
    requireValue(orderedTasks.every(t=>t.sessionId===source?.id),'临时会话只能选择当前来源任务','SINGLE_SOURCE_REQUIRED');
    const preview=buildPreview(state,session.canvasId,orderedTasks,this.repo.cold);
    const tx = transactionFor(state), oldIds = new Set(workspace.snapshotIds);
    if (tx) {
      tx.touch('sessions', session);
      tx.touch('workspaces', workspace);
      tx.removeWhere('snapshots', s => oldIds.has(s.id));
    } else state.snapshots = state.snapshots.filter(s => !oldIds.has(s.id));
    const releasedVersions = new Set<string>();
    const releasedObjects = new Set<string>();
    if (persistHolds) for (const sid of oldIds) {
      for (const held of this.repo.cold.listHeldTargets('snapshot', sid)) {
        if (held.targetKind === 'version') {
          releasedVersions.add(held.targetKey);
          const sv = this.repo.cold.getSourceVersion(held.targetKey);
          if (sv?.sourceHash) releasedObjects.add(sv.sourceHash);
        } else if (held.targetKind === 'object') {
          releasedObjects.add(held.targetKey);
        }
      }
      this.repo.cold.removeHolds('snapshot', sid);
    }
    const artifacts=[...workspace.artifactIds];
    for(const key of Object.keys(workspace))if(!['id','sessionId'].includes(key))delete (workspace as unknown as Record<string,unknown>)[key];
    Object.assign(workspace,{workNotes:[],pinnedNotes:[],snapshotIds:[],artifactIds:artifacts,canvasSeen:{},lastSeenGraphRev:state.graphRevision,
      readRetention:{version:1,revision:0,receipts:{}}});
    for(const material of preview.parents){
      const snapshot={...copy(material),id:id('snapshot:'),createdAt:now()};
      if (tx) tx.add('snapshots', snapshot); else state.snapshots.push(snapshot);
      workspace.snapshotIds.push(snapshot.id);
      if (persistHolds) this.holdSnapshotArtifacts(snapshot);
    }
    for (const vk of releasedVersions) this.repo.cold.deleteSourceVersionData(vk);
    const unheldObjects = [...releasedObjects].filter(h => !this.repo.cold.hasAnyHold('object', h));
    if (unheldObjects.length) {
      const previousCleanup = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
      const cleanup = [...new Set([...(previousCleanup ? JSON.parse(String(previousCleanup.body)) as string[] : []), ...unheldObjects])];
      this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(cleanup));
    }
    const number = sessionTemporaryMode(session) === payload.mode ? session.temporaryContext?.number
      : nextTemporaryNumber(state.sessions, payload.mode, session.id);
    session.temporaryContext={mode:payload.mode,sourceSessionId:source?.id,revision:payload.expectedRevision+1,scope:'canvas',number};touchTemporary(session);
    session.referenceFamilyId=undefined;
    if(source)sessionGraphReferences(state,source.id,true);
    initializeInheritance(state,session,orderedTasks);
    if(source&&preview.parents[0])installPromptFork(state,workspace,source,preview.parents[0],payload.mode==='branch',undefined,this.repo.cold);
    assembleCreatedSession(state,session,this.creationAssembler);
    return { session, preview };
  }


  closeTemporary(sessionId: string) {
    this.repo.transaction((state, tx) => {
      const session = sessionOf(state, sessionId);
      requireValue(session.mode === 'temporary', '只能通过此入口关闭临时会话');
      const workspace = workspaceOf(state, session), tasks = new Set(state.tasks.filter(t => t.sessionId === sessionId).map(t => t.id));
      const snapshots = new Set(workspace.snapshotIds);
      // Capture released version/object targets before dropping holds so any deleted shared source whose
      // LAST hold lived in this temporary session is reclaimed immediately upon close.
      const releasedVersions = new Set<string>();
      const releasedObjects = new Set<string>();
      const collectTargets = (holderKind: string, holderId: string) => {
        for (const held of this.repo.cold.listHeldTargets(holderKind, holderId)) {
          if (held.targetKind === 'version') {
            releasedVersions.add(held.targetKey);
            const sv = this.repo.cold.getSourceVersion(held.targetKey);
            if (sv?.sourceHash) releasedObjects.add(sv.sourceHash);
          } else if (held.targetKind === 'object') {
            releasedObjects.add(held.targetKey);
          }
        }
      };
      // Release task_binding, snapshot & workspace holds and private history FTS inside the same atomic commit.
      for (const tid of tasks) {
        collectTargets('task_binding', tid);
        this.repo.cold.removeHolds('task_binding', tid);
      }
      for (const sid of snapshots) {
        collectTargets('snapshot', sid);
        this.repo.cold.removeHolds('snapshot', sid);
      }
      collectTargets('workspace', workspace.id);
      this.repo.cold.removeHolds('workspace', workspace.id);
      this.repo.cold.deleteHistoryFtsBySession(sessionId);

      const cleanupHashes: string[] = [];
      const discarded = new Set<string>();
      for (const art of state.artifacts) {
        // Explicitly promoted canvas sources survive temporary session close untouched.
        if (art.workspaceId !== workspace.id || !art.temporary) continue;
        // Temporary artifacts cited in a bound normal session's delivery note stay private to that notebook,
        // even if the temporary session later re-parsed a newer unreferenced generation (e.g. g2 while g1 is held).
        const currentVersionKey = art.versionKey ?? `${art.id}@v${art.version}#g${art.parseGeneration ?? 0}`;
        const allVersionKeys = [...new Set([currentVersionKey, ...this.repo.cold.listSourceVersionKeysForSource(art.id)])];
        const heldEntries = allVersionKeys
          .map(vk => ({ vk, holder: this.repo.cold.findNoteDeliveryHolder(vk), ver: this.repo.cold.getSourceVersion(vk) }))
          .filter((entry): entry is { vk: string; holder: string; ver: ReturnType<ColdSourceStore['getSourceVersion']> } =>
            Boolean(entry.holder && state.workspaces.some(w => w.id === entry.holder)))
          .sort((a, b) => (b.ver?.parseGeneration ?? 0) - (a.ver?.parseGeneration ?? 0));
        if (heldEntries.length) {
          const deliveryHolder = heldEntries[0].holder;
          const heldVersion = heldEntries[0].ver;
          tx.touch('artifacts', art);
          art.workspaceId = deliveryHolder;
          if (heldVersion && !this.repo.cold.hasAnyHold('version', currentVersionKey)) {
            art.version = heldVersion.version;
            art.parseGeneration = heldVersion.parseGeneration;
            art.versionKey = heldVersion.versionKey;
            art.status = heldVersion.status;
            art.ingestPhase = heldVersion.ingestPhase;
          }
          const coldSource = this.repo.cold.listCanvasSources(undefined, true).find(s => s.id === art.id);
          if (coldSource) {
            const keepCurrent = this.repo.cold.hasAnyHold('version', coldSource.currentVersionKey);
            this.repo.cold.upsertCanvasSource({
              ...coldSource,
              workspaceId: deliveryHolder,
              ...(heldVersion && !keepCurrent ? {
                currentVersion: heldVersion.version,
                currentParseGeneration: heldVersion.parseGeneration,
                currentVersionKey: heldVersion.versionKey,
              } : {}),
              updatedAt: now(),
            });
          }
          for (const vk of allVersionKeys) {
            if (!this.repo.cold.hasAnyHold('version', vk)) {
              this.repo.cold.deleteSourceVersionData(vk);
            }
          }
          continue;
        }
        discarded.add(art.id);
        cleanupHashes.push(art.hash);
        const coldSources = this.repo.cold.listCanvasSources(undefined, true).filter(s => s.id === art.id && s.temporary);
        for (const s of coldSources) {
          this.repo.cold.removeHolds('canvas_source', s.id);
          this.repo.cold.upsertCanvasSource({ ...s, lifecycle: 'deleted', updatedAt: now() });
        }
        for (const vk of allVersionKeys) {
          this.repo.cold.deleteSourceVersionData(vk);
        }
      }
      for (const vk of releasedVersions) {
        this.repo.cold.deleteSourceVersionData(vk);
      }
      for (const objHash of releasedObjects) {
        if (!this.repo.cold.hasAnyHold('object', objHash)) cleanupHashes.push(objHash);
      }
      if (cleanupHashes.length) {
        const previousCleanup = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
        const cleanup = [...new Set([...(previousCleanup ? JSON.parse(String(previousCleanup.body)) as string[] : []), ...cleanupHashes])];
        this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(cleanup));
      }
      tx.removeWhere('sessions', s => s.id === sessionId);
      tx.removeWhere('workspaces', w => w.id === workspace.id);
      tx.removeWhere('snapshots', s => snapshots.has(s.id));
      tx.removeWhere('inheritanceEdges', e => e.childSessionId === sessionId || e.parentSessionId === sessionId);
      tx.removeWhere('tasks', t => tasks.has(t.id));
      tx.removeWhere('chatTurnBookmarks', mark => tasks.has(mark.id));
      tx.removeWhere('messages', m => m.workspaceId === workspace.id);
      tx.removeWhere('steps', s => tasks.has(s.taskId));
      tx.removeWhere('toolCalls', c => tasks.has(c.taskId));
      tx.removeWhere('changes', c => c.workspaceId === workspace.id && c.status !== 'committed' && c.status !== 'reverted');
      tx.removeWhere('contextManifests', m => tasks.has(m.taskId));
      tx.removeWhere('presentationParts', p => tasks.has(p.taskId));
      if (discarded.size) tx.removeWhere('artifacts', a => discarded.has(a.id));
      tx.removeWhere('events', e => e.workspaceId === workspace.id);
      if (state.sessionReferences && Object.hasOwn(state.sessionReferences, sessionId) && !state.sessions.some(s => s.referenceFamilyId === sessionId)) {
        tx.touchMeta('sessionReferences');
        delete state.sessionReferences[sessionId];
      }
      this.repo.markColdMutation();
      this.repo.event('system', 'temporary.closed', { sessionId });
    });
    return { ok: true };
  }

  bookmarkTurn(payload: { sessionId: string; taskId: string; starred: boolean }) {
    return this.repo.transaction((state, tx) => {
      const session = sessionOf(state, text(payload.sessionId, '会话 ID', 1000));
      const taskId = text(payload.taskId, '任务 ID', 1000);
      requireValue(typeof payload.starred === 'boolean', '标注状态必须为布尔值');
      requireValue(state.tasks.some(task => task.id === taskId && task.sessionId === session.id)
        || historyTurns(state, session.id).some(turn => turn.taskId === taskId), '当前会话中不存在这一轮对话', 'NOT_FOUND');
      if (payload.starred && !tx.rows.get('chatTurnBookmarks', taskId)) tx.add('chatTurnBookmarks', { id: taskId, createdAt: now() });
      if (!payload.starred) tx.removeWhere('chatTurnBookmarks', mark => mark.id === taskId);
      this.repo.event(session.workspaceId, 'chat.turn_bookmarked', { taskId, starred: payload.starred });
      return { taskId, starred: payload.starred };
    });
  }

  update(payload: UpdateSessionInput): Session {
    requireValue(payload && typeof payload === 'object', '会话更新参数无效');
    requireValue(!('mode' in payload) && !('orderedTasks' in payload) && !('parents' in payload) && !('contextPolicy' in payload) && !('canvasId' in payload) && !('workspaceId' in payload), '会话模式、上下文和继承关系不能通过此入口修改', 'IMMUTABLE_SESSION');
    return this.repo.transaction((state, tx) => {
      const session = sessionOf(state, text(payload.sessionId, '会话 ID', 1000));
      if (payload.title !== undefined || payload.lifecycle !== undefined) tx.touch('sessions', session);
      if (payload.title !== undefined) { const title = text(payload.title, '会话标题', 1000).trim(); requireValue(title && Array.from(title).length <= SESSION_TITLE_LIMIT, `会话名称须为 1–${SESSION_TITLE_LIMIT} 个字符`); session.title = title; session.titleSource = 'manual'; }
      if (payload.lifecycle !== undefined) {
        requireValue(['active', 'archived', 'deleted'].includes(payload.lifecycle), '会话状态无效');
        if (session.mode === 'temporary' && payload.lifecycle !== 'active') {
          requireValue(false, '临时会话不能通过此入口归档或删除，请使用关闭临时会话', 'INVALID_SESSION_LIFECYCLE');
        }
        if (payload.lifecycle !== 'active') requireValue(!state.tasks.some(task => task.sessionId === session.id && task.status !== 'completed'), '请先完成当前任务，再归档或删除会话', 'SESSION_BUSY');
        session.lifecycle = payload.lifecycle;
        reconcileSessionRoots(this.repo);
      }

      this.repo.event(session.workspaceId, 'session.updated', { sessionId: session.id, lifecycle: session.lifecycle });
      return copy(session);
    });
  }

  replaceRequirements(payload: { sessionId: string; text: string; expectedVersion: string }) {
    const value = text(payload.text, '固定要求');
    return this.repo.transaction((state, tx) => {
      const session = sessionOf(state, text(payload.sessionId, '会话 ID', 1000));
      requireValue(session.lifecycle === 'active' && session.mode !== 'temporary', '当前会话的固定要求不可编辑');
      const workspace = workspaceOf(state, session), notes = [...workspace.pinnedNotes];
      requireValue(payload.expectedVersion === JSON.stringify(notes.map(note => [note.id, note.version])),
        '固定要求已在其他窗口修改，请保留当前文字并重新打开笔记', 'VERSION_CONFLICT');
      // One transaction keeps the continuous editor atomic, including capacity rejection.
      if (notes[0] && value.trim()) {
        tx.touch('workspaces', workspace);
        notes[0].sourceRefs = [...new Map(notes.flatMap(note => note.sourceRefs).map(source => [JSON.stringify(source), source])).values()];
      }
      for (const note of value.trim() ? notes.slice(1) : notes)
        this.noteDelete({ sessionId: session.id, kind: 'pinned', noteId: note.id, expectedVersion: note.version });
      if (value.trim()) this.noteSave({ sessionId: session.id, kind: 'pinned', text: value,
        ...(notes[0] ? { noteId: notes[0].id, expectedVersion: notes[0].version } : {}), sourceRefs: [] });
      return { text: workspace.pinnedNotes.map(note => note.text).join('\n'),
        version: JSON.stringify(workspace.pinnedNotes.map(note => [note.id, note.version])) };
    });
  }

  noteSave(payload: SaveNoteInput): Note {
    requireValue(payload && (payload.kind === 'pinned' || payload.kind === 'work'), '笔记类型无效');
    const value = text(payload.text, '笔记正文').trim(); requireValue(value, '笔记正文不能为空');
    return this.repo.transaction((state, tx) => {
      const session = sessionOf(state, text(payload.sessionId, '会话 ID', 1000));
      requireValue(session.lifecycle === 'active', '归档会话的笔记为只读，请先恢复会话', 'SESSION_ARCHIVED');
      const workspace = payload.kind === 'work' ? writableNotebook(state, session.id) : workspaceOf(state, session);
      requireValue(session.mode !== 'temporary' || payload.kind === 'work', '临时会话不维护独立固定笔记');
      const notes = payload.kind === 'pinned' ? workspace.pinnedNotes : workspace.workNotes;
      const beforeNotes = structuredClone(notes);
      const requestId = payload.clientRequestId === undefined ? undefined : text(payload.clientRequestId, '笔记草稿 ID', 100);
      if (requestId && !payload.noteId) {
        const replay = notes.find(note => note.clientRequestId === requestId);
        if (replay) return copy(replay);
      }
      const existing = payload.noteId === undefined ? undefined : notes.find(note => note.id === payload.noteId);
      if (payload.noteId !== undefined) requireValue(existing, '笔记不存在或不属于当前工作区与笔记区', 'NOT_FOUND');
      requireValue(!existing || !(payload.sourceRefs ?? []).some(source => source.kind === 'note' && source.id === existing.id), '笔记不能把自己的旧版本作为来源', 'INVALID_SOURCE');
      const sources = withNoteProvenance(state, validateNoteSources(state, session, payload.sourceRefs ?? [], this.repo.cold), session.id);
      if (existing) requireValue(positiveInteger(payload.expectedVersion) && payload.expectedVersion === existing.version, '笔记已被修改，请刷新后重试', 'VERSION_CONFLICT');
      else requireValue(payload.expectedVersion === undefined, '新笔记不能指定旧版本', 'VERSION_CONFLICT');
      if (existing && payload.kind === 'work') {
        editNotebookContent(state, workspace, { id: existing.id, text: value,
          expectedVersion: existing.version });
        queueNotebookNotices(state,workspace,payload.kind,beforeNotes);
        this.repo.event(workspace.id, 'workspace.note_saved', { noteId: existing.id, kind: payload.kind, version: existing.version });
        return copy(existing);
      }
      const type = payload.kind === 'pinned' ? 'pinned' : payload.type ?? existing?.type ?? 'finding';
      requireValue(payload.kind === 'pinned' || ['goal', 'constraint', 'finding', 'result', 'question', 'next'].includes(type), '工作笔记类别无效');
      const note: Note = { id: existing?.id ?? id('note:'), text: value, version: (existing?.version ?? 0) + 1,
        type: existing?.type ?? type, sourceRefs: existing?.sourceRefs ?? sources, updatedAt: now(),
        createdAt: existing?.createdAt ?? existing?.updatedAt ?? now(), originTaskId: existing?.originTaskId, author: existing?.author ?? 'user',
        ...(existing?.clientRequestId || requestId ? { clientRequestId: existing?.clientRequestId ?? requestId } : {}) };
      if (payload.kind === 'pinned') requireValue(estimateTokens([...notes.filter(note => note.id !== existing?.id).map(note => note.text), value].join('\n')) <= sectionBudgets(state).fixed_requirements,
        `固定要求总量超过 ${sectionBudgets(state).fixed_requirements} token 上限`, 'FIXED_REQUIREMENTS_LIMIT');
      else {
        note.lifecycle = existing?.lifecycle ?? payload.lifecycle ?? 'multi_task';
        requireValue(note.lifecycle==='multi_task', '当前任务用到的笔记请追加到任务进度', 'NOTE_LIFECYCLE');

      }
      tx.touch('workspaces', workspace);
      if(existing&&payload.kind==='work')(workspace.noteVersions??=[]).push(copy(existing));
      if (existing) notes[notes.indexOf(existing)] = note; else notes.push(note);
      if (payload.kind === 'work') assertNotebookCapacity(state, workspace);
      else invalidateRequirementResponses(state, workspace);
      queueNotebookNotices(state,workspace,payload.kind,beforeNotes);
      this.repo.event(workspace.id, 'workspace.note_saved', { noteId: note.id, kind: payload.kind, version: note.version });
      return copy(note);
    });
  }

  noteDelete(payload: { sessionId: string; kind: 'pinned' | 'work'; noteId: string; expectedVersion: number }): void {
    requireValue(payload && (payload.kind === 'pinned' || payload.kind === 'work'), '笔记类型无效');
    this.repo.transaction((state, tx) => {
      const session = sessionOf(state, text(payload.sessionId, '会话 ID', 1000));
      requireValue(session.lifecycle === 'active', '归档会话的笔记为只读，请先恢复会话', 'SESSION_ARCHIVED');
      const workspace = payload.kind === 'work' ? writableNotebook(state, session.id) : workspaceOf(state, session);
      if (payload.kind === 'work') {
        const beforeNotes = structuredClone(workspace.workNotes);
        deleteNotebookEntry(state, workspace, payload.noteId, payload.expectedVersion);
        queueNotebookNotices(state,workspace,payload.kind,beforeNotes);
      this.repo.event(workspace.id, 'workspace.note_deleted', { noteId: payload.noteId, kind: payload.kind }); return;
      }
      const notes = workspace.pinnedNotes;
      const beforeNotes = structuredClone(notes);
      const index = notes.findIndex(note => note.id === payload.noteId); requireValue(index >= 0, '笔记不存在或不属于当前笔记区', 'NOT_FOUND');
      requireValue(payload.expectedVersion === notes[index].version, '笔记已被修改，请刷新后重试', 'VERSION_CONFLICT');
      tx.touch('workspaces', workspace);
      notes.splice(index, 1); invalidateRequirementResponses(state, workspace);
      queueNotebookNotices(state,workspace,payload.kind,beforeNotes);
      this.repo.event(workspace.id, 'workspace.note_deleted', { noteId: payload.noteId, kind: payload.kind });
    });
  }

  noteEdit(payload: { sessionId: string; id: string; text: string; expectedVersion: number }) {
    return this.repo.transaction(state => {
      const workspace = writableNotebook(state, payload.sessionId);
      const beforeNotes = structuredClone(workspace.workNotes);
      editNotebookContent(state, workspace, payload);
      queueNotebookNotices(state,workspace,'work',beforeNotes);
      this.repo.event(workspace.id, 'workspace.note_saved', { noteId: payload.id });
      return { ok: true };
    });
  }

  noteArchive(payload: { sessionId: string; noteId: string; expectedVersion?: number }) {
    return this.repo.transaction(state => {
      const workspace = writableNotebook(state, text(payload.sessionId, '会话 ID', 1000));
      const noteId = text(payload.noteId, '笔记 ID', 1000);
      const archived = archiveNotebookEntries(state, workspace, [{ id: noteId, expectedVersion: payload.expectedVersion }], this.repo.cold);
      this.repo.event(workspace.id, 'workspace.note_archived', { noteId });
      return copy(archived[0]);
    });
  }

  noteRestore(payload: { sessionId: string; noteId: string }) {
    return this.repo.transaction(state => {
      const workspace = writableNotebook(state, text(payload.sessionId, '会话 ID', 1000));
      const noteId = text(payload.noteId, '笔记 ID', 1000);
      const restored = restoreArchivedNotebookEntry(state, workspace, noteId, this.repo.cold);
      this.repo.markColdMutation();
      this.repo.event(workspace.id, 'workspace.note_restored', { noteId, version: restored.version });
      return copy(restored);
    });
  }

  inheritancePreview(payload: (CreateSessionInput & { orderedTasks: OrderedTaskSelection[] }) | { temporaryConfiguration: ConfigureTemporaryInput }): InheritancePreview {
    requireValue(payload && typeof payload === 'object', '继承预览参数无效');
    // The production assembler runs against a detached state. Preview cannot commit
    // reads, consume historical rounds, allocate durable aliases, or alter residency.
    const state = copy(this.repo.state);
    if ('temporaryConfiguration' in payload) {
      const config = payload.temporaryConfiguration;
      const { session, preview } = this.assembleTemporaryConfiguration(state, config, false);
      const outcome = inheritanceOutcome(state, session, hash([preview.contentHash, config, state.graphRevision, state.provider]));
      return copy({ ...preview, ...outcome, contentHash: outcome.assemblyFingerprint });
    }
    return copy(this.assembleNewSession(state, payload, false).preview);
  }

}
