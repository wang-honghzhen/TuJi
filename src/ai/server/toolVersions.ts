import type { AppSnapshot, ContextManifest, SourceRef, Task, ToolCallRecord } from '../domain';
import { makeVersionKey } from '../sources';
import { isFirstSessionStep } from '../sessionContext';
import { visibleNoteEvidence } from './noteFreshness';
import { requireValue } from './errors';
import { withoutToolVersions } from './toolVersionProtocol';
import { isReferenceHistoryEntry, referenceInheritedTaskIds } from './inheritedReadScope';
import { isArchiveReadCall } from './toolContextKinds';

/** Persisted on the submitted manifest, never added to messages or tools. */
export interface ToolVersionBindings {
  protocol:1;
  handoff:number|null;
  notes:Record<string,number>;
  reads:Record<string,string>;
  sources:SourceRef[];
  /** Index-only source versions (catalog/outline/inspection) usable for opening read tools, NEVER for granting body citations. */
  artifactVersions?: Array<{ id: string; version: number | string; versionKey?: string }>;
}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const validVersion=(v:unknown):v is string|number=>typeof v==='string'&&!!v||typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const kinds=new Set(['message','artifact','node','document','edge','note','snapshot']);
export const toolReadKey=(name:string,args:Record<string,unknown>)=>JSON.stringify([name,args.refId,args.field??null,args.start??null,args.end??null]);

function latestLocalAttachments(state: AppSnapshot, task: Task) {
  const latest = new Map<string, AppSnapshot['artifacts'][number]>();
  const temporary = state.sessions.find(session => session.id === task.sessionId)?.mode === 'temporary';
  for (const artifact of state.artifacts) {
    if (artifact.canvasId !== task.canvasId || artifact.status === 'deleted'
      || artifact.temporary && (!temporary || artifact.workspaceId !== task.workspaceId)) continue;
    const previous = latest.get(artifact.id);
    if (!previous || previous.version < artifact.version || previous.version === artifact.version
      && (previous.parseGeneration ?? 0) < (artifact.parseGeneration ?? 0)) latest.set(artifact.id, artifact);
  }
  return latest;
}

