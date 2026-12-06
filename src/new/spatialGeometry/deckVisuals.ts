import type { Point } from '../../v3/types';

export interface DeckSkirtFace {
  points: string;
  shade: 'lit' | 'shade';
}

export interface DeckVisualGeometry {
  spanW: number;
  spanH: number;
  minEdge: number;
  dropPx: number;
  skirts: DeckSkirtFace[];
  topSheen?: { x1: number; y1: number; x2: number; y2: number };
  bevels?: string;
}

const fmt = (n: number) => (Math.round(n * 10) / 10).toString();
const ptStr = (p: Point) => `${fmt(p.x)},${fmt(p.y)}`;

/**
 * Compute lightweight pure-SVG 3D slab geometry for a horizontal layered deck:
 * - 0, 1, or 2 camera-facing front vertical skirts derived strictly from world camera direction
 *   (automatically zero at top-down pitch = π/2, smoothly emerging as the camera tilts).
 * - A subtle back-top highlight edge echoing 2D card top specular lines.
 * - Corner bevel accents echoing Scheme C boundary cues when the deck is large enough on screen.
 */
export function computeDeckVisuals(
  poly: readonly Point[],
  depth: number,
  yaw: number,
  pitch: number,
  isRoot: boolean,
): DeckVisualGeometry {
  if (poly.length < 4) {
    return { spanW: 0, spanH: 0, minEdge: 0, dropPx: 0, skirts: [] };
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanW = maxX - minX;
  const spanH = maxY - minY;
  const edgeLens = [
    Math.hypot(poly[1].x - poly[0].x, poly[1].y - poly[0].y),
    Math.hypot(poly[2].x - poly[1].x, poly[2].y - poly[1].y),
    Math.hypot(poly[3].x - poly[2].x, poly[3].y - poly[2].y),
    Math.hypot(poly[0].x - poly[3].x, poly[0].y - poly[3].y),
  ];
  const minEdge = Math.min(...edgeLens);

  const cosPitch = Math.max(0, Math.cos(pitch));
  const rawDrop = (isRoot ? 4.2 : 5.4 + Math.min(2.4, depth * 0.7)) * cosPitch;
  const sizeFactor = Math.max(0, Math.min(1, (minEdge - 14) / 36));
  const dropPx = rawDrop * sizeFactor;

  // World horizontal unit vector pointing toward the camera: (cos(pitch)*sin(yaw), cos(pitch)*cos(yaw)).
  // Quad corners from platformCorners() are ordered:
  //   0: (-hw, -hh), 1: (+hw, -hh), 2: (+hw, +hh), 3: (-hw, +hh)
  // Outward horizontal normals of edges (0->1), (1->2), (2->3), (3->0) are:
  //   (0, -1), (+1, 0), (0, +1), (-1, 0).
  const vx = cosPitch * Math.sin(yaw);
  const vy = cosPitch * Math.cos(yaw);
  const normalEps = 0.035;
  const skirts: DeckSkirtFace[] = [];

  if (dropPx >= 0.9) {
    const faceChecks: Array<[number, number, number, 'lit' | 'shade']> = [
      [0, 1, -vy, 'lit'],
      [1, 2, vx, 'shade'],
      [2, 3, vy, 'lit'],
      [3, 0, -vx, 'shade'],
    ];
    for (const [i, j, dot, shade] of faceChecks) {
      if (dot <= normalEps || edgeLens[i] < 12) continue;
      const a = poly[i], b = poly[j];
      const bDown = { x: b.x, y: b.y + dropPx };
      const aDown = { x: a.x, y: a.y + dropPx };
      skirts.push({
        points: `${ptStr(a)} ${ptStr(b)} ${ptStr(bDown)} ${ptStr(aDown)}`,
        shade,
      });
    }
  }

  // Pick the highest (visually top-most) edge on screen for a delicate specular sheen.
  let topSheen: DeckVisualGeometry['topSheen'];
  if (minEdge >= 32) {
    let bestEdge = 0;
    let bestAvgY = Infinity;
    for (let i = 0; i < 4; i++) {
      const a = poly[i], b = poly[(i + 1) & 3];
      const avgY = (a.y + b.y) * 0.5;
      if (avgY < bestAvgY) {
        bestAvgY = avgY;
        bestEdge = i;
      }
    }
    const a = poly[bestEdge], b = poly[(bestEdge + 1) & 3];
    // Inset slightly from corners so sheen sits cleanly inside the top edge.
    const t0 = 0.08, t1 = 0.92;
    topSheen = {
      x1: a.x + (b.x - a.x) * t0,
      y1: a.y + (b.y - a.y) * t0,
      x2: a.x + (b.x - a.x) * t1,
      y2: a.y + (b.y - a.y) * t1,
    };
  }

  // Subtle corner L-bevels on comfortably sized decks (echoing Scheme C cross-cue bevels).
  let bevels: string | undefined;
  if (minEdge >= 46) {
    const parts: string[] = [];
    for (let i = 0; i < 4; i++) {
      const prev = poly[(i + 3) & 3];
      const cur = poly[i];
      const next = poly[(i + 1) & 3];
      const prevLen = edgeLens[(i + 3) & 3];
      const nextLen = edgeLens[i];
      const kPrev = Math.min(10, prevLen * 0.16) / Math.max(1e-4, prevLen);
      const kNext = Math.min(10, nextLen * 0.16) / Math.max(1e-4, nextLen);
      const p1 = { x: cur.x + (prev.x - cur.x) * kPrev, y: cur.y + (prev.y - cur.y) * kPrev };
      const p2 = { x: cur.x + (next.x - cur.x) * kNext, y: cur.y + (next.y - cur.y) * kNext };
      parts.push(`M${ptStr(p1)}L${ptStr(cur)}L${ptStr(p2)}`);
    }
    bevels = parts.join('');
  }

  return { spanW, spanH, minEdge, dropPx, skirts, topSheen, bevels };
}
