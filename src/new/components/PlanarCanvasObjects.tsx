import { memo, useId, type CSSProperties, type PointerEvent } from 'react';
import type { EdgeLabel } from '@/v3/edgeGeometry';
import type { RenderBlock, RenderEdge } from '@/v3/layout';
import type { Point } from '@/v3/types';
import { connectionLevel } from '@/v3/nodeConnections';
import { canvasTextMetrics } from '../canvasTextPresentation';
import { CanvasTextField } from './CanvasTextField';
import { CanvasTextPreview } from './CanvasTextPreview';

export interface PlanarObjectActions {
  blockDown(event: PointerEvent, block: RenderBlock): void;
  nodeHover(event: PointerEvent, block: RenderBlock): void;
  startEdge(event: PointerEvent, block: RenderBlock): void;
  edgeMove(event: PointerEvent, edge: RenderEdge): void;
  edgeDown(event: PointerEvent, edge: RenderEdge): void;
  leave(): void;
  activate(kind: 'edge' | 'node', id: string, ctrlKey?: boolean): Promise<boolean>;
}
type PlanarConnectionPoints = ReadonlyMap<string, Point & { opacity: number; usesRestOpacity: boolean }>;
const restOpacity = 'var(--planar-rest-opacity, 1)';

interface NodeProps {
  block: RenderBlock; zoom: number; motionActive: boolean; measuredTitleHeight?: number; deferText?: boolean;
  accent: string; connectionCount: number; points?: PlanarConnectionPoints;
  designLabel?: string; subgraphName?: string; figure?: string;
  preselected: boolean; selected: boolean; related: boolean; readingNeighbor?: boolean; focused: boolean;
  entering: boolean; leaving: boolean; portsVisible: boolean; snapped: boolean; actions: PlanarObjectActions;
}
export const PlanarNodeCard = memo(function PlanarNodeCard({ block, zoom, motionActive, deferText, measuredTitleHeight, accent,
  connectionCount, points, designLabel, subgraphName, figure, preselected, selected, related, readingNeighbor, focused,
  entering, leaving, portsVisible, snapped, actions }: NodeProps) {
  const level = connectionLevel(connectionCount);
  const pointSize = 8 / Math.max(zoom, .65);
  const titleLine = canvasTextMetrics('title', zoom).lineHeight;
  const paddingY = Math.min(8, Math.max(0, (block.rect.height - 2 - titleLine) / 2));
  const titleHeight = Math.min(block.rect.height - 2 - paddingY * 2,
    zoom < .55 ? titleLine : Math.max(measuredTitleHeight ?? titleLine, titleLine));
  const activate = (ctrl?: boolean) => actions.activate('node', block.id, ctrl);
  return <div data-canvas-interactive data-node-id={block.id} data-hover-id={block.id} data-hover-kind="node"
    data-selected={selected} data-preselected={preselected} data-hover-related={related || undefined}
    data-neighbor-focus={focused || undefined}
    data-neighbor-entering={entering || undefined} data-neighbor-leaving={leaving || undefined}
    data-reading-neighbor={readingNeighbor || undefined}
    data-connection-count={connectionCount} data-connection-level={level}
    className="canvas-node absolute pointer-events-auto cursor-grab active:cursor-grabbing"
    style={{ '--node-accent': accent, left: block.rect.x, top: block.rect.y, width: block.rect.width, height: block.rect.height, zIndex: 110 + block.depth } as CSSProperties}
    onPointerDown={(event) => actions.blockDown(event, block)} onDragStart={(event) => event.preventDefault()}
    onPointerEnter={(event) => actions.nodeHover(event, block)} onPointerMove={(event) => actions.nodeHover(event, block)} onPointerLeave={actions.leave}>
    {figure && zoom>.42 && <span className="tj-badge" title={figure} aria-label={'配图 · '+figure}>图</span>}
    {designLabel && <span data-design-badge className="absolute -top-2 right-2 rounded border border-slate-600 bg-slate-900 px-1 text-[10px] leading-4 text-blue-200 pointer-events-none">{designLabel}</span>}
    {!deferText && <div className={`h-full px-3 overflow-hidden rounded-xl flex flex-col ${block.content ? '' : 'justify-center'}`} style={{ paddingTop: paddingY, paddingBottom: paddingY }}>
      <CanvasTextField target={{ kind: 'node', id: block.id, field: 'name' }} value={block.name} surface="canvas" multiline={false}
        zoom={zoom} motionActive={motionActive} fontSize={14} maxLines={zoom < .55 ? 1 : undefined} wrap
        style={{ height: titleHeight, flexShrink: 0 }}
        className="canvas-node-title" placeholder="未命名节点" onActivate={activate} />
      {block.content && <CanvasTextField target={{ kind: 'node', id: block.id, field: 'content' }} value={block.content} surface="canvas"
        zoom={zoom} motionActive={motionActive} fontSize={12} wrap
        className="canvas-node-summary mt-1 flex-1 min-h-0" onActivate={activate} />}
    </div>}
    {subgraphName !== undefined && (
      <span className="canvas-neighbor-subtag pointer-events-none" aria-hidden="true">
        {subgraphName}
      </span>
    )}
    {points && Array.from(points, ([key, point]) => <span key={key} aria-hidden="true" data-node-connection-point
      className="canvas-node-connection-point" style={{ left: point.x - block.rect.x - 1, top: point.y - block.rect.y - 1, width: pointSize, height: pointSize,
        opacity: point.usesRestOpacity ? `max(${point.opacity}, ${restOpacity})` : point.opacity }} />)}
    {/* One handle: there is no side to pick, so four handles would only
        ask a question the app already answers. */}
    <button type="button" data-canvas-interactive data-port-node={block.id} data-port-side="auto" aria-label={`从${block.name}拖出关系`}
      data-snapped={snapped} className={`canvas-node-port absolute rounded-full transition-opacity ${portsVisible ? 'opacity-100' : 'opacity-0'}`}
      style={{ left: block.rect.width / 2 - 1, top: -1, width: 'var(--planar-port-size)', height: 'var(--planar-port-size)', transform: 'translate(-50%, -50%)', cursor: 'crosshair' }}
      onPointerDown={(event) => actions.startEdge(event, block)} />
  </div>;
});

