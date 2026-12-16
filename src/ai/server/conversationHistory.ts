import type { AppSnapshot } from '../domain';
import type { RepositoryTransaction } from './repositoryTransaction';

/** Fast read-only check so clean restarts skip conversation compaction. */
export function needsConversationCompaction(state: AppSnapshot): boolean {
  const messageIds = new Set(state.messages.map(m => m.id));
  if (state.events.some(e => e.type === 'message.delta' && messageIds.has(String(e.payload.messageId)))) return true;
  if (state.steps.some(step => 'inputTokens' in (step as unknown as Record<string, unknown>) || 'outputTokens' in (step as unknown as Record<string, unknown>))) return true;
  if (state.messages.some(m => m.sequence === undefined || (m.role === 'assistant' && m.stepId === undefined))) {
    const hasEventForMsg = state.events.some(e => e.type === 'message.completed' || e.type === 'message.delta');
    if (hasEventForMsg) {
      for (const m of state.messages) {
        if (m.role === 'assistant' && m.stepId === undefined && state.events.some(e => (e.type === 'message.completed' || e.type === 'message.delta') && e.payload.messageId === m.id && e.stepId !== undefined)) return true;
        if (m.sequence === undefined && state.events.some(e => (e.type === 'message.completed' || e.type === 'message.delta') && e.payload.messageId === m.id)) return true;
      }
    }
  }
  if (state.toolCalls.some(c => c.sequence === undefined && state.events.some(e => ['tool.started', 'tool.completed', 'tool.failed'].includes(e.type) && e.payload.toolCallId === c.id))) return true;
  if (state.tasks.some(t => t.status === 'completed' && (t.finishedAt === undefined || (t.finishedSequence === undefined && state.events.some(e => e.taskId === t.id && e.type === 'task.completed'))))) return true;
  return false;
}

/** Preserve canonical messages and immutable inherited snapshots while retiring duplicate stream fragments. */
export function compactConversationHistory(state: AppSnapshot, tx: RepositoryTransaction): number {
  const events = [...state.events].sort((a, b) => a.globalSeq - b.globalSeq);
  for (const message of state.messages) {
    const completed = events.find(event => event.type === 'message.completed' && event.payload.messageId === message.id);
    const delta = events.find(event => event.type === 'message.delta' && event.payload.messageId === message.id);
    const stepId = completed?.stepId ?? delta?.stepId;
    if (message.role === 'assistant' && message.stepId == null && stepId !== undefined) tx.touch('messages', message).stepId = stepId;
    if (message.sequence !== undefined) continue;
    const started = stepId && message.role === 'assistant'
      ? events.find(event => event.type === 'step.started' && event.stepId === stepId) : undefined;
    const sequence = (started ?? completed ?? delta)?.globalSeq;
    if (sequence !== undefined) tx.touch('messages', message).sequence = sequence;
  }
  for (const call of state.toolCalls) {
    if (call.sequence !== undefined) continue;
    const event = events.find(event => event.type === 'tool.started' && event.payload.toolCallId === call.id)
      ?? events.find(event => ['tool.completed', 'tool.failed'].includes(event.type) && event.payload.toolCallId === call.id);
    if (event) { tx.touch('toolCalls', call); call.sequence = event.globalSeq; call.startedAt ??= event.createdAt; }
    // Old presentation calls saved their message before their receipt. Keep the call before its output.
    if (call.name === 'ui_present' || call.name === 'ui_focus') {
      try {
        const message = state.messages.find(message => message.id === JSON.parse(call.result ?? '{}').messageId);
        if (message?.sequence !== undefined) {
          tx.touch('toolCalls', call);
          call.sequence = message.sequence; call.startedAt = message.createdAt;
        }
      } catch { /* Historical malformed receipts remain viewable. */ }
    }
  }
  for (const task of state.tasks) if (task.status === 'completed') {
    const event = [...events].reverse().find(event => event.taskId === task.id && event.type === 'task.completed');
    if (task.finishedAt == null || task.finishedSequence == null && event) {
      tx.touch('tasks', task);
      task.finishedAt ??= event?.createdAt ?? task.updatedAt;
      task.finishedSequence ??= event?.globalSeq;
    }
  }
  for (const step of state.steps) {
    // Task totals still enforce the execution budget; per-call copies have no consumer.
    const record = step as unknown as Record<string, unknown>;
    if ('inputTokens' in record || 'outputTokens' in record) {
      tx.touch('steps', step);
      delete record.inputTokens;
      delete record.outputTokens;
    }
  }
  const messages = new Set(state.messages.map(message => message.id));
  const obsolete = events.filter(event => event.type === 'message.delta' && messages.has(String(event.payload.messageId)));
  const ids = new Set(obsolete.map(event => event.id));
  // An interrupted stream may own the last workspace cursor. Retain a single
  // text-free marker so existing inheritance cutoffs never reuse its sequence.
  for (const workspaceId of new Set(obsolete.map(event => event.workspaceId))) {
    const last = obsolete.filter(event => event.workspaceId === workspaceId).sort((a, b) => b.seq - a.seq)[0];
    if (!state.events.some(event => !ids.has(event.id) && event.workspaceId === workspaceId && event.seq >= last.seq)) {
      tx.touch('events', last);
      last.type = 'history.stream_compacted'; last.payload = {};
      ids.delete(last.id);
    }
  }
  if (ids.size) tx.removeWhere('events', event => ids.has(event.id));
  return obsolete.length;
}
