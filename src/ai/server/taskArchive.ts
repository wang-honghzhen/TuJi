import { attachmentTaskCatalog } from './attachmentReads';
import { createHash, randomUUID } from 'node:crypto';
import type { AppSnapshot, MemorySnapshot, SourceRef, Task, ToolCallRecord } from '../domain';
import type { FrozenRead } from '../contextState';
import { inheritedReadScope } from './inheritedReadScope';
import { visibleCallArguments, visibleCallResult, isReceipted, isWriteReceipted } from './readVisibility';
import { canReceiptTaskNotice, taskNoticeReceipt } from './taskNotices';
import { requireValue } from './errors';
import { resultPages } from './resultPaging';
import { directReadBudgets, readCapacityReceipt, frozenPageCapacityReceipt } from './directReadBudget';
import { readCoverage, pageCoverage, READ_FORMAT_VERSION } from './readCoverage';
import { rememberReadPage } from './readVisibility';
import { rememberPageOrigin } from './readPageEvidence';
import { GRAPH_READ_LIMITS, checkFrozenStorage, resourceLimit } from './graphReadLimits';
import { sourceChanges } from './sourceFreshness';
import { assertGraphReadHashes, rememberGraphReadHashes } from './graphReadDependencies';
import { estimateTokens } from '../tokens';
import { isDataRead } from './toolContextKinds';
import { allEvidence } from './historyRepresentations';
import { viewedContent } from './historyRecordView';
import { canvasKey } from './canvasReadEvidence';
import { collectDiscoverableHistoryItems, resolveAuthorizedHistory, type HistoryReadScope } from './historyAuth';
import { formatCompoundAlias, sessionGraphReferences } from './graphReferences';
import type { ColdSourceStore } from './coldStore';

type Row = Record<string, unknown>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const parse = (value: string) => { try { return JSON.parse(value) as unknown; } catch { return value; } };
export const TASK_ARCHIVE_TOOLS = new Set(['context_read_task', 'context_read_steps', 'context_restore_records', 'context_search_history']);
export interface TaskArchiveRecord {
  id: string; taskId: string; sourceSessionId: string; step?: number; stepId?: string;
  order: number; createdAt: string; version: string; kind: 'message' | 'tool_call' | 'progress' | 'notice' | 'note' | 'review';
  original: unknown; projected: unknown; sources: SourceRef[]; call?: ToolCallRecord;
}

function collectCallArtifactIds(call: ToolCallRecord | undefined, sources: SourceRef[]): string[] {
  const ids = new Set<string>();
  for (const s of sources) if (s.kind === 'artifact') ids.add(s.id);
  for (const aid of call?.attachmentRead?.artifactIds ?? []) ids.add(aid);
  for (const entry of call?.attachmentProtection?.entries ?? []) {
    if (entry.artifactId) ids.add(entry.artifactId);
  }
  for (const img of call?.resultImages ?? []) ids.add(img.artifactId);
  if (call?.arguments) {
    try {
      const args = JSON.parse(call.arguments) as Record<string, unknown>;
      if (typeof args.sourceId === 'string') ids.add(args.sourceId);
      if (typeof args.artifactId === 'string') ids.add(args.artifactId);
      if (Array.isArray(args.sourceIds)) for (const v of args.sourceIds) if (typeof v === 'string') ids.add(v);
      if (Array.isArray(args.artifactIds)) for (const v of args.artifactIds) if (typeof v === 'string') ids.add(v);
    } catch { /* ignore malformed arguments */ }
  }
  return [...ids];
}

function foreignTemporaryArtifactIds(state: AppSnapshot, readerTask: Task, cold?: ColdSourceStore): Set<string> {
  const foreign = new Set<string>();
  for (const a of state.artifacts) {
    if (a.temporary && a.workspaceId !== readerTask.workspaceId) foreign.add(a.id);
  }
  if (cold) {
    for (const s of cold.listCanvasSources(readerTask.canvasId, true)) {
      if (s.temporary && s.workspaceId !== readerTask.workspaceId) foreign.add(s.id);
    }
  }
  return foreign;
}

function touchesForeignTemporaryArtifact(
  state: AppSnapshot,
  readerTask: Task,
  call: ToolCallRecord | undefined,
  sources: SourceRef[],
  cold?: ColdSourceStore,
  taintedCallIds?: ReadonlySet<string>,
): boolean {
  const foreign = foreignTemporaryArtifactIds(state, readerTask, cold);
  if (!foreign.size && !taintedCallIds?.size) return false;
  if (call && taintedCallIds?.has(call.id)) return true;
  const artifactIds = collectCallArtifactIds(call, sources);
  for (const aid of artifactIds) {
    if (foreign.has(aid)) return true;
  }
  if (call) {
    for (const aid of foreign) {
      if (call.arguments?.includes(aid) || call.result?.includes(aid)) return true;
    }
    if (taintedCallIds?.size) {
      for (const tid of taintedCallIds) {
        if (call.arguments?.includes(tid) || call.result?.includes(tid)) return true;
      }
    }
  }
  return false;
}

