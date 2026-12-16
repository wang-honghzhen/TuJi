import type { CanvasSeenEntry } from '../domain';
import type { CanvasObject, CanvasSeen } from './canvasFreshness';
import { DomainError } from './errors';

export type ReadNeed = 'seen' | 'body' | 'members' | 'figureSource';

function ready(item: CanvasObject, entry: CanvasSeenEntry | undefined, need: ReadNeed, taskId?: string) {
  if (!entry || entry.hash !== item.hash) return false;
  switch (need) {
    case 'seen': return true;
    case 'body': return entry.fullBody;
    case 'members': return entry.hasMembers;
    case 'figureSource': return entry.figureRead === item.figure?.key && entry.figureTaskId === taskId;
  }
}

function missing(item: CanvasObject, entry: CanvasSeenEntry | undefined, need: ReadNeed, taskId?: string) {
  if (need === 'members') return [{ field:'children', start:entry?.memberPrefix ?? 0 }];
  if (need === 'figureSource') return [{ field:need, start:entry?.figureTaskId === taskId ? entry?.figurePrefix ?? 0 : 0 }];
  if (need === 'seen') return [{ field:'name', start:0 }];
  const gaps: {field:string; start:number; end?:number}[] = [];
  if (!entry?.hasName) gaps.push({field:'name', start:entry?.metaPrefix?.name ?? 0});
  if (item.design && !entry?.hasDesign) gaps.push({field:'design', start:entry?.metaPrefix?.design ?? 0});
  // bodyRanges are sorted, disjoint UTF-16 intervals. Only the first gap
  // needs a cursor; further gaps will be re-evaluated against the next read.
  const ranges = entry?.bodyRanges ?? [];
  const start = ranges[0]?.[0] === 0 ? ranges[0][1] : 0;
  const end = ranges.find(([from]) => from > start)?.[0] ?? item.content.length;
  if (!ranges.length || start < item.content.length) gaps.push({field:'content',start,end});
  return gaps;
}

/** Only the submitted baseline grants authority. In-flight deliveries can
 * improve a recovery hint, but must never authorize this step's write. */
export function requireEditRead(item: CanvasObject, entry: CanvasSeenEntry | undefined, need: ReadNeed,
  delivered?: CanvasSeen, taskId?: string) {
  if (ready(item, entry, need, taskId)) return;
  const live = delivered && Object.hasOwn(delivered, item.id) ? delivered[item.id] : undefined;
  const details = {refId:item.id, requirement:need};
  if (ready(item, live, need, taskId)) {
    throw new DomainError('本步已取得所需字段，下一步核对本次读取结果后即可重试，不必重复读取。', 'READ_REQUIRED', 400,
      {...details,nextAction:'check_results_then_retry'});
  }
  const gaps = missing(item, live?.hash === item.hash ? live : entry, need, taskId);
  // Multi-field reads apply the range to content only. Fetch unsliced metadata
  // with that same call, keeping independent cursors for partial metadata.
  const combined = gaps.filter(g => !g.start || g.field === 'content');
  const separate = gaps.filter(g => g.start && g.field !== 'content');
  const requests = [...(combined.length ? [combined] : []), ...separate.map(g => [g])].map(group => {
    const {start,end} = group.find(g => g.field === 'content') ?? group[0];
    return {tool:'graph_read',arguments:{refs:[item.id], fields:group.map(g=>g.field),
      ...(start ? {start} : {}), ...(end !== undefined ? {end} : {})}};
  });
  const missingFields = gaps.map(g => g.field);
  throw new DomainError('请先补读 ' + missingFields.join('、') + '，按截断位置续读至完整，看到结果后再提交。', 'READ_REQUIRED', 400,
    {...details, nextAction:'read_missing_fields', missingFields, readWith:requests[0], ...(requests.length > 1 ? {reads:requests} : {})});
}

export function editFailure(error: unknown, index: number, refId?: string): never {
  if (error instanceof DomainError) {
    // Retain special error subtypes for stale-inline handling in the runtime.
    error.details = {operationIndex:index, rolledBack:true, ...(refId ? {refId} : {}),
      ...(typeof error.details === 'object' ? error.details : {})};
    error.message = '第 ' + (index+1) + ' 项操作失败，整批未写入。' + error.message;
  }
  throw error;
}
