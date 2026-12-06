import type { Group, Node, SpatialData, WorldLayout, WorldPoint } from './layout.mjs';

export interface SphericalPatch {
  anchorDir: WorldPoint;
  titleDir: WorldPoint;
  angularRadius: number;
  nodeCount: number;
  /** Top-level patch key this group belongs to (used for intra-patch curve lifting). */
  patchId?: string;
}

export interface SphericalGroupFrame {
  id: string;
  depth: number;
  parent: string | null;
  /** Unit direction of this box's geometric center on the sphere. */
  capDir: WorldPoint;
  /** sin(bounding angular radius) for O(1) front/back hemisphere culling. */
  capSin: number;
  /** cos(bounding angular radius). */
  capCos: number;
  /** Shorter 2D side scaled into unit-sphere tangent units (for CSS-pixel LOD). */
  shortSpan: number;
  /** High-detail closed perimeter points on the sphere (resting). */
  highPoints: readonly WorldPoint[];
  /** Low-detail closed perimeter points on the sphere (orbit/zoom motion). */
  lowPoints: readonly WorldPoint[];
}

export interface SphericalSurface {
  radius: number;
  layoutKind: 'patches' | 'cap';
  homeDirection: WorldPoint;
  soleWrapperId?: string;
  patches: ReadonlyMap<string, SphericalPatch>;
  /** Circular 2D-guided subgraph frames on the sphere, sorted outer-to-inner by depth. */
  frames: readonly SphericalGroupFrame[];
  /** Packed local 2D coordinates of every node inside its circular patch (for intra-patch curve lifting). */
  nodeCoords?: ReadonlyMap<string, { patchId: string; x: number; y: number }>;
  /** Legacy meridian/parallel boundary array (kept empty for backward compatibility). */
  boundaries: readonly { owners: readonly string[]; points: readonly WorldPoint[] }[];
  regionAt(direction: WorldPoint, openIds: ReadonlySet<string>): string | undefined;
  /** Lift a 2D point inside `patchId`'s orthographic patch onto the sphere surface (optional radial multiplier). */
  liftInPatch(patchId: string, x: number, y: number, radiusScale?: number): WorldPoint | undefined;
}

export function fibonacciDirection(index: number, count: number): WorldPoint;
export function sphericalSurface(data: SpatialData, tree: {
  groups: Map<string, Group>;
  children: Map<string, Group[]>;
  owned: Map<string, Node[]>;
}, spacing: number, links: Map<string, Map<string, Map<string, number>>>): WorldLayout;
