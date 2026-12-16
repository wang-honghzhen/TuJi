import type { AppSnapshot, Task, ToolCallRecord } from '../domain';
import type { ContextStage, PromptEntry } from '../contextState';
import { notebookWorkspace, notePayload, sameNoteContent } from '../notebook';
import { allRetainedCalls, isReceipted, originResultId } from './readVisibility';
import { pageOrigin, returnedReadPages } from './readPageEvidence';
import { isReferenceHistoryEntry, referenceInheritedTaskIds } from './inheritedReadScope';
import { isArchiveReadCall } from './toolContextKinds';

function visibleNoteWrites(stage: ContextStage, calls: ToolCallRecord[]): ToolCallRecord[] {
  const byId = new Map(calls.map(c => [c.id, c]));
  const delivered = new Set(stage.entries.flatMap(e => {
    const requested = new Set(e.messages.flatMap(m => m.toolCalls?.map(c => c.id) ?? []));
    const results = new Set(e.messages.filter(m => m.role === 'tool').map(m => m.toolCallId));
    return e.coverage.flatMap(coverage => {
      const call = byId.get(coverage.recordId);
      return call && requested.has(call.providerCallId) && results.has(call.providerCallId) ? [call.id] : [];
    });
  }));
  return calls.filter(c => c.noteWriteAcknowledgement && c.status === 'completed' && delivered.has(c.id)).sort((a,b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}

/** Identity survives partial reads; completeness is a separate, prompt-local fact. */
export function visibleNoteEvidence(state:AppSnapshot,task:Task,stage:ContextStage){
  const notebook=notebookWorkspace(state,state.sessions.find(s=>s.id===task.sessionId));
  const evidence=new Map<string,{versions:Set<number>;complete:Set<number>;callIds:Set<string>}>();
  const add=(id:string,version:number,complete=false,callId?:string)=>{
    if(!id||!Number.isSafeInteger(version))return;
    const value=evidence.get(id)??{versions:new Set<number>(),complete:new Set<number>(),callIds:new Set<string>()};
    value.versions.add(version);if(complete)value.complete.add(version);if(callId)value.callIds.add(callId);evidence.set(id,value);
  };
  if(!notebook)return evidence;
  const deletions=new Set<string>();
  const workspace=state.workspaces.find(w=>w.id===task.workspaceId)!;
  const referenceTaskIds=referenceInheritedTaskIds(state,workspace);
  const notices=new Map([...workspace.taskNotices??[],...state.snapshots.filter(s=>workspace.snapshotIds.includes(s.id)&&!s.revoked).flatMap(s=>s.taskNotices??[])].map(n=>[n.id,n]));
  for(const entry of stage.entries){
    if(isReferenceHistoryEntry(entry,referenceTaskIds))continue;
    if(entry.contextUpdate?.kind==='note'&&entry.contextUpdate.notebookId===notebook.id){
      if(entry.contextUpdate.deleted||entry.contextUpdate.archived)deletions.add(entry.contextUpdate.refId);
      else {deletions.delete(entry.contextUpdate.refId);add(entry.contextUpdate.refId,Number(entry.contextUpdate.version),true);}
    }
    if(entry.representation!=='summary'&&entry.representation!=='receipt')for(const span of entry.coverage){
      const notice=notices.get(span.recordId);
      if(notice?.kind!=='note_edit'||span.version!==notice.version||span.start!==0||span.end!==notice.content.length)continue;
      const data=JSON.parse(notice.content).user_edit.data;
      if(data.notebookId!==notebook.id)continue;
      if(data.deleted||data.archived)deletions.add(data.noteId);
      else {deletions.delete(data.noteId);add(data.noteId,data.version,true);}
    }
    if(entry.category==='work_notes')for(const message of entry.messages)try{
      const note=JSON.parse(message.content).work_note;if(note)add(note.noteId,note.version,true);
    }catch{/* Only structured notebook bodies prove a full version. */}
  }
  const calls=allRetainedCalls(state),visible=new Set(stage.entries.flatMap(e=>e.readCallIds??[]));
  for(const call of visibleNoteWrites(stage,calls)){
    const ack=call.noteWriteAcknowledgement;if(ack?.notebookId===notebook.id)add(ack.noteId,ack.version,true,call.id);
  }
  const groups=new Map<string,{id:string;version:number;total:number;pages:Set<number>}>();
  for(const call of calls){
    if(referenceTaskIds.has(call.taskId)||isArchiveReadCall(call)||isReceipted(state,call)||!visible.has(call.id)&&!visible.has(originResultId(call)))continue;
    for(const page of returnedReadPages(call)){
      const origin=pageOrigin(state,call,page);if(origin?.kind!=='note')continue;
      if(origin.noteBinding&&origin.noteBinding.notebookId!==notebook.id)continue;
      const items=Array.isArray(page.data?.items)?page.data.items:[];
      const bindings=origin.noteBinding?[origin.noteBinding]:items.filter((v:any)=>typeof v?.noteId==='string'&&Number.isSafeInteger(v.version));
      for(const binding of bindings){
        add(binding.noteId,binding.version,false,call.id);
        const key=JSON.stringify([page.pointerId,binding.noteId,binding.version,origin.totalPages]);
        const group=groups.get(key)??{id:binding.noteId,version:binding.version,total:origin.totalPages,pages:new Set<number>()};
        group.pages.add(page.page);groups.set(key,group);
      }
    }
  }
  for(const group of groups.values())if(Number.isSafeInteger(group.total)&&group.total>0
    &&group.pages.size===group.total&&[...group.pages].every(p=>p>=1&&p<=group.total))add(group.id,group.version,true);
  // Saving and undoing an edit advances the revision, but does not change the material the model saw.
  for(const note of notebook.workNotes){
    const known=evidence.get(note.id);if(!known||known.complete.has(note.version))continue;
    if((notebook.noteVersions??[]).some(old=>old.id===note.id&&known.complete.has(old.version)&&sameNoteContent(old,note)))
      add(note.id,note.version,true);
  }
  for(const id of deletions)evidence.delete(id);
  return evidence;
}

/** A version is known only through a complete displayed note, replacement, or successful write. */
export function acknowledgeVisibleNotes(state:AppSnapshot,task:Task,stage:ContextStage):void {
  stage.noteVersions=Object.fromEntries([...visibleNoteEvidence(state,task,stage)].filter(([,v])=>v.complete.size)
    .map(([id,v])=>[id,Math.max(...v.complete)]));
}

export function appendNoteUpdates(state:AppSnapshot,task:Task,stage:ContextStage,append:(entry:PromptEntry)=>void,
  rebuild:boolean,pendingNoteIds:ReadonlySet<string>=new Set()):void {
  const notebook=notebookWorkspace(state,state.sessions.find(s=>s.id===task.sessionId));
  if(!notebook)return;
  if(!rebuild){acknowledgeVisibleNotes(state,task,stage);return;}
  for(const note of notebook.workNotes){
    if(pendingNoteIds.has(note.id))continue;
    if(stage.noteVersions[note.id]===note.version)continue;
    append({id:`note:${note.id}:${note.version}`,category:'work_notes',lifecycle:'region',coverage:[],
      messages:[{role:'user',content:JSON.stringify({work_note:notePayload(note)})}]});
    stage.noteVersions[note.id]=note.version;
  }
}
