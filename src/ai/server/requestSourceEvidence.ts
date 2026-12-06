import type { AppSnapshot, ContextManifest, SourcePrecondition, Task, ToolCallRecord } from '../domain';
import { captureNotebookCheck } from './notebookChecks';
import { captureSourceClosure, sourceChanges, submittedSourceChanges } from './sourceFreshness';
import { requireValue } from './errors';

export interface ProposalSourceBasis {
  requestId: string;
  notebookId: string | null;
  bindingRevision: number;
  sources: SourcePrecondition[];
  sourceClosureProtocol?: 2;
}

/** Advance only the spans the submitted request knew, or the complete written
 * body. Consult the committed transition rather than any later live edge. */
/** Own receipts may replace a body binding, never its independently frozen children. */
export function requestSourceEvidence(state: AppSnapshot, task: Task, input: ContextManifest, calls: ToolCallRecord[] = []) {
  const sources:SourcePrecondition[] = structuredClone(input.sourceClosure ?? captureSourceClosure(state, task, input.currentSources ?? []));
  if (input.sourceClosureProtocol !== 2) for (const source of sources) {delete source.documentRead;delete source.summaryField;}
  for (const call of calls) {
    const ack = call.noteWriteAcknowledgement;
    if (call.taskId !== task.id || call.status !== 'completed' || !ack || ack.notebookId !== input.notebookCheck?.notebookId
      || input.sourceClosureProtocol === 2 && call.stepId !== input.stepId) continue;
    for (const source of sources) if (source.kind === 'note' && source.id === ack.noteId && source.tracking !== 'historical' && source.start === undefined && source.end === undefined) source.version = ack.version;
    // New dependencies of successful own notes must also be checked. Retain all
    // old dependencies even if the note was rewritten without sourceRefs.
    sources.push(...captureSourceClosure(state, task, [{ kind: 'note', id: ack.noteId, version: ack.version, tracking: 'current' }]));
  }
  return [...new Map(sources.map(s => [JSON.stringify(s), s])).values()];
}

/** Only delivered sources and the submitted notebook binding guard writes. */
export function captureProposalSourceBasis(state: AppSnapshot, task: Task, input: ContextManifest, calls: ToolCallRecord[]) {
  requireValue(input.notebookCheck, '缺少原请求的笔记范围，请在新请求中重新规划', 'VERSION_BINDING_REQUIRED',
    { executed: false, nextAction: 'replan_in_next_request' });
  const basis: ProposalSourceBasis = { requestId: input.id, notebookId: input.notebookCheck.notebookId,
    bindingRevision: input.notebookCheck.bindingRevision, sources: requestSourceEvidence(state, task, input, calls),
    sourceClosureProtocol: input.sourceClosureProtocol };
  assertProposalSourceBasis(state, task, basis);
  return basis;
}

export function assertProposalSourceBasis(state: AppSnapshot, task: Task, basis: ProposalSourceBasis | undefined) {
  requireValue(basis, '旧提案缺少请求依据，请重新提出修改', 'VERSION_BINDING_REQUIRED', { executed: false, nextAction: 'replan_changes' });
  const current = captureNotebookCheck(state, task);
  requireValue(current.notebookId === basis.notebookId && current.bindingRevision === basis.bindingRevision,
    '本次写入的笔记范围已改变，本次未执行，请重新规划', 'SOURCE_CHANGED', { executed: false, nextAction: 'replan_changes' });
  const changes = basis.sourceClosureProtocol === 2 ? submittedSourceChanges(state, task, basis.sources) : sourceChanges(state,task,basis.sources,false);
  requireValue(!changes.length, '已读笔记或其依据已变化，本次未执行；请核对来源后重新规划本次写入', 'SOURCE_CHANGED',
    { executed: false, originRequestId: basis.requestId, sources: changes, nextAction: 'review_sources_and_replan' });
}
