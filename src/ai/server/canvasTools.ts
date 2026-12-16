import type { GraphState } from '@/v3/types';
import { estimateTokens } from '../tokens';
import { canvasCard as card, canvasObjects, type CanvasObject, type Delivery } from './canvasFreshness';
import { canvasRegex } from './tableQueryClient';
import { analyzeCanvas } from './canvasAnalyze';
import { requireValue } from './errors';

export const canvasReadNames = new Set([
  'graph_list',
  'graph_read',
  'graph_search',
  'graph_relations',
  'graph_analyze',
]);
export interface CanvasDelivery {
  item: CanvasObject;
  fields: Delivery;
}
export interface CanvasReadResult {
  data: Record<string, unknown>;
  deliveries: CanvasDelivery[];
}
export function scopedObjects(objects: Map<string, CanvasObject>, under: unknown, recursive = true) {
  if (!under) return [...objects.values()];
  const root = objects.get(String(under));
  requireValue(root && ['subgraph', 'document'].includes(root.kind), '目录不在当前画布', 'OUT_OF_SCOPE');
  const ids = new Set<string>(root.children);
  if (recursive) for (const id of ids) for (const child of objects.get(id)?.children ?? []) ids.add(child);
  return [...objects.values()].filter((x) =>
    x.edge ? ids.has(x.edge.sourceNodeId) && ids.has(x.edge.targetNodeId) : ids.has(x.id)
  );
}
export function literalHit(
  text: string,
  query: string,
  caseSensitive: boolean,
  exact = false
): [number, number] | undefined {
  // Escaped literal matching keeps offsets in the original UTF-16 text even across case folding.
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hit = new RegExp(exact ? '^(?:' + escaped + ')$' : escaped, caseSensitive ? 'u' : 'iu').exec(text);
  if (hit && (!exact || hit[0].length === text.length)) return [hit.index, hit.index + hit[0].length];
}
export const defaultCanvasBudget = (capacity: number) =>
  Math.max(4000, Math.min(16000, Math.floor(capacity * 0.12)));