/** Permission comes from local ownership, unrevoked snapshots, OR same-canvas completed normal sessions (read-only). */
export function taskArchiveRecords(input: AppSnapshot, task: Task, cold?: ColdSourceStore): TaskArchiveRecord[] {
  const state = inheritedReadScope(input, task);
  const auth = resolveAuthorizedHistory(state, task, 'canvas_sessions');
  const workspace = auth.readerWorkspace;
  const evidenceRows = allEvidence(state, task);
  const localTasks = new Map(state.tasks.filter(t => auth.localTaskIds.has(t.id)).map(t => [t.id, t]));
  const crossTasks = new Map(state.tasks.filter(t => auth.crossSessionTaskIds.has(t.id)).map(t => [t.id, t]));
  const memories = auth.memories;
  // Precompute transitive taint across all live & snapshot tool calls touching any foreign temporary artifact
  // so nested archive reads (`context_read_task` / `context_restore_records`) can NEVER leak private temporary bodies.
  const taintedCallIds = new Set<string>();
  const allVisibleCalls = [...state.toolCalls, ...state.snapshots.flatMap(m => m.toolCalls ?? [])];
  for (const c of allVisibleCalls) {
    if (c.result?.includes('"privateTemporaryOmitted":true') || touchesForeignTemporaryArtifact(state, task, c, c.resultSources ?? [], cold)) {
      taintedCallIds.add(c.id);
    }
  }
  if (taintedCallIds.size) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of allVisibleCalls) {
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
  const records = new Map<string, TaskArchiveRecord>();
  const stepOrdinal = (taskId: string, stepId: string | undefined, memory?: MemorySnapshot):number|undefined => {
    if(!stepId)return;
    return memory?.conversationOrder?.find(r=>r.taskId===taskId&&r.stepId===stepId&&r.stepOrdinal!==undefined)?.stepOrdinal
      ??memory?.completedStepGroups?.find(s=>s.taskId===taskId&&s.id===stepId)?.ordinal
      ??state.steps.find(s=>s.taskId===taskId&&s.id===stepId&&s.purpose==='agent')?.ordinal;
  };
  const add = (r: Omit<TaskArchiveRecord, 'version'> & { version?: string }) => {
    if (!records.has(r.id)) records.set(r.id, { ...r, version: r.version ?? digest(r.original) });
  };
  const loadLiveScope = (targetTasks: Map<string, Task>, targetWorkspace: AppSnapshot['workspaces'][number], isCrossSession: boolean) => {
    const allowed = (taskId: string) => targetTasks.has(taskId);
    const sourceSession = (taskId: string) => targetTasks.get(taskId)!.sessionId;
    for (const m of state.messages) {
      if (m.workspaceId !== targetWorkspace.id || !allowed(m.taskId) || m.status === 'streaming' || (m.presentationCallId && m.phase !== 'final')) continue;
      const order = m.sequence ?? Date.parse(m.createdAt);
      const sourceEvidence = !isCrossSession ? evidenceRows.find(r => r.id === m.id) : undefined;
      const viewed = m.viewedPart && !isCrossSession ? viewedContent(state, m.viewedPart, evidenceRows, sourceEvidence)
        : m.viewedPartUnavailable ? { records: [], unavailable: true } : undefined;
      const original = { role: m.role, content: m.text, selectedRefs: m.targetRefs, targetGroups: m.targetGroups, sources: m.sourceRefs, attachments: m.attachments,
        selectedProgress: m.selectedProgress, ...(viewed ? { viewedContent: viewed } : {}) };
      const rootId = targetTasks.get(m.taskId)?.rootUserMessageId;
      add({ id: m.id, taskId: m.taskId, sourceSessionId: sourceSession(m.taskId),
        step: m.id === rootId ? 0 : stepOrdinal(m.taskId, m.stepId), stepId: m.stepId,
        order, createdAt: m.createdAt, kind: 'message', original, projected: original,
        sources: [{ kind: 'message', id: m.id, version: m.version, tracking: 'historical' }] });
    }
    for (const c of state.toolCalls) {
      if (!allowed(c.taskId) || c.result === undefined || !['completed', 'rejected'].includes(c.status)) continue;
      const order = c.sequence ?? Date.parse(c.createdAt);
      const privateTemp = (isCrossSession && touchesForeignTemporaryArtifact(state, task, c, c.resultSources ?? [], cold, taintedCallIds))
        || Boolean(c.result?.includes('"privateTemporaryOmitted":true'));
      if (privateTemp) {
        const redacted = { function: c.name, operationId: c.operationId, status: c.status, bodyOmitted: true, privateTemporaryOmitted: true };
        add({ id: c.id, taskId: c.taskId, sourceSessionId: sourceSession(c.taskId), step: stepOrdinal(c.taskId, c.stepId), stepId: c.stepId,
          order, createdAt: c.createdAt, kind: 'tool_call', original: redacted, projected: redacted, sources: [], call: c });
        continue;
      }
      const original = { function: c.name, arguments: parse(c.arguments), result: parse(c.result), operationId: c.operationId };
      // Reader B checks ONLY its own retention state, never mutating or relying on session A's receipt ledger.
      const receipt = !isCrossSession && (isReceipted(state, c) || isWriteReceipted(state, c));
      add({ id: c.id, taskId: c.taskId, sourceSessionId: sourceSession(c.taskId), step: stepOrdinal(c.taskId, c.stepId), stepId: c.stepId,
        order, createdAt: c.createdAt, kind: 'tool_call', original,
        projected: isCrossSession
          ? { function: c.name, operationId: c.operationId, status: c.status, bodyOmitted: true, readWith: { tool: 'context_restore_records', arguments: { recordIds: [c.id] } } }
          : { ...original, arguments: parse(visibleCallArguments(state, c)), result: parse(visibleCallResult(state, c)!),
            ...(receipt ? { bodyOmitted: true, readWith: { tool: 'context_restore_records', arguments: { recordIds: [c.id] } } } : {}) },
        sources: c.resultSources ?? [], call: c });
    }
    for (const p of targetWorkspace.progressEvents ?? []) if (allowed(p.taskId)) {
      const original = { progress: p.text, version: p.version };
      const producer = state.toolCalls.find(c => c.taskId === p.taskId && c.name === 'workspace_update_handoff' && p.id === `progress:${c.operationId}`);
      add({ id: p.id, taskId: p.taskId, sourceSessionId: sourceSession(p.taskId), step: stepOrdinal(p.taskId, producer?.stepId), stepId: producer?.stepId,
        order: p.sequence, createdAt: p.createdAt, kind: 'progress', original, projected: original, sources: p.sourceRefs });
    }
    for (const n of targetWorkspace.taskNotices ?? []) if (n.taskId && allowed(n.taskId)) {
      const receipted = !isCrossSession && canReceiptTaskNotice(n) && workspace.sessionContext?.receiptedNoticeIds?.includes(n.id);
      add({ id: n.id, taskId: n.taskId, sourceSessionId: sourceSession(n.taskId),
        order: n.sequence, createdAt: n.createdAt, kind: 'notice', original: parse(n.content), projected: receipted ? taskNoticeReceipt(n) : parse(n.content),
        version: n.version, sources: n.sourceRefs });
    }
  };
  const loadSnapshot = (memory: MemorySnapshot) => {
    const allowed = (taskId: string) => memory.sourceTaskIds.includes(taskId);
    for (const m of memory.messages) {
      if (!allowed(m.taskId) || m.status === 'streaming' || (m.presentationCallId && m.phase !== 'final')) continue;
      const order = m.sequence ?? Date.parse(m.createdAt);
      const sourceEvidence = evidenceRows.find(r => r.id === m.id);
      const viewed = m.viewedPart ? viewedContent(state, m.viewedPart, evidenceRows, sourceEvidence)
        : m.viewedPartUnavailable ? { records: [], unavailable: true } : undefined;
      const original = { role: m.role, content: m.text, selectedRefs: m.targetRefs, targetGroups: m.targetGroups, sources: m.sourceRefs, attachments: m.attachments,
        selectedProgress: m.selectedProgress, ...(viewed ? { viewedContent: viewed } : {}) };
      const rootId = memory.sourceTaskStates?.find(t => t.id === m.taskId)?.rootUserMessageId;
      add({ id: m.id, taskId: m.taskId, sourceSessionId: memory.sourceSessionId,
        step: m.id === rootId ? 0 : stepOrdinal(m.taskId, m.stepId, memory), stepId: m.stepId,
        order, createdAt: m.createdAt, kind: 'message', original, projected: original,
        sources: [{ kind: 'message', id: m.id, version: m.version, tracking: 'historical' }] });
    }
    for (const c of memory.toolCalls ?? []) {
      if (!allowed(c.taskId) || c.result === undefined || !['completed', 'rejected'].includes(c.status)) continue;
      const order = c.sequence ?? Date.parse(c.createdAt);
      const privateTemp = (memory.sourceSessionId !== task.sessionId && touchesForeignTemporaryArtifact(state, task, c, c.resultSources ?? [], cold, taintedCallIds))
        || Boolean(c.result?.includes('"privateTemporaryOmitted":true'));
      if (privateTemp) {
        const redacted = { function: c.name, operationId: c.operationId, status: c.status, bodyOmitted: true, privateTemporaryOmitted: true };
        add({ id: c.id, taskId: c.taskId, sourceSessionId: memory.sourceSessionId, step: stepOrdinal(c.taskId, c.stepId, memory), stepId: c.stepId,
          order, createdAt: c.createdAt, kind: 'tool_call', original: redacted, projected: redacted, sources: [], call: c });
        continue;
      }
      const original = { function: c.name, arguments: parse(c.arguments), result: parse(c.result), operationId: c.operationId };
      const receipt = isReceipted(state, c) || isWriteReceipted(state, c);
      add({ id: c.id, taskId: c.taskId, sourceSessionId: memory.sourceSessionId, step: stepOrdinal(c.taskId, c.stepId, memory), stepId: c.stepId,
        order, createdAt: c.createdAt, kind: 'tool_call', original,
        projected: { ...original, arguments: parse(visibleCallArguments(state, c)), result: parse(visibleCallResult(state, c)!),
          ...(receipt ? { bodyOmitted: true, readWith: { tool: 'context_restore_records', arguments: { recordIds: [c.id] } } } : {}) },
        sources: c.resultSources ?? [], call: c });
    }
    for (const p of memory.progressEvents ?? []) if (allowed(p.taskId)) {
      const original = { progress: p.text, version: p.version };
      const producer = (memory.toolCalls ?? []).find(c => c.taskId === p.taskId && c.name === 'workspace_update_handoff' && p.id === `progress:${c.operationId}`);
      add({ id: p.id, taskId: p.taskId, sourceSessionId: memory.sourceSessionId, step: stepOrdinal(p.taskId, producer?.stepId, memory), stepId: producer?.stepId,
        order: p.sequence, createdAt: p.createdAt, kind: 'progress', original, projected: original, sources: p.sourceRefs });
    }
    const notices = (memory as MemorySnapshot & { taskNotices?: typeof workspace.taskNotices })?.taskNotices ?? [];
    for (const n of notices) if (n.taskId && allowed(n.taskId)) {
      const receipted = canReceiptTaskNotice(n) && workspace.sessionContext?.receiptedNoticeIds?.includes(n.id);
      add({ id: n.id, taskId: n.taskId, sourceSessionId: memory.sourceSessionId,
        order: n.sequence, createdAt: n.createdAt, kind: 'notice', original: parse(n.content), projected: receipted ? taskNoticeReceipt(n) : parse(n.content),
        version: n.version, sources: n.sourceRefs });
    }
  };
  loadLiveScope(localTasks, workspace, false);
  memories.forEach(loadSnapshot);
  // Load read-only completed tasks from peer normal sessions on the same canvas.
  const crossByWorkspace = new Map<string, Map<string, Task>>();
  for (const [tid, t] of crossTasks) {
    let bucket = crossByWorkspace.get(t.workspaceId);
    if (!bucket) { bucket = new Map(); crossByWorkspace.set(t.workspaceId, bucket); }
    bucket.set(tid, t);
  }
  for (const [wsId, wsTasks] of crossByWorkspace) {
    const peerWs = state.workspaces.find(w => w.id === wsId);
    if (peerWs) loadLiveScope(wsTasks, peerWs, true);
  }
  const authorizedTasks = auth.allowedTaskIds;
  for (const evidence of evidenceRows) {
    const existing = records.get(evidence.id);
    // NEVER overwrite a redacted record's version with the unredacted evidence version,
    // or unexpired pre-upgrade frozen cursors would bypass redaction on pagination!
    if (existing) {
      if (!(existing.projected as Row)?.privateTemporaryOmitted) existing.version = evidence.version;
      continue;
    }
    if (!authorizedTasks.has(evidence.taskId)) continue;
    const original = parse(evidence.text), kind = (original as Row)?.historical_note ? 'note' : 'review';
    const memory = memories.find(m => m.sourceTaskIds.includes(evidence.taskId));
    add({ id: evidence.id, taskId: evidence.taskId,
      sourceSessionId: localTasks.get(evidence.taskId)?.sessionId ?? crossTasks.get(evidence.taskId)?.sessionId ?? memory!.sourceSessionId,
      step: stepOrdinal(evidence.taskId, evidence.stepId, memory), stepId: evidence.stepId,
      order: evidence.order, createdAt: evidence.createdAt, version: evidence.version,
      kind, original, projected: parse(evidence.projectionText ?? evidence.text), sources: evidence.sources });
  }
  return [...records.values()].sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

function freshness(state: AppSnapshot, task: Task, record: TaskArchiveRecord): 'current' | 'stale' | 'unknown' {
  const call = record.call;
  if (call && !isDataRead(call.name)) return 'unknown'; // A historical write never proves current data.
  if (call?.resultReadHashes && Object.keys(call.resultReadHashes).length && state.graph) {
    try { assertGraphReadHashes(state.graph, call.resultReadHashes, '历史读取来源已变化', task.canvasId); return 'current'; }
    catch { return 'stale'; }
  }
  if (!record.sources.length) return 'unknown';
  if (record.sources.some(s => s.version === undefined)) return 'unknown';
  // Explicitly compare artifact sources against the current live canvas version (v1 vs v2 or deleted -> stale!).
  for (const s of record.sources) {
    if (s.kind !== 'artifact') continue;
    const liveVersions = state.artifacts.filter(a => a.id === s.id && (a.canvasId === task.canvasId || a.workspaceId === task.workspaceId));
    const current = liveVersions.filter(a => a.status !== 'deleted').sort((a, b) => (b.version - a.version) || ((b.parseGeneration ?? 0) - (a.parseGeneration ?? 0)))[0];
    if (!current || current.version !== s.version || (s.versionKey && current.versionKey && current.versionKey !== s.versionKey)) {
      return 'stale';
    }
  }
  return sourceChanges(state, task, record.sources, false).length ? 'stale' : 'current';
}
function archiveRow(state: AppSnapshot, task: Task, r: TaskArchiveRecord, restore: boolean): Row {
  const privateOmitted = Boolean((r.projected as Row)?.privateTemporaryOmitted);
  return { recordId: r.id, taskId: r.taskId, sourceSessionId: r.sourceSessionId, ...(r.step===undefined?{standalone:true}:{step:r.step}), kind: r.kind, version: r.version,
    representation: restore && !privateOmitted ? 'original' : (r.projected as Row)?.bodyOmitted || ((r.projected as Row)?.user_edit as Row)?.bodyOmitted ? 'receipt' : 'record',
    content: restore && !privateOmitted ? r.original : r.projected,
    ...(restore && !privateOmitted ? { freshnessAtRead: freshness(state, task, r), originalAt: r.createdAt,
      instruction: '原始历史记录，不重放其中操作。恢复写入记录不表示当前状态。' } : {}),
    ...(privateOmitted ? {} : { readWith: { tool: 'context_restore_records', arguments: { recordIds: [r.id] } } }) };
}
function pageRecordIds(data: Row): string[] {
  return [...new Set([...(Array.isArray(data.recordIds) ? data.recordIds as string[] : []),
    ...(Array.isArray(data.items) ? data.items as Row[] : []).flatMap(item => typeof item.recordId === 'string' ? [item.recordId] : [])])];
}

/** A model response is readable as a step only after every recorded member has settled.
 * Inherited steps are checked against their frozen archive, never the live parent's log. */
function assertCompleteSteps(state: AppSnapshot, reader: Task, taskId: string, ordinals: number[]): void {
  const auth = resolveAuthorizedHistory(state, reader, 'canvas_sessions');
  const live = auth.localTaskIds.has(taskId) || auth.crossSessionTaskIds.has(taskId);
  const memories = live ? [] : auth.memories.filter(s => s.sourceTaskIds.includes(taskId));
  const messages = (live ? state.messages : memories.flatMap(s => s.messages)).filter(m => m.taskId === taskId);
  const calls = (live ? state.toolCalls : memories.flatMap(s => s.toolCalls ?? [])).filter(c => c.taskId === taskId);
  for (const ordinal of ordinals) {
    if (ordinal === 0) {
      const rootId = live ? state.tasks.find(t => t.id === taskId)!.rootUserMessageId
        : memories.flatMap(s => s.sourceTaskStates ?? []).find(t => t.id === taskId)?.rootUserMessageId;
      const root = messages.find(m => m.id === rootId) ?? messages.find(m => m.role === 'user' && m.phase === 'request');
      requireValue(root?.status === 'complete', '起始消息尚未完整保存', 'INCOMPLETE_STEP');
      continue;
    }
    const steps = live ? state.steps.filter(s => s.taskId === taskId && s.purpose === 'agent' && s.ordinal === ordinal)
      : memories.flatMap(s => s.completedStepGroups ?? []).filter(s => s.taskId === taskId && s.ordinal === ordinal);
    requireValue(steps.length > 0 && (!live || steps.every(s => 'status' in s && s.status === 'completed')),
      '指定步骤尚未完整结算，请在该步骤结束后读取', 'INCOMPLETE_STEP');
    const stepIds = new Set(steps.map(s => s.id));
    requireValue(messages.filter(m => m.stepId && stepIds.has(m.stepId)).every(m => m.status === 'complete')
      && calls.filter(c => stepIds.has(c.stepId)).every(c => ['completed', 'rejected'].includes(c.status) && c.result !== undefined),
      '指定步骤的回复或调用尚未完整结算，请在整组调用结束后读取', 'INCOMPLETE_STEP');
  }
}

/** Fragment identities are host metadata. Their JSON text remains lossless and opaque. */
function identifyFragments(pages: Row[], rows: Row[], restored: boolean): void {
  for (const page of pages) {
    if (page.resultFragment) Object.assign(page, { kind: 'task_archive', restored, recordIds: rows.map(r => r.recordId) });
    for (const item of Array.isArray(page.items) ? page.items as Row[] : []) {
      const fragment = item.resultFragment as { path?: unknown[] } | undefined;
      if (fragment?.path?.[0] === 'items' && typeof fragment.path[1] === 'number') {
        const original = rows[fragment.path[1]];
        Object.assign(item, { recordId: original.recordId, version: original.version, representation: restored ? 'original_fragment' : 'record_fragment' });
      }
    }
  }
}

/** Search own or same-canvas completed normal-session history records without modifying session residency. */
export function directHistorySearch(
  state: AppSnapshot,
  task: Task,
  call: ToolCallRecord,
  args: Row,
  cold?: ColdSourceStore,
): Row {
  const workspace = state.workspaces.find(w => w.id === task.workspaceId)!;
  const scope: HistoryReadScope = args.scope === 'canvas_sessions' ? 'canvas_sessions' : 'session';
  const sessionRefs = Array.isArray(args.sessionRefs) ? args.sessionRefs.filter((s): s is string => typeof s === 'string') : undefined;
  const kinds = Array.isArray(args.kinds)
    ? args.kinds.filter((k): k is 'message' | 'progress' | 'tool_call' | 'archived_note' => ['message', 'progress', 'tool_call', 'archived_note'].includes(String(k)))
    : undefined;
  const hasAttachments = typeof args.hasAttachments === 'boolean' ? args.hasAttachments : undefined;
  const limit = args.limit !== undefined ? Number(args.limit) : 12;
  requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, '检索条数必须在 1 至 100 之间', 'INVALID_ARGUMENT');
  const query = typeof args.query === 'string' ? args.query.trim() : '';

  const auth = resolveAuthorizedHistory(state, task, scope, sessionRefs);
  const archiveById = new Map(taskArchiveRecords(state, task, cold).map(r => [r.id, r]));
  const allItems = collectDiscoverableHistoryItems(state, auth, { kinds, hasAttachments }, cold)
    .filter(item => !(archiveById.get(item.recordId)?.projected as Row)?.privateTemporaryOmitted);
  const compositeKey = (sessionId: string, kind: string, recordId: string) => `${sessionId}:${kind}:${recordId}`;
  const itemByKey = new Map(allItems.map(item => [compositeKey(item.sessionId, item.kind, item.recordId), item]));

  let scored: Array<{ item: typeof allItems[number]; score: number; snippet: string }> = [];
  if (!query) {
    scored = [...allItems]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.recordId.localeCompare(b.recordId))
      .slice(0, limit)
      .map(item => ({ item, score: 1, snippet: item.text.slice(0, 240) }));
  } else {
    // Prefer FTS5 BM25 hits when cold store is available, strictly isolating archived_note rows to readerSession
    // and keying scores by composite `(sessionId, kind, recordId)` so CoW branches NEVER cross-pollinate!
    const ftsScores = new Map<string, number>();
    if (cold) {
      const ftsHits = cold.searchHistoryFts({
        canvasId: task.canvasId,
        sessionIds: [...auth.discoverableSessionIds],
        kinds,
        archivedNoteSessionId: auth.readerSession.id,
        query,
        limit: limit * 3,
      });
      for (const hit of ftsHits) {
        const key = compositeKey(hit.sessionId, hit.kind, hit.recordId);
        if (itemByKey.has(key)) ftsScores.set(key, hit.score);
      }
    }
    const lowered = query.toLocaleLowerCase().normalize('NFKC');
    const tokens = [
      ...(lowered.match(/[a-z0-9_]+/g) ?? []),
      ...(lowered.match(/[\p{Script=Han}]+/gu) ?? []).flatMap(run => {
        const chars = Array.from(run);
        return chars.length <= 1 ? chars : chars.slice(0, -1).map((c, i) => c + chars[i + 1]);
      }),
    ];
    for (const item of allItems) {
      const hay = item.text.toLocaleLowerCase().normalize('NFKC');
      let score = ftsScores.get(compositeKey(item.sessionId, item.kind, item.recordId)) ?? 0;
      let matchIdx = hay.indexOf(lowered);
      if (matchIdx >= 0) {
        score = Math.max(score, 1.5);
      } else if (tokens.length) {
        let matched = 0;
        for (const token of tokens) {
          const idx = hay.indexOf(token);
          if (idx >= 0) { matched++; if (matchIdx < 0 || idx < matchIdx) matchIdx = idx; }
        }
        if (matched > 0) score = Math.max(score, matched / tokens.length);
      }
      if (score > 0) {
        const start = matchIdx >= 0 ? Math.max(0, matchIdx - 80) : 0;
        scored.push({ item, score, snippet: item.text.slice(start, start + 280) });
      }
    }
    scored.sort((a, b) => b.score - a.score || b.item.createdAt.localeCompare(a.item.createdAt));
    scored = scored.slice(0, limit);
  }

  const limits = directReadBudgets(state, task, call, args.budget);
  const budget = limits.availableTokens;
  if (budget < 512) return readCapacityReceipt(call, args, budget, 512, { limits, minimumOnly: true });

  const formatCrossTaskHandle = (item: { crossSession: boolean; sessionId: string; sessionRef?: string; taskId: string }): string | undefined => {
    if (!item.taskId) return undefined;
    if (!item.crossSession || !item.sessionRef) return item.taskId;
    const peerRefs = sessionGraphReferences(state, item.sessionId, true);
    if (!peerRefs) return item.taskId;
    const existing = Object.entries(peerRefs.aliases).find(([alias, raw]) => raw === item.taskId && /^k\d+$/.test(alias))?.[0];
    if (existing) return formatCompoundAlias(item.sessionRef, existing);
    let alias: string;
    do { alias = `k${peerRefs.next.k++}`; } while (Object.hasOwn(peerRefs.aliases, alias));
    peerRefs.aliases[alias] = item.taskId;
    return formatCompoundAlias(item.sessionRef, alias);
  };

  const hits = scored.map(({ item, score, snippet }) => {
    const taskHandle = formatCrossTaskHandle(item);
    return {
      recordId: item.recordId,
      sessionId: item.sessionId,
      ...(item.sessionRef ? { sessionRef: item.sessionRef } : {}),
      sessionTitle: item.sessionTitle,
      ...(taskHandle ? { taskId: taskHandle } : {}),
      kind: item.kind,
      crossSession: item.crossSession,
      hasAttachments: Boolean(item.hasAttachments),
      createdAt: item.createdAt,
      score: Math.round(score * 1000) / 1000,
      snippet,
      readWith: item.kind === 'archived_note'
        ? { tool: 'workspace_read_work_note', arguments: { noteId: item.recordId } }
        : { tool: 'context_restore_records', arguments: { recordIds: [item.recordId] } },
      ...(taskHandle ? { taskReadWith: { tool: 'context_read_task', arguments: { taskId: taskHandle } } } : {}),
    };
  });

  const pointerId = `read:${randomUUID()}`;
  const coverage = readCoverage('history', ['search_limit']);
  const searchTargetVersions = Object.fromEntries(scored.map(({ item }) => [
    item.recordId,
    item.kind === 'archived_note'
      ? digest([item.sessionId, item.kind, item.recordId, item.text])
      : (archiveById.get(item.recordId)?.version ?? digest([item.sessionId, item.kind, item.recordId, item.text])),
  ]));
  const payload = {
    kind: 'history_search',
    scope,
    ...(query ? { query } : {}),
    totalCandidates: allItems.length,
    matched: hits.length,
    items: hits,
  };
  const pages = resultPages(payload, Math.max(256, Math.min(limits.pageBudget, budget - 256)));
  const read: FrozenRead = {
    id: pointerId, taskId: task.id, callId: call.id, canvasId: task.canvasId, kind: 'task_archive',
    historySearch: { scope, matched: hits.length },
    pages, pageBudget: budget, readFormatVersion: READ_FORMAT_VERSION, coverage,
    pageSources: pages.map(() => []), sources: [], targetVersions: searchTargetVersions,
    observation: { id: `observation:${randomUUID()}`, taskId: task.id, canvasId: task.canvasId, refs: [], sources: [], directories: {}, paths: {}, completeDirectories: [] },
    createdAt: new Date().toISOString(), expiresAt: Date.now() + GRAPH_READ_LIMITS.ttlMs,
  };
  checkFrozenStorage(workspace.frozenReads ?? [], [read]);
  (workspace.frozenReads ??= []).push(read);
  rememberReadPage(call, pointerId, 1);
  rememberPageOrigin(call, read, 1);
  return {
    status: 'ok',
    pointerId,
    page: 1,
    totalPages: pages.length,
    hasMorePages: pages.length > 1,
    isLastPage: pages.length === 1,
    instruction: '搜索命中仅用于定位，不代表整段任务已读；用 readWith 恢复单条原始记录，或用 taskReadWith 读取完整任务。跨会话拉取为只读，不会修改原会话或自动加入当前上下文窗口。',
    data: structuredClone(pages[0]),
    coverage: pageCoverage(coverage, pages.length),
    ...(pages.length > 1 ? { nextCursor: { pointerId, page: 2 } } : {}),
  };
}