function matchesAttachmentVersion(source: Pick<SourceRef, 'version' | 'versionKey' | 'parseGeneration'>, file: AppSnapshot['artifacts'][number]): boolean {
  const generationFromKey = (key?: string) => Number(key?.match(/#g(\d+)$/)?.[1] ?? 0);
  const generation = file.parseGeneration ?? generationFromKey(file.versionKey);
  const key = file.versionKey ?? makeVersionKey(file.id, file.version, generation);
  return source.version === file.version && (!(source.versionKey || file.versionKey) || source.versionKey === key)
    && (source.parseGeneration ?? generationFromKey(source.versionKey)) === generation;
}

/** Read only host-owned structured envelopes. Never parse user prose, note text,
 * summary text or model-authored argument strings as a version declaration. */
export function captureToolVersions(state:AppSnapshot,task:Task,manifest:ContextManifest,decode:(id:string)=>string=v=>v):ToolVersionBindings{
  const versions:ToolVersionBindings={protocol:1,handoff:task.handoff?null:0,notes:{},reads:{},sources:[],artifactVersions:[]};
  const artVerKeys = new Set<string>();
  const addArtifactVersion = (id: string, version: number | string, versionKey?: string) => {
    const decoded = decode(id);
    const key = JSON.stringify([decoded, version, versionKey ?? null]);
    if (!artVerKeys.has(key)) {
      artVerKeys.add(key);
      versions.artifactVersions!.push({ id: decoded, version, ...(versionKey ? { versionKey } : {}) });
    }
  };
  const workspace=state.workspaces.find(w=>w.id===task.workspaceId)!;
  const refTaskIds=referenceInheritedTaskIds(state,workspace);
  const memories=state.snapshots.filter(s=>workspace.snapshotIds.includes(s.id)&&!s.revoked);
  const callsById=new Map([...state.toolCalls,...memories.flatMap(m=>m.toolCalls??[])].map(call=>[call.id,call]));
  const historicalCall=(call:ToolCallRecord|undefined)=>Boolean(call&&(refTaskIds.has(call.taskId)||isArchiveReadCall(call)));
  const progressSpans=new Map<string,Array<{start:number;end:number}>>();
  const archiveProgressFragments=new Map<string,{recordIds:string[];totalLength:number;parts:Map<number,string>}>();
  const sourceKeys=new Set<string>(),recordIds=new Set(manifest.items.flatMap(i=>i.derivedFrom));
  const addSource=(raw:unknown,historical=false)=>{
    if(!object(raw)||!kinds.has(String(raw.kind))||typeof raw.id!=='string'||!validVersion(raw.version))return;
    const source={kind:raw.kind,id:decode(raw.id),version:raw.version,
      ...(typeof raw.versionKey==='string'?{versionKey:raw.versionKey}:{}),
      ...(Number.isSafeInteger(raw.parseGeneration)?{parseGeneration:raw.parseGeneration}:{}),
      ...(Number.isSafeInteger(raw.start)&&Number.isSafeInteger(raw.end)?{start:raw.start,end:raw.end}:{}),
      ...(Number.isSafeInteger(raw.page)?{page:raw.page}:{}),
      ...(historical ? { tracking: 'historical' } : raw.tracking==='current'||raw.tracking==='historical'?{tracking:raw.tracking}:{})} as SourceRef;
    const key=JSON.stringify(source);if(!sourceKeys.has(key)){sourceKeys.add(key);versions.sources.push(source);}
  };
  const visit=(value:unknown,historical=false,activePointerId?:string):void=>{
    if(Array.isArray(value)){value.forEach(item=>visit(item,historical,activePointerId));return;}
    if(!object(value))return;
    historical ||= value.historicalReferenceOnly === true || value.kind === 'task_archive';
    const capture = (source: unknown) => addSource(source, historical || object(source) && source.kind === 'artifact');
    const pointerId=typeof value.pointerId==="string"?decode(value.pointerId):activePointerId;
    if(Array.isArray(value.sources))value.sources.forEach(capture);
    if(Array.isArray(value.sourceRefs))value.sourceRefs.forEach(capture);
    // Separate index-only source metadata (catalog, outline cache, inspection) from body-granting citations!
    if (value.grantsBodyCitation === false || value.representation === 'index' || value.representation === 'index_only'
      || value.kind === 'attachment_catalog' || value.kind === 'source_inspection') {
      const sid = typeof value.sourceId === 'string' ? value.sourceId : typeof value.artifactId === 'string' ? value.artifactId : undefined;
      if (sid && validVersion(value.version)) addArtifactVersion(sid, value.version, typeof value.versionKey === 'string' ? value.versionKey : undefined);
      if (Array.isArray(value.items)) {
        for (const item of value.items) {
          if (!object(item)) continue;
          const itemSid = typeof item.sourceId === 'string' ? item.sourceId : typeof item.artifactId === 'string' ? item.artifactId : undefined;
          if (itemSid && validVersion(item.version)) addArtifactVersion(itemSid, item.version, typeof item.versionKey === 'string' ? item.versionKey : undefined);
        }
      }
      return;
    }
    if (object(value.attachmentCatalog) && Array.isArray(value.attachmentCatalog.items)) {
      for (const item of value.attachmentCatalog.items) {
        if (!object(item)) continue;
        const itemSid = typeof item.sourceId === 'string' ? item.sourceId : typeof item.artifactId === 'string' ? item.artifactId : undefined;
        if (itemSid && validVersion(item.version)) addArtifactVersion(itemSid, item.version, typeof item.versionKey === 'string' ? item.versionKey : undefined);
      }
      return;
    }
    if (object(value.sourceOutlineCache) && Array.isArray(value.sourceOutlineCache.items)) {
      for (const item of value.sourceOutlineCache.items) {
        if (!object(item)) continue;
        const itemSid = typeof item.sourceId === 'string' ? item.sourceId : typeof item.artifactId === 'string' ? item.artifactId : undefined;
        if (itemSid && validVersion(item.version)) addArtifactVersion(itemSid, item.version, typeof item.versionKey === 'string' ? item.versionKey : undefined);
      }
      return;
    }
    if (object(value.source_state_update) && Array.isArray(value.source_state_update.updated)) {
      for (const item of value.source_state_update.updated) {
        if (!object(item)) continue;
        const itemSid = typeof item.sourceId === 'string' ? item.sourceId : typeof item.artifactId === 'string' ? item.artifactId : undefined;
        if (itemSid && validVersion(item.version)) addArtifactVersion(itemSid, item.version, typeof item.versionKey === 'string' ? item.versionKey : undefined);
      }
      return;
    }
    if (object(value.attachmentText) && typeof value.attachmentText.artifactId === 'string' && validVersion(value.attachmentText.version)) {
      const artText = value.attachmentText;
      const artId = artText.artifactId as string;
      const artVer = artText.version as number | string;
      const vk = typeof artText.versionKey === 'string' ? artText.versionKey : undefined;
      addArtifactVersion(artId, artVer, vk);
      if (Array.isArray(artText.chunks)) {
        for (const ch of artText.chunks) {
          if (object(ch) && Number.isSafeInteger(ch.start) && Number.isSafeInteger(ch.end) && (ch.end as number) > (ch.start as number)) {
            capture({ kind: 'artifact', id: artId, version: artVer, ...(vk ? { versionKey: vk } : {}), start: ch.start as number, end: ch.end as number, ...(Number.isSafeInteger(ch.page) ? { page: ch.page as number } : {}), tracking: 'historical' });
          }
        }
      }
      return;
    }
    // Delivered text/search rows carry explicit chunk ranges; never treat bare index metadata as body citation.
    if (typeof value.artifactId === 'string' && validVersion(value.version)) {
      const vk = typeof value.versionKey === 'string' ? value.versionKey : undefined;
      addArtifactVersion(value.artifactId, value.version, vk);
      if (Number.isSafeInteger(value.start) && Number.isSafeInteger(value.end)) {
        capture({ kind: 'artifact', id: value.artifactId, version: value.version, ...(vk ? { versionKey: vk } : {}), start: value.start, end: value.end, ...(Number.isSafeInteger(value.page) ? { page: value.page } : {}), tracking: 'historical' });
      }
    }
    // Recover a large checkpoint by its immutable host record and exact spans.
    // Literal text is compared, never interpreted as a version declaration.
    if(typeof value.recordId==='string'&&typeof value.content==='string'&&typeof value.start==='number'&&typeof value.end==='number'){
      const id=decode(value.recordId),progress=workspace.progressEvents?.find(p=>p.id===id&&p.taskId===task.id);
      if(progress&&JSON.stringify({progress:progress.text,version:progress.version}).slice(value.start,value.end)===value.content){
        const spans=progressSpans.get(id)??[];spans.push({start:value.start,end:value.end});progressSpans.set(id,spans);
      }
    }
    // Recover a paginated task_archive progress record (item-level or whole-page fragment)
    // only when every JSON fragment for the same pointer and path has been delivered with zero gaps.
    if(typeof value.serializedResult==='string'&&object(value.resultFragment)
      &&value.resultFragment.encoding==='json'&&Array.isArray(value.resultFragment.path)
      &&Number.isSafeInteger(value.resultFragment.offset)&&Number.isSafeInteger(value.resultFragment.totalLength)){
      const candidateIds=typeof value.recordId==='string'?[decode(value.recordId)]
        :value.kind==='task_archive'&&Array.isArray(value.recordIds)?value.recordIds.filter((x):x is string=>typeof x==='string').map(x=>decode(x)):[];
      const matchingIds=candidateIds.filter(id=>workspace.progressEvents?.some(p=>p.id===id&&p.taskId===task.id));
      if(matchingIds.length){
        const fragKey=JSON.stringify([pointerId??'',matchingIds,value.resultFragment.path,value.resultFragment.totalLength]);
        const group=archiveProgressFragments.get(fragKey)??{recordIds:matchingIds,totalLength:Number(value.resultFragment.totalLength),parts:new Map()};
        group.parts.set(Number(value.resultFragment.offset),value.serializedResult);
        archiveProgressFragments.set(fragKey,group);
      }
    }
    const note=object(value.work_note)?value.work_note:undefined;
    if(note&&typeof note.noteId==='string'&&typeof note.version==='number'){
      const id=decode(note.noteId);
      if(!historical)versions.notes[id]=Math.max(versions.notes[id]??0,note.version);
      capture({kind:'note',id,version:note.version});
    }
    if(object(value.active_progress)&&decode(String(value.active_progress.taskId))===task.id&&Number.isSafeInteger(value.active_progress.version))
      versions.handoff=Number(value.active_progress.version);
    const taskProgress = object(value.task_progress) ? value.task_progress : value;
    if (typeof taskProgress.recordId === 'string' && taskProgress.content !== undefined && !taskProgress.bodyOmitted) {
      const progress = workspace.progressEvents?.find(p => p.id === decode(String(taskProgress.recordId)) && p.taskId === task.id);
      const content = typeof taskProgress.content === 'string' ? taskProgress.content : JSON.stringify(taskProgress.content);
      if (progress && content === JSON.stringify({ progress: progress.text, version: progress.version }))
        versions.handoff = Math.max(versions.handoff ?? 0, progress.version);
    }
    // Never inspect opaque table rows or free-form user prose for host evidence declarations.
    for(const [key,item] of Object.entries(value))if(!['arguments','text','content','summary','newContent','newSummary','opaqueRows'].includes(key))visit(item,historical,pointerId);
  };
  const stage=manifest.stageDraft;
  if(stage){
    const inheritedSummaries=new Map([...memories.flatMap(memory=>memory.summaries??[]),...workspace.summaries??[]]
      .map(summary=>[`summary:${summary.id}:${summary.version}`,summary]));
    for(const entry of stage.entries){
      entry.coverage.forEach(c=>recordIds.add(c.recordId));
      if(entry.category==='current_request')continue;
      const referenceOnly=isReferenceHistoryEntry(entry,refTaskIds);
      if(referenceOnly&&entry.representation==='summary')for(const source of inheritedSummaries.get(entry.id)?.sourceRefs??[])addSource(source,true);
      const stepCalls=entry.coverage.flatMap(span=>callsById.get(span.recordId)??[]);
      for(const message of entry.messages)if(message.role!=='assistant'&&message.role!=='system'){
        try{
          const value=JSON.parse(message.content);
          const recordId=value?.historical_material?.recordId;
          const call=message.role==='tool' ? stepCalls.find(c=>c.providerCallId===message.toolCallId)
            : typeof recordId==='string'?callsById.get(decode(recordId)):undefined;
          visit(value,referenceOnly||historicalCall(call));
        }catch{/* Literal content is not a binding. */}
      }
    }
    for(const [id,evidence] of visibleNoteEvidence(state,task,stage))if(evidence.complete.size)
      versions.notes[id]=Math.max(...evidence.complete);
  }else{
    for(const item of manifest.items){
      const historical=Boolean(item.historyTaskId&&refTaskIds.has(item.historyTaskId))||item.derivedFrom.some(id=>historicalCall(callsById.get(id)));
      item.sourceRefs.forEach(source=>addSource(source,historical));
      if(['rules','application','mode','tools','current_request'].includes(item.category))continue;
      try{
        const value=JSON.parse(item.text);
        if(item.category==='current_trajectory'&&value?.handoff===task.handoff?.text)versions.handoff=task.handoff?.version??0;
        visit(value,historical);
      }catch{/* Original prose cannot grant a binding. */}
      if(!historical&&item.section==='work_notes')for(const source of item.sourceRefs)if(source.kind==='note'&&typeof source.version==='number')
        versions.notes[source.id]=Math.max(versions.notes[source.id]??0,source.version);
    }
  }
  for(const [id,spans] of progressSpans){
    const progress=workspace.progressEvents!.find(p=>p.id===id)!;let end=0;
    for(const span of spans.sort((a,b)=>a.start-b.start)){if(span.start>end)break;end=Math.max(end,span.end);}
    if(end===JSON.stringify({progress:progress.text,version:progress.version}).length)
      versions.handoff=Math.max(versions.handoff??0,progress.version);
  }
  for(const group of archiveProgressFragments.values()){
    let assembled='';let valid=true;
    for(const [offset,part] of [...group.parts].sort((a,b)=>a[0]-b[0])){
      if(offset!==assembled.length){valid=false;break;}
      assembled+=part;
    }
    if(!valid||assembled.length!==group.totalLength)continue;
    try{
      const parsed:unknown=JSON.parse(assembled);
      if(!object(parsed))continue;
      const rows=Array.isArray(parsed.items)?parsed.items.filter(object):[parsed];
      for(const row of rows){
        if(row.bodyOmitted||row.content===undefined)continue;
        const rowId=typeof row.recordId==='string'?decode(row.recordId):group.recordIds.length===1?group.recordIds[0]:undefined;
        if(!rowId||!group.recordIds.includes(rowId))continue;
        const progress=workspace.progressEvents?.find(p=>p.id===rowId&&p.taskId===task.id);
        if(!progress)continue;
        const content=typeof row.content==='string'?row.content:JSON.stringify(row.content);
        if(content===JSON.stringify({progress:progress.text,version:progress.version}))
          versions.handoff=Math.max(versions.handoff??0,progress.version);
      }
    }catch{/* Incomplete or corrupted fragments cannot grant a version binding. */}
  }
  const visibleCalls=new Set([...manifest.readBodyResultIds??[],...recordIds]);
  const calls=[...callsById.values()].filter(c=>visibleCalls.has(c.id)&&c.status==='completed')
    .sort((a,b)=>(a.sequence??0)-(b.sequence??0));
  const deliveredBodies=new Set(manifest.readBodyResultIds);
  const localTaskIds=new Set([task.id,...state.tasks.filter(t=>t.workspaceId===task.workspaceId).map(t=>t.id)]);
  const exactFork = workspace.promptFork?.reused === true && workspace.inheritanceStatus?.reused !== false
    && (!manifest.contextMetrics?.rebuildReason || !isFirstSessionStep(state,task));
  let liveAttachments:ReturnType<typeof latestLocalAttachments>|undefined;
  for(const call of calls)for(const source of call.resultSources??[]){
    const historical=historicalCall(call);
    addSource(source,historical||source.kind==='artifact');
    if(historical||source.kind!=='artifact'||!localTaskIds.has(call.taskId)&&!exactFork||!deliveredBodies.has(call.id)
      ||!call.attachmentRead||call.attachmentRead.representation==='index')continue;
    const live=(liveAttachments??=latestLocalAttachments(state,task)).get(source.id);
    if(live&&matchesAttachmentVersion(source,live))addSource({...source,tracking:'current'});
  }
  for(const message of [...state.messages,...memories.flatMap(m=>m.messages)])if(recordIds.has(message.id)||message.id===task.rootUserMessageId)
    addSource({kind:'message',id:message.id,version:message.version},refTaskIds.has(message.taskId));
  // These are complete versions actually displayed in the current input. They
  // outrank older retained provenance, never a newer background database row.
  for(const source of [...manifest.canvasSources??[],...manifest.currentSources??[]]){
    // A private summary-field digest cannot version a public whole-object citation.
    if('summaryField' in source)continue;
    const key=JSON.stringify(source);if(sourceKeys.has(key))versions.sources=versions.sources.filter(s=>JSON.stringify(s)!==key);
    sourceKeys.delete(key);addSource(source);
  }
  for(const [id,version] of Object.entries(versions.notes))addSource({kind:'note',id,version});
  // A confirmed current navigation field can refresh its old entry regardless of
  // the order of cached messages. It cannot open a body reader or cite a node.
  return versions;
}

const recovery=(name:string,id?:string)=>name==='workspace_update_handoff'
  ?{nextAction:'review_latest_progress_before_retry',...(id?{readWith:{tool:'context_restore_records',arguments:{recordIds:[id]}}}:{}),
    instruction:'核对最新任务笔记与后续实际结果后，重试追加仍需记录的内容，无需重写此前笔记。追加失败不撤销此前核验；版本由系统维护，无需填写。'}
  :name.startsWith('workspace_')?{nextAction:'read_latest_note_before_retry',...(id
    ?{readWith:{tool:'workspace_read_work_note',arguments:{noteId:id}}}:{})}
  :{nextAction:'reread_current_object',...(id?{readWith:{tool:'graph_read',arguments:{refs:[id]}}}:{})};

/** Return a private execution copy. The recorded model arguments stay version-free. */
export function bindToolVersions(state:AppSnapshot,task:Task,call:ToolCallRecord,input:Record<string,unknown>):Record<string,unknown>{
  const manifest=state.contextManifests.find(m=>m.taskId===task.id&&m.stepId===call.stepId);
  const captured=manifest?.toolVersions;
  // Older queued calls retain their original explicit preconditions. They must
  // never be silently rebound to whatever is latest when the process restarts.
  if(!captured)return input;
  if(call.name.startsWith("graph_"))return input;
  const args=withoutToolVersions(call.name,input);
  const sourceIdArg = typeof args.sourceId === 'string' ? args.sourceId : typeof args.artifactId === 'string' ? args.artifactId : undefined;
  if(['workspace_read_artifact','workspace_view_artifact','workspace_search_artifacts','workspace_read_source','workspace_view_source','workspace_inspect_source','workspace_search_sources','workspace_query_table'].includes(call.name)&&sourceIdArg){
    const allArtifactRefs = [
      ...(captured.artifactVersions ?? []),
      ...captured.sources.filter(s => s.kind === 'artifact'),
    ];
    const matching = allArtifactRefs.filter(s => s.id === sourceIdArg);
    const requestedVersionKey = typeof args.versionKey === 'string' ? args.versionKey : undefined;
    if (requestedVersionKey) {
      const exact = matching.find(s => s.versionKey === requestedVersionKey);
      if (exact) args.version = exact.version;
    } else if (matching.length) {
      const live = latestLocalAttachments(state,task).get(sourceIdArg);
      const choice = live ? matching.find(s=>matchesAttachmentVersion(s,live)) : matching.at(-1);
      // If the visible versions are all older than the canvas file, use the
      // reader's default latest version. Historical reads can name a versionKey.
      if(choice){
        args.version=choice.version;
        if(choice.versionKey)args.versionKey=choice.versionKey;
      }
    } else if (['workspace_read_artifact','workspace_view_artifact','workspace_search_artifacts'].includes(call.name)) {
      // Legacy artifact tools require visible catalog binding unless source exists directly in canvas library.
      const canvasMatch = state.artifacts.find(a => a.id === sourceIdArg && !a.temporary && a.canvasId === task.canvasId && a.status !== 'deleted');
      if (canvasMatch) args.version = canvasMatch.version;
      else requireValue(false,'附件缺少本次可见的版本入口，请先读取资料清单','VERSION_BINDING_REQUIRED');
    }
  }
  const bindNumber=(value:number|undefined|null,key:string,id?:string)=>{
    requireValue(typeof value==='number','本次请求未包含可用的写入依据，请先核对最新记录。','VERSION_BINDING_REQUIRED',
      {executed:false,...recovery(call.name,id)});args[key]=value;
  };
  if(call.name==='workspace_update_handoff'){
    const latestProgress=state.workspaces.find(w=>w.id===task.workspaceId)?.progressEvents
      ?.filter(p=>p.taskId===task.id&&p.version===(task.handoff?.version??0)).at(-1)?.id;
    bindNumber(captured.handoff,'expectedVersion',latestProgress);
  }
  if(call.name==='workspace_update_work_notes'){
    if(typeof args.noteId==='string')bindNumber(captured.notes[args.noteId],'expectedVersion',args.noteId);
    if(Array.isArray(args.archiveNoteIds)&&args.archiveNoteIds.length){
      const expectedArchiveVersions:Record<string,number>={};
      for(const targetId of args.archiveNoteIds){
        if(typeof targetId!=='string')continue;
        const ver=captured.notes[targetId];
        requireValue(typeof ver==='number','待归档笔记缺少本次请求中的可见版本依据，请先读取或核对后再归档。','VERSION_BINDING_REQUIRED',
          {executed:false,...recovery(call.name,targetId)});
        expectedArchiveVersions[targetId]=ver;
      }
      args.expectedArchiveVersions=expectedArchiveVersions;
    }
  }
  if(call.name==='workspace_archive_work_notes'&&Array.isArray(args.noteIds)){
    const expectedArchiveVersions:Record<string,number>={};
    for(const targetId of args.noteIds){
      if(typeof targetId!=='string')continue;
      const ver=captured.notes[targetId];
      requireValue(typeof ver==='number','待归档笔记缺少本次请求中的可见版本依据，请先读取或核对后再归档。','VERSION_BINDING_REQUIRED',
        {executed:false,...recovery(call.name,targetId)});
      expectedArchiveVersions[targetId]=ver;
    }
    args.expectedArchiveVersions=expectedArchiveVersions;
  }
  let liveAttachments: ReturnType<typeof latestLocalAttachments> | undefined;
  if(call.name!=='workspace_update_work_notes'&&Array.isArray(args.sourceRefs))args.sourceRefs=args.sourceRefs.map(raw=>{
    const ref=raw as SourceRef;
    const wantsHistorical=ref.tracking==='historical'||(ref.tracking!=='current'&&['message','snapshot'].includes(ref.kind));
    const matching=captured.sources.filter(s=>s.kind===ref.kind&&s.id===ref.id
      &&(ref.versionKey===undefined||ref.versionKey===s.versionKey||ref.kind!=='artifact'&&s.versionKey===undefined)
      &&(ref.page===undefined||s.page===undefined||ref.page===s.page)
      &&(ref.kind==='artifact' && ref.start!==undefined
        ? s.start!==undefined&&s.end!==undefined&&ref.start>=s.start&&ref.end!==undefined&&ref.end<=s.end
        : (s.start===undefined||ref.start!==undefined&&ref.end!==undefined&&ref.start>=s.start&&ref.end<=s.end!)));
    let candidates=wantsHistorical?matching:matching.filter(source=>source.tracking!=='historical');
    if(ref.kind==='artifact'&&!wantsHistorical&&candidates.length){
      const live=(liveAttachments??=latestLocalAttachments(state,task)).get(ref.id);
      candidates=candidates.filter(source=>source.tracking==='current'&&live&&matchesAttachmentVersion(source,live));
      requireValue(candidates.length,'资料已更新或当前版本不可用，请重新读取最新正文后再引用。',
        'SOURCE_VERSION_UNAVAILABLE',{executed:false,sourceId:ref.id});
    }
    requireValue(candidates.length,matching.length?'仅有历史参考版本，请先重新读取当前对象或资料后再以当前引用提交。'
      :'来源正文或对应片段没有出现在本次可用证据中，请先读取来源正文再引用。','SOURCE_VERSION_UNAVAILABLE',{executed:false,sourceId:ref.id});
    requireValue(!wantsHistorical||new Set(candidates.map(s=>s.versionKey??String(s.version))).size===1,
      '同一对象存在多个历史版本，请改用对应历史记录或快照引用。','SOURCE_VERSION_AMBIGUOUS',{executed:false,sourceId:ref.id});
    const chosen = candidates.at(-1)!;
    return {...ref,version:chosen.version,...(chosen.versionKey?{versionKey:chosen.versionKey}:{}),
      ...(chosen.parseGeneration!==undefined?{parseGeneration:chosen.parseGeneration}:{})};
  });
  return args;
}
