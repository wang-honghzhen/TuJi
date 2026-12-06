import { createHash } from 'node:crypto';
import type { AppSnapshot } from '../domain';
import { canvasMemberIds } from '../canvasScope';
import { canvasIndex, type CanvasIndex } from './canvasView';
import type { GraphReadContext } from './graphReadContext';
import { requireValue } from './errors';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex');
const sorted = (values: string[]) => [...values].sort();
export function graphIndex(state: AppSnapshot, canvasId: string, context?: GraphReadContext) {
  if (context && context.graph === state.graph) return context.index(canvasId);
  requireValue(state.graph, '画布尚未加载', 'NOT_READY');
  return canvasIndex(state.graph, canvasId, canvasMemberIds(state.graph, canvasId));
}
export function membershipStamp(index: CanvasIndex, ref: string, directoriesOnly = false, previous?:string): string | undefined {
  const row = index.rows.get(ref); if (!row) return;
  const ids=sorted(row.children.filter(id => directoriesOnly ? index.rows.get(id)?.kind !== 'node' : index.rows.get(id)?.kind === 'node'));
  if(previous!==undefined && !previous.startsWith('members:2:'))
    return digest(ids.map(id=>[id,index.rows.get(id)?.segments.at(-1)?.name,index.rows.get(id)?.kind]));
  return 'members:2:'+digest(ids.map(id=>[id,index.rows.get(id)?.kind]));
}
