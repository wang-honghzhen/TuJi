import type { AppSnapshot, Task } from '../domain';
import type { GraphState } from '@/v3/types';
import type { NodeFigure } from '@/shared/figures';
import { canvasObjects, semanticHash } from './canvasFreshness';
import { canvasReadNames, readCanvas } from './canvasTools';
import { readableIds } from './graph';
import { DomainError } from './errors';
import { prepareGraphReferences, translateGraphPayload } from './graphReferences';
import { inputCapacity } from '../memory';

export interface AnswerChange {
  callId: string;
  readWith?: {tool: string; arguments: Record<string, unknown>};
}

/** Recheck the actual queries, including empty searches and membership. This
 * runs only on a concurrent edit. No aliases, read evidence or tools are committed. */
export async function answerChanges(state: AppSnapshot, task: Task, before: GraphState | undefined,
  current: GraphState, signal: AbortSignal | undefined, sourceOf: (figure: NodeFigure) => string) {
  if (before === current) return [];
  const calls = state.toolCalls.filter(c => c.taskId === task.id && c.stepId !== task.checkpoint?.stepId &&
    c.status === 'completed' && canvasReadNames.has(c.name) && c.argumentVersion === 3);
  if (!calls.length) return [];

  const query = (graph: GraphState) => {
    const allowed = readableIds(graph,task);
    const design = graph.canvases.find(c => c.canvasId === task.canvasId)?.mode === 'design';
    const {codec} = prepareGraphReferences({...state,graph},task.canvasId,task.sessionId);
    return async (tool:string, args:Record<string,unknown>) => {
      try {
        const read = await readCanvas(graph,task.canvasId,allowed,tool,args,inputCapacity(state),design,signal,
          value => translateGraphPayload(value, (id,hint) => codec.encode(id,hint)),sourceOf);
        return semanticHash(read.data);
      } catch (error) {
        // A scope removed by an earlier action can already be absent on both
        // sides. An unrelated change elsewhere must not reopen that question.
        if (error instanceof DomainError && ['OUT_OF_SCOPE','FIGURE_UNAVAILABLE'].includes(error.code))
          return 'unavailable:' + error.code;
        throw error;
      }
    };
  };
  const earlier = before && query(before), latest = query(current);
  const changes: AnswerChange[] = [];
  const compared = new Set<string>();
  for (const call of calls.reverse()) {
    const key = call.name + call.arguments;
    if (compared.has(key)) continue;
    compared.add(key);
    let args: Record<string, unknown> | undefined;
    try {
      args = JSON.parse(call.arguments) as Record<string,unknown>;
      // A query sent before an earlier AI edit must not invalidate the final
      // answer just because some unrelated node changed during generation.
      const previous = earlier ? await earlier(call.name,args) : call.canvasReadSignature;
      if (previous === await latest(call.name,args)) continue;
    } catch (error) {
      if (signal?.aborted) throw error;
      // A removed target or unavailable query can't establish current truth.
    }
    const change: AnswerChange = {callId:call.id};
    if (args && call.arguments.length <= 800) {
      if (call.name === 'graph_read' && before && Array.isArray(args.refs)) {
        const old = canvasObjects(before,task.canvasId), live = canvasObjects(current,task.canvasId);
        const refs = args.refs.filter(id => {
          const a = old.get(id), b = live.get(id);
          return a?.hash !== b?.hash || a?.edgeHash !== b?.edgeHash || semanticHash(a?.path ?? []) !== semanticHash(b?.path ?? []);
        });
        if (refs.length) args.refs = refs;
      }
      change.readWith = {tool:call.name, arguments:args};
    }
    changes.push(change);
    if (changes.length >= 4) break;
  }
  return changes;
}