interface EdgeHitProps { rendered: RenderEdge; edgeSelected: boolean; actions: PlanarObjectActions; nearEnd?: boolean }
interface EdgeProps extends EdgeHitProps {
  label?: EdgeLabel; scale: number; zoom: number; motionActive: boolean; paintId: string;
  sourceColor: string; targetColor: string; arrowLevel: string; opacity?: number;
  edgeHovered: boolean; hoverRelated: boolean; incident?: boolean; aiHighlighted: boolean; editing: boolean;
  focused: boolean; entering: boolean; leaving: boolean; indicator?: Point;
  reconnectEnd?: 'source' | 'target'; reconnectMode?: 'snapped' | 'free';
}
export const PlanarEdge = memo(function PlanarEdge({ rendered, label, scale, zoom, motionActive, paintId,
  sourceColor, targetColor, arrowLevel, opacity, edgeSelected, edgeHovered, hoverRelated, incident, aiHighlighted,
  editing, focused, entering, leaving, indicator, reconnectEnd, reconnectMode, actions }: EdgeProps) {
  const { edge, kind, source, target, freeEnd } = rendered;
  const active = edgeSelected || edgeHovered, dragging = Boolean(reconnectEnd);
  const solid = dragging || aiHighlighted || active || kind === 'outside';
  const gradient = !solid && sourceColor !== targetColor && (source.x !== target.x || source.y !== target.y);
  const gradientId = useId().replace(/:/g, '') + '-planar-edge';
  const stroke = gradient ? `url(#${gradientId})` : solid ? targetColor : sourceColor;
  const move = (event: PointerEvent) => actions.edgeMove(event, rendered);
  const down = (event: PointerEvent) => actions.edgeDown(event, rendered);
  const activate = (ctrl?: boolean) => actions.activate('edge', edge.edgeId, ctrl);
  return <g data-canvas-interactive data-hover-id={edge.edgeId} data-hover-kind="edge" data-edge-id={edge.edgeId}
    data-neighbor-focus={focused || undefined}
    data-neighbor-entering={entering || undefined} data-neighbor-leaving={leaving || undefined}
    data-selected={edgeSelected} data-preselected={edgeHovered}
    data-hover-related={hoverRelated || undefined} data-ai-highlighted={aiHighlighted ? edge.edgeId : undefined}
    data-aggregate-count={rendered.aggregateEdgeIds?.length ?? 1} data-route-fallback={rendered.route.fallback || undefined}
    data-route-provisional={rendered.route.provisional || undefined}
    data-edge-scope={rendered.scope} data-edge-kind={kind} data-reading-incident={incident} opacity={opacity ?? restOpacity}
    onPointerEnter={move} onPointerMove={move} onPointerLeave={actions.leave} onPointerDown={down}>
    {gradient && <linearGradient id={gradientId} gradientUnits="userSpaceOnUse"
      x1={source.x} y1={source.y} x2={target.x} y2={target.y}>
      <stop offset="0" stopColor={sourceColor} /><stop offset="1" stopColor={targetColor} />
    </linearGradient>}
    <path data-edge-visible data-reconnect-preview={dragging || undefined} data-reconnect-preview-mode={reconnectMode} d={rendered.route.path} fill="none" stroke={stroke}
      vectorEffect="non-scaling-stroke"
      strokeWidth={edgeSelected ? 2.6 : active || aiHighlighted ? 2.2 : (incident || hoverRelated) ? 1.85 : 1.4} strokeDasharray={kind === 'outside' ? '5 5' : undefined} strokeLinecap="round" strokeLinejoin="round"
      markerEnd={edge.directed ? `url(#${paintId}-arrow-${arrowLevel})` : undefined}
      style={{ filter: active ? 'drop-shadow(0 0 3px #9bbff560)' : undefined }} />
    {freeEnd && <circle cx={freeEnd === 'target' ? target.x : source.x} cy={freeEnd === 'target' ? target.y : source.y} r={3 / zoom} fill={kind === 'outside' ? '#94a3b8' : '#93c5fd'} />}
    {indicator && !dragging && <circle data-edge-end-indicator cx={indicator.x} cy={indicator.y} r={7 / zoom} fill="#0b1220" stroke="#fbbf24" strokeWidth={2 / zoom} />}
    {reconnectEnd && <circle cx={rendered[reconnectEnd].x} cy={rendered[reconnectEnd].y} r={6 / zoom} fill="#34d399" />}
    {label && (incident !== false || active || hoverRelated || aiHighlighted || editing) &&
      (edge.edgeContent?.trim() || rendered.aggregateEdgeIds || active || hoverRelated) && <g data-edge-label style={{ pointerEvents: 'all', cursor: 'pointer' }}>
      {Math.hypot(label.anchor.x - label.point.x, label.anchor.y - label.point.y) > Math.max(18, label.rect.height * .8) &&
        <line x1={label.anchor.x} y1={label.anchor.y} x2={label.point.x} y2={label.point.y} stroke="#7287a5" strokeOpacity=".5" strokeWidth="0.8" />}
      <rect className="canvas-edge-label-face" x={label.rect.x} y={label.rect.y} width={label.rect.width} height={label.rect.height} rx={6 * scale} fill="#0d1727" stroke={active ? '#9bbff580' : '#9bbff520'} />
      <foreignObject x={label.rect.x / scale} y={label.rect.y / scale} width={label.rect.width / scale} height={label.rect.height / scale} transform={scale === 1 ? undefined : `scale(${scale})`}>
        {rendered.aggregateEdgeIds || edge.membershipFor ? <div className="px-2 h-full overflow-hidden text-center text-slate-300"><CanvasTextPreview motionActive={motionActive} zoom={zoom * scale} textRole="edge" {...canvasTextMetrics('edge', zoom * scale)} center>{label.text}</CanvasTextPreview></div> :
          <CanvasTextField target={{ kind: 'edge', id: edge.edgeId, field: 'edgeContent' }} value={edge.edgeContent} surface="canvas" motionActive={motionActive}
            zoom={zoom * scale} fontSize={11} wrap maxLines={3}
            className="px-2 h-full text-center text-[11px] leading-[22px] text-slate-300" placeholder="关系" onActivate={activate} />}
      </foreignObject>
    </g>}
  </g>;
});

export const PlanarEdgeHit = memo(function PlanarEdgeHit({ rendered, edgeSelected, nearEnd, actions }: EdgeHitProps) {
  const { edge } = rendered;
  const move = (event: PointerEvent) => actions.edgeMove(event, rendered);
  const down = (event: PointerEvent) => actions.edgeDown(event, rendered);
  return <g data-canvas-interactive data-hover-id={edge.edgeId} data-hover-kind="edge" data-edge-id={edge.edgeId}
    data-selected={edgeSelected} data-route-fallback={rendered.route.fallback || undefined}
    data-route-provisional={rendered.route.provisional || undefined}
    data-aggregate-count={rendered.aggregateEdgeIds?.length ?? 1}
    onPointerEnter={move} onPointerMove={move} onPointerLeave={actions.leave} onPointerDown={down}>
    <path data-edge-hit data-edge-hit-layer d={rendered.route.path} fill="none" stroke="transparent"
      style={{ strokeWidth: 'var(--planar-hit-width)', pointerEvents: 'stroke', cursor: nearEnd ? 'crosshair' : 'pointer' }} />
  </g>;
});
