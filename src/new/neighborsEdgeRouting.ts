import type { RenderEdge, RenderModel } from '@/v3/layout';
import {
  attachmentPoint,
  makeEdgeRoute,
  makeStubRoute,
  placeEdgeLabel,
  portPoint,
  routeBounds,
  sideVector,
  type EdgeLabel,
} from '@/v3/edgeGeometry';
import { assignSeats } from '@/v3/edgeRoutingGeometry';
import { routeAroundObstacles } from '@/v3/obstacleRouter';
import { RectangleIndex, intersects } from '@/v3/rectangleIndex';
import { routeIsClear } from '@/v3/routeValidation';
import type { ConnectionSide, Point, Rect } from '@/v3/types';
import { RECORD_HEADER_HEIGHT } from '@/v3/types';

export interface NeighborsRoutingOptions {
  viewport?: Rect;
  labels?: boolean;
  expandedEdgeIds?: readonly string[];
}

const centerOf = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

/**
 * Dedicated 2D edge router for `neighbors` mode.
 * Because non-neighbor nodes are hidden, the scene is a sparse star/radial graph:
 * - Polar/coordinate-ordered ports on every side eliminate spoke crossings at focus exits.
 * - Direct smooth curves only avoid actually visible node cards / collapsed cards,
 *   never making wide detours around hollow expanded subgraph frames.
 */
