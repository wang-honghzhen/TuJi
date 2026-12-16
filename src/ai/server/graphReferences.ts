import type { AgentGraphReferences, AppSnapshot } from '../domain';
import type { GraphState } from '@/v3/types';
import { graphIdentities } from '@/v3/ids';
import { requireValue } from './errors';
import { canvasMemberIds } from '../canvasScope';
import { transactionFor } from './repositoryTransaction';

const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Canvas identities keep one table per canvas; every other kind lives in a per-session table. */
const CANVAS_PREFIXES = ['n', 'd', 'e', 'r', 'f', 'h'] as const;
const PREFIXES = ['n', 'd', 'e', 'r', 'f', 'w', 's', 'm', 't', 'c', 'p', 'g', 'o', 'h', 'k'] as const;
export type ReferencePrefix = typeof PREFIXES[number];
const pattern = new RegExp(`^[${PREFIXES.join('')}][1-9]\\d*$`);
const compoundPattern = /^(?:h[1-9]\d*|tmp):[kmtwfs][1-9]\d*$/;
export const isAliasToken = (value: string): boolean => pattern.test(value) || compoundPattern.test(value);
const isCanvasPrefix = (prefix: string) => (CANVAS_PREFIXES as readonly string[]).includes(prefix);
const counters = () => ({ n: 1, d: 1, e: 1, r: 1, f: 1, w: 1, s: 1, m: 1, t: 1, c: 1, p: 1, g: 1, o: 1, h: 1, k: 1 });
export const emptyGraphReferences = (): AgentGraphReferences => ({ version: 1, aliases: {}, next: counters() });

/** Format a compound alias (`h1:k3` or `tmp:k1`) when a session scope prefix is supplied. */
export function formatCompoundAlias(scopePrefix: string | undefined, bareAlias: string): string {
  if (!scopePrefix) return bareAlias;
  if (bareAlias.includes(':')) return bareAlias;
  return `${scopePrefix}:${bareAlias}`;
}

/** Resolve any bare or compound alias (`h1:k3`, `tmp:f1`, `n1`, `f2`, `k1`) across canvas & same-canvas session tables. */
export function resolveReference(
  state: AppSnapshot,
  canvasId: string | undefined,
  sessionId: string | undefined,
  ref: string,
): string | undefined {
  const compoundMatch = /^(h[1-9]\d*|tmp):([kmtwfs][1-9]\d*)$/.exec(ref);
  if (compoundMatch) {
    const [, scopePrefix, inner] = compoundMatch;
    if (scopePrefix === 'tmp') {
      const ownSession = sessionId ? state.sessions.find(s => s.id === sessionId) : undefined;
      if (ownSession?.mode !== 'temporary') return undefined;
      const ownTable = sessionGraphReferences(state, ownSession.id);
      if (ownTable && Object.hasOwn(ownTable.aliases, ref)) return ownTable.aliases[ref];
      if (ownTable && Object.hasOwn(ownTable.aliases, inner)) return ownTable.aliases[inner];
      return undefined;
    }
    // Cross-session compound handle `hN:kM` -> resolve target normal session on the same canvas.
    const canvasTable = canvasId && Object.hasOwn(state.canvasGraphReferences ?? {}, canvasId)
      ? state.canvasGraphReferences[canvasId] : undefined;
    const targetSessionId = canvasTable?.aliases[scopePrefix]
      ?? state.sessions.find(s => s.canvasId === canvasId && s.mode !== 'temporary' && s.canvasRef === scopePrefix)?.id;
    if (!targetSessionId) return undefined;
    const targetSession = state.sessions.find(s => s.id === targetSessionId && s.canvasId === canvasId && s.mode !== 'temporary');
    if (!targetSession) return undefined;
    const targetTable = sessionGraphReferences(state, targetSession.id);
    const resolved = targetTable && Object.hasOwn(targetTable.aliases, ref)
      ? targetTable.aliases[ref]
      : targetTable && Object.hasOwn(targetTable.aliases, inner)
        ? targetTable.aliases[inner]
        : undefined;
    if (!resolved) return undefined;
    // Enforce task ownership & completion when resolving cross-session `hN:kM` handles (important when
    // single-parent descendants share a referenceFamilyId).
    if (inner.startsWith('k')) {
      const targetTask = state.tasks.find(t => t.id === resolved);
      if (targetTask) {
        if (targetTask.sessionId !== targetSession.id) return undefined;
        if (sessionId && targetSession.id !== sessionId && targetTask.status !== 'completed') return undefined;
      }
    }
    return resolved;
  }
  const canvas = canvasId && Object.hasOwn(state.canvasGraphReferences ?? {}, canvasId)
    ? state.canvasGraphReferences[canvasId]?.aliases : undefined;
  if (canvas && Object.hasOwn(canvas, ref)) return canvas[ref];
  if (canvasId && /^h[1-9]\d*$/.test(ref)) {
    const matched = state.sessions.find(s => s.canvasId === canvasId && s.mode !== 'temporary' && s.canvasRef === ref);
    if (matched) return matched.id;
  }
  const session = sessionId ? sessionGraphReferences(state, sessionId)?.aliases : undefined;
  if (session && Object.hasOwn(session, ref)) return session[ref];
  return undefined;
}