/** Called by the ordinary context dispatcher; frozen pages retain a record-level authorization fence. */
export function directTaskArchiveRead(state: AppSnapshot, task: Task, call: ToolCallRecord, args: Row, cold?: ColdSourceStore): Row {
  if (call.name === 'context_search_history') return directHistorySearch(state, task, call, args, cold);
  const workspace = state.workspaces.find(w => w.id === task.workspaceId)!;
  const available = taskArchiveRecords(state, task, cold), byId = new Map(available.map(r => [r.id, r]));
  let read: FrozenRead, page = 1;
  if (call.name === 'context_read_pages') {
    const found = workspace.frozenReads?.find(r => r.id === args.pointerId && r.kind === 'task_archive');
    requireValue(found && found.expiresAt > Date.now(), '任务档案分页已过期，请重新读取记录', 'CURSOR_EXPIRED');
    read = found;
    const originCall = state.toolCalls.find(c => c.id === read.callId)
      ?? state.snapshots.flatMap(s => s.toolCalls ?? []).find(c => c.id === read.callId);
    const isExplicitSearch = Boolean(read.historySearch || read.pages[0]?.kind === 'history_search');
    const isLegacyFragmentedSearch = !isExplicitSearch && Boolean(read.pages[0]?.resultFragment) && (
      originCall?.name === 'context_search_history'
      || !originCall
      || !['context_read_task', 'context_read_steps', 'context_restore_records'].includes(originCall.name)
    );
    requireValue(!isLegacyFragmentedSearch, '旧版分片检索游标缺少作用域校验，请重新检索', 'OUT_OF_SCOPE');
    if (isExplicitSearch || originCall?.name === 'context_search_history') {
      const searchScope: HistoryReadScope = read.historySearch?.scope ?? (read.pages[0]?.scope === 'canvas_sessions' ? 'canvas_sessions' : 'session');
      const searchAuth = resolveAuthorizedHistory(state, task, searchScope);
      const liveItems = collectDiscoverableHistoryItems(state, searchAuth, {}, cold)
        .filter(item => !(byId.get(item.recordId)?.projected as Row)?.privateTemporaryOmitted);
      const liveById = new Map(liveItems.map(item => [
        item.recordId,
        item.kind === 'archived_note'
          ? digest([item.sessionId, item.kind, item.recordId, item.text])
          : (byId.get(item.recordId)?.version ?? digest([item.sessionId, item.kind, item.recordId, item.text])),
      ]));
      const expectedEntries = Object.entries(read.targetVersions ?? {});
      const hadMatches = (read.historySearch?.matched ?? Number(read.pages[0]?.matched ?? 0)) > 0;
      // Pre-upgrade search cursors with empty targetVersions when matched > 0 cannot prove hit authorization.
      requireValue(!hadMatches || expectedEntries.length > 0, '旧版检索分页缺少记录授权校验，请重新检索', 'OUT_OF_SCOPE');
      requireValue(expectedEntries.every(([id, v]) => {
        const currentVersion = liveById.get(id);
        const rec = byId.get(id);
        return Boolean(currentVersion && currentVersion === v && !(rec?.projected as Row)?.privateTemporaryOmitted);
      }), '历史检索命中记录已撤销、脱敏或改变', 'OUT_OF_SCOPE');
    } else {
      const expectedEntries = Object.entries(read.targetVersions ?? {});
      requireValue(expectedEntries.length > 0 || !read.pages.some(p => p.resultFragment), '旧版归档分页缺少记录授权校验，请重新读取', 'OUT_OF_SCOPE');
      requireValue(expectedEntries.every(([id, v]) => {
        const rec = byId.get(id);
        if (!rec || rec.version !== v) return false;
        if (read.pages.some(p => p.restored === true) && (rec.projected as Row)?.privateTemporaryOmitted) return false;
        return true;
      }), '任务档案来源已撤销、脱敏或改变', 'OUT_OF_SCOPE');
    }
    page = Number(args.page); requireValue(Number.isSafeInteger(page) && page >= 1 && page <= read.pages.length, '页码无效', 'INVALID_ARGUMENT');
  } else {
    let selected: TaskArchiveRecord[];
    if (call.name === 'context_restore_records') {
      requireValue(Array.isArray(args.recordIds) && args.recordIds.length > 0 && args.recordIds.length <= 100, '需要1至100条记录代指', 'INVALID_ARGUMENT');
      const ids = [...new Set(args.recordIds as string[])];
      requireValue(ids.every(id => byId.has(id)), '记录不存在或不在本会话授权档案范围', 'OUT_OF_SCOPE');
      selected = ids.map(id => byId.get(id)!);
      requireValue(
        selected.every(r => r.sourceSessionId === task.sessionId || (!(r.projected as Row)?.privateTemporaryOmitted && !touchesForeignTemporaryArtifact(state, task, r.call, r.sources, cold))),
        '历史工具调用包含其他工作区未转正的私有临时资料，跨会话不可恢复',
        'OUT_OF_SCOPE',
      );
    } else {
      requireValue(typeof args.taskId === 'string', '需要任务代指', 'INVALID_ARGUMENT');
      selected = available.filter(r => r.taskId === args.taskId);
      requireValue(selected.length > 0, '任务不在本会话授权档案范围', 'OUT_OF_SCOPE');
      if (call.name === 'context_read_steps') {
        requireValue(Array.isArray(args.steps) && args.steps.length > 0 && args.steps.length <= 100
          && args.steps.every(n => Number.isSafeInteger(n) && n >= 0), 'steps需要0起的步骤编号列表', 'INVALID_ARGUMENT');
        requireValue(args.steps.every(n => selected.some(r => r.step === n)), '请求步骤不存在或未携带', 'OUT_OF_SCOPE');
        assertCompleteSteps(state, task, args.taskId, args.steps as number[]);
        selected = selected.filter(r => r.step!==undefined&&(args.steps as number[]).includes(r.step));
      }
    }
    const restore = call.name === 'context_restore_records', limits = directReadBudgets(state, task, call, args.budget);
    const budget = limits.availableTokens;
    if (budget < 512) return readCapacityReceipt(call, args, budget, 512, { limits, minimumOnly: true });
    const pointerId = `read:${randomUUID()}`, coverage = readCoverage('history');
    resourceLimit(selected.length <= GRAPH_READ_LIMITS.objects, 'objects');
    const rows = selected.map(r => archiveRow(state, task, r, restore));
    resourceLimit(Buffer.byteLength(JSON.stringify(rows)) <= GRAPH_READ_LIMITS.sourceBytes, 'sourceBytes');
    const currentFreshness = (data: Row) => restore ? pageRecordIds(data).map(recordId => ({ recordId, freshness: 'unknown' })) : [];
    const frame = (data: Row) => ({ status: 'ok', pointerId, page: 99999999, totalPages: 99999999, hasMorePages: true, isLastPage: false,
      data, recordFreshness: currentFreshness(data), coverage: pageCoverage(coverage, 2), nextCursor: { pointerId, page: 99999999 } });
    let pageBudget = Math.min(limits.pageBudget, budget - 256), pages: Row[] = [];
    while (pageBudget >= 128) {
      pages = resultPages({ kind: 'task_archive', restored: restore, items: rows }, pageBudget);
      identifyFragments(pages, rows, restore);
      if(call.name==='context_read_task')pages[0]={...pages[0],attachments:attachmentTaskCatalog(state,task,String(args.taskId),Math.min(768,Math.floor(budget/4)))};
      if (pages.every(p => estimateTokens(JSON.stringify(frame(p))) <= budget)) break;
      pageBudget = Math.floor(pageBudget * .75);
    }
    if (pageBudget < 128) return readCapacityReceipt(call, args, budget, undefined, { limits });
    read = { id: pointerId, taskId: task.id, callId: call.id, canvasId: task.canvasId, kind: 'task_archive', pages,
      pageBudget: budget, readFormatVersion: READ_FORMAT_VERSION, coverage, pageSources: pages.map(() => []), sources: [],
      targetVersions: Object.fromEntries(selected.map(r => [r.id, r.version])),
      observation: { id: `observation:${randomUUID()}`, taskId: task.id, canvasId: task.canvasId, refs: [], sources: [], directories: {}, paths: {}, completeDirectories: [] },
      createdAt: new Date().toISOString(), expiresAt: Date.now() + GRAPH_READ_LIMITS.ttlMs };
    checkFrozenStorage(workspace.frozenReads ?? [], [read]);
    (workspace.frozenReads ??= []).push(read);
  }
  const data = structuredClone(read.pages[page - 1]);
  // Freshness belongs to the delivery envelope; the frozen payload stays byte-identical.
  const restoredIds = data.restored === true ? pageRecordIds(data) : [];
  const recordFreshness = Object.fromEntries(restoredIds.map(id => [id, freshness(state, task, byId.get(id)!)]));
  const result: Row = { status: 'ok', pointerId: read.id, page, totalPages: read.pages.length, hasMorePages: page < read.pages.length,
    isLastPage: page === read.pages.length, data, ...(Object.keys(recordFreshness).length ? {
      recordFreshness: Object.entries(recordFreshness).map(([recordId, current]) => ({ recordId, freshness: current })) } : {}), coverage: pageCoverage(read.coverage!, read.pages.length),
    ...(page < read.pages.length ? { nextCursor: { pointerId: read.id, page: page + 1 } } : {}) };
  const limits = directReadBudgets(state, task, call, args.budget ?? read.pageBudget), needed = estimateTokens(JSON.stringify(result));
  if (needed > limits.maximumTokens) return frozenPageCapacityReceipt(call, args, limits.availableTokens, needed, limits.maximumTokens);
  if (needed > limits.availableTokens) return readCapacityReceipt(call, args, limits.availableTokens, needed, { limits });
  const deliveredSources: SourceRef[] = [];
  const deliveredPagesForRead = new Set<number>([page]);
  for (const prior of state.toolCalls) {
    if (prior.taskId !== task.id || prior.status !== 'completed') continue;
    for (const ref of prior.readPageRefs ?? []) {
      if (ref.pointerId === read.id) deliveredPagesForRead.add(ref.page);
    }
  }
  for (const recordId of restoredIds) {
    const record = byId.get(recordId)!;
    // Deliver persistable historical message SourceRefs ONLY when the entire message has been delivered
    // (single-page restore OR every page of that message has been read in this task), or exact text range if split by text.
    if (record.kind === 'message') {
      const msgPages = read.pages.flatMap((p, index) => pageRecordIds(p).includes(recordId) ? [index + 1] : []);
      const allMsgPagesDelivered = msgPages.length > 0 && msgPages.every(p => deliveredPagesForRead.has(p));
      if (allMsgPagesDelivered) {
        for (const s of record.sources) deliveredSources.push({ ...s, tracking: 'historical' });
      } else if (Array.isArray(data.items)) {
        for (const item of data.items as Row[]) {
          if (item.recordId === recordId && typeof item.start === 'number' && typeof item.end === 'number' && item.end > item.start) {
            for (const s of record.sources) deliveredSources.push({ ...s, start: item.start, end: item.end, tracking: 'historical' });
          }
        }
      }
    }
    if (record.call && isDataRead(record.call.name)) {
      const pages = read.pages.flatMap((data, index) => pageRecordIds(data).includes(recordId) ? [index + 1] : []);
      if (pages.length === 1) deliveredSources.push(...record.sources);
      const observations = [...new Map([...(record.call.canvasOrigins ?? []).map(o => o.observation),
        ...state.workspaces.flatMap(w => w.observations ?? []).filter(o => o.callId === record.call!.id)]
        .filter(o => !o.archiveProof || o.archiveProof.pages.length === 1).map(o => [o.id, o])).values()];
      for (const original of observations) {
        const restored = { ...structuredClone(original), id: `observation:${randomUUID()}`, callId: call.id, taskId: task.id,
          historical: recordFreshness[recordId] !== 'current',
          archiveProof: { pointerId: read.id, recordId, version: record.version, pages } };
        (workspace.observations ??= []).push(restored);
        if (restored.readHashes && pages.length === 1) rememberGraphReadHashes(task, restored.readHashes, restored.historical);
        const origin = record.call.canvasOrigins?.find(o => o.observation.id === original.id)
          ?? record.call.canvasOrigins?.find(o => o.pointerId === original.canvasPage?.pointerId && o.page === original.canvasPage.page);
        if (origin) (call.canvasOrigins ??= []).push({ pointerId: read.id, page,
          request: structuredClone(origin.request), observation: structuredClone(restored), payloadHash: canvasKey(data) });
      }
    }
  }
  call.resultSources = [...new Map(deliveredSources.map(s => [JSON.stringify(s), s])).values()];
  rememberReadPage(call, read.id, page); rememberPageOrigin(call, read, page);
  return result;
}
