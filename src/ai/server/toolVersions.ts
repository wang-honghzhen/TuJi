import type { AppSnapshot, ContextManifest, SourceRef, Task, ToolCallRecord } from '../domain';
import { visibleNoteEvidence } from './noteFreshness';
import { requireValue } from './errors';
import { withoutToolVersions } from './toolVersionProtocol';
import { graphFieldVersion } from './graphReadTables';
import { translateGraphPayload } from './graphReferences';
import { canvasKey } from './canvasReadEvidence';
import { isNavigationScope } from './graphQueries';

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
  const progressSpans=new Map<string,Array<{start:number;end:number}>>();
  const archiveProgressFragments=new Map<string,{recordIds:string[];totalLength:number;parts:Map<number,string>}>();
  const bodyReadKeys=new Map<string,Set<string>>();
  const navigationPages=new Map<string,Map<string,string>>();
  for(const observation of manifest.canvasChecks??[]){
    const {canvasPage,graphQuery}=observation;
    if(!canvasPage||observation.evidenceUnknown||observation.canvasId!==task.canvasId
      ||graphQuery?.tool!=='graph_search'||!isNavigationScope(graphQuery.arguments.scope))continue;
    const fields=new Map<string,string>();
    for(const {refId,field,start,version} of observation.canvasFacts??[])
      if(start===undefined&&(field==='name'||field==='path'))fields.set(toolReadKey('graph_read_object_field',{refId,field}),version);
    navigationPages.set(JSON.stringify([canvasPage.pointerId,canvasPage.page]),fields);
  }
  const navigationFields=new Map<string,string>();
  const sourceKeys=new Set<string>(),recordIds=new Set(manifest.items.flatMap(i=>i.derivedFrom));
    const addSource=(raw:unknown)=>{
    if(!object(raw)||!kinds.has(String(raw.kind))||typeof raw.id!=='string'||!validVersion(raw.version))return;
    const source={kind:raw.kind,id:decode(raw.id),version:raw.version,
      ...(typeof raw.versionKey==='string'?{versionKey:raw.versionKey}:{}),
      ...(Number.isSafeInteger(raw.parseGeneration)?{parseGeneration:raw.parseGeneration}:{}),
      ...(Number.isSafeInteger(raw.start)&&Number.isSafeInteger(raw.end)?{start:raw.start,end:raw.end}:{}),
      ...(Number.isSafeInteger(raw.page)?{page:raw.page}:{}),
      ...(raw.tracking==='current'||raw.tracking==='historical'?{tracking:raw.tracking}:{})} as SourceRef;
    const key=JSON.stringify(source);if(!sourceKeys.has(key)){sourceKeys.add(key);versions.sources.push(source);}
  };
  const rememberRead=(name:string,args:Record<string,unknown>)=>{
    const version=args.expectedVersion??args.expectedRelationVersion;
    if(typeof args.refId==='string'&&typeof version==='string'){
      const id=decode(args.refId),key=toolReadKey(name,{...args,refId:id});versions.reads[key]=version;
      if(name==='graph_read_node_content'&&args.field===undefined){
        const keys=bodyReadKeys.get(id)??new Set<string>();keys.add(key);bodyReadKeys.set(id,keys);
      }
    }
  };
  const visit=(value:unknown,readSources=new Map<string,string>(),activePointerId?:string):void=>{
    if(Array.isArray(value)){value.forEach(item=>visit(item,readSources,activePointerId));return;}
    if(!object(value))return;
    const pointerId=typeof value.pointerId==='string'?decode(value.pointerId):activePointerId;
    if(Array.isArray(value.sources))value.sources.forEach(addSource);
    if(Array.isArray(value.sourceRefs))value.sourceRefs.forEach(addSource);
    if(['ok','partial'].includes(String(value.status))&&object(value.data)&&Array.isArray(value.sources)){
      readSources=new Map();
      for(const source of value.sources)if(object(source)&&['node','document'].includes(String(source.kind))&&typeof source.id==='string'&&typeof source.version==='string'){
        const id=decode(source.id);readSources.set(id,source.version);
      }
      if(value.data.kind==='graph_search'&&value.data.output==='cards'&&typeof value.pointerId==='string'&&Array.isArray(value.data.items)){
        const observed=navigationPages.get(JSON.stringify([decode(value.pointerId),value.page]));
        if(observed)for(const card of value.data.items){
          if(!object(card)||typeof card.refId!=='string')continue;
          const refId=decode(card.refId);
          for(const field of ['name','path'] as const){
            if(card[field]===undefined||card[`${field}ReadWith`])continue;
            const data=translateGraphPayload(card[field],decode);
            const key=toolReadKey('graph_read_object_field',{refId,field});
            if(observed.get(key)===canvasKey(data))navigationFields.set(key,graphFieldVersion(refId,field,data));
          }
        }
      }
    }
    if(typeof value.refId==='string'){
      const id=decode(value.refId),version=readSources.get(id);
      if(version && typeof value.content==='string' && (value.field===undefined||value.field==='content')){
        const text=value.content,start=typeof value.start==='number'?value.start:0,total=typeof value.contentLength==='number'?value.contentLength:text.length;
        for(const key of bodyReadKeys.get(id)??[]){
          const [, , , from,to]=JSON.parse(key);
          if(from===null && start===0&&text.length===total)versions.reads[key]=graphFieldVersion(id,'content',text);
          else if(typeof from==='number'&&typeof to==='number'&&from>=start&&to<=start+text.length)
            versions.reads[key]=canvasKey([total,text.slice(from-start,to-start)]);
        }
      }
      // Complete replacement fields supersede an older truncated-field entry.
      // Hash the delivered value, never an unobserved live database field.
      if(version)for(const field of ['name','path','design']){
        const key=toolReadKey('graph_read_object_field',{refId:id,field});
        if(versions.reads[key]&&value[field]!==undefined&&!value[`${field}ReadWith`])
          versions.reads[key]=graphFieldVersion(id,field,translateGraphPayload(value[field],decode));
      }
    }
    if(typeof value.tool==='string'&&object(value.arguments))rememberRead(value.tool,value.arguments);
    if(typeof value.refId==='string'&&object(value.relations)&&typeof value.relations.version==='string')
      rememberRead('graph_read_node_edges',{refId:value.refId,expectedRelationVersion:value.relations.version});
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
            addSource({ kind: 'artifact', id: artId, version: artVer, ...(vk ? { versionKey: vk } : {}), start: ch.start as number, end: ch.end as number, ...(Number.isSafeInteger(ch.page) ? { page: ch.page as number } : {}), tracking: 'historical' });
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
        addSource({ kind: 'artifact', id: value.artifactId, version: value.version, ...(vk ? { versionKey: vk } : {}), start: value.start, end: value.end, ...(Number.isSafeInteger(value.page) ? { page: value.page } : {}) });
      }
    }
    // A conflict receipt offers a new read target, not evidence that its body
    // was read. Bind that recovery entry without advancing write dependencies.
    if(value.status==='error'&&value.code==='VERSION_CONFLICT'&&object(value.details)&&Array.isArray(value.details.conflicts))
      for(const conflict of value.details.conflicts)if(object(conflict)&&typeof conflict.refId==='string'){
        const version=conflict.currentRelationVersion??(conflict.dependency==='incident_edges'?conflict.currentVersion:undefined);
        if(typeof version==='string')rememberRead('graph_read_node_edges',{refId:conflict.refId,expectedRelationVersion:version});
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
      const id=decode(note.noteId);versions.notes[id]=Math.max(versions.notes[id]??0,note.version);
      addSource({kind:'note',id,version:note.version});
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
    for(const [key,item] of Object.entries(value))if(!['arguments','text','content','summary','newContent','newSummary','opaqueRows'].includes(key))visit(item,readSources,pointerId);
  };
  const stage=manifest.stageDraft;
  if(stage){
    for(const entry of stage.entries){
      entry.coverage.forEach(c=>recordIds.add(c.recordId));
      if(entry.category==='current_request')continue;
      for(const message of entry.messages)if(message.role!=='assistant'&&message.role!=='system'){
        try{visit(JSON.parse(message.content));}catch{/* Literal content is not a binding. */}
      }
    }
    for(const [id,evidence] of visibleNoteEvidence(state,task,stage))if(evidence.complete.size)
      versions.notes[id]=Math.max(...evidence.complete);
  }else{
    for(const item of manifest.items){
      item.sourceRefs.forEach(addSource);
      if(['rules','application','mode','tools','current_request'].includes(item.category))continue;
      try{
        const value=JSON.parse(item.text);
        if(item.category==='current_trajectory'&&value?.handoff===task.handoff?.text)versions.handoff=task.handoff?.version??0;
        visit(value);
      }catch{/* Original prose cannot grant a binding. */}
      if(item.section==='work_notes')for(const source of item.sourceRefs)if(source.kind==='note'&&typeof source.version==='number')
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
  const memories=state.snapshots.filter(s=>workspace.snapshotIds.includes(s.id)&&!s.revoked);
  const visibleCalls=new Set([...manifest.readBodyResultIds??[],...recordIds]);
  const calls=[...state.toolCalls,...memories.flatMap(m=>m.toolCalls??[])].filter(c=>visibleCalls.has(c.id)&&c.status==='completed')
    .sort((a,b)=>(a.sequence??0)-(b.sequence??0));
  for(const call of calls)(call.resultSources??[]).forEach(addSource);
  for(const message of [...state.messages,...memories.flatMap(m=>m.messages)])if(recordIds.has(message.id)||message.id===task.rootUserMessageId)
    addSource({kind:'message',id:message.id,version:message.version});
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
  for(const [key,version] of navigationFields)if(versions.reads[key])versions.reads[key]=version;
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
  const args=withoutToolVersions(call.name,input);
  const sourceIdArg = typeof args.sourceId === 'string' ? args.sourceId : typeof args.artifactId === 'string' ? args.artifactId : undefined;
  if(['workspace_read_artifact','workspace_view_artifact','workspace_search_artifacts','workspace_read_source','workspace_view_source','workspace_inspect_source','workspace_search_sources','workspace_query_table'].includes(call.name)&&sourceIdArg){
    const allArtifactRefs = [
      ...(captured.artifactVersions ?? []),
      ...captured.sources.filter(s => s.kind === 'artifact').map(s => ({ id: s.id, version: s.version, versionKey: s.versionKey })),
    ];
    const matching = allArtifactRefs.filter(s => s.id === sourceIdArg);
    const requestedVersionKey = typeof args.versionKey === 'string' ? args.versionKey : undefined;
    if (requestedVersionKey) {
      const exact = matching.find(s => s.versionKey === requestedVersionKey);
      if (exact) args.version = exact.version;
    } else if (matching.length) {
      const distinctKeys = [...new Set(matching.map(s => s.versionKey ?? String(s.version)))];
      if (distinctKeys.length === 1) {
        args.version = matching[0].version;
        if (matching[0].versionKey && args.versionKey === undefined) args.versionKey = matching[0].versionKey;
      } else {
        args.version = matching.at(-1)!.version;
        if (matching.at(-1)!.versionKey && args.versionKey === undefined) args.versionKey = matching.at(-1)!.versionKey;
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
  if(args.current!==true&&['graph_read_node_content','graph_read_directory_content','graph_read_object_field'].includes(call.name)){
    const exact=captured.reads[toolReadKey(call.name,args)];
    let version:string|undefined=exact;
    if(!version&&call.name==='graph_read_node_content'&&(args.start!==undefined||args.end!==undefined)){
      version=captured.reads[toolReadKey(call.name,{refId:args.refId})];
      version??=captured.sources.filter(s=>s.kind==='node'&&s.id===args.refId).at(-1)?.version as string|undefined;
      requireValue(typeof version==='string','该正文范围缺少已知版本；需要当前范围时可另开快照。','VERSION_BINDING_REQUIRED',
        {executed:false,nextAction:'read_current_range',readWith:{tool:call.name,arguments:{...args,current:true}}});
    }
    if(version)args.expectedVersion=version;
  }
  if(call.name==='graph_read_node_edges'&&args.current!==true){
    const bind=(row:Record<string,unknown>)=>{
      const version=captured.reads[toolReadKey(call.name,row)];return {...row,...(version?{expectedRelationVersion:version}:{})};
    };
    if(Array.isArray(args.requests))args.requests=args.requests.map(row=>bind(row as Record<string,unknown>));
    else Object.assign(args,bind(args));
  }
  if(Array.isArray(args.sourceRefs))args.sourceRefs=args.sourceRefs.map(raw=>{
    const ref=raw as SourceRef;
    const candidates=captured.sources.filter(s=>s.kind===ref.kind&&s.id===ref.id
      &&(ref.versionKey===undefined||s.versionKey===undefined||ref.versionKey===s.versionKey)
      &&(ref.page===undefined||s.page===undefined||ref.page===s.page)
      &&(ref.kind==='artifact' && ref.start!==undefined
        ? s.start!==undefined&&s.end!==undefined&&ref.start>=s.start&&ref.end!==undefined&&ref.end<=s.end
        : (s.start===undefined||ref.start!==undefined&&ref.end!==undefined&&ref.start>=s.start&&ref.end<=s.end!)));
    requireValue(candidates.length,'来源正文或对应片段没有出现在本次可用证据中，请先读取来源正文再引用。','SOURCE_VERSION_UNAVAILABLE',{executed:false,sourceId:ref.id});
    requireValue(ref.tracking!=='historical'||new Set(candidates.map(s=>s.versionKey??String(s.version))).size===1,
      '同一对象存在多个历史版本，请改用对应历史记录或快照引用。','SOURCE_VERSION_AMBIGUOUS',{executed:false,sourceId:ref.id});
    const chosen = candidates.at(-1)!;
    return {...ref,version:chosen.version,...(chosen.versionKey?{versionKey:chosen.versionKey}:{})};
  });
  return args;
}