/** Reserve short references for ids the model must hand back to a function, so it never
 *  has to copy a long raw id out of the prompt. Existing aliases are kept as they are. */
export function seedAddressableReferences(references: AgentGraphReferences, entries: Array<{ prefix: ReferencePrefix; id: string }>, taken = new Set(Object.values(references.aliases))) {
  for (const { prefix, id } of entries) {
    if (!id || taken.has(id) || isCanvasPrefix(prefix)) continue;
    let alias: string;
    do { alias = `${prefix}${references.next[prefix]++}`; } while (Object.hasOwn(references.aliases, alias));
    references.aliases[alias] = id; taken.add(id);
  }
}

export function canvasGraphReferences(state: AppSnapshot, canvasId: string, create = false): AgentGraphReferences | undefined {
  const tables = state.canvasGraphReferences;
  if (Object.hasOwn(tables, canvasId)) return tables[canvasId];
  if (!create) return undefined;
  requireValue(state.graph?.canvases.some(canvas => canvas.canvasId === canvasId), '短引用缺少所属画布', 'NOT_FOUND');
  transactionFor(state)?.touchMeta('canvasGraphReferences');
  const value = emptyGraphReferences();
  Object.defineProperty(tables, canvasId, { value, enumerable: true, configurable: true, writable: true });
  return value;
}

/** A single-source lineage shares allocation for normal sessions; temporary sessions ALWAYS stay isolated. */
const referenceFamily = (state: AppSnapshot, sessionId: string) => {
  const session = state.sessions.find(s => s.id === sessionId);
  return session?.mode === 'temporary' ? sessionId : session?.referenceFamilyId ?? sessionId;
};

export function sessionGraphReferences(state: AppSnapshot, sessionId: string, create = false): AgentGraphReferences | undefined {
  const family = referenceFamily(state, sessionId), current = state.sessionReferences;
  if (current && Object.hasOwn(current, family)) return current[family];
  if (!create) return undefined;
  requireValue(state.sessions.some(s => s.id === sessionId), '短引用缺少所属会话', 'NOT_FOUND');
  transactionFor(state)?.touchMeta('sessionReferences');
  const tables = state.sessionReferences ??= {};
  const value = emptyGraphReferences();
  Object.defineProperty(tables, family, { value, enumerable: true, configurable: true, writable: true });
  return value;
}

/** The copy continues the visible object's handle, only on the canvas that was replaced. */
export function rebindCanvasReferences(state: AppSnapshot, canvasId: string, mapping: Record<string, string>, preferCopy=false) {
  const table = canvasGraphReferences(state, canvasId); if (!table || !state.graph) return 0;
  const members = canvasMemberIds(state.graph, canvasId), previous: Record<string, string> = {};
  for (const [alias, oldId] of Object.entries(table.aliases)) {
    const fresh = mapping[oldId];
    // If an original is still visible elsewhere here, the two objects must get distinct handles.
    if (!fresh || fresh===oldId || !preferCopy&&members.has(oldId) || !members.has(fresh)) continue;
    requireValue(!Object.values(table.aliases).includes(fresh), '副本短引用已经分配，请重新操作', 'REFERENCE_CONFLICT');
    transactionFor(state)?.touchMeta('canvasGraphReferences');
    previous[oldId] = alias; table.aliases[alias] = fresh;
  }
  if (Object.keys(previous).length) (table.history ??= []).push({ at: new Date().toISOString(), throughSequence: state.lastSeq, aliases: previous });
  return Object.keys(previous).length;
}

/** Re-render old structured records with their then-current handles, without rewriting evidence.
 * Re-importing the original allocates a new live handle; it cannot steal the copy's handle. */
