import type { RenderBlock, RenderEdge, RenderModel } from '../v3/layout';
import type { Point, Rect } from '../v3/types';
import { choosePorts, makeEdgeRoute, makeStubRoute, portPoint, sideVector } from '../v3/edgeGeometry';
import { projectedEdgeEndpoints, type GranularityIndex, type GranularityProjection } from './canvasGranularity';

export interface PlanarNeighborsLayoutOptions {
  /** Keep the new focal core centered at this world position (used by 3-stage transition #3 so clicked focus stays put). */
  anchorOrigin?: Point;
  /** Live world centers of previously rendered neighbor cards so shared neighbors preserve calm directions. */
  existingCenters?: ReadonlyMap<string, Point>;
}

interface BoxItem {
  block: RenderBlock;
  w: number;
  h: number;
  cx: number;
  cy: number;
  pinned: boolean;
  isCore: boolean;
  targetAngle: number;
  targetRx: number;
  targetRy: number;
}

const goldenAngle = Math.PI * (3 - Math.sqrt(5));

/**
 * Pure transient 2D repulsive/radial layout for `neighbors` scope:
 * - Removes all enclosing region boxes (only nodes and 1-hop edges remain);
 * - Focus is strictly a node or original edge (#7);
 * - Shortens all 1-hop edges into compact compass-faithful elliptical rings with iterative
 *   rectangle collision separation so cards never overlap and jump arrows aren't needed;
 * - Supports `anchorOrigin` & `existingCenters` for seamless 3-stage focus transitions (#3);
 * - Never writes back to persisted `GraphState` coordinates.
 */
