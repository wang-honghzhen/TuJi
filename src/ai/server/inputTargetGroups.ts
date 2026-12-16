import type { GraphState } from '@/v3/types';
import type { CanvasTargetGroup } from '../domain';
import { targetGroupRefs, filterTargetGroups } from '../targetGroups';
import { requireValue, strings, text } from './errors';
import { canvasObjects } from './canvasFreshness';

/** Derived routing hints only. No names, excerpts, or additions to canvasSeen.
 * Keep original groups intact, including objects selected in more than one. */
export function selectionOverview(graph: GraphState | null, canvasId: string, refs: string[], groups?: CanvasTargetGroup[]) {
  if (!graph || !refs?.length) return;
  const objects = canvasObjects(graph,canvasId);
  function summarize(ids: string[]) {
    const counts: Record<string, number> = {};
    let contentLength = 0, shared = 0;
    for (const id of ids) {
      const item = objects.get(id), kind = item?.kind ?? 'unavailable';
      counts[kind] = (counts[kind] ?? 0) + 1;
      contentLength += item?.content.length ?? 0;
      if (item?.sharing) shared++;
    }
    return {counts,contentLength,shared};
  }
  return {
    instruction:'仅供选读，正文需另读。组序同选区，跨组可重复。',
    ...(groups?.length && groups.length <= 12
      ? {groups:groups.map(group => summarize(group.targetIds))}
      : {unique:summarize(refs)}),
    ...(refs.length <= 8 ? {items:refs.flatMap(refId => {
      const item = objects.get(refId);
      return item ? [{refId,kind:item.kind,contentLength:item.content.length,...item.sharing}] : [];
    })} : {}),
  };
}

export function normalizeInputTargets(input: { targetGroups?: unknown; targetIds?: unknown }, members: ReadonlySet<string>) {
  if (input.targetGroups === undefined) return { targetIds: strings(input.targetIds ?? [], '选区').filter(ref => members.has(ref)), targetGroups: undefined };
  requireValue(Array.isArray(input.targetGroups) && input.targetGroups.length <= 10000, '引用组必须是列表');
  const seen = new Set<string>();
  const groups: CanvasTargetGroup[] = input.targetGroups.map(value => {
    requireValue(value && typeof value === 'object' && !Array.isArray(value), '引用组无效');
    const groupId = text(value.groupId, '引用组 ID', 200);
    requireValue(groupId && !seen.has(groupId), '引用组 ID 不能为空或重复'); seen.add(groupId);
    return { groupId, targetIds: strings(value.targetIds, '组内对象') };
  });
  requireValue(groups.reduce((count, group) => count + group.targetIds.length, 0) <= 10000, '引用对象总数不能超过 10000');
  const targetGroups = filterTargetGroups(groups, members);
  return { targetGroups, targetIds: targetGroupRefs(targetGroups) };
}