export function historicalGraphEncoder(state: AppSnapshot, canvasId: string, createdAt: string,
  encode: (id: string) => string, sequence?: number): (id: string) => string {
  const history = state.canvasGraphReferences[canvasId]?.history;
  if (!history?.length) return encode;
  return id => {
    const binding = history.find(entry => Object.hasOwn(entry.aliases, id) &&
      (sequence !== undefined && sequence < 1e12 ? sequence <= entry.throughSequence : Date.parse(createdAt) <= Date.parse(entry.at)));
    return binding?.aliases[id] ?? encode(id);
  };
}

/** Decode historical short references using the mapping active at delivery time,
 * so canvas alias rebinding never invalidates stored historical evidence. */
export function historicalGraphDecoder(state: AppSnapshot, canvasId: string | undefined, sessionId: string | undefined,
  createdAt: string, sequence?: number): (ref: string) => string {
  const history = canvasId && Object.hasOwn(state.canvasGraphReferences ?? {}, canvasId)
    ? state.canvasGraphReferences[canvasId]?.history : undefined;
  return ref => {
    // Session-recorded aliases always take precedence for historical records of that session
    // even when canvas alias history is empty (e.g. legacy v3 temporary/normal `f1` bindings).
    const session = sessionId ? sessionGraphReferences(state, sessionId)?.aliases : undefined;
    if (session && Object.hasOwn(session, ref)) return session[ref] ?? ref;
    if (history?.length) {
      for (const entry of history) {
        const applies = sequence !== undefined && sequence < 1e12
          ? sequence <= entry.throughSequence
          : Date.parse(createdAt) <= Date.parse(entry.at);
        if (!applies) continue;
        const found = Object.entries(entry.aliases).find(([, alias]) => alias === ref);
        if (found) return found[0];
      }
    }
    return decodeGraphReference(state, canvasId, sessionId, ref);
  };
}

/** Look up both tables with unified resolution for bare and compound (`h1:k1`, `tmp:f1`) aliases. */
export function decodeGraphReference(state: AppSnapshot, canvasId: string | undefined, sessionId: string | undefined, ref: string) {
  return resolveReference(state, canvasId, sessionId, ref) ?? ref;
}