export function layoutPlanarNeighbors(
  baseModel: RenderModel,
  index: GranularityIndex,
  scene: GranularityProjection,
  focusId: string,
  options?: PlanarNeighborsLayoutOptions,
): RenderModel {
  const nodeBlocks = baseModel.blocks.filter(b => b.kind === 'node');
  if (!nodeBlocks.length) {
    return { ...baseModel, blocks: [], blocksById: new Map() };
  }

  const coreIds = new Set<string>();
  if (index.nodeIds.has(focusId)) {
    coreIds.add(focusId);
  } else {
    const edge = index.edgesById.get(focusId);
    if (edge) {
      for (const end of projectedEdgeEndpoints(scene, edge)) {
        if (index.nodeIds.has(end)) coreIds.add(end);
      }
    }
  }
  if (!coreIds.size) coreIds.add(nodeBlocks[0].id);

  const coreBlocks = nodeBlocks.filter(b => coreIds.has(b.id));
  const externalBlocks = nodeBlocks.filter(b => !coreIds.has(b.id));

  let sumX = 0, sumY = 0;
  for (const b of coreBlocks) {
    sumX += b.rect.x + b.rect.width / 2;
    sumY += b.rect.y + b.rect.height / 2;
  }
  const origCentroidX = sumX / Math.max(1, coreBlocks.length);
  const origCentroidY = sumY / Math.max(1, coreBlocks.length);
  const originX = options?.anchorOrigin?.x ?? origCentroidX;
  const originY = options?.anchorOrigin?.y ?? origCentroidY;
  const existingCenters = options?.existingCenters;

  const items: BoxItem[] = [];
  let coreHalfW = 110;
  let coreHalfH = 44;

  // 1) Place focal core (1 node or 2 endpoints of a focal edge) cleanly at originX, originY.
  if (coreBlocks.length === 1) {
    const b = coreBlocks[0];
    coreHalfW = b.rect.width / 2;
    coreHalfH = b.rect.height / 2;
    items.push({
      block: b, w: b.rect.width, h: b.rect.height,
      cx: originX, cy: originY, pinned: true, isCore: true,
      targetAngle: 0, targetRx: 0, targetRy: 0,
    });
  } else {
    const [a, b] = coreBlocks;
    const prevA = existingCenters?.get(a.id);
    const prevB = existingCenters?.get(b.id);
    const prevDist = prevA && prevB ? Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y) : 0;
    const minSep = Math.min(a.rect.width, b.rect.width) * 0.5 + 32;
    const maxSep = Math.max(a.rect.width, b.rect.width) * 4.2 + 520;
    const prevOverlaps = Boolean(
      prevA && prevB &&
      Math.abs(prevB.x - prevA.x) < (a.rect.width + b.rect.width) / 2 + 12 &&
      Math.abs(prevB.y - prevA.y) < (a.rect.height + b.rect.height) / 2 + 10,
    );
    if (prevA && prevB && !prevOverlaps && prevDist >= minSep && prevDist <= maxSep) {
      // Pin both already-displayed endpoints at their exact live coordinates (0px Beat-1 jump on node -> edge, P1-5).
      const ang = Math.atan2(prevB.y - prevA.y, prevB.x - prevA.x);
      items.push({
        block: a, w: a.rect.width, h: a.rect.height, cx: prevA.x, cy: prevA.y,
        pinned: true, isCore: true, targetAngle: ang + Math.PI, targetRx: prevDist * 0.5, targetRy: prevDist * 0.5,
      });
      items.push({
        block: b, w: b.rect.width, h: b.rect.height, cx: prevB.x, cy: prevB.y,
        pinned: true, isCore: true, targetAngle: ang, targetRx: prevDist * 0.5, targetRy: prevDist * 0.5,
      });
      coreHalfW = Math.max(Math.abs(prevA.x - originX) + a.rect.width / 2, Math.abs(prevB.x - originX) + b.rect.width / 2);
      coreHalfH = Math.max(Math.abs(prevA.y - originY) + a.rect.height / 2, Math.abs(prevB.y - originY) + b.rect.height / 2);
    } else {
      const dx = prevA && prevB
        ? prevB.x - prevA.x
        : (b.rect.x + b.rect.width / 2) - (a.rect.x + a.rect.width / 2);
      const dy = prevA && prevB
        ? prevB.y - prevA.y
        : (b.rect.y + b.rect.height / 2) - (a.rect.y + a.rect.height / 2);
      const ang = Math.hypot(dx, dy) > 1 ? Math.atan2(dy, dx) : 0;
      const sep = Math.max(a.rect.width, b.rect.width) * 0.65 + 68;
      const ox = Math.cos(ang) * sep * 0.5, oy = Math.sin(ang) * sep * 0.5;
      items.push({
        block: a, w: a.rect.width, h: a.rect.height, cx: originX - ox, cy: originY - oy,
        pinned: true, isCore: true, targetAngle: ang + Math.PI, targetRx: sep * 0.5, targetRy: sep * 0.5,
      });
      items.push({
        block: b, w: b.rect.width, h: b.rect.height, cx: originX + ox, cy: originY + oy,
        pinned: true, isCore: true, targetAngle: ang, targetRx: sep * 0.5, targetRy: sep * 0.5,
      });
      coreHalfW = Math.abs(ox) + Math.max(a.rect.width, b.rect.width) / 2;
      coreHalfH = Math.abs(oy) + Math.max(a.rect.height, b.rect.height) / 2;
    }
  }

  // 2) Arrange external 1-hop neighbors on compact compass-faithful elliptical rings around core.
  if (externalBlocks.length > 0) {
    const extWithAngle = externalBlocks.map((b, i) => {
      const livePrev = existingCenters?.get(b.id);
      const dx = livePrev
        ? livePrev.x - originX
        : (b.rect.x + b.rect.width / 2) - origCentroidX;
      const dy = livePrev
        ? livePrev.y - originY
        : (b.rect.y + b.rect.height / 2) - origCentroidY;
      const dist = Math.hypot(dx, dy);
      const angle = dist > 4 ? Math.atan2(dy, dx) : (i * goldenAngle) % (Math.PI * 2);
      return { block: b, angle, hasLivePrev: Boolean(livePrev) };
    }).sort((a, b) => a.angle - b.angle || a.block.id.localeCompare(b.block.id));

    let avgW = 0, avgH = 0;
    for (const { block } of extWithAngle) { avgW += block.rect.width; avgH += block.rect.height; }
    avgW /= extWithAngle.length;
    avgH /= extWithAngle.length;

    let cursor = 0;
    let ringIdx = 0;
    while (cursor < extWithAngle.length) {
      // Generous radial spacing gives edge labels breathing room and fills the viewport cleanly (#2).
      const rx = coreHalfW + avgW * 0.55 + 158 + ringIdx * (avgW + 88);
      const ry = coreHalfH + avgH * 0.55 + 132 + ringIdx * (avgH + 94);
      const perimeter = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
      const slotSpan = Math.hypot(avgW * 0.85, avgH * 0.85) + 54;
      const capacity = Math.max(6, Math.floor(perimeter / slotSpan));
      const slice = extWithAngle.slice(cursor, cursor + capacity);
      const count = slice.length;
      const phaseOffset = ringIdx % 2 === 1 ? Math.PI / Math.max(1, count) : (count <= 4 ? -Math.PI / 6 : 0);

      for (let i = 0; i < count; i++) {
        const entry = slice[i];
        const evenAngle = -Math.PI + (2 * Math.PI * (i + 0.5)) / count + phaseOffset;
        const delta = Math.atan2(Math.sin(entry.angle - evenAngle), Math.cos(entry.angle - evenAngle));
        // For sparse neighborhoods (<= 6), keep cards fanned evenly across all quadrants so they never clump.
        const blend = entry.hasLivePrev ? 0.52 : (count <= 6 ? 0.24 : 0.34);
        const placedAngle = evenAngle + delta * blend;
        const livePrev = existingCenters?.get(entry.block.id);
        let pinLive = false;
        if (livePrev) {
          const dist = Math.hypot(livePrev.x - originX, livePrev.y - originY);
          const bw = entry.block.rect.width, bh = entry.block.rect.height;
          if (dist <= Math.max(rx, ry) * 1.55) {
            const overlapsPinned = items.some(it =>
              it.pinned &&
              Math.abs(livePrev.x - it.cx) < (bw + it.w) / 2 + 18 &&
              Math.abs(livePrev.y - it.cy) < (bh + it.h) / 2 + 15,
            );
            if (!overlapsPinned) pinLive = true;
          }
        }
        items.push({
          block: entry.block,
          w: entry.block.rect.width,
          h: entry.block.rect.height,
          cx: pinLive ? livePrev!.x : originX + Math.cos(placedAngle) * rx,
          cy: pinLive ? livePrev!.y : originY + Math.sin(placedAngle) * ry,
          pinned: pinLive,
          isCore: false,
          targetAngle: placedAngle,
          targetRx: rx,
          targetRy: ry,
        });
      }
      cursor += count;
      ringIdx++;
    }

    // 3) Iterative rectangle collision separation + mild radial tether so zero cards overlap.
    const padX = 36, padY = 30;
    for (let iter = 0; iter < 32; iter++) {
      let anyOverlap = false;
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i], b = items[j];
          if (a.pinned && b.pinned) continue;
          const ox = (a.w + b.w) / 2 + padX - Math.abs(b.cx - a.cx);
          const oy = (a.h + b.h) / 2 + padY - Math.abs(b.cy - a.cy);
          if (ox > 0 && oy > 0) {
            anyOverlap = true;
            const shareA = a.pinned ? 0 : b.pinned ? 1 : 0.5;
            const shareB = b.pinned ? 0 : a.pinned ? 1 : 0.5;
            if (ox < oy) {
              const dir = b.cx >= a.cx ? 1 : -1;
              a.cx -= dir * ox * shareA;
              b.cx += dir * ox * shareB;
            } else {
              const dir = b.cy >= a.cy ? 1 : -1;
              a.cy -= dir * oy * shareA;
              b.cy += dir * oy * shareB;
            }
          }
        }
      }
      if (iter < 14) {
        const pull = 0.06 * (1 - iter / 14);
        for (const it of items) {
          if (it.pinned) continue;
          const tx = originX + Math.cos(it.targetAngle) * it.targetRx;
          const ty = originY + Math.sin(it.targetAngle) * it.targetRy;
          it.cx += (tx - it.cx) * pull;
          it.cy += (ty - it.cy) * pull;
        }
      }
      if (!anyOverlap && iter >= 14) break;
    }
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const blocks: RenderBlock[] = items.map(it => {
    const rect: Rect = {
      x: Math.round(it.cx - it.w / 2),
      y: Math.round(it.cy - it.h / 2),
      width: it.w,
      height: it.h,
    };
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
    return {
      ...it.block,
      rect,
      anchor: { x: rect.x, y: rect.y },
      depth: 0,
    };
  });

  const blocksById = new Map(blocks.map(b => [b.id, b]));
  // Rebuild edge anchor & route geometry directly from temporary neighbor node rects so camera framing
  // (e.g. clicking a long edge whose original midpoint was thousands of px away) and `outside` cross-canvas
  // stubs both match the rendered temporary layout (P1-3).
  const edges: RenderEdge[] = baseModel.edges.map(rendered => {
    if (rendered.kind === 'full' && rendered.sourceBlockId && rendered.targetBlockId) {
      const src = blocksById.get(rendered.sourceBlockId);
      const dst = blocksById.get(rendered.targetBlockId);
      if (src && dst) {
        const ports = choosePorts(src.rect, dst.rect);
        const route = makeEdgeRoute(ports.source, ports.target, ports.sourceSide, ports.targetSide, 0, 1, src.id < dst.id);
        return {
          ...rendered,
          source: ports.source,
          target: ports.target,
          sourceSide: ports.sourceSide,
          targetSide: ports.targetSide,
          route,
        };
      }
      return rendered;
    }
    const anchorId = rendered.freeEnd === 'target' ? rendered.sourceBlockId : rendered.targetBlockId;
    const visibleId = anchorId ?? rendered.sourceBlockId ?? rendered.targetBlockId;
    if (!visibleId) return rendered;
    const nextBlock = blocksById.get(visibleId);
    if (!nextBlock) return rendered;
    const oldBlock = baseModel.blocksById.get(visibleId);
    let nextSource: Point;
    let nextTarget: Point;
    if (oldBlock) {
      const dx = nextBlock.rect.x - oldBlock.rect.x;
      const dy = nextBlock.rect.y - oldBlock.rect.y;
      nextSource = { x: rendered.source.x + dx, y: rendered.source.y + dy };
      nextTarget = { x: rendered.target.x + dx, y: rendered.target.y + dy };
    } else {
      const side = rendered.freeEnd === 'target' ? rendered.sourceSide : rendered.targetSide;
      const mid = (side === 'top' || side === 'bottom')
        ? nextBlock.rect.x + nextBlock.rect.width / 2
        : nextBlock.rect.y + nextBlock.rect.height / 2;
      const fixed = portPoint(nextBlock.rect, side, mid);
      const vec = sideVector(side);
      const free = { x: fixed.x + vec.x * 56, y: fixed.y + vec.y * 56 };
      nextSource = rendered.freeEnd === 'target' ? fixed : free;
      nextTarget = rendered.freeEnd === 'target' ? free : fixed;
    }
    return {
      ...rendered,
      source: nextSource,
      target: nextTarget,
      route: makeStubRoute(nextSource, nextTarget),
    };
  });

  const bounds: Rect = Number.isFinite(minX)
    ? { x: minX - 24, y: minY - 24, width: Math.max(120, maxX - minX + 48), height: Math.max(80, maxY - minY + 48) }
    : baseModel.bounds;

  return {
    ...baseModel,
    blocks,
    blocksById,
    edges,
    bounds,
  };
}
