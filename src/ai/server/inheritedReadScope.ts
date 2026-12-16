import type { AppSnapshot, Task, Workspace } from '../domain';
import { AUTO_CONTEXT, type ContextStage, type PromptEntry } from '../contextState';
import { estimateTokens } from '../tokens';

function inheritedSnapshots(state: AppSnapshot, workspace: Workspace) {
  const ids = new Set(workspace.snapshotIds);
  return ids.size ? state.snapshots.filter(snapshot => ids.has(snapshot.id) && !snapshot.revoked) : [];
}

export function isReferenceOnlyInheritance(state: AppSnapshot, workspace: Workspace): boolean {
  return !workspace.promptFork && workspace.inheritanceStatus?.reused !== true && inheritedSnapshots(state, workspace).length > 0;
}

export function referenceInheritedTaskIds(state: AppSnapshot, workspace: Workspace): Set<string> {
  const memories = inheritedSnapshots(state, workspace);
  const inherited = new Set(memories.flatMap(memory => memory.sourceTaskIds));
  const local = new Set(state.tasks.filter(task => task.workspaceId === workspace.id).map(task => task.id));
  const referenceIds = isReferenceOnlyInheritance(state, workspace) ? inherited : new Set(memories.flatMap(memory => {
    const selected = new Set(memory.sourceTaskIds);
    return (memory.referenceTaskIds ?? []).filter(id => selected.has(id));
  }));
  for (const receipt of Object.values(workspace.readRetention?.receipts ?? {})) {
    if (receipt.scope === 'call_only') referenceIds.add(receipt.taskId);
  }
  return new Set([...referenceIds].filter(id => inherited.has(id) && !local.has(id)));
}

export function referenceSnapshotCalls(state: AppSnapshot, workspace: Workspace, taskIds: ReadonlySet<string>) {
  return taskIds.size ? inheritedSnapshots(state, workspace).flatMap(memory => memory.toolCalls ?? [])
    .filter(call => taskIds.has(call.taskId) && call.result !== undefined && (call.status === 'completed' || call.status === 'rejected')) : [];
}

export function isReferenceHistoryEntry(entry: PromptEntry, taskIds: ReadonlySet<string>): boolean {
  return entry.category === 'history' && (entry.taskId !== undefined && taskIds.has(entry.taskId)
    || entry.coverage.some(coverage => taskIds.has(coverage.taskId)));
}

export const isReferenceNotice = (entry: PromptEntry) => entry.id.startsWith('inherited-reference-notice:');

/** Legacy prefixes also carry the exposed task IDs in the notice payload. */
export function referenceNoticeOmissions(entry: PromptEntry): {taskIds: string[]; count: number} | undefined {
  try {
    const notice = JSON.parse(entry.messages[0].content) as {
      omittedInheritedTasks?: Array<{taskId: string}>; omittedInheritedTaskCount?: number;
    };
    const taskIds = (notice.omittedInheritedTasks ?? []).map(task => task.taskId);
    return {taskIds, count: notice.omittedInheritedTaskCount ?? taskIds.length};
  } catch { return undefined; }
}

export function measureReferenceHistoryTokens(stage: ContextStage | undefined, taskIds: ReadonlySet<string>): number {
  if (!taskIds.size) return 0;
  return (stage?.entries ?? []).reduce((tokens, entry) => tokens + (isReferenceHistoryEntry(entry, taskIds)
    ? estimateTokens(JSON.stringify(entry.wireMessages ?? entry.messages)) : 0), 0);
}

export function referenceHistoryCapTokens(capacity: number, target = capacity * AUTO_CONTEXT.target
  - Math.min(AUTO_CONTEXT.readTokens, capacity * AUTO_CONTEXT.recentShare)
  - Math.min(AUTO_CONTEXT.readTokens, capacity * AUTO_CONTEXT.directoryShare)): number {
  return Math.max(0, Math.min(AUTO_CONTEXT.inheritedReferenceMaxTokens, Math.floor(capacity * AUTO_CONTEXT.inheritedReferenceShare), target));
}

const scope = Symbol('session-read-scope');
type Scoped = AppSnapshot & {[scope]?:{workspaceId:string;root:AppSnapshot;referenceCalls:ReturnType<typeof referenceSnapshotCalls>}};
export function scopedReferenceCalls(state: AppSnapshot) {
  return (state as Scoped)[scope]?.referenceCalls ?? [];
}
export function unscopedReadState(state: AppSnapshot) {
  return (state as Scoped)[scope]?.root ?? state;
}
/** Shallow view: writes reach only this reader's ledger; preview spreads keep the scope. */
export function inheritedReadScope(state:AppSnapshot,task:Pick<Task,'workspaceId'>):AppSnapshot {
  const current=(state as Scoped)[scope];if(current?.workspaceId===task.workspaceId)return state;
  const root=unscopedReadState(state),workspace=root.workspaces.find(w=>w.id===task.workspaceId);
  if(!workspace || (!workspace.readRetention && !isReferenceOnlyInheritance(root, workspace)))return root;
  const memories=inheritedSnapshots(root,workspace);
  const inheritedIds=new Set(memories.flatMap(s=>s.toolCalls??[]).map(c=>c.id));
  const localTasks=new Set(root.tasks.filter(t=>t.workspaceId===workspace.id).map(t=>t.id));
  return {...root,contextRetention:workspace.readRetention??{version:1,revision:0,receipts:{}},
    toolCalls:root.toolCalls.filter(c=>!inheritedIds.has(c.id)||localTasks.has(c.taskId)),
    snapshots:[...memories,...root.snapshots.filter(s=>!workspace.snapshotIds.includes(s.id))],
    [scope]:{workspaceId:workspace.id,root,referenceCalls:referenceSnapshotCalls(root,workspace,referenceInheritedTaskIds(root,workspace))}} as Scoped;
}