export function graphReferenceCodec(
  graph: GraphState,
  canvas: AgentGraphReferences,
  session: AgentGraphReferences = canvas,
  extraTables: ReadonlyArray<AgentGraphReferences> = [],
  stateContext?: { state: AppSnapshot; canvasId: string; sessionId: string },
) {
  const tables = [canvas, session, ...extraTables];
  const collisionTables = [...tables];
  const trackedCanvas = stateContext && canvas === canvasGraphReferences(stateContext.state, stateContext.canvasId);
  const trackedSession = stateContext && session === sessionGraphReferences(stateContext.state, stateContext.sessionId);
  if (stateContext) {
    const seenTables = new Set<AgentGraphReferences>(collisionTables);
    for (const s of stateContext.state.sessions) {
      if (s.canvasId !== stateContext.canvasId) continue;
      const peerTable = sessionGraphReferences(stateContext.state, s.id, false);
      if (peerTable && !seenTables.has(peerTable)) {
        seenTables.add(peerTable);
        collisionTables.push(peerTable);
      }
    }
  }
  const reverse = new Map<string, string>();
  const claimedAliases = new Set<string>();
  for (const table of tables) {
    for (const [alias, raw] of Object.entries(table.aliases)) {
      // Earlier tables take decode precedence; never map a raw id to a shadowed alias.
      if (claimedAliases.has(alias)) continue;
      claimedAliases.add(alias);
      if (!reverse.has(raw)) reverse.set(raw, alias);
    }
  }
  const existing = new Set(graphIdentities(graph));
  const protectedIds = new Set(graph.canvases.flatMap(canvas => [canvas.canvasId]));
  const known = (id: string) => existing.has(id) || reverse.has(id);
  const prefixOf = (id: string, hint?: string): ReferencePrefix => {
    if (graph.nodes[id]) return 'n';
    if (graph.edges.some(edge => edge.edgeId === id)) return 'e';
    if (graph.documents[id] || graph.canvases.some(canvas => canvas.directories[id])) return 'd';
    if (hint === 'node') return 'n';
    if (hint === 'edge') return 'e';
    if (hint === 'document') return 'd';
    return (hint && hintPrefixes[hint]) || 'r';
  };
  const encode = (id: string, hint?: string, missing = false): string => {
    if (protectedIds.has(id)) return id;
    if (reverse.has(id)) return reverse.get(id)!;
    if (!known(id) && !missing) return id;
    const prefix = prefixOf(id, hint);
    const isTemporaryArtifact = prefix === 'f'
      && Boolean(stateContext?.state.artifacts.some(a => a.id === id && a.temporary));
    // Canvas objects (`n/d/e/r/f/h`) are numbered per canvas; temporary artifacts (`tmp:fN`)
    // and session-local records live strictly in the session table.
    const isCanvasScoped = isCanvasPrefix(prefix) && !isTemporaryArtifact;
    const table = isCanvasScoped ? canvas : session;
    const checkTables = isCanvasScoped ? collisionTables : tables;
    if (trackedCanvas && table === canvas) transactionFor(stateContext!.state)?.touchMeta('canvasGraphReferences');
    if (trackedSession && table === session) transactionFor(stateContext!.state)?.touchMeta('sessionReferences');
    let alias: string;
    do {
      requireValue(Number.isSafeInteger(table.next[prefix]) && table.next[prefix] < Number.MAX_SAFE_INTEGER, '短引用编号已耗尽');
      const bare = prefix + table.next[prefix]++;
      alias = isTemporaryArtifact ? `tmp:${bare}` : bare;
    } while (checkTables.some(t => Object.hasOwn(t.aliases, alias)) || (existing.has(alias) && alias !== id));
    table.aliases[alias] = id; reverse.set(id, alias); claimedAliases.add(alias); return alias;
  };
  const decode = (id: string, _hint?: string, strict = true): string => {
    for (const table of tables) if (Object.hasOwn(table.aliases, id)) return table.aliases[id];
    if (stateContext) {
      const resolved = resolveReference(stateContext.state, stateContext.canvasId, stateContext.sessionId, id);
      if (resolved !== undefined) return resolved;
    }
    requireValue(!strict || !isAliasToken(id) || existing.has(id), '短引用不存在于当前画布或会话，请使用当前资料中的引用', 'UNKNOWN_REFERENCE');
    return id;
  };
  /** True when this id carries a seeded non-graph reference (attachments, notes, summaries, messages,
   *  tool calls, chunks, sessions, tasks): those are prompt-only and must never be written back to storage. */
  const isAddressable = (id: string) => { const alias = reverse.get(id); return alias !== undefined && !['n', 'd', 'e', 'r'].includes(alias[0]); };
  return { encode, decode, known, isAddressable, canvas, session };
}

/** An asynchronous read can allocate display aliases while measuring a result. */
export function prepareGraphReferences(state: AppSnapshot, canvasId: string, sessionId: string) {
  requireValue(state.graph, '画布不可用', 'NOT_READY');
  const family = referenceFamily(state, sessionId);
  const canvas = structuredClone(canvasGraphReferences(state, canvasId) ?? emptyGraphReferences());
  const session = structuredClone(sessionGraphReferences(state, sessionId) ?? emptyGraphReferences());
  const originalCanvas = { ...canvas.aliases }, originalSession = { ...session.aliases };
  const codec = graphReferenceCodec(state.graph, canvas, session, [], { state, canvasId, sessionId });
  const merge = (live: AppSnapshot) => {
    const conflict = '读取期间短引用已变化，请重新读取';
    requireValue(referenceFamily(live, sessionId) === family, conflict, 'REFERENCE_CONFLICT');
    const liveCanvas = canvasGraphReferences(live, canvasId), liveSession = sessionGraphReferences(live, sessionId);
    const plans = [
      { draft: canvas, original: originalCanvas, table: liveCanvas, key: 'canvasGraphReferences' as const },
      { draft: session, original: originalSession, table: liveSession, key: 'sessionReferences' as const },
    ];
    for (const { original, table } of plans) {
      requireValue(Object.entries(original).every(([alias, raw]) => table?.aliases[alias] === raw), conflict, 'REFERENCE_CONFLICT');
    }
    const additions = plans.map(plan => ({ ...plan, entries: Object.entries(plan.draft.aliases).filter(([alias]) => !Object.hasOwn(plan.original, alias)) }));
    if (additions.every(plan => !plan.entries.length)) return;
    const existing = new Set(graphIdentities(live.graph!));
    const tx = transactionFor(live);
    for (const { draft, table, key, entries } of additions) {
      if (!entries.length) continue;
      const isCanvas = key === 'canvasGraphReferences';
      const peers = isCanvas
        ? [...new Set(live.sessions.filter(s => s.canvasId === canvasId).map(s => sessionGraphReferences(live, s.id)))]
        : [liveCanvas];
      const reverse = new Map(Object.entries(table?.aliases ?? {}).map(([alias, raw]) => [raw, alias]));
      for (const [alias, raw] of entries) {
        requireValue((table?.aliases[alias] === undefined || table.aliases[alias] === raw)
          && (!reverse.has(raw) || reverse.get(raw) === alias)
          && peers.every(peer => !peer || peer === table || !Object.hasOwn(peer.aliases, alias))
          && (!existing.has(alias) || alias === raw), conflict, 'REFERENCE_CONFLICT');
      }
      tx?.touchMeta(key);
      const target = isCanvas ? canvasGraphReferences(live, canvasId, true)! : sessionGraphReferences(live, sessionId, true)!;
      for (const [alias, raw] of entries) target.aliases[alias] = raw;
      for (const prefix of PREFIXES) target.next[prefix] = Math.max(target.next[prefix], draft.next[prefix]);
    }
  };
  return { codec, merge };
}

