import type { AppSnapshot, PresentationEvent, PresentationPart, Task } from '../domain';
import { presentationSpans } from '../presentation';
import { successfulPartBreak } from '../modelVisibility';
import { presentationCollections, type RepositoryTransaction } from './repositoryTransaction';

/** A part owns ordered source references, captured in the source transaction. */
export function capturePresentation(state: AppSnapshot, tx: RepositoryTransaction) {
  const tasks = new Set<string>();
  for (const kind of presentationCollections) {
    for (const [id, before] of tx.records.get(kind) ?? []) {
      if (kind === 'tasks') { tasks.add(id); continue; }
      const earlier = before?.row;
      if (earlier && 'taskId' in earlier && earlier.taskId !== undefined) tasks.add(earlier.taskId);
      const current = tx.rows.get(kind, id);
      if (current) tasks.add(current.taskId);
    }
  }
  for (const id of tasks) {
    const task = tx.rows.get('tasks', id);
    if (task) captureTask(state.graphRevision, tx, task);
  }
}

function captureTask(graphRevision: number, tx: RepositoryTransaction, task: Task) {
  const parts = tx.rows.byTask('presentationParts', task.id);
  const messages = tx.rows.byTask('messages', task.id), calls = tx.rows.byTask('toolCalls', task.id);
  const messagesById = new Map(messages.map(message => [message.id, message]));
  const callsById = new Map(calls.map(call => [call.id, call]));
  const visibleByCall = new Map<string, typeof messages[number]>();
  for (const message of messages) {
    if (message.presentationCallId && !visibleByCall.has(message.presentationCallId)) visibleByCall.set(message.presentationCallId, message);
  }
  const partsById = new Map(parts.map(part => [part.id, part]));
  const positions = new Map<string, { part: PresentationPart; index: number }>();
  const recordedSpans = new Map<string, PresentationEvent[]>();
  let tail: PresentationPart | undefined;
  for (const part of parts) {
    if (part.seq > (tail?.seq ?? 0)) tail = part;
    part.events?.forEach((event, index) => {
      positions.set(event.id, { part, index });
      if (event.kind === 'text' && event.messageId) {
        const spans = recordedSpans.get(event.messageId) ?? [];
        spans.push(event);
        recordedSpans.set(event.messageId, spans);
      }
    });
  }
  const append = (seq: number): PresentationPart => {
    const part: PresentationPart = { id: task.id + ':part:' + seq, taskId: task.id, seq, revision: task.instructionRevision,
      graphRevision, targets: [...(task.presentationFocus ?? [])], kind: seq === 0 ? 'input' : 'text',
      events: [], views:[], version: 1, sealed: true, stable: seq === 0, dwellMs: 2000 };
    tx.add('presentationParts', part);
    parts.push(part); partsById.set(part.id, part);
    if (seq > 0) tail = part;
    return part;
  };
  const groupKey = (stepId: string, breakCallId?: string) => JSON.stringify([stepId, breakCallId ?? null]);
  const groups = new Map(parts.filter(p => p.stepId && p.seq > 0).map(p => [groupKey(p.stepId!, p.breakCallId), p]));
  const boundaries = new Map<string, string>(), breakBeforeCall = new Map<string, string | undefined>();
  const explained = new Map<string, string>();
  for (const call of calls) {
    // A part has a single navigation target. Preserve both stops if the model
    // moved to a different explicit target without inserting a break.
    const message = visibleByCall.get(call.id);
    if (call.name === 'ui_present' && call.status === 'completed' && message?.text.trim() && message.targetRefs.length) {
      const key = JSON.stringify([...new Set(message.targetRefs)].sort());
      const prior = explained.get(call.stepId);
      if (prior && prior !== key) boundaries.set(call.stepId, call.id);
      explained.set(call.stepId, key);
    }
    breakBeforeCall.set(call.id, boundaries.get(call.stepId));
    if (successfulPartBreak(call)) {
      boundaries.set(call.stepId, call.id);
      explained.delete(call.stepId);
    }
  }
  // A boundary is materialized only when content arrives: leading, repeated and trailing br
  // calls cannot create empty public parts. Results keep their source call's original owner.
  const work = (stepId?: string, breakCallId?: string, tools = false): PresentationPart => {
    if (!stepId) return tail ?? append(1);
    const key = groupKey(stepId, breakCallId), existing = groups.get(key);
    if(existing)return existing;
    const continueTools=tools&&tail?.sealed&&tail.revision===task.instructionRevision
      &&['tools','focus'].includes(tail.events?.at(-1)?.kind??'');
    const part = !breakCallId && tail && (continueTools || !tail.stepId && tail.events?.every(e => e.kind === 'user')) ? tail : append((tail?.seq ?? 0) + 1);
    tx.touch('presentationParts', part);
    part.stepId=stepId;
    if(breakCallId)part.breakCallId=breakCallId;
    groups.set(key,part);return part;
  };
  const put = (part: PresentationPart, event: PresentationEvent, sealed = true) => {
    const position=positions.get(event.id),index=position?.part===part?position.index:-1;
    if (index >= 0 && JSON.stringify(part.events![index]) === JSON.stringify(event) && part.sealed === sealed) return;
    tx.touch('presentationParts', part);
    const previous=part.views?.at(-1),previousTargets=previous?.eventId?part.events!.find(e=>e.id===previous.eventId)?.targets:undefined;
    if (index >= 0) part.events![index] = event; else {part.events!.push(event);positions.set(event.id,{part,index:part.events!.length-1});}
    part.version = (part.version ?? 0) + 1; part.sealed = sealed; part.stable = false;
    part.revision = task.instructionRevision;
    part.graphRevision = event.graphRevision; part.targets = [...event.targets]; part.stepId = event.stepId ?? part.stepId;
    if(!previous||previous.graphRevision!==event.graphRevision||JSON.stringify(previousTargets)!==JSON.stringify(event.targets))
      (part.views??=[]).push({version:part.version,graphRevision:event.graphRevision,eventId:event.id});
    if (event.kind === 'text' && !part.messageId) { part.messageId = event.messageId; part.start = event.start; part.end = event.end; }
    if (event.kind === 'text' && part.messageId === event.messageId) part.end = event.end;
    const length = part.events!.reduce((n, e) => n + Math.max(0, (e.end ?? 0) - (e.start ?? 0)), 0);
    part.dwellMs = Math.min(6000, Math.max(2000, 500 + length * 45));
  };
  const root = messagesById.get(task.rootUserMessageId);
  if (root && !partsById.has(task.id + ':part:0')) {
    const part = append(0);
    if (root.partSeq !== 0) tx.touch('messages', root).partSeq = 0;
    put(part, { id: root.id, kind: 'user', messageId: root.id, start: 0, end: root.text.length,
      graphRevision, targets: [...root.targetRefs] });
    part.stable = true;
  }
  for (const message of messages) {
    const prior = tx.before('messages', message);
    if ((prior?.taskId === task.id && prior.text === message.text && prior.status === message.status)
      || message.phase === 'request' || message.role === 'system') continue;
    if (message.role === 'user') {
      const part = partsById.get(task.id+':part:'+message.partSeq) ?? work();
      if (message.partSeq !== part.seq) tx.touch('messages', message).partSeq = part.seq;
      put(part, { id: message.id, kind: 'user', messageId: message.id, start: 0, end: message.text.length,
        graphRevision, targets: [...(task.presentationFocus??[])] }); continue;
    }
    const call = message.presentationCallId ? callsById.get(message.presentationCallId) : undefined;
    if (call && (call.name === 'ui_focus' || message.targetRefs.length)) tx.touch('tasks', task).presentationFocus = [...message.targetRefs];
    if (!message.text.trim()) continue;
    // Paragraph whitespace belongs to the text. Navigation boundaries come from the calls.
    const frozen=recordedSpans.get(message.id)?.sort((a,b)=>(a.start??0)-(b.start??0));
    const spans=frozen&&frozen.length>1?frozen.map((event,n)=>({start:event.start??0,end:frozen[n+1]?.start??message.text.length,
      sealed:n<frozen.length-1||message.status!=='streaming'})):presentationSpans(message.text,message.status!=='streaming');
    for (const span of spans) {
      const eventId = message.id + ':' + span.start;
      let part = positions.get(eventId)?.part;
      if (!part) {
        part=message.stepId?work(message.stepId,call?breakBeforeCall.get(call.id):undefined)
          :tail?.events?.every(e=>e.kind==='user')?tail:append((tail?.seq??0)+1);
      }
      if (message.partSeq !== part.seq) tx.touch('messages', message).partSeq = part.seq;
      if (call && call.partSeq !== part.seq) tx.touch('toolCalls', call).partSeq = part.seq;
      put(part, { id: eventId, kind: 'text', messageId: message.id, ...(call ? { callId: call.id } : {}), stepId: message.stepId,
        start: span.start, end: span.end, graphRevision, targets: [...(task.presentationFocus ?? [])] }, span.sealed);
    }
  }
  for (const call of calls) {
    if (['ui_present', 'task_finish'].includes(call.name) || successfulPartBreak(call)) continue;
    if (call.name === 'br' && call.status === 'prepared') continue;
    if (call.status === 'prepared' && !call.startedAt) continue;
    const prior = tx.before('toolCalls', call);
    let part = partsById.get(task.id+':part:'+call.partSeq);
    if (!part) { part = work(call.stepId, breakBeforeCall.get(call.id), true); tx.touch('toolCalls', call).partSeq = part.seq; }
    if (prior?.status === call.status && prior.startedAt === call.startedAt && positions.has(call.id)) continue;
    if (call.name === 'ui_focus') {
      const visible = visibleByCall.get(call.id);
      if (visible) tx.touch('tasks', task).presentationFocus = [...visible.targetRefs];
    }
    put(part, { id: call.id, kind: call.name === 'ui_focus' ? 'focus' : 'tools', callId: call.id, stepId: call.stepId,
      graphRevision, targets: [...(task.presentationFocus ?? [])], calls: [structuredClone(call)] },call.status!=='prepared');
  }
  for (const part of parts) if (part.seq > 0) {
    const stable = part.sealed && (part !== tail || task.status === 'completed') && (part.events ?? []).every(e => {
      if (e.messageId && messagesById.get(e.messageId)?.status !== 'complete') return false;
      const call = e.callId ? callsById.get(e.callId) : undefined;
      return !call || ['completed', 'rejected'].includes(call.status) && (task.status === 'completed' || call.presentedAt !== undefined);
    });
    if (part.stable !== stable) tx.touch('presentationParts', part).stable = stable;
  }
}
