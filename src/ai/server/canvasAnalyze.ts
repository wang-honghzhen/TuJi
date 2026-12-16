import { requireValue } from './errors';
import { canvasCard, type CanvasObject } from './canvasFreshness';

interface AnalysisRow {
  refId?: string;
  name?: string;
  refs?: string[];
  degree?: number;
  nameTruncated?: boolean;
}
export function analyzeCanvas(
  items: CanvasObject[],
  args: Record<string, unknown>,
  limit: number,
  charge: (value: unknown) => boolean,
  deliver: (id: string, name?: string) => void
) {
  const offset = Number(args.offset ?? 0), refOffset = Number(args.refOffset ?? 0);
  const path = args.check === 'shortest_path', cycles = args.check === 'dependency_cycles';
  requireValue(!refOffset || cycles || args.check === 'duplicate_names', 'refOffset 只续读分组内引用，列表与路径使用 offset');
  requireValue(args.check !== 'stats' || !offset, '统计结果无需分页');
  requireValue(path || cycles || (args.directedOnly === undefined && args.dependencyOnly === undefined),
    '方向与依赖筛选仅适用于路径和依赖环');
  const directedOnly = args.directedOnly ?? cycles;
  const dependencyOnly = cycles || !!args.dependencyOnly;
  const range = {
    ...(args.under ? { under: args.under, edges: '仅子树内部边，不含连向子树外的边' }
      : { edges: '画布原始边，不受界面折叠和视图筛选影响' }),
    ...(path || cycles ? { directedOnly, dependencyOnly, direction: directedOnly ? '仅沿箭头' : '沿箭头，无向边双向' } : {}),
  };
  const nextRead = (at: number, within = 0) => ({
    tool: 'graph_analyze', arguments: { ...args, offset: at, refOffset: within },
  });
  const nodes = items.filter((x) => x.kind === 'node'),
    ids = new Set(nodes.map((x) => x.id));
  const incident = items.flatMap((item) => (item.edge ? [item.edge] : []));
  const edges = incident.filter((e) => ids.has(e.sourceNodeId) && ids.has(e.targetNodeId));
  const degree = new Map(nodes.map((n) => [n.id, 0]));
  for (const edge of incident)
    for (const id of [edge.sourceNodeId, edge.targetNodeId]) if (ids.has(id)) degree.set(id, degree.get(id)! + 1);
  function packRefs(refs: string[], start: number, name?: string) {
    const result = [];
    for (let i = start; i < refs.length; i++) {
      const id = refs[i];
      if (result.length === limit || !charge(id)) break;
      result.push(id);
      deliver(id, name);
    }
    return result;
  }
  function page(rows: AnalysisRow[]) {
    const items = [];
    let continueGroup: ReturnType<typeof nextRead> | undefined;
    if (refOffset) requireValue(refOffset < (rows[offset]?.refs?.length ?? 0), '分组或引用位置已变化，请重新查询');
    for (const row of rows.slice(offset, offset + (refOffset ? 1 : limit))) {
      const { refs, ...head } = row;
      if (!charge(head)) break;
      if (refs) {
        const shown = packRefs(refs, refOffset, row.name);
        if (!shown.length) break;
        const end = refOffset + shown.length;
        if (end < refs.length) continueGroup = nextRead(offset + items.length, end);
        items.push({
          ...head, refs: shown, refOffset, totalRefs: refs.length,
          ...(continueGroup ? { refsTruncated: true, nextRead: continueGroup } : {}),
        });
        if (continueGroup) break;
      } else {
        items.push(head);
        if (row.refId) deliver(row.refId, row.name);
      }
    }
    const end = offset + items.length, hasMore = end < rows.length;
    // hasMore/nextOffset describe outer rows. Following nextRead alone must
    // still visit every member of a long group before the next outer row.
    return { range, total: rows.length, offset, items, hasMore, complete: !hasMore && !continueGroup,
      ...(hasMore ? { nextOffset: end } : {}),
      ...(continueGroup || hasMore ? { nextRead: continueGroup ?? nextRead(end) } : {}) };
  }
  switch (args.check) {
    case 'stats':
      return {
        range, complete: true,
        nodes: nodes.length,
        edges: edges.length,
        ...(incident.length > edges.length ? { externalEdges: incident.length - edges.length } : {}),
        documents: items.filter((x) => x.kind === 'document').length,
        subgraphs: items.filter((x) => x.kind === 'subgraph').length,
      };
    case 'orphans':
      return page(nodes.filter((n) => degree.get(n.id) === 0).map(canvasCard));
    case 'degrees':
      return page(
        nodes.map((n) => ({ ...canvasCard(n), degree: degree.get(n.id)! })).sort((a, b) => b.degree - a.degree)
      );
    case 'empty_subgraphs':
      return page(
        items.filter((x) => ['subgraph', 'document'].includes(x.kind) && !x.children.length).map(canvasCard)
      );
    case 'duplicate_names': {
      const groups = new Map<string, string[]>();
      for (const item of items)
        if (!item.edge) {
          const group = groups.get(item.name) ?? [];
          group.push(item.id);
          groups.set(item.name, group);
        }
      return page(
        [...groups]
          .filter(([, refs]) => refs.length > 1)
          .map(([name, refs]) => ({
            name: name.slice(0, 240),
            ...(name.length > 240 ? { nameTruncated: true } : {}),
            refs,
          }))
      );
    }
  }
  const outgoing = new Map(nodes.map((n) => [n.id, [] as string[]])),
    incoming = new Map(nodes.map((n) => [n.id, [] as string[]]));
  const add = (a: string, b: string) => {
    outgoing.get(a)!.push(b);
    incoming.get(b)!.push(a);
  };
  // Match the UI's tie-break on equal-length routes through the same original edges.
  if (path) edges.sort((a,b) => a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0);
  for (const e of edges) {
    if (dependencyOnly && e.relationKind !== 'dependency') continue;
    if (!e.directed && directedOnly) continue;
    add(e.sourceNodeId, e.targetNodeId);
    if (!e.directed) add(e.targetNodeId, e.sourceNodeId);
  }
  if (args.check === 'shortest_path') {
    const source = String(args.sourceId),
      target = String(args.targetId);
    requireValue(ids.has(source) && ids.has(target), '起点和终点须在查询范围内', 'OUT_OF_SCOPE');
    const queue = [source],
      prev = new Map<string, string | undefined>([[source, undefined]]);
    for (let i = 0; i < queue.length && !prev.has(target); i++)
      for (const next of outgoing.get(queue[i])!)
        if (!prev.has(next)) {
          prev.set(next, queue[i]);
          queue.push(next);
        }
    const refs: string[] = [];
    if (prev.has(target))
      for (let at: string | undefined = target; at !== undefined; at = prev.get(at)) refs.push(at);
    const shown = packRefs(refs.reverse(), offset);
    const end = offset + shown.length;
    return {
      range, offset, totalRefs: refs.length, hasMore: end < refs.length, complete: end >= refs.length,
      found: refs.length > 0,
      distance: refs.length ? refs.length - 1 : null,
      refs: shown,
      ...(end < refs.length ? { refsTruncated: true, nextOffset: end, nextRead: nextRead(end) } : {}),
    };
  }
  requireValue(args.check === 'dependency_cycles', '分析类型无效');
  // Strongly connected components, with explicit stacks for deep graphs.
  const seen = new Set<string>(),
    order: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const stack: [string, number][] = [[id, 0]];
    seen.add(id);
    while (stack.length) {
      const frame = stack[stack.length - 1],
        next = outgoing.get(frame[0])![frame[1]++];
      if (next === undefined) {
        order.push(frame[0]);
        stack.pop();
      } else if (!seen.has(next)) {
        seen.add(next);
        stack.push([next, 0]);
      }
    }
  }
  seen.clear();
  const groups: { refs: string[] }[] = [];
  for (const id of order.reverse()) {
    if (seen.has(id)) continue;
    const refs = [id];
    seen.add(id);
    for (let i = 0; i < refs.length; i++)
      for (const next of incoming.get(refs[i])!)
        if (!seen.has(next)) {
          seen.add(next);
          refs.push(next);
        }
    if (refs.length > 1 || outgoing.get(id)!.includes(id)) groups.push({ refs });
  }
  return page(groups);
}