type Translate = (id: string, hint?: string, missing?: boolean) => string;
const scalarRefs = new Set(['sharedDocumentRef','newSubgraphRef','under','fromSubgraph','toSubgraph','targetId','subgraphRef', 'rootRefId', 'membershipFor', 'refId', 'edgeId', 'nodeId', 'parentId', 'sourceNodeId', 'targetNodeId',
  // Ids the model hands back to a function: attachments, summaries, work notes, receipts, change sets.
  'taskMessageId', 'messageId', 'chunkId', 'artifactId', 'sourceId', 'summaryId', 'noteId', 'pointerId', 'treeId', 'scopeId', 'blockId', 'changeSetId', 'operationId',
  'sourceRefId', 'targetRefId', 'sessionId', 'sourceSessionId', 'taskRef', 'currentTask', 'recordId', 'callId', 'originResultId', 'archiveEntry', 'archiveRef', 'taskId', 'originTaskId', 'stepId', 'toolCallId', 'scope']);
const arrayRefs = new Set(['unavailable','wrapIds','addMemberIds','removeMemberIds','addSubjectIds','removeSubjectIds', 'dependencyRefs', 'memberIds', 'subjectIds', 'targets', 'missingIds', 'refs', 'requestedRefs', 'displayedRefs', 'notDisplayedRefs', 'remainingRefs', 'selectedRefs', 'selectedIds', 'targetRefs', 'targetIds', 'explicitReadRefs', 'affectedRefs', 'childIds', 'childNodeIds', 'childDocumentIds', 'ids', 'recordIds', 'summaryIds', 'displayedSummaries', 'remainingSummaries', 'alreadyDisplayed', 'changeSetIds', 'operationIds', 'relatedOperationIds', 'callIds', 'taskIds', 'stepIds', 'toolCallIds', 'children', 'sourceTasks', 'boundaries', 'failedRefs', 'chunkIds', 'artifactIds', 'sourceIds', 'sessionRefs', 'archiveNoteIds', 'noteIds', 'archivedNoteIds']);
export const isReferenceField=(key:string,array=false)=>array?arrayRefs.has(key):key==='id'||scalarRefs.has(key);
const searchArgumentFields = new Set(['query','scope','refId','segments','match','recursive','designTypes','output','limit','budget','sessionRefs','kinds','hasAttachments','folderPath','sortBy','protect','sourceIds','artifactIds','taskId','startPage','endPage','sectionId','regex']);
/** The same key carries an enum in search requests/selection and an object ID in result data. */
export function isProtocolScope(row:Record<string,unknown>, scope:unknown):boolean {
  if(scope==='page')return ['full','partial','none'].includes(String(row.extent))&&Array.isArray(row.reasons);
  if(['session','canvas_sessions','active','canvas','task'].includes(String(scope)))return true;
  if(!['node_names','all','children','path'].includes(String(scope)))return false;
  return (typeof row.totalMatches==='number'&&typeof row.selectedMatches==='number')
    || Object.keys(row).every(key=>searchArgumentFields.has(key));
}
arrayRefs.add('unavailableRefs');
const graphKinds = ['node', 'document', 'edge'];
/** Objects whose own `id` names a record of a known series, so an unseeded id still gets the right prefix. */
const identityKinds = [...graphKinds, 'note', 'artifact', 'summary', 'result', 'graph_result', 'message', 'tool_call', 'toolCall', 'chunk', 'snapshot', 'session', 'task'];
/** Which number series an identity belongs to; anything unlisted falls back to the canvas one. */
const hintPrefixes: Record<string, ReferencePrefix> = { node: 'n', document: 'd', edge: 'e', artifact: 'f', note: 'w',
  summary: 's', result: 's', graph_result: 's', snapshot: 's', message: 'm', tool_call: 't', toolCall: 't', chunk: 'c', page:'p', change: 'g', operation: 'o', session:'h', task:'k' };
