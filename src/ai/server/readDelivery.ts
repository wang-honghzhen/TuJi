import type { AppSnapshot, ContextManifest, ModelStep, ToolCallRecord } from '../domain';
import { isReceipted, originResultId } from './readVisibility';
import { isDataRead } from './toolContextKinds';
import { transactionFor } from './repositoryTransaction';

/** A completed response confirms the exact submitted projection, strictly scoped to the reader's workspace. */
export function acknowledgeReadDelivery(state:AppSnapshot,manifest:ContextManifest,step:ModelStep):void {
  if(step.status!=='completed'||step.completedSequence===undefined)return;
  const ids=new Set(manifest.readBodyResultIds??[]);
  const deliveredTask=state.tasks.find(t=>t.id===step.taskId);
  const readerWorkspace=deliveredTask?state.workspaces.find(w=>w.id===deliveredTask.workspaceId):undefined;
  const readerTaskIds=readerWorkspace?new Set(state.tasks.filter(t=>t.workspaceId===readerWorkspace.id).map(t=>t.id)):new Set([step.taskId]);
  const readerSnapshots=readerWorkspace?state.snapshots.filter(s=>readerWorkspace.snapshotIds.includes(s.id)&&!s.revoked):[];
  // Never mutate firstDelivery on another session's live calls (critical for cross-session reads!).
  const tx = transactionFor(state);
  const confirm = (call: ToolCallRecord, touch: () => void) => {
    if ((call.presentedAt == null || call.firstDelivery == null) && isDataRead(call.name) && call.result !== undefined
      && ['completed', 'rejected'].includes(call.status) && (ids.has(call.id) || ids.has(originResultId(call))) && !isReceipted(state, call)) {
      touch();
      call.presentedAt??=step.ordinal;
      call.firstDelivery??={manifestId:manifest.id,stepId:step.id,sequence:step.completedSequence!};
    }
  };
  for (const call of state.toolCalls) if (readerTaskIds.has(call.taskId)) confirm(call, () => tx?.touch('toolCalls', call));
  for (const snapshot of readerSnapshots) for (const call of snapshot.toolCalls ?? []) confirm(call, () => tx?.touch('snapshots', snapshot));
  const sent=new Map(manifest.stageDraft?.entries.filter(e=>e.lifecycle==='temporary').map(e=>[e.id,e])??[]);
  const stage = readerWorkspace?.contextStage;
  for(const entry of stage?.entries??[])if(sent.get(entry.id)?.contentSignature===entry.contentSignature&&sent.has(entry.id)){
    if (!entry.firstDeliveredStepId || entry.firstDeliveredStepId === step.id && entry.firstDeliveredSequence == null) {
      tx?.touch('workspaces', readerWorkspace!);
      entry.firstDeliveredStepId = step.id;
      entry.firstDeliveredSequence = step.completedSequence;
    }
  }
}