export function routeNeighborsPlanarEdges(
  model: RenderModel,
  options: NeighborsRoutingOptions = {},
): RenderEdge[] {
  if (!model.edges.length) return model.edges;

  const blocks = model.blocksById;
  const solidNodes = model.blocks.filter(b => b.kind === 'node' || b.collapsed);
  const occupied = new RectangleIndex(
    model.blocks.map(b =>
      b.kind === 'node' || b.collapsed
        ? b.rect
        : { ...b.rect, height: b.headerHeight ?? RECORD_HEADER_HEIGHT },
    ),
  );
  const expanded = new Set(options.expandedEdgeIds ?? []);

  type SideAttach = {
    edgeId: string;
    end: 'source' | 'target';
    preferred: number;
    otherCoord: number;
    side: ConnectionSide;
  };
  const sideBuckets = new Map<string, SideAttach[]>();
  const parallelGroups = new Map<string, string[]>();
  const edgeSides = new Map<string, { sourceSide: ConnectionSide; targetSide: ConnectionSide }>();

  const pushBucket = (blockId: string, item: SideAttach) => {
    const key = `${blockId}:${item.side}`;
    const list = sideBuckets.get(key);
    if (list) list.push(item);
    else sideBuckets.set(key, [item]);
  };

  for (const rendered of model.edges) {
    if (rendered.kind !== 'full' || !rendered.sourceBlockId || !rendered.targetBlockId) continue;
    const src = blocks.get(rendered.sourceBlockId), dst = blocks.get(rendered.targetBlockId);
    if (!src || !dst) continue;
    const srcC = centerOf(src.rect), dstC = centerOf(dst.rect);
    const a = attachmentPoint(src.rect, dstC), b = attachmentPoint(dst.rect, srcC);
    edgeSides.set(rendered.edge.edgeId, { sourceSide: a.side, targetSide: b.side });

    const aHoriz = a.side === 'top' || a.side === 'bottom';
    const bHoriz = b.side === 'top' || b.side === 'bottom';
    pushBucket(src.id, {
      edgeId: rendered.edge.edgeId,
      end: 'source',
      side: a.side,
      preferred: (aHoriz ? a.at - src.rect.x : a.at - src.rect.y),
      otherCoord: aHoriz ? dstC.x : dstC.y,
    });
    pushBucket(dst.id, {
      edgeId: rendered.edge.edgeId,
      end: 'target',
      side: b.side,
      preferred: (bHoriz ? b.at - dst.rect.x : b.at - dst.rect.y),
      otherCoord: bHoriz ? srcC.x : srcC.y,
    });

    const pairKey = src.id < dst.id ? `${src.id}\0${dst.id}` : `${dst.id}\0${src.id}`;
    const list = parallelGroups.get(pairKey);
    if (list) list.push(rendered.edge.edgeId);
    else parallelGroups.set(pairKey, [rendered.edge.edgeId]);
  }

  // Assign monotonically ordered seats along each (block, side) to prevent crossings near node borders.
  const assignedPoints = new Map<string, Point>();
  for (const [bucketKey, items] of sideBuckets) {
    const sep = bucketKey.lastIndexOf(':');
    const blockId = bucketKey.slice(0, sep);
    const side = bucketKey.slice(sep + 1) as ConnectionSide;
    const block = blocks.get(blockId);
    if (!block) continue;
    items.sort((u, v) => u.otherCoord - v.otherCoord || u.preferred - v.preferred || u.edgeId.localeCompare(v.edgeId));
    const horiz = side === 'top' || side === 'bottom';
    const length = horiz ? block.rect.width : block.rect.height;
    const base = horiz ? block.rect.x : block.rect.y;
    const seats = assignSeats(
      items.length,
      length,
      { gap: 18, minGap: 8, margin: 10 },
      items.map(item => item.preferred),
    );
    items.forEach((item, i) => {
      assignedPoints.set(`${item.edgeId}:${item.end}`, portPoint(block.rect, side, base + seats.offsets[i]));
    });
  }

  return model.edges.map(rendered => {
    if (rendered.kind !== 'full' || !rendered.sourceBlockId || !rendered.targetBlockId) {
      // Ensure `outside` / stub edges stay anchored to their temporary visible endpoint rect (P1-3).
      const isTargetFree = rendered.freeEnd === 'target';
      const anchorId = (isTargetFree ? rendered.sourceBlockId : rendered.targetBlockId) ?? rendered.sourceBlockId ?? rendered.targetBlockId;
      const anchorBlock = anchorId ? blocks.get(anchorId) : undefined;
      if (!anchorBlock) return rendered;
      const fixed = isTargetFree ? rendered.source : rendered.target;
      const free = isTargetFree ? rendered.target : rendered.source;
      const r = anchorBlock.rect;
      const onBorder = fixed.x >= r.x - 2 && fixed.x <= r.x + r.width + 2 && fixed.y >= r.y - 2 && fixed.y <= r.y + r.height + 2;
      if (onBorder) return rendered;
      const side = isTargetFree ? rendered.sourceSide : rendered.targetSide;
      const mid = (side === 'top' || side === 'bottom') ? r.x + r.width / 2 : r.y + r.height / 2;
      const nextFixed = portPoint(r, side, mid);
      const stubDx = free.x - fixed.x, stubDy = free.y - fixed.y;
      const stubLen = Math.hypot(stubDx, stubDy);
      const vec = sideVector(side);
      const nextFree = stubLen > 4 && stubLen < 220
        ? { x: nextFixed.x + stubDx, y: nextFixed.y + stubDy }
        : { x: nextFixed.x + vec.x * 56, y: nextFixed.y + vec.y * 56 };
      const nextSource = isTargetFree ? nextFixed : nextFree;
      const nextTarget = isTargetFree ? nextFree : nextFixed;
      return { ...rendered, source: nextSource, target: nextTarget, route: makeStubRoute(nextSource, nextTarget) };
    }
    const src = blocks.get(rendered.sourceBlockId), dst = blocks.get(rendered.targetBlockId);
    const sides = edgeSides.get(rendered.edge.edgeId);
    if (!src || !dst || !sides) return rendered;

    const source = assignedPoints.get(`${rendered.edge.edgeId}:source`) ?? rendered.source;
    const target = assignedPoints.get(`${rendered.edge.edgeId}:target`) ?? rendered.target;
    const pairKey = src.id < dst.id ? `${src.id}\0${dst.id}` : `${dst.id}\0${src.id}`;
    const siblings = parallelGroups.get(pairKey) ?? [rendered.edge.edgeId];
    const lane = siblings.length > 1 ? siblings.indexOf(rendered.edge.edgeId) - (siblings.length - 1) / 2 : 0;

    let route = makeEdgeRoute(
      source,
      target,
      sides.sourceSide,
      sides.targetSide,
      lane,
      1,
      src.id < dst.id,
    );

    // Only avoid other visible node cards (never giant hollow expanded subgraph containers).
    if (solidNodes.length > 2) {
      const box = routeBounds(route);
      const blockers = solidNodes
        .filter(b =>
          b.id !== src.id &&
          b.id !== dst.id &&
          b.rect.x <= box.x + box.width + 8 &&
          b.rect.x + b.rect.width >= box.x - 8 &&
          b.rect.y <= box.y + box.height + 8 &&
          b.rect.y + b.rect.height >= box.y - 8,
        )
        .map(b => b.rect);
      if (blockers.length && !routeIsClear(route, blockers, [src.rect, dst.rect])) {
        const allOtherNodes = solidNodes.filter(b => b.id !== src.id && b.id !== dst.id).map(b => b.rect);
        const rerouted = routeAroundObstacles(
          source,
          target,
          sides.sourceSide,
          sides.targetSide,
          allOtherNodes,
          8,
          [src.rect, dst.rect],
          undefined,
          {},
          'curve',
        );
        if (!rerouted.fallback) route = rerouted;
      }
    }

    let label: EdgeLabel | undefined;
    const text = rendered.aggregateEdgeIds ? `${rendered.aggregateEdgeIds.length} 条关系` : rendered.edge.edgeContent;
    const bounds = routeBounds(route);
    if (
      ((options.labels !== false && rendered.edge.edgeContent.trim()) ||
        expanded.has(rendered.edge.edgeId) ||
        rendered.aggregateEdgeIds) &&
      (!options.viewport || intersects(bounds, options.viewport, 80) || expanded.has(rendered.edge.edgeId))
    ) {
      label = placeEdgeLabel(route, text, occupied, options.viewport);
      occupied.add(label.rect);
    }

    return {
      ...rendered,
      source,
      target,
      sourceSide: sides.sourceSide,
      targetSide: sides.targetSide,
      route,
      routeSeed: true,
      label,
    };
  });
}
