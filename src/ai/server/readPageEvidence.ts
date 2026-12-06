import { createHash } from 'node:crypto';
import type { AppSnapshot, ToolCallRecord } from '../domain';
import type { FrozenRead } from '../contextState';
import { decodeGraphReference, historicalGraphDecoder, translateGraphPayload } from './graphReferences';

type Row=Record<string,any>;
const row=(v:unknown):v is Row=>!!v&&typeof v==='object'&&!Array.isArray(v);
const key=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface ReadPageOrigin {
  pointerId:string;page:number;totalPages:number;kind:string;payloadHash:string;
  /** Hash of the actual stored (alias-encoded) page data at delivery time; immune to future canvas rebinds. */
  storedPayloadHash?:string;
  sourcesHash?:string;
  noteBinding?:FrozenRead['noteBinding'];
}
/** Provenance outlives cursor storage; only successful, actually returned pages are stamped. */
export function rememberPageOrigin(call:ToolCallRecord,read:FrozenRead,page:number):void {
  const origin:ReadPageOrigin={pointerId:read.id,page,totalPages:read.pages.length,kind:read.kind,
    payloadHash:key(read.pages[page-1]),sourcesHash:key(read.pageSources?.[page-1]??[]),...(read.noteBinding?{noteBinding:{...read.noteBinding}}:{})};
  call.readPageOrigins=[...new Map([...(call.readPageOrigins??[]),origin].map(o=>[`${o.pointerId}:${o.page}`,o])).values()];
}
/** Stamp the exact stored wire-data hash right after Runtime serializes scopedToolResult. */
export function stampStoredPageOrigins(call:ToolCallRecord):void {
  if(!call.readPageOrigins?.length)return;
  for(const page of returnedReadPages(call)){
    const origin=call.readPageOrigins.find(o=>o.pointerId===page.pointerId&&o.page===page.page);
    if(origin&&origin.totalPages===page.totalPages)origin.storedPayloadHash=key(page.data);
  }
}
export function returnedReadPages(call:ToolCallRecord):Row[]{
  const pages:Row[]=[];
  const visit=(r:unknown)=>{if(!row(r))return;
    if(['ok','partial'].includes(r.status)&&r.data!==undefined&&typeof r.pointerId==='string'&&Number.isInteger(r.page))pages.push(r);
    if(Array.isArray(r.results))r.results.forEach(visit);
  };
  try{visit(JSON.parse(call.result??'{}'));}catch{/* Unparseable bodies cannot supply evidence. */}
  return pages;
}
export function pageOrigin(state:AppSnapshot,call:ToolCallRecord,result:Row,visited=new Set<string>()):ReadPageOrigin|undefined {
  if(visited.has(call.id))return;visited.add(call.id);
  const task=state.tasks.find(t=>t.id===call.taskId);
  const session=task?state.sessions.find(s=>s.id===task.sessionId)
    :state.sessions.find(s=>state.workspaces.find(w=>w.id===s.workspaceId)?.snapshotIds.some(id=>state.snapshots.find(snap=>snap.id===id)?.sourceTaskIds.includes(call.taskId)));
  const canvasId=task?.canvasId??session?.canvasId,sessionId=task?.sessionId??session?.id;
  // Runtime.scopedToolResult encodes canvas IDs into short aliases inside stored call results,
  // while frozen pages store canonical raw IDs. Verify stored wire hash, exact raw bytes,
  // delivery-time historical decoding (immune to later canvas rebinds), or current decoding.
  const actualHash=key(result.data);
  let historicalDecodedHash:string|undefined;
  let currentDecodedHash:string|undefined;
  const matchesHash=(expected:string,storedExpected?:string)=>{
    if(storedExpected&&storedExpected===actualHash)return true;
    if(expected===actualHash)return true;
    if(!canvasId&&!sessionId)return false;
    historicalDecodedHash??=key(translateGraphPayload(result.data,historicalGraphDecoder(state,canvasId,sessionId,call.createdAt,call.sequence)));
    if(expected===historicalDecodedHash)return true;
    currentDecodedHash??=key(translateGraphPayload(result.data,ref=>decodeGraphReference(state,canvasId,sessionId,ref)));
    return expected===currentDecodedHash;
  };
  const saved=call.readPageOrigins?.find(o=>o.pointerId===result.pointerId&&o.page===result.page);
  if(saved)return matchesHash(saved.payloadHash,saved.storedPayloadHash)&&saved.totalPages===result.totalPages?saved:undefined;
  const read=state.workspaces.flatMap(w=>w.frozenReads??[]).find(r=>r.id===result.pointerId);
  if(read&&read.pages[result.page-1]&&matchesHash(key(read.pages[result.page-1])))return {
    pointerId:read.id,page:result.page,totalPages:read.pages.length,kind:read.kind,payloadHash:key(read.pages[result.page-1]),noteBinding:read.noteBinding};
  // Identity comes from returned rows, never from citations to other domains.
  const items=Array.isArray(result.data?.items)?result.data.items:[];
  const kind=items.length&&items.every((v:unknown)=>row(v)&&typeof v.noteId==='string')?'note'
    :items.length&&items.every((v:unknown)=>row(v)&&typeof v.artifactId==='string')?'artifact'
    :items.length&&items.every((v:unknown)=>row(v)&&typeof v.recordId==='string')?'history'
    :call.summaryOrigins?.some(o=>o.pointerId===result.pointerId)?'summary_tree'
    :call.canvasOrigins?.some(o=>o.pointerId===result.pointerId)||call.name.startsWith('graph_')?'graph_unknown':undefined;
  if(kind)return {pointerId:result.pointerId,page:result.page,totalPages:result.totalPages,kind,payloadHash:key(result.data)};
  // Pre-metadata cursors can still identify their domain through the original successful call.
  const source=call.frozenSourceCallId&&[...state.toolCalls,...state.snapshots.flatMap(s=>s.toolCalls??[])].find(c=>c.id===call.frozenSourceCallId);
  if(source)for(const first of returnedReadPages(source))if(first.pointerId===result.pointerId){
    const origin=pageOrigin(state,source,first,visited);
    if(origin)return {...origin,page:result.page,payloadHash:key(result.data),totalPages:result.totalPages};
  }
  if(call.name==='web_search'||call.name==='web_fetch')return {pointerId:result.pointerId,page:result.page,totalPages:result.totalPages,kind:call.name,payloadHash:key(result.data)};
}
/** Unknown legacy pages stay conservative; positively identified non-canvas pages are excluded. */
export function mayHaveCanvasPage(state:AppSnapshot,call:ToolCallRecord):boolean {
  const pages=returnedReadPages(call);
  return !pages.length||pages.some(p=>{const origin=pageOrigin(state,call,p);return !origin||origin.kind.startsWith('graph_');});
}