const fieldHints:Record<string,string>={taskMessageId:'message',messageId:'message',artifactId:'artifact',sourceId:'artifact',artifactIds:'artifact',sourceIds:'artifact',chunkId:'chunk',chunkIds:'chunk',noteId:'note',archiveNoteIds:'note',noteIds:'note',archivedNoteIds:'note',
  callId:'tool_call',originResultId:'tool_call',archiveEntry:'tool_call',toolCallId:'tool_call',callIds:'tool_call',toolCallIds:'tool_call',
  sessionId:'session',sourceSessionId:'session',sessionRefs:'session',taskRef:'task',taskId:'task',originTaskId:'task',taskIds:'task',sourceTasks:'task',stepId:'operation',stepIds:'operation',
  summaryId:'summary',pointerId:'result',treeId:'summary',scopeId:'summary',
  displayedSummaries:'summary',remainingSummaries:'summary',alreadyDisplayed:'summary',
  changeSetId:'change',operationId:'operation',summaryIds:'summary',changeSetIds:'change',operationIds:'operation',relatedOperationIds:'operation'};
/** Translate structural references only. Never rewrite user text, names, opaque table rows, or JSON inside a node body. */
export function translateGraphPayload(value: unknown, translate: Translate, missingSources = false): unknown {
  if (Array.isArray(value)) return value.map(item => translateGraphPayload(item, translate, missingSources));
  if (!object(value)) return value;
  const result: Record<string, unknown> = {};
  const kind = String(value.kind);
  const source = graphKinds.includes(kind);
  // A rendered chat message carries its own id; it belongs to the same series as other messages.
  const message = typeof value.role === 'string';
  const hint = kind==='subgraph'?'document':source || identityKinds.includes(kind) ? kind : message ? 'message'
    : kind === 'nodes' ? 'node' : kind === 'documents' ? 'document' : kind === 'edges' ? 'edge' : undefined;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'opaqueRows' || (key==='targets'&&value.op==='batchReplace')) { result[key] = item; continue; }
    if(key==='scope'&&isProtocolScope(value,item)){
      result[key]=item;continue;
    }
    if(key==='__proto__') { Object.defineProperty(result,key,{value:translateGraphPayload(item,translate,missingSources),enumerable:true,writable:true,configurable:true});continue; }
    if (key === 'id' && value.kind === 'canvases') continue;
    // Any id that already carries a reference is shown as that reference — wherever it appears,
    // so a reference description never repeats its raw identity. A bare id never allocates one.
    if (typeof item === 'string' && (scalarRefs.has(key) || key === 'id')) result[key] = translate(item, (key==='sourceId'&&('op' in value||'targetId' in value||value.check==='shortest_path')||key==='targetId'?'node':fieldHints[key])??(key==='blockId'?'tool_call':hint), key === 'id' ? false : missingSources);
    else if (Array.isArray(item) && arrayRefs.has(key)) result[key] = item.map(ref => typeof ref === 'string' ? translate(ref, fieldHints[key], missingSources) : translateGraphPayload(ref, translate, missingSources));
    else if (key === 'temporaryRefs' && object(item)) result[key] = Object.fromEntries(Object.entries(item).map(([temp, ref]) => [temp, typeof ref === 'string' ? translate(ref, undefined, missingSources) : ref]));
    else result[key] = translateGraphPayload(item, translate, missingSources);
  }
  return result;
}

/** Old receipts can still name retired records. Reserve their display identities without
 * granting access, and never mistake an already-encoded argument for a new raw identity. */
export function seedPayloadReferences(references:AgentGraphReferences,value:unknown,taken?:Set<string>) {
  const entries:Array<{prefix:ReferencePrefix;id:string}>=[];
  translateGraphPayload(value,(id,hint)=>{
    const prefix=hint&&hintPrefixes[hint];
    if(prefix&&!isCanvasPrefix(prefix)&&!Object.hasOwn(references.aliases,id))entries.push({prefix,id});
    return id;
  });
  seedAddressableReferences(references,entries,taken);
}