export async function readCanvas(
  graph: GraphState,
  canvasId: string,
  allowed: Set<string>,
  name: string,
  args: Record<string, unknown>,
  capacity: number,
  design: boolean,
  signal?: AbortSignal,
  displayDesign: (value: unknown) => unknown = (value) => value,
  sourceOf?: (figure: NonNullable<CanvasObject['figure']>) => string
): Promise<CanvasReadResult> {
  const all = canvasObjects(graph, canvasId),
    objects = new Map([...all].filter(([id]) => allowed.has(id)));
  const canvas = graph.canvases.find((c) => c.canvasId === canvasId)!;
  const deliveries: CanvasDelivery[] = [],
    record = (item: CanvasObject, fields: Delivery = {}) => deliveries.push({ item, fields });
  const visible = (ids: string[]) => ids.filter((id) => objects.has(id));
  const offset = Number(args.offset ?? 0),
    page = <T>(items: T[], limit: number) => ({
      total: items.length,
      offset,
      hasMore: offset + limit < items.length,
      items: items.slice(offset, offset + limit),
    });
  const defaultBudget = defaultCanvasBudget(capacity);
  let remaining = Math.min(defaultBudget, Math.max(128, Number(args.budget ?? defaultBudget))) - 32;
  const charge = (value: unknown) => {
    const cost = estimateTokens(JSON.stringify(value));
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  };
  const takeText = (value: string, start: number, end: number) => {
    let lo = start,
      hi = Math.max(start, end);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (estimateTokens(JSON.stringify(value.slice(start, mid))) <= remaining - 12) lo = mid;
      else hi = mid - 1;
    }
    const fragment = value.slice(start, lo);
    charge(fragment);
    return fragment;
  };
  const edgeRow = (x: CanvasObject) => {
    const e = x.edge!;
    return {
      edgeId: x.id,
      ...x.sharing,
      sourceId: e.sourceNodeId,
      targetId: e.targetNodeId,
      direction: e.directed ? 'forward' : 'none',
      relationKind: e.relationKind ?? 'relation',
      content: e.edgeContent,
      ...(e.routeStyle ? { routeStyle: e.routeStyle } : {}),
      ...(e.membershipFor ? { membershipFor: e.membershipFor } : {}),
      ...(!objects.has(e.sourceNodeId) || !objects.has(e.targetNodeId) ? { external: true } : {}),
    };
  };
  const edgePreview = (item: CanvasObject) => {
    const row = edgeRow(item);
    if (row.content.length <= 240) return row;
    return {
      ...row,
      content: row.content.slice(0, 240),
      contentTruncated: true,
      contentLength: row.content.length,
    };
  };
  const recordCard = (item: CanvasObject) => record(item, { name: !card(item).nameTruncated });
  let data: Record<string, unknown>;
  if (name === 'graph_list') {
    const root = args.refId === undefined ? undefined : objects.get(String(args.refId));
    requireValue(
      args.refId === undefined || (root && ['document', 'subgraph'].includes(root.kind)),
      '目录不在当前画布',
      'OUT_OF_SCOPE'
    );
    const depth = Number(args.depth ?? 2),
      limit = Number(args.limit ?? 200),
      includeNodes = args.includeNodes !== false;
    const queue = (root ? root.children : canvas.childIds).map((id) => ({ id, level: 1 })),
      rows: CanvasObject[] = [];
    for (let i = 0; i < queue.length; i++) {
      const { id, level } = queue[i],
        item = objects.get(id);
      if (!item || level > depth || (!includeNodes && item.kind === 'node')) continue;
      rows.push(item);
      if (level < depth) for (const child of item.children) queue.push({ id: child, level: level + 1 });
    }
    const slice = page(rows, limit),
      nested = new Map<string, Record<string, unknown>>(),
      items: Record<string, unknown>[] = [];
    for (const item of slice.items) {
      const children = visible(item.children),
        nodeCount = children.filter((id) => objects.get(id)?.kind === 'node').length;
      const row: Record<string, unknown> = {
        ...card(item),
        contentLength: item.content.length,
        ...(item.figure ? {figureKind:item.figure.kind} : {}),
        ...(item.kind === 'node'
          ? {
              edgeCount: visible(item.edges).length,
              ...(design && item.design ? { designType: item.design.type } : {}),
            }
          : { childSubgraphCount: children.length - nodeCount, childNodeCount: nodeCount }),
      };
      if (!charge(row)) break;
      nested.set(item.id, row);
      const parent = item.parentId && nested.get(item.parentId);
      if (parent) ((parent.children ??= []) as unknown[]).push(row);
      else items.push(row);
      recordCard(item);
    }
    for (const item of [...slice.items.filter((x) => nested.has(x.id)), ...(root ? [root] : [])])
      if (item.kind !== 'node' && includeNodes && item.children.every((id) => nested.has(id)))
        record(item, { members: true });
    data = {
      root: root ? card(root) : { kind: 'root', name: canvas.canvasName.slice(0, 240) },
      total: rows.length,
      offset,
      hasMore: offset + nested.size < rows.length,
      nextOffset: offset + nested.size,
      items,
    };
    if (root) recordCard(root);
  } else if (name === 'graph_read') {
    const items: Record<string, unknown>[] = [],
      unavailable: string[] = [],
      truncated: unknown[] = [];
    const fields = [...new Set((args.fields ?? ['name', 'content', 'path', 'design', 'children', 'edges']) as string[])];
    if (fields.includes('figureSource')) requireValue(fields.length === 1 && (args.refs as string[]).length === 1, '读取图源须单独指定一个节点和 figureSource 字段');
    const start = Number(args.start ?? 0);
    requireValue(args.end === undefined || Number(args.end) >= start, 'end 须大于等于 start');
    const order = new Map([...new Set(args.refs as string[])].map((id,i) => [id,i]));
    const requested: CanvasObject[] = [];
    for (const id of order.keys()) {
      const item = objects.get(id);
      if (item) requested.push(item);
      else unavailable.push(id);
    }
    // Give each remaining object a fair share. Serve the short bodies first
    // so any unused quota goes to long ones, then restore the caller's order.
    if (fields.includes('content')) requested.sort((a,b) => a.content.length - b.content.length);
    const nameIndex = fields.indexOf('name');
    if (nameIndex > 0) {
      fields.splice(nameIndex, 1);
      fields.unshift('name');
    }
    const neighbors = new Map<string, {refId:string; name:string; nameTruncated?:boolean}>();
    let neighborsTruncated = false;
    for (const [index,item] of requested.entries()) {
      const id = item.id;
      const reserved = remaining - Math.floor(remaining / (requested.length - index));
      remaining -= reserved;
      const row: Record<string, unknown> = { refId: id, kind: item.kind, ...item.sharing },
        del: Delivery = {};
      const nameFirst = fields.length > 1 && fields.includes('name') && charge(item.name);
      if (nameFirst) { row.name = item.name; del.name = true; }
      if (item.figure && (fields.includes('content') || fields.includes('figureSource'))) {
        const figure = {kind:item.figure.kind,description:item.figure.description,version:item.figure.key};
        if ((!fields.includes('figureSource') || remaining > estimateTokens(JSON.stringify(figure)) + 40) && charge(figure)) row.figure = figure;
        else row.hasFigure = true;
      }
      for (const field of fields) {
        if (nameFirst && field === 'name') continue;
        if (field === 'figureSource') {
          requireValue(item.figure && sourceOf, '该节点没有配图', 'FIGURE_UNAVAILABLE');
          const source = sourceOf(item.figure), begin = Math.min(start,source.length);
          const end = Math.min(Number(args.end ?? source.length),source.length);
          const fragment = takeText(source,begin,end), lo = begin + fragment.length;
          Object.assign(row,{figureSource:fragment,start:begin,end:lo,sourceLength:source.length});
          del.figureRange = {start:begin,end:lo,length:source.length};
          if (lo < end) truncated.push({refId:id,field,deliveredEnd:lo,totalLength:source.length,nextStart:lo});
        } else if (field === 'content') {
          const begin = Math.min(start, item.content.length),
            end = Math.min(Number(args.end ?? item.content.length), item.content.length);
          const fragment = takeText(item.content, begin, end),
            lo = begin + fragment.length;
          if (!fragment && begin < end) row.contentOmitted = true;
          else {
            row.content = fragment;
            del.range = [begin, lo];
          }
          row.start = begin;
          row.end = lo;
          row.contentLength = item.content.length;
          if (lo < end)
            truncated.push({ refId: id, field, deliveredEnd: lo, totalLength: item.content.length, nextStart: lo });
        } else if (field === 'edges' || field === 'children') {
          // Membership hashes ignore ordering, so collection cursors use a stable ID order.
          const list = visible(field === 'edges' ? item.edges : item.children).sort(),
            out: unknown[] = [];
          // start/end also page a collection when it is requested on its own.
          const from = fields.length === 1 ? Math.min(start, list.length) : 0;
          for (const ref of list.slice(
            from,
            fields.length === 1 && args.end !== undefined ? Number(args.end) : undefined
          )) {
            const other = objects.get(ref)!;
            let value: Record<string, unknown> = field === 'edges' ? edgePreview(other) : card(other);
            if (!charge(value)) {
              // A short single-field request must still advance past a large child or edge.
              if (out.length || fields.length !== 1) break;
              value =
                field === 'edges'
                  ? { ...edgeRow(other), content: '', contentLength: other.content.length, contentTruncated: true }
                  : { refId: ref, kind: other.kind, name: '', nameTruncated: true };
              if (!charge(value)) break;
            }
            out.push(value);
            if (field === 'edges' && args.includeNeighbors && other.edge) {
              for (const endpoint of [other.edge.sourceNodeId, other.edge.targetNodeId]) {
                const neighbor = objects.get(endpoint);
                if (!neighbor || order.has(endpoint) || neighbors.has(endpoint)) continue;
                const name = neighbor.name.slice(0,80);
                const preview = {refId:endpoint, name, ...(name !== neighbor.name ? {nameTruncated:true} : {})};
                if (neighbors.size >= 10 || !charge(preview)) neighborsTruncated = true;
                else neighbors.set(endpoint, preview);
              }
            }
            record(
              other,
              field === 'edges'
                ? { full: !value.contentTruncated, name: !value.contentTruncated }
                : { name: !value.nameTruncated }
            );
          }
          row[field] = out;
          if (from + out.length < list.length)
            truncated.push({
              refId: id,
              field,
              deliveredEnd: from + out.length,
              totalLength: list.length,
              nextStart: from + out.length,
            });
          if (
            (field === 'edges' && item.kind === 'node') ||
            (field === 'children' && ['document', 'subgraph'].includes(item.kind))
          )
            record(item, { listSlice: { field, start: from, end: from + out.length, length: list.length } });
        } else {
          const value =
            field === 'path' ? item.path : field === 'name' ? item.name : design ? item.design : undefined;
          if (value === undefined) continue;
          const solo = fields.length === 1,
            sliced = solo && (start > 0 || args.end !== undefined);
          if (!sliced && charge(value)) {
            row[field] = value;
            if (field === 'name') del.name = true;
            if (field === 'design') del.design = true;
            continue;
          }
          const body =
            typeof value === 'string' ? value : JSON.stringify(field === 'design' ? displayDesign(value) : value);
          const from = solo ? Math.min(start, body.length) : 0,
            to = solo ? Math.min(Number(args.end ?? body.length), body.length) : body.length;
          const fragment = takeText(body, from, to),
            end = from + fragment.length;
          row[field] = {
            text: fragment,
            encoding: typeof value === 'string' ? 'text' : 'json',
            start: from,
            end,
            totalLength: body.length,
          };
          if (field === 'name' || field === 'design')
            record(item, { metaSlice: { field, start: from, end, length: body.length } });
          if (end < body.length)
            truncated.push({ refId: id, field, deliveredEnd: end, totalLength: body.length, nextStart: end });
        }
      }
      if (item.edge) {
        const { content, ...relationship } = edgeRow(item);
        Object.assign(row, relationship);
      }
      items.push(row);
      record(item, del);
      remaining += reserved;
    }
    items.sort((a,b) => order.get(String(a.refId))! - order.get(String(b.refId))!);
    data = { items, ...(unavailable.length ? { unavailable } : {}), ...(truncated.length ? { truncated } : {}),
      ...(args.includeNeighbors && fields.includes('edges') ? { neighbors:[...neighbors.values()], neighborsTruncated } : {}) };
  } else if (name === 'graph_search') {
    const segments = args.pathSegments as string[] | undefined,
      query = String(args.query ?? ''),
      mode = args.in ?? 'all';
    requireValue(query || segments?.length || args.designTypes || args.under, '请提供查询词、路径或筛选范围');
    const candidates = scopedObjects(objects, args.under, args.recursive !== false).filter((x) => {
      if (
        (args.designTypes as string[] | undefined) &&
        (!x.design || !(args.designTypes as string[]).includes(x.design.type))
      )
        return false;
      if (segments) {
        const path = args.under ? x.path.slice(objects.get(String(args.under))!.path.length) : x.path;
        if (path.length !== segments.length || segments.some((v, i) => v !== path[i])) return false;
      }
      return mode === 'edges' ? !!x.edge : mode === 'all' || !x.edge;
    });
    const fields = candidates.flatMap((item) =>
      (item.edge
        ? ['content']
        : mode === 'names'
          ? ['name']
          : mode === 'content'
            ? ['content']
            : ['name', 'content']
      ).map((field) => ({ item, field, text: field === 'name' ? item.name : item.content }))
        .concat(item.figure && mode !== 'names' ? [{item,field:'figureDescription',text:item.figure.description}] : [])
    );
    const hits = !query
      ? []
      : args.regex
        ? await canvasRegex(
            {
              pattern: query,
              fields: fields.map((f) => f.text),
              flags: args.caseSensitive ? '' : 'i',
              exact: args.match === 'exact',
              all: false,
              maxMatches: fields.length + 1,
            },
            signal
          )
        : fields.flatMap((f, index) => {
            const hit = literalHit(f.text, query, !!args.caseSensitive, args.match === 'exact');
            return hit ? [{ index, start: hit[0], end: hit[1] }] : [];
          });
    const matches = new Map<string, { field: string; start: number; end: number; text: string }[]>();
    for (const hit of hits) {
      const f = fields[hit.index],
        list = matches.get(f.item.id) ?? [],
        start = Math.max(0, hit.start - 40),
        end = Math.min(f.text.length, hit.end + 40, start + 240);
      list.push({ field: f.field, start, end, text: f.text.slice(start, end) });
      matches.set(f.item.id, list);
    }
    const selected = page(
        query ? candidates.filter((x) => matches.has(x.id)) : candidates,
        Number(args.limit ?? 30)
      ),
      items = [];
    for (const item of selected.items) {
      const snippets = matches.get(item.id),
        path = item.path.slice(-8).map((s) => s.slice(0, 160)),
        row = {
          ...card(item),
          path,
          ...(path.length !== item.path.length || item.path.some((s) => s.length > 160)
            ? { pathTruncated: true }
            : {}),
          ...(design && item.design ? { designType: item.design.type } : {}),
          ...(snippets ? { snippets } : {}),
        };
      if (!charge(row)) {
        if (items.length) break;
        row.path = row.path.slice(-1);
        row.pathTruncated = true;
        if (!charge(row)) break;
      }
      items.push(row);
      recordCard(item);
    }
    data = { ...selected, items, hasMore: offset + items.length < selected.total,
      ...(offset + items.length < selected.total ? { nextOffset:offset + items.length } : {}) };
  } else if (name === 'graph_relations') {
    const refs = new Set((args.refs ?? []) as string[]),
      from = args.fromSubgraph,
      to = args.toSubgraph;
    requireValue(Boolean(refs.size) !== Boolean(from) && (!to || from), '请选择节点或目录范围');
    for (const id of refs)
      requireValue(objects.get(id)?.kind === 'node', '关系起点不是当前画布节点', 'OUT_OF_SCOPE');
    const idsBelow = (ref: unknown) =>
      new Set(
        scopedObjects(objects, ref, !!args.recursive)
          .filter((x) => x.kind === 'node')
          .map((x) => x.id)
      );
    const left = from ? idsBelow(from) : refs,
      right = to ? idsBelow(to) : left,
      kind = args.kind ?? 'all';
    const accepts = (a: string, b: string, directed: boolean) =>
      from
        ? ((!directed || args.direction !== 'in') && left.has(a) && right.has(b)) ||
          ((!directed || args.direction !== 'out') && left.has(b) && right.has(a))
        : ((args.direction !== 'in' || !directed) && refs.has(a)) ||
          ((args.direction !== 'out' || !directed) && refs.has(b));
    const rows: { item?: CanvasObject; value: Record<string, unknown>; a: string; b: string }[] = [];
    for (const item of objects.values()) {
      const e = item.edge;
      if (
        e &&
        (kind === 'all' || kind === (e.relationKind ?? 'relation')) &&
        accepts(e.sourceNodeId, e.targetNodeId, e.directed)
      )
        rows.push({ item, value: edgePreview(item), a: e.sourceNodeId, b: e.targetNodeId });
      if (design && item.design)
        for (const [key, relation] of [
          ['memberIds', 'design_member'],
          ['subjectIds', 'design_subject'],
        ] as const)
          if (kind === 'all' || kind === relation)
            for (const target of item.design[key] ?? [])
              if (objects.has(target) && accepts(item.id, target, true))
                rows.push({
                  value: { sourceId: item.id, targetId: target, relationKind: relation },
                  a: item.id,
                  b: target,
                });
    }
    const selected = page(rows, Number(args.limit ?? 100)),
      edges = [],
      designRefs = [],
      neighbors = new Map<string, ReturnType<typeof card>>();
    let count = 0;
    for (const row of selected.items) {
      if (!charge(row.value)) break;
      count++;
      if (row.item) {
        edges.push(row.value);
        record(row.item, { name: !row.value.contentTruncated, full: !row.value.contentTruncated });
      } else designRefs.push(row.value);
      if (args.includeNeighbors)
        for (const id of [row.a, row.b]) {
          const item = objects.get(id);
          if (item && !refs.has(id) && !neighbors.has(id) && charge(card(item))) {
            neighbors.set(id, card(item));
            recordCard(item);
          }
        }
    }
    if (!offset && count === rows.length && kind === 'all' && (!args.direction || args.direction === 'both'))
      for (const id of refs) record(objects.get(id)!, { edges: true });
    data = {
      total: rows.length,
      offset,
      hasMore: offset + count < rows.length,
      ...(offset + count < rows.length ? { nextOffset: offset + count } : {}),
      range: { kind, direction: args.direction ?? 'both', ...(from
        ? { fromSubgraph: from, toSubgraph: to, recursive: !!args.recursive } : { refs: [...refs] }) },
      edges,
      ...(design ? { designRefs } : {}),
      ...(args.includeNeighbors ? { neighbors: [...neighbors.values()] } : {}),
    };
  } else
    data = analyzeCanvas(
      scopedObjects(objects, args.under),
      args,
      Number(args.limit ?? 50),
      charge,
      (ref, name) => {
        const item = objects.get(ref);
        if (item) record(item, { name: name === item.name });
      }
    );
  return { data, deliveries };
}
