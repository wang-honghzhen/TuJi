import { attachmentPromptLayout, type AttachmentPromptLayout } from './attachmentPrompt';
import type { AppSnapshot, ProtocolMessage, Task } from '../domain';
import type { ContextStage, PromptEntry } from '../contextState';
import { allEvidence, summaryArchive } from './historyRepresentations';
import { renderSummaryReferences, summaryProjection, usableSummaryReferences } from './summaryBindings';
import { historicalGraphEncoder, translateGraphPayload } from './graphReferences';
import { historyReferenceProjection } from './historyReferenceProjection';
import { publicReadEntries } from './toolVersionProtocol';
import { promptReceipt } from './promptReceipts';
import { figureHistory } from './figureHistory';

export const PROMPT_PROJECTION_VERSION = 34;
const RETIRED_CONTEXT_TOOLS = new Set(['context_read_children', 'context_read_summary_tree', 'context_view']);

/** Projection is draft-only. The caller commits the complete stage with the request. */
export function projectPromptEntriesWithLayout(state: AppSnapshot, task: Task, stage: ContextStage,
  encode: (value: string) => string, _append: (entry: PromptEntry) => void): AttachmentPromptLayout {
  const archive = summaryArchive(state, task);
  const projectHistory = historyReferenceProjection(state, task, encode);
  const records = state.canvasGraphReferences[task.canvasId]?.history?.length ? new Map(allEvidence(state,task).map(record=>[record.id,record])) : undefined;
  const refresh = (value: unknown, entry: PromptEntry, project:(id:string)=>string): unknown => {
    if (Array.isArray(value)) return value.map(item=>refresh(item,entry,project));
    if (!value || typeof value !== 'object') return value;
    const row = projectHistory(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, refresh(item,entry,project)])),entry.coverage,project);
    if(row.bodyOmitted===true&&typeof row.callId==='string'){
      if(stage.attachmentProtectionCalls?.includes(row.callId as string))row.contentLocation={regions:['references'],state:'protected_attachment_catalog_until_task_end'};
      const member=stage.summaryRegions?.members.find(m=>m.callIds.includes(row.callId as string));
      if(member)row.contentLocation={regions:[...new Set(member.parts.map(p=>p.category))],summaryIds:[...new Set(member.parts.flatMap(p=>p.rootIds??[p.rootId]))]};
    }
    if (typeof row.summaryId === 'string' && typeof row.content === 'string') {
      const summary = archive.find(s => s.id === row.summaryId);
      if (summary) {
        if (!usableSummaryReferences(summary)) {
          // A previous tool result may still contain a card or text fragment from
          // an invalidated legacy root. Preserve its archive path on fresh projections.
          return {summaryId:summary.id,contentState:'unavailable',reason:'unverified_summary_reference',
            readWith:{tool:'context_read_task',arguments:{taskId:summary.coverage[0]?.taskId}}};
        }
        const projection = summaryProjection(state, task, summary);
        // Saved summary expansions may predate the local summary/original label.
        // Refresh presentation metadata without changing archived text or ranges.
        row.contentState = projection.contentState;
        row.readWith = projection.readWith;
        if (projection.coveredSteps) { row.coveredSteps = projection.coveredSteps; row.coveredStepCount = projection.coveredStepCount; }
        row.objectBindings = projection.objectBindings;
        if(row.resultTextPart===undefined)row.content = projection.content;
        row.bindingEvidence = projection.bindingEvidence;
        if(projection.historicalReadPages?.length){
          row.historicalReadPages = projection.historicalReadPages;
          row.readPageInstruction = projection.readPageInstruction;
        }else{
          delete row.historicalReadPages;
          delete row.readPageInstruction;
        }
      }
    }
    if (row.readWith !== undefined) {
      if (typeof row.readWith === 'string' && RETIRED_CONTEXT_TOOLS.has(row.readWith)) {
        const recordId = typeof row.recordId === 'string' ? row.recordId : typeof row.archiveEntry === 'string' ? row.archiveEntry : undefined;
        row.readWith = recordId ? { tool: 'context_restore_records', arguments: { recordIds: [recordId] } }
          : typeof row.taskId === 'string' ? { tool: 'context_read_task', arguments: { taskId: row.taskId } } : 'context_read_task';
      } else if (row.readWith && typeof row.readWith === 'object' && !Array.isArray(row.readWith)) {
        const rw = row.readWith as { tool?: unknown; arguments?: Record<string, unknown> };
        if (typeof rw.tool === 'string' && RETIRED_CONTEXT_TOOLS.has(rw.tool)) {
          const targetId = typeof rw.arguments?.summaryId === 'string' ? rw.arguments.summaryId
            : typeof row.recordId === 'string' ? row.recordId
            : typeof row.summaryId === 'string' ? row.summaryId : undefined;
          const found = targetId ? archive.find(s => s.id === targetId) : undefined;
          row.readWith = found ? summaryProjection(state, task, found).readWith
            : targetId ? { tool: 'context_restore_records', arguments: { recordIds: [targetId] } }
            : typeof row.taskId === 'string' ? { tool: 'context_read_task', arguments: { taskId: row.taskId } } : 'context_read_task';
        }
      }
    }
    return row;
  };
  const translate = (text: string, entry: PromptEntry, toolName?: string, timeline=false) => {
    const covered = entry.coverage.map(span=>records?.get(span.recordId)).filter(record=>!!record);
    const historical = covered.map(record=>historicalGraphEncoder(state,task.canvasId,record.createdAt,encode,record.order));
    const project = (id:string) => {
      const values = historical.map(encoder=>encoder(id));
      return values.length && values.every(value=>value===values[0]) ? values[0] : encode(id);
    };
    try {
      const payload = JSON.parse(text);
      if(timeline&&payload&&typeof payload==='object'&&!Array.isArray(payload))
        for(const key of ['historical_material','task_progress']){
          const row=payload[key];
          if(row&&typeof row==='object'&&!Array.isArray(row))payload[key]=projectHistory(row,entry.coverage,project,true);
        }
      return JSON.stringify(renderSummaryReferences(translateGraphPayload(publicReadEntries(
        refresh(toolName ? promptReceipt(toolName, payload) : payload,entry,project)), project)));
    }
    catch { return text; }
  };
  for (const entry of stage.entries) if (!entry.wireMessages) {
    const tools = new Map(entry.messages.flatMap(message => message.toolCalls ?? []).map(call => [call.id, call.name]));
    entry.wireMessages = entry.messages.map(({ responseItems: _items, reasoningContent: _reasoning, ...message }) => ({
      ...message, content: translate(message.content,entry, message.role === 'tool' ? tools.get(message.toolCallId ?? '') : undefined,
        message.role==='user'&&['history','progress','current_protocol'].includes(entry.category)),
      ...(message.toolCalls ? { toolCalls: message.toolCalls.map(call => ({ ...call, arguments: translate(call.arguments,entry) })) } : {}),
    }));
  }
  for (const entry of stage.entries) {
    if (entry.wireMessages && (entry.category==='history' || (entry.category==='current_protocol' && entry.taskId && entry.taskId!==task.id)))
      entry.wireMessages=figureHistory(entry.wireMessages);
  }
  // Runtime attaches private continuation to this separate copy, never to the frozen public entries.
  return attachmentPromptLayout(state,task,stage.entries);
}
export function projectPromptEntries(state: AppSnapshot, task: Task, stage: ContextStage,
  encode: (value: string) => string, append: (entry: PromptEntry) => void): ProtocolMessage[] {
  return projectPromptEntriesWithLayout(state,task,stage,encode,append).messages;
}
