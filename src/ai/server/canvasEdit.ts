import { prepareFigure, type PreparedFigure } from './figureStore';
import { figureSpans } from '@/shared/figures';
import type { GraphState } from '@/v3/types';
import { isSubtreeSharedOutsideCanvas, subtreeIds } from '@/v3/documentTrees';
import type { ReviewUnit } from '../reviewTypes';
import { canvasObjects, observe, type CanvasObject, type CanvasSeen } from './canvasFreshness';
import { scopedObjects } from './canvasTools';
import { canvasRegex } from './tableQueryClient';
import { canvasOf, entity, planMutation } from './graph';
import { captureReviewUnits } from './changeReview';
import { DomainError, requireValue } from './errors';
import { isAliasToken } from './graphReferences';
import { editOperationSchemas, validateToolArguments } from './tools';
import { editFailure, requireEditRead } from './canvasEditDiagnostics';

type Op = Record<string, unknown>;
type StaleRef = { refId: string; kind: string; reason: 'updated' | 'deleted' | 'edges_changed' };
export class StaleCanvasTarget extends DomainError {
  constructor(staleRefs: StaleRef[]) {
    super('以下目标内容已有更新，本次修改未执行。请核对最新内容后重试。', 'STALE_TARGET', 409, { staleRefs });
  }
}
export function staleInline(
  error: StaleCanvasTarget,
  objects: Map<string, CanvasObject>,
  workspace: CanvasSeen,
  seq: number
) {
  const rows = [];
  for (const ref of (error.details as { staleRefs: StaleRef[] }).staleRefs) {
    if (rows.length === 3) break;
    if (ref.reason === 'edges_changed') continue;
    const item = objects.get(ref.refId);
    if (!item || item.content.length > 600) continue;
    const row = {
      refId: item.id,
      kind: item.kind,
      ...item.sharing,
      name: item.name,
      content: item.content,
      design: item.design,
      ...(item.edge
        ? {
            sourceId: item.edge.sourceNodeId,
            targetId: item.edge.targetNodeId,
            direction: item.edge.directed ? 'forward' : 'none',
            relationKind: item.edge.relationKind ?? 'relation',
            routeStyle: item.edge.routeStyle,
            membershipFor: item.edge.membershipFor,
          }
        : {}),
      complete: true,
    };
    if (JSON.stringify([...rows, row]).length > 1500) continue;
    rows.push(row);
    observe(workspace, item, seq, { name: true, design: true, full: true });
  }
  return rows.length ? { inlineCurrent: rows } : {};
}
export interface CanvasEditPlan {
  before: GraphState;
  planned: GraphState;
  commands: Op[];
  figures: PreparedFigure[];
  temporary: Record<string, string>;
  reviewUnits: ReviewUnit[];
  initial: CanvasSeen;
  seen: CanvasSeen;
  touches: Set<string>;
  replacements: { operationIndex: number; matches: number; changedObjects: number }[];
  conversions: { refId: string; mode: string; newSubgraphRef?: string; detachedCopy?: boolean; note?: string }[];
}
export async function prepareEdit(
  before: GraphState,
  canvasId: string,
  base: CanvasSeen,
  operations: Op[],
  seq: number,
  signal?: AbortSignal,
  taskId?: string,
  sourceOf?: (figure: NonNullable<CanvasObject['figure']>)=>string,
  delivered?: CanvasSeen
): Promise<CanvasEditPlan> {
  const seen = structuredClone(base),
    temporary: Record<string, string> = Object.create(null),
    commands: Op[] = [],
    figures: PreparedFigure[] = [],
    reviewUnits: ReviewUnit[] = [];
  const touches = new Set<string>(),
    contentChanges = new Map<string,number>(),
    replacements: CanvasEditPlan['replacements'] = [],
    conversions: CanvasEditPlan['conversions'] = [];
  const canvas = canvasOf(before, canvasId),
    design = canvas.mode === 'design',
    schemas = editOperationSchemas(design);
  let planned = before,
    objects = canvasObjects(planned, canvasId),
    currentIndex = 0,
    count = 0;
  function validate(op: Op, depth: number) {
    requireValue(
      op && typeof op === 'object' && !Array.isArray(op) && depth <= 16 && ++count <= 200,
      '单批最多 200 项操作，嵌套深度最多 16 层'
    );
    if (depth > 1)
      requireValue(
        op.op === 'createSubgraph' || op.op === 'createNode',
        op.op === 'createDocument' ? '图文档不能嵌套' : 'children 仅支持创建节点或普通子图'
      );
    const schema = schemas.find((s) => (s.properties.op as { enum: string[] }).enum[0] === op.op);
    requireValue(schema, '未知画布操作');
    validateToolArguments(op, schema);
    if (depth > 1) requireValue(op.parentId === undefined, 'children 的父级由所在目录确定');
    if (op.children) for (const child of op.children as Op[]) validate(child, depth + 1);
  }
  requireValue(Array.isArray(operations) && operations.length, 'operations 不能为空');
  for (const [index, op] of operations.entries()) {
    try { validate(op, 1); }
    catch (error) { editFailure(error, index, typeof op?.id === 'string' && objects.has(op.id) ? op.id : undefined); }
  }
  const resolve = (raw: unknown) => temporary[String(raw)] ?? String(raw);
  function target(id: string, required: 'if_seen' | 'seen' | 'body' | 'members' = 'if_seen', edges = false) {
    requireValue(id !== canvasId, '画布根仅供导航', 'ROOT_READ_ONLY');
    const entry = Object.hasOwn(seen, id) ? seen[id] : undefined,
      item = objects.get(id);
    if (entry && entry.hash !== item?.hash)
      throw new StaleCanvasTarget([{ refId: id, kind: entry.kind, reason: item ? 'updated' : 'deleted' }]);
    requireValue(item, '对象不在当前画布', 'OUT_OF_SCOPE');
    if (edges && entry?.edgeHash !== undefined && entry.edgeHash !== item.edgeHash)
      throw new StaleCanvasTarget([{ refId: id, kind: item.kind, reason: 'edges_changed' }]);
    if (required !== 'if_seen') requireEditRead(item, entry, required, delivered, taskId);
    return item;
  }
  const register = (key: unknown, id: string) => {
    if (key === undefined) return;
    const temp = String(key);
    requireValue(
      temp.length > 0 &&
        temp.length <= 120 &&
        !isAliasToken(temp) &&
        !Object.hasOwn(temporary, temp) &&
        !entity(planned, temp) &&
        !['__proto__', 'constructor', 'prototype'].includes(temp),
      '临时引用重复或与已有对象冲突'
    );
    temporary[temp] = id;
  };
  function owner(id: string | undefined) {
    for (let item = objects.get(id ?? ''); item; item = objects.get(item.parentId ?? ''))
      if (item.kind === 'document') return item.id;
  }
  function boundary(id: string, parent: string) {
    const item = target(id),
      source = owner(item.kind === 'document' ? item.parentId : id),
      dest = owner(parent);
    if (
      dest &&
      [...subtreeIds(planned, canvasOf(planned, canvasId), id)].some(
        (i) => planned.documents[i]?.kind === 'document'
      )
    )
      throw new DomainError('图文档不能嵌套');
    if (source === dest) return;
    for (const ref of new Set([id, source, dest, parent === canvasId ? undefined : parent]))
      if (ref && isSubtreeSharedOutsideCanvas(planned, canvasId, ref))
        throw new DomainError('跨归属移动涉及其他画布正在使用的子树', 'SHARED_DOCUMENT_BOUNDARY');
  }
  function mutate(command: Op) {
    const previous = planned,
      oldObjects = objects;
    const result = planMutation(planned, canvasId, command, 'ai');
    planned = result.state;
    objects = canvasObjects(planned, canvasId);
    reviewUnits.push(...captureReviewUnits(previous, planned, canvasId, command, result.id));
    if (command.type === 'setNodeFigure') {
      const prepared = command.figure ? prepareFigure(command.figure) : undefined;
      if (prepared) figures.push(prepared);
      commands.push({...command,figure:prepared?.figure ?? null});
    } else commands.push(command);
    for (const [id, old] of oldObjects) {
      const next = objects.get(id);
      if (old.hash === next?.hash && old.edgeHash === next?.edgeHash) continue;
      touches.add(id);
      if (next?.kind === 'node' && old.content !== next.content) contentChanges.set(id,currentIndex);
      const entry = Object.hasOwn(seen, id) ? seen[id] : undefined;
      if (!entry || entry.hash !== old.hash) continue;
      if (!next) {
        delete seen[id];
        continue;
      }
      if (old.figure?.key !== next.figure?.key) {
        delete entry.figurePrefix;
        if (next.figure) { entry.figureRead = next.figure.key; entry.figureTaskId = taskId; }
        else { delete entry.figureRead; delete entry.figureTaskId; }
      }
      entry.hash = next.hash;
      entry.kind = next.kind;
      entry.lastSeq = seq;
      if (entry.memberPrefix !== undefined && old.hash !== next.hash) delete entry.memberPrefix;
      if (entry.edgePage && old.edgeHash !== next.edgeHash) delete entry.edgePage;
      if (entry.metaPrefix && (old.name !== next.name || old.design !== next.design)) delete entry.metaPrefix;
      if (old.content !== next.content && !entry.fullBody) delete entry.bodyRanges;
      if (entry.edgeHash !== undefined && entry.edgeHash === old.edgeHash) entry.edgeHash = next.edgeHash;
    }
    for (const [id,item] of objects) if (!oldObjects.has(id)) {
      touches.add(id);
      if (item.kind === 'node') contentChanges.set(id,currentIndex);
    }
    return result;
  }
  function editableFigure(id:string) {
    const item = target(id,'seen');
    requireValue(item.kind === 'node', '只有节点可以配图');
    if (item.figure) requireEditRead(item, seen[id], 'figureSource', delivered, taskId);
    return item.figure;
  }
  function setFigure(id: string, value: unknown) {
    const figure = editableFigure(id);
    requireValue(value !== null || figure, '此节点没有可移除的图');
    mutate({type:'setNodeFigure',id,figure:value,expectedKey:figure?.key ?? null});
  }
  const setField = (item: CanvasObject, field: 'name' | 'content', value: string) =>
    mutate(
      item.edge
        ? { type: 'updateEdge', id: item.id, patch: { edgeContent: value } }
        : {
            type:
              item.kind === 'node'
                ? 'updateNodeText'
                : item.kind === 'document'
                  ? 'updateDocumentText'
                  : 'updateSubgraphText',
            id: item.id,
            field,
            value,
          }
    );
  const asDesign = (op: Op) => {
    const fields: Op = {};
    for (const key of ['design', 'designPatch', 'designListPatch'])
      if (op[key]) {
        const data = structuredClone(op[key]) as Op;
        for (const k of [
          'memberIds',
          'subjectIds',
          'addMemberIds',
          'removeMemberIds',
          'addSubjectIds',
          'removeSubjectIds',
        ])
          if (Array.isArray(data[k]))
            data[k] = (data[k] as string[]).map((ref) => {
              const id = resolve(ref);
              target(id);
              return id;
            });
        fields[key] = data;
      }
    return fields;
  };
  const full = (id: string) =>
    observe(seen, objects.get(id)!, seq, { name: true, design: true, full: true, members: true });
  const verifyParent = (raw: unknown) => {
    if (raw === undefined) return canvasId;
    const parent = resolve(raw),
      item = target(parent);
    requireValue(['document', 'subgraph'].includes(item.kind), '父级须为目录');
    return parent;
  };
  function create(op: Op, parent: string, delayed: { id: string; op: Op }[]) {
    const document = op.op === 'createDocument',
      node = op.op === 'createNode';
    if (document) requireValue(!owner(parent), '图文档不能嵌套');
    const ids = (op.wrapIds as string[] | undefined)?.map(resolve) ?? [];
    for (const id of ids) {
      boundary(id, parent);
      if (document) {
        requireValue(
          ![...subtreeIds(planned, canvasOf(planned, canvasId), id)].some(
            (i) => planned.documents[i]?.kind === 'document'
          ),
          '图文档不能嵌套'
        );
        requireValue(
          !isSubtreeSharedOutsideCanvas(planned, canvasId, id),
          '待归类对象被其他画布使用',
          'SHARED_DOCUMENT_BOUNDARY'
        );
      }
    }
    const result = mutate({
      type: node ? 'createNode' : 'createSubgraph',
      name: op.name,
      content: op.content ?? '',
      parentId: parent,
      ...(!node ? { ids } : {}),
      ...(op.design ? { design: { type: (op.design as Op).type } } : {}),
    });
    const id = result.id!;
    register(op.tempId, id);
    if (document) mutate({ type: 'registerDocument', id });
    full(id);
    if (node && op.figure) setFigure(id,op.figure);
    if (op.design) delayed.push({ id, op });
    for (const child of (op.children ?? []) as Op[]) create(child, id, delayed);
  }
  async function batch(op: Op, operationIndex: number) {
    const wanted = new Set(((op.refs ?? []) as string[]).map(resolve));
    const missingStale: StaleRef[] = [];
    for (const id of wanted) {
      if (objects.has(id)) continue;
      if (Object.hasOwn(seen, id)) missingStale.push({ refId: id, kind: seen[id].kind, reason: 'deleted' });
      else requireValue(false, '对象不在当前画布', 'OUT_OF_SCOPE');
    }
    if (missingStale.length) throw new StaleCanvasTarget(missingStale);
    if (op.under) target(resolve(op.under));
    const fields = scopedObjects(objects, op.under ? resolve(op.under) : undefined, op.recursive !== false)
      .filter((x) => !wanted.size || wanted.has(x.id))
      .flatMap((item) => {
        const selected = new Set((op.targets ?? ['content']) as string[]);
        return (
          item.edge
            ? selected.has('edgeContent')
              ? ['content']
              : []
            : ['name', 'content'].filter((f) => selected.has(f))
        ).map((field) => ({
          item,
          field: field as 'name' | 'content',
          value: field === 'name' ? item.name : item.content,
        }));
      });
    const find = String(op.find);
    requireValue(find.length, 'find 不能为空');
    const max = Number(op.maxReplacements ?? 100),
      pattern = op.regex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hits = await canvasRegex(
      {
        pattern,
        fields: fields.map((f) => f.value),
        flags: op.caseSensitive !== false ? '' : 'i',
        all: true,
        maxMatches: max + 1,
      },
      signal
    );
    requireValue(hits.length <= max, '命中数量超过 maxReplacements，请缩小范围', 'REPLACEMENT_LIMIT');
    const hitFields = new Set(hits.map((hit) => hit.index));
    count += Math.max(0, hitFields.size - 1);
    requireValue(count <= 200, '单批最多 200 项展开操作，请缩小替换范围');
    const staleRefs: StaleRef[] = [];
    for (const id of new Set([...hitFields].map((index) => fields[index].item.id))) {
      const entry = Object.hasOwn(seen, id) ? seen[id] : undefined;
      if (entry && entry.hash !== objects.get(id)!.hash)
        staleRefs.push({ refId: id, kind: entry.kind, reason: 'updated' });
    }
    if (staleRefs.length) throw new StaleCanvasTarget(staleRefs);
    const changes = new Map<number, string>();
    for (const hit of hits.reverse()) {
      const f = fields[hit.index];
      if (f.item.edge)
        requireValue(
          objects.has(f.item.edge.sourceNodeId) && objects.has(f.item.edge.targetNodeId),
          '画布外边仅供读取',
          'OUT_OF_SCOPE'
        );
      const current = changes.get(hit.index) ?? f.value;
      const replacement = op.regex
        ? String(op.replace).replace(/\$(\$|&|\d{1,2})/g, (whole, token: string) =>
            token === '$'
              ? '$'
              : token === '&'
                ? f.value.slice(hit.start, hit.end)
                : Number(token) > 0 && Number(token) <= hit.groups.length
                  ? (hit.groups[Number(token) - 1] ?? '')
                  : whole
          )
        : String(op.replace);
      changes.set(hit.index, current.slice(0, hit.start) + replacement + current.slice(hit.end));
    }
    const changed = new Set<string>();
    for (const [i, value] of changes) {
      const f = fields[i];
      if (f.value === value) continue;
      changed.add(f.item.id);
      setField(f.item, f.field, value);
    }
    replacements.push({ operationIndex, matches: hits.length, changedObjects: changed.size });
  }
  async function applyOperation(op: Op, operationIndex: number) {
    if (signal?.aborted) throw new DomainError('写入已中止', 'RUN_INVALID');
    const kind = String(op.op),
      id = resolve(op.id);
    if (['createNode', 'createSubgraph', 'createDocument'].includes(kind)) {
      const delayed: { id: string; op: Op }[] = [];
      create(op, verifyParent(op.parentId), delayed);
      for (const entry of delayed) mutate({ type: 'updateDesignNode', id: entry.id, ...asDesign(entry.op) });
    } else if (kind === 'batchReplace') await batch(op, operationIndex);
    else if (kind === 'move') {
      const parent = verifyParent(op.parentId),
        ids = (op.ids as string[]).map(resolve);
      for (const id of ids) boundary(id, parent);
      mutate({ type: 'move', ids, parentId: parent });
    } else if (kind === 'createEdge' || kind === 'updateEdge') {
      if (kind === 'updateEdge') requireValue(target(id, 'seen').kind === 'edge', '请选择边');
      const patch: Op = {};
      for (const [from, to] of [
        ['sourceId', 'sourceNodeId'],
        ['targetId', 'targetNodeId'],
      ])
        if (op[from] !== undefined) {
          const endpoint = resolve(op[from]);
          requireValue(target(endpoint).kind === 'node', '边端点须为节点');
          patch[to] = endpoint;
        }
      if (op.content !== undefined) patch.edgeContent = op.content;
      if (op.routeStyle !== undefined) patch.routeStyle = op.routeStyle;
      if (op.relationKind !== undefined) patch.relationKind = op.relationKind;
      if (kind === 'createEdge') {
        patch.directed =
          op.direction === 'forward' || (op.direction === undefined && op.relationKind === 'dependency');
        const fresh = mutate({ type: kind, input: patch }).id!;
        register(op.tempId, fresh);
        full(fresh);
      } else {
        if (op.direction !== undefined) patch.direction = op.direction;
        requireValue(Object.keys(patch).length, '缺少要修改的边字段');
        mutate({ type: kind, id, patch });
      }
    } else if (kind.startsWith('update')) {
      const deep = op.content !== undefined || !!(op.design || op.designPatch || op.designListPatch),
        item = target(id, deep ? 'body' : 'seen');
      requireValue(
        (kind === 'updateNode' && item.kind === 'node') ||
          (kind === 'updateDocument' && item.kind === 'document') ||
          (kind === 'updateSubgraph' && item.kind === 'subgraph'),
        '对象类型不匹配'
      );
      requireValue(deep || op.name !== undefined || op.figure !== undefined, '缺少要修改的字段');
      for (const field of ['name', 'content'] as const)
        if (op[field] !== undefined) setField(item, field, String(op[field]));
      if (op.figure !== undefined) setFigure(id, op.figure);
      if (op.design || op.designPatch || op.designListPatch)
        mutate({ type: 'updateDesignNode', id, ...asDesign(op) });
    } else if (kind === 'patchText') {
      const item = target(id, 'seen'), old = String(op.oldText);
      const patch = (source:string,label:string) => {
        const start=source.indexOf(old);
        requireValue(!item.edge, '边说明请用 updateEdge 修改');
        const conflict = !old.length || start < 0 ? 'none' : source.indexOf(old,start+1) >= 0 ? 'multiple' : undefined;
        requireValue(!conflict, 'oldText 须在目标'+label+'中唯一命中，'+
          (conflict === 'none' ? '当前没有匹配，请核对原文。' : '当前匹配多处，请补充相邻文字。'),
          'TEXT_MATCH_CONFLICT', { match:conflict, field:op.field ?? 'content' });
        return source.slice(0,start) + op.newText + source.slice(start + old.length);
      };
      if (op.field === 'figureSource') {
        const figure=editableFigure(id);
        requireValue(figure,'节点没有配图');
        const source=figures.find(a=>a.figure.key===figure.key)?.source ?? sourceOf?.(figure);
        requireValue(source!==undefined,'图源缺失','FIGURE_UNAVAILABLE');
        setFigure(id,{kind:figure.kind,description:figure.description,source:patch(source,'图源')});
      } else setField(item, 'content',patch(item.content,'正文'));
    } else if (kind === 'deleteSubgraph') {
      requireValue(target(id, 'members').kind === 'subgraph', '请选择普通子图');
      for (const child of subtreeIds(planned, canvasOf(planned, canvasId), id)) target(child, 'if_seen', true);
      mutate({ type: kind, id, mode: op.mode });
    } else if (kind === 'deleteNode' || kind === 'deleteEdge') {
      requireValue(
        target(id, kind === 'deleteNode' ? 'body' : 'seen', kind === 'deleteNode').kind ===
          (kind === 'deleteNode' ? 'node' : 'edge'),
        '对象类型不匹配'
      );
      mutate({ type: kind, id });
    } else if (kind === 'duplicate') {
      const source = target(id);
      requireValue(!source.edge, '请选择节点或目录');
      const known = seen[id]?.fullBody,
        newId = mutate({ type: 'duplicate', id, parentId: verifyParent(op.parentId), name: op.name }).id!;
      register(op.tempId, newId);
      observe(seen, objects.get(newId)!, seq, { full: !!known, name: !!op.name });
    } else {
      const item = target(id, 'seen'),
        entry = structuredClone(seen[id]);
      if (kind === 'toDocument') {
        requireValue(item.kind === 'subgraph', '请选择普通子图');
        requireValue(
          !owner(id) &&
            ![...subtreeIds(planned, canvasOf(planned, canvasId), id)].some(
              (ref) => planned.documents[ref]?.kind === 'document'
            ),
          '图文档不能嵌套'
        );
        requireValue(
          !isSubtreeSharedOutsideCanvas(planned, canvasId, id),
          '待转换的子树被其他画布使用',
          'SHARED_DOCUMENT_BOUNDARY'
        );
        mutate({ type: 'registerDocument', id });
      } else if (kind === 'toSubgraph') {
        requireValue(item.kind === 'document', '请选择图文档');
        const result = mutate({ type: 'convertDocumentToLocalSubgraph', id });
        observe(seen, objects.get(result.id!)!, seq, { full: entry.fullBody });
        conversions.push({
          refId: id,
          mode: 'detach_copy',
          detachedCopy: true,
          newSubgraphRef: result.id,
          note: '已保留源图文档并在当前画布生成独立普通子图副本，当前画布内及连向其他图文档的关联连线已按规则保留；如需继续编辑副本内部对象，请先读取新子图引用。',
        });
      } else {
        requireValue(kind === 'unmountDocument' && item.kind === 'document', '请选择图文档');
        mutate({ type: 'removeDocument', id });
      }
    }
  }
  for (const [index, op] of operations.entries()) {
    currentIndex = index;
    try { await applyOperation(op, index); }
    catch (error) { editFailure(error, index, typeof op.id === 'string' && objects.has(op.id) ? op.id : undefined); }
  }
  for (const [id,index] of contentChanges) {
    const node = planned.nodes[id];
    if (node && node.content !== before.nodes[id]?.content && figureSpans(node.content).length)
      editFailure(new DomainError('节点配图请使用 figure 字段，正文和图画分开保存'),index,before.nodes[id] ? id : undefined);
  }
  return { before, planned, commands, figures, temporary, reviewUnits, initial: base, seen, touches, conversions, replacements };
}
