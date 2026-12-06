import { DESIGN_LABELS } from '@/v3/design';
import { DesignDetails } from './DesignDetails';
import { canvasDirectories, canvasDirectory, canvasDirectoryEntries } from '@/v3/canvas';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Pencil, Save, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { buildRenderModel, getCanvasNodeOptions, regionContentOrigin, type RenderBlock, type RenderEdge, type RenderModel } from '@/v3/layout';
import { GranularSpatialCanvas, type SpatialCameraReport, type SpatialFocusRequest } from './GranularSpatialCanvas';
import { CanvasOffscreenArrows } from './CanvasOffscreenArrows';
import { CanvasEdgeJumpArrows } from './CanvasEdgeJumpArrows';
import { SelectedExternalCapsules, type PositionedExternalCapsule } from './SelectedExternalCapsules';
import { computeSelectedExternalLinks } from '../selectedExternalLinks';
import { computeEdgeJumpCards, samplePlanarRouteWorld, type JumpableEdge, type JumpTargetDetails } from '../edgeJumpArrows';
import { GranularityPanel } from './GranularityPanel';
import { buildGranularityIndex, computeSelectedClosure, createGranularity, crossAggregationState, isNeighborsEligibleFocus, openPlanarAncestors, relationSettings, revealPlanarObjects,
  setAllGroups, setAllRelations, updateGroup, updateRelation, type CanvasGranularity, type GranularityIndex, type ObservationScope, type RelationSettings } from '../canvasGranularity';
import { canvasDisplayCommand } from '../canvasDisplayCommands';
import { useCameraTransition } from '../useCameraTransition';
import { clamp, computeOffscreenArrows, framePlanarRects, interpolatePlanarView, isPlanarRectsComfortable, pointInRect, safeViewportRect, selectReadablePlanarCluster, transferToPlanarView, type CanvasViewKind, type TransferFrame, type ViewportSnapshot } from '../canvasFraming';
import type { SpatialCamera } from '../spatialProjection';
import { CONNECTION_SIDES, distanceToRoute, facingSide, makeEdgeRoute, nearestPort, placeEdgeLabel, pointOnRoute, portPoint, routeBounds, sideVector, type EdgeLabel } from '@/v3/edgeGeometry';
import { RectangleIndex } from '@/v3/rectangleIndex';
import type { CanvasRecord, ConnectionSide, GraphState, Point, Rect } from '@/v3/types';
import type { CreateEdgeInput, EdgePatch } from '@/v3/storage';
import { nodeGeometry } from '@/v3/nodeGeometry';
import { previewBlockMove } from '@/v3/regionLayout';
import { CanvasRegion } from './CanvasRegion';
import { adjustPlanarExpansion, buildPlanarGranularityModel, projectPlanarGranularity, projectSpatialGranularity, visibleRelationIndex, withoutPlanarOffsets } from '../planarGranularity';
import { buildPlanarRelationRoutes, PlanarSubgraphRelations } from './PlanarSubgraphRelations';
import { canonicalRegionPoint, regionHeaderRect } from '../regionControls';
import { CanvasSearch } from './CanvasSearch';
import { CanvasDisplayOptions } from './CanvasDisplayOptions';
import { searchFocusView } from '../graphSearch';
import { useSidebarInsets } from '../newUiStore';
import { useCanvasBackground } from '../backgrounds/CanvasBackground';
import { loadCanvasViewport, saveCanvasViewport, flushCanvasViewport, type CanvasViewport } from '../canvasViewportStore';
import { CanvasDetailPanel, type CanvasDetail } from './CanvasDetailPanel';
import { NodeDependencyLinks } from './NodeDependencyLinks';
import { CanvasEditingProvider, CanvasTextField, useCanvasEditing, type EditOccupancyCallback, type TextTarget } from './CanvasTextField';
import { CanvasTextPreview } from './CanvasTextPreview';
import { canvasTextMetrics } from '../canvasTextPresentation';
import { GraphContextMenu, type GraphMenuItem } from './GraphContextMenu';
import type { CanvasFocusRequest, GraphActionRequest } from '../graphActions';
import { useEdgeRouting } from '../useEdgeRouting';
import { routeNeighborsPlanarEdges } from '../neighborsEdgeRouting';
import { layoutPlanarNeighbors } from '../planarNeighborsLayout';
import { canvasViewportBounds, indexCanvasObjects } from '../canvasVisibility';
import { useCanvasOcclusions } from '../useCanvasOcclusions';
import { usePlaybackStore } from '@/ai/presentationClient';
import { useAiStore } from '@/ai/client';
import { connectionLevel, nodeConnectionCounts } from '@/v3/nodeConnections';
import { CanvasReviewOverlay } from './CanvasReviewOverlay';
import { canvasInteractionBlocked, useCanvasForeground } from '../canvasInteractionScope';
import { resolvePresentationTargets } from '../presentationTargets';
import { useAiCanvasSelection } from '../useAiCanvasSelection';

import { GraphAppearanceProvider, graphNameAppearance, darkEdgeAccents, lightEdgeAccents } from '../graphAppearance';
import { GraphNameLabel } from './GraphPathLabel';

interface Props {
  state: GraphState;
  canvas: CanvasRecord;
  graphRevision: number;
  onAddDocument: (id: string, world?: Point) => void;
  onMoveBlock: (id: string, parentId: string, point: Point) => Promise<{ ok: boolean; graphRevision: number } | null>;
  onCreateEdge: (input: CreateEdgeInput) => string | null | Promise<string | null>;
  onReconnectEdge: (edgeId: string, end: 'source' | 'target', nodeId: string) => Promise<{ ok: boolean; graphRevision: number } | null>;
  onUpdateEdge: (edgeId: string, patch: EdgePatch) => unknown;
  onEditText: (target: TextTarget, value: string) => boolean | Promise<boolean>;
  onEditOccupancy?: EditOccupancyCallback;
  onSelectionChange?: (refs: string[]) => void;
  onCreateTemporary?: (point: Point) => void;
  aiTargetRefs?: string[];
  playingPresentation: boolean;
  aiTaskId?: string;
  composerBottomInset?: number;
  aiDrawerWidth?: number;
  onSaveCanvas: () => void;
  onAction: (request: GraphActionRequest) => void;
  onOrganize?: (regionId: string) => void;
  onPlacementOccupancy?: (refId: string, active: boolean) => Promise<unknown>;
  focusRequest: CanvasFocusRequest | null;
}
type View = CanvasViewport;
type Snap = ReturnType<typeof nearestPort>;
type Gesture =
  | { type: 'pan'; pointerId: number; startClient: Point; startView: View; regionId?: string }
  | { type: 'block'; kind: 'node' | 'record'; pointerId: number; id: string; parentId: string; startClient: Point; startLocal: Point; zoom: number; offset: Point }
  | { type: 'edgePress'; pointerId: number; edgeId: string; end: 'source' | 'target' | null; startClient: Point; cancelled: boolean; ready: boolean }
  | { type: 'link'; pointerId: number; fixed: Point; fixedSide: ConnectionSide; otherId: string;
      sourceId?: string; sourceSide?: ConnectionSide; edgeId?: string; end?: 'source' | 'target'; point: Point; snap: Snap; directed: boolean; hasLeft: boolean };
interface Hover { kind: CanvasDetail['kind']; id: string; position: Point; edgeAnchor?: Point; pinned?: boolean; manual?: boolean }
interface PendingMove { token: number; canvasId: string; id: string; parentId: string; point: Point; committedRevision?: number }
interface PendingReconnect { token: number; canvasId: string; edgeId: string; end: 'source' | 'target'; nodeId: string; committedRevision?: number }
function editable(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'));
}
function stopCameraFollow(canvasId: string) {
  const playback = usePlaybackStore.getState();
  if (playback.byCanvas[canvasId]?.cameraFollow !== false) playback.set(canvasId, { cameraFollow: false });
}

const emptySelection:ReadonlySet<string> = new Set();
const emptyRenderedEdges: RenderEdge[] = [];

function planarCameraAnchor(model: RenderModel, index: GranularityIndex, id: string): Point | undefined {
  const rect = (key: string) => key === index.rootId ? model.bounds : model.blocksById.get(key)?.rect;
  const center = (r: RenderBlock['rect']) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  const block = rect(id);
  if (block) return center(block);
  const line = model.edges.find(e => e.edge.edgeId === id);
  if (line) {
    if (line.kind === 'full' && line.sourceBlockId && line.targetBlockId) {
      const a = rect(line.sourceBlockId), b = rect(line.targetBlockId);
      if (a && b) {
        const minX = Math.min(a.x, b.x) - 240, maxX = Math.max(a.x + a.width, b.x + b.width) + 240;
        const minY = Math.min(a.y, b.y) - 240, maxY = Math.max(a.y + a.height, b.y + b.height) + 240;
        const m = line.route.middle;
        if (m.x < minX || m.x > maxX || m.y < minY || m.y > maxY) {
          const ca = center(a), cb = center(b);
          return { x: (ca.x + cb.x) / 2, y: (ca.y + cb.y) / 2 };
        }
      }
    }
    return line.route.middle;
  }
  const relation = index.relations.get(id), edge = index.edgesById.get(id);
  const ids = relation ? [relation.sourceSubgraphId, relation.targetSubgraphId] : edge ? [edge.sourceNodeId, edge.targetNodeId] : [];
  const ends = ids.map(rect).filter(r => !!r).map(center);
  if (ends.length === 1) return ends[0];
  if (ends.length === 2) return { x: (ends[0].x + ends[1].x) / 2, y: (ends[0].y + ends[1].y) / 2 };
}

export function NewStageLayer({ state, canvas, graphRevision, onAddDocument, onMoveBlock, onCreateEdge, onReconnectEdge, onUpdateEdge, onEditText, onEditOccupancy, onSelectionChange, onCreateTemporary, aiTargetRefs = [], playingPresentation, aiTaskId, composerBottomInset = 210, aiDrawerWidth = 0, onSaveCanvas, onAction, onOrganize, onPlacementOccupancy, focusRequest }: Props) {
  const activeSessionId = useAiStore(s => s.activeSessionByCanvas[canvas.canvasId]);
  const storedPlayback = usePlaybackStore(s => s.byCanvas[canvas.canvasId]);
  const playbackAvailable = useAiStore(s => playingPresentation && !canvas.isDraft && !!storedPlayback?.taskId && !!activeSessionId &&
    !!s.snapshot?.tasks.some(t => t.id === storedPlayback.taskId && t.sessionId === activeSessionId));
  const playback = playbackAvailable ? storedPlayback : undefined;
  const partId = useAiStore(s => playback ? s.snapshot?.presentationParts?.find(p => p.taskId === playback.taskId && p.seq === playback.cursor)?.id : undefined);
  const autoFocusHandled = useAiStore(s => !!partId && !!s.snapshot?.presentationAutoFocus?.[partId]);
  const settingsOpen = useAiStore(s => s.settingsOpen);
  const selectionRequest = useAiStore(s => s.canvasSelectionRequest);
  const [selectionNotice, setSelectionNotice] = useState('');
  useEffect(() => { if (selectionNotice) { const timer = setTimeout(() => setSelectionNotice(''), 5500); return () => clearTimeout(timer); } }, [selectionNotice]);
  const presentationPaused=useAiStore(s=>{const task=playback && s.snapshot?.tasks.find(t=>t.id===playback.taskId);return !!(task?.pauseRequested||task?.presentation?.playbackPaused);});
  const sidebarInsets = useSidebarInsets(), sidebarControls = useSidebarInsets({ reserveExpandButtons: true });
  const insets = { ...sidebarInsets, right: Math.max(sidebarInsets.right, aiDrawerWidth) };
  const controlInsets = { ...sidebarControls, right: Math.max(sidebarControls.right, aiDrawerWidth) };
  const paintId = useId().replace(/:/g, '');
  const lightGrid = useCanvasBackground().settings.canvasBackgroundId === 'white-grid';
  const edgeAccents = lightGrid ? lightEdgeAccents : darkEdgeAccents;
  const groupAccent = (id: string) => graphNameAppearance(state, id, undefined, lightGrid).accent;
  const connections = useMemo(() => nodeConnectionCounts(state.edges), [state.edges]);
  const accentLevel = (id?: string) => id && state.nodes[id] ? connectionLevel(connections.get(id) ?? 0) : 'neutral';
  const natural = useMemo(() => buildRenderModel(state, canvas, { zoom: 1, ignoreCollapse: true, skipEdges: true }), [state, canvas]);
  const visitKey = JSON.stringify([canvas.canvasId, activeSessionId, playingPresentation, aiTaskId, partId,
    playingPresentation ? undefined : aiTargetRefs]);
  const visit = useMemo(() => ({ key: visitKey, partId }), [visitKey, partId]);
  const selectionContext = useRef({ state, natural, activeSessionId, visit });
  selectionContext.current = { state, natural, activeSessionId, visit };
  const initialView = () => ({ x: insets.left + 48 - natural.bounds.x, y: 80 - natural.bounds.y, zoom: 1 });
  const viewport = useRef<HTMLDivElement>(null);
  const [activeView, setActiveView] = useState<CanvasViewKind>('2d');
  const focusAfterSwitch=useRef(false);
  useLayoutEffect(()=>{
    if(!focusAfterSwitch.current)return;
    focusAfterSwitch.current=false;
    (viewport.current?.querySelector<SVGSVGElement>('[data-granular-view]')??viewport.current)?.focus({preventScroll:true});
  },[activeView]);
  const spatial = activeView !== '2d';
  const spatialRef = useRef(spatial); spatialRef.current = spatial;
  const [spatialFocus, setSpatialFocus] = useState<SpatialFocusRequest | null>(null);
  const spatialSequence = useRef(0);
  const focusInSpace = (
    idOrIds: string | readonly string[],
    options: Omit<SpatialFocusRequest, 'id' | 'ids' | 'sequence'> | boolean = false,
  ) => {
    const opts = typeof options === 'boolean' ? { animate: options } : options;
    const isArray = Array.isArray(idOrIds);
    setSpatialFocus({
      ...(isArray ? { ids: idOrIds } : { id: idOrIds as string }),
      ...opts,
      sequence: ++spatialSequence.current,
    });
  };
  const incomingFrame = useRef<TransferFrame>();
  const spatialFrame = useRef<TransferFrame>();
  const spatialCameraRef = useRef<SpatialCameraReport | null>(null);
  const [aiOriginSnapshot, setAiOriginSnapshot] = useState<ViewportSnapshot | null>(null);
  const aiOriginRef = useRef<ViewportSnapshot | null>(null); aiOriginRef.current = aiOriginSnapshot;
  const aiJumpActiveRef = useRef(false);
  const [pendingAiCamera, setPendingAiCamera] = useState<{ ids: readonly string[]; recordOrigin: boolean; forceMove?: boolean; token: number } | null>(null);
  const aiCameraToken = useRef(0);
  const [focusReturn, setFocusReturn] = useState<{
    targetId: string;
    snapshot: ViewportSnapshot;
    focusedView2d?: View;
    focusedCamera3d?: SpatialCamera;
  } | null>(null);
  const focusReturnRef = useRef(focusReturn); focusReturnRef.current = focusReturn;
  const [pendingFocusZoom, setPendingFocusZoom] = useState<{ id: string; snapshot: ViewportSnapshot; token: number } | null>(null);
  const focusZoomToken = useRef(0);
  const [canvasSettings, setCanvasSettings] = useState<Record<string, CanvasGranularity>>({});
  const initialGranularity = useMemo(() => createGranularity(canvas), [canvas.canvasId, canvas.collapsed]);
  const granularity = canvasSettings[canvas.canvasId] ?? initialGranularity;
  const changeGranularity = (change: (old: CanvasGranularity) => CanvasGranularity) =>
    setCanvasSettings(old => {
      const previous=old[canvas.canvasId]??initialGranularity, next=change(previous);
      return next===previous?old:{...old,[canvas.canvasId]:adjustPlanarExpansion(previewState, previewCanvas, semanticIndex, previous, next)};
    });
  const [newEdgeToReveal,setNewEdgeToReveal]=useState<string|null>(null);
  const [planarLocation, setPlanarLocation] = useState<{
    canvasId: string; blockIds: string[]; select?: { kind: Hover['kind']; id: string; details: boolean };
  } | null>(null);
  const [selectedRelationId, setSelectedRelationId] = useState<string | null>(null);
  const [selectedFoldedRelation, setSelectedFoldedRelation] = useState<{ id: string; members: readonly string[] } | null>(null);
  const [granularityPanel, setGranularityPanel] = useState<string | null>(null);
  const [view, setView] = useState<View>(() => loadCanvasViewport(canvas.canvasId, initialView()));
  const viewRef = useRef(view);
  const panCommitViewRef = useRef(view);
  panCommitViewRef.current = view;
  const worldElRef = useRef<HTMLDivElement>(null);
  const panDomFrame = useRef<number | null>(null);
  const { animate: animatePan, cancel: cancelPan } = useCameraTransition();
  const viewFrame = useRef<number | null>(null);
  const viewportCanvasId = useRef(canvas.canvasId);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const gestureFrame = useRef<number | null>(null);
  const placementOccupancy = useRef(onPlacementOccupancy); placementOccupancy.current = onPlacementOccupancy;
  useEffect(() => {
    if (gesture?.type !== 'block') return;
    const id = gesture.id; const acquired = Promise.resolve(placementOccupancy.current?.(id, true)).catch(() => undefined);
    const timer = window.setInterval(() => { void placementOccupancy.current?.(id, true).catch(() => undefined); }, 20000);
    return () => { window.clearInterval(timer); void acquired.then(() => placementOccupancy.current?.(id, false)).catch(() => undefined); };
  }, [gesture?.type === 'block' ? gesture.id : null]);
  const [pendingMoves, setPendingMoves] = useState<PendingMove[]>([]);
  const [pendingReconnects, setPendingReconnects] = useState<PendingReconnect[]>([]);
  const moveSequence = useRef(0);
  const [showInternalEdges, setShowInternalEdges] = useState(true);
  const [showCrossEdges, setShowCrossEdges] = useState(true);
  const [showOutsideEdges, setShowOutsideEdges] = useState(true);
  const [selected, setSelected] = useState<Hover | null>(null);
  const [multiMode, setMultiMode] = useState(false);
  const [multiIds, setMultiIds] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ position: Point; items: GraphMenuItem[] } | null>(null);
  const selectedIds = useMemo(() => multiMode ? multiIds : new Set(selected ? [selected.id] : []),
    [selected?.id, multiMode, multiIds]);
  const selectedEdgeId = selected?.kind === 'edge' ? selected.id : null;
  const [selectedScope, setSelectedScope] = useState(false);
  const [neighborsOpen, setNeighborsOpen] = useState(false);
  const [neighborhoodFocusId, setNeighborhoodFocusId] = useState<string | null>(null);
  const [scopeFocusId, setScopeFocusId] = useState<string | null>(null);
  const activeNeighbor = neighborsOpen ? neighborhoodFocusId : null;
  const isSelectedScope = selectedScope && !neighborsOpen;
  const hasAnyScope = selectedScope || neighborsOpen;
  const selectedScopeFocusId = isSelectedScope ? (scopeFocusId ?? selectedRelationId ?? selected?.id ?? null) : null;
  const [clickedSelection, setClickedSelection] = useState<ReadonlySet<string>>(emptySelection);
  const previousScopeState = useRef({ selected: false, neighbors: false });
  const [scopeNotice, setScopeNotice] = useState('');
  const toolbarRef = useRef<HTMLDivElement>(null);
  const scopePillRef = useRef<HTMLDivElement>(null);
  const [scopePillTop, setScopePillTop] = useState(16);
  useEffect(() => {
    const prev = previousScopeState.current;
    if (prev.selected === selectedScope && prev.neighbors === neighborsOpen) return;
    previousScopeState.current = { selected: selectedScope, neighbors: neighborsOpen };
    let msg = '';
    if (selectedScope && neighborsOpen) {
      msg = '已在仅选中范围内开启仅邻域 · 按 4 退回仅选中，按 5 退出仅选中';
    } else if (neighborsOpen && prev.selected && !selectedScope) {
      msg = '已退出仅选中范围 · 仅邻域扩展至全图（再按 4 退出）';
    } else if (neighborsOpen) {
      msg = '已进入仅邻域模式 · 再按 4 退出';
    } else if (selectedScope && prev.neighbors) {
      msg = '已退回仅选中范围 · 再按 5 显示全部';
    } else if (selectedScope) {
      msg = '已进入仅选中模式 · 再按 5 退出';
    } else {
      msg = `已退出${prev.neighbors ? '仅邻域' : '仅选中'}模式 · 全显示`;
    }
    setScopeNotice(msg);
    const timer = setTimeout(() => setScopeNotice(''), 2200);
    return () => clearTimeout(timer);
  }, [selectedScope, neighborsOpen]);
  const [hover, setHover] = useState<Hover | null>(null);
  const [hoveredPlanarRelationId, setHoveredPlanarRelationId] = useState<string | null>(null);
  const hoverTarget = useRef<Pick<Hover, 'kind' | 'id'> | null>(null);
  const [popup, setPopup] = useState<Hover | null>(null);
  const popupRequest = useRef(0);
  const previewRequest = useRef(0);
  const [nearEnd, setNearEnd] = useState<{ edgeId: string; end: 'source' | 'target' } | null>(null);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [detailSize, setDetailSize] = useState({ width: 330, height: 300 });
  const [dropActive, setDropActive] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 1400, height: 900 });
  useLayoutEffect(() => {
    if (!hasAnyScope) return;
    const place = () => {
      const tb = toolbarRef.current?.getBoundingClientRect();
      if (!tb || !tb.width) { setScopePillTop(14); return; }
      const vp = viewport.current?.getBoundingClientRect();
      const vpTop = vp?.top ?? 0, vpLeft = vp?.left ?? 0;
      const pillLeft = vpLeft + controlInsets.left + 12;
      const pillWidth = Math.min(560, scopePillRef.current?.getBoundingClientRect().width || 240);
      const overlaps = pillLeft + pillWidth + 12 > tb.left;
      const nextTop = overlaps ? Math.max(56, Math.ceil(tb.bottom - vpTop + 8)) : 14;
      setScopePillTop(prev => prev === nextTop ? prev : nextTop);
    };
    place();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    if (observer && toolbarRef.current) observer.observe(toolbarRef.current);
    if (observer && scopePillRef.current) observer.observe(scopePillRef.current);
    window.addEventListener('resize', place);
    return () => { observer?.disconnect(); window.removeEventListener('resize', place); };
  }, [hasAnyScope, selectedScope, neighborsOpen, insets.left, insets.right, controlInsets.left, controlInsets.right, viewportSize.width, multiMode, selected?.id, activeView]);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endCandidate = useRef<{ edgeId: string; end: 'source' | 'target' } | null>(null);
  const readyEnd = useRef<typeof nearEnd>(null);
  const suppressContextUntil = useRef(0);
  const editing = useCanvasEditing(onEditText, onEditOccupancy,canvas.canvasId);
  useEffect(()=>{usePlaybackStore.getState().set(canvas.canvasId,{interactionBusy:!!gesture||!!editing.session});},[!!gesture,!!editing.session,canvas.canvasId]);
  const pendingAutoFocus = useRef(new Set<string>());
  const revisiting = !!partId && (playback?.cursor === 0 || autoFocusHandled || pendingAutoFocus.current.has(partId));
  const aiSelection = useAiCanvasSelection(visitKey, revisiting, aiTargetRefs);
  const aiTargets = aiSelection.targets;
  const revealedEdgeIds = useMemo(() => new Set(state.edges.filter(edge =>
    selectedIds.has(edge.edgeId) || aiTargets.has(edge.edgeId)).map(edge => edge.edgeId)), [state.edges, selectedIds, aiTargets]);
  useEffect(() => {
    if (!aiSelection.active) setAiOriginSnapshot(null);
  }, [aiSelection.active]);
  useEffect(() => {
    const current = usePlaybackStore.getState().byCanvas[canvas.canvasId];
    const nextActive = aiSelection.active;
    const nextCanReturn = Boolean(aiOriginSnapshot && nextActive);
    if (current?.aiTargetsActive !== nextActive || current?.canReturnOrigin !== nextCanReturn) {
      usePlaybackStore.getState().set(canvas.canvasId, { aiTargetsActive: nextActive, canReturnOrigin: nextCanReturn });
    }
  }, [canvas.canvasId, aiSelection.active, aiOriginSnapshot]);
  const edgeVisibility = useMemo(() => ({ showInternalEdges, showCrossEdges, showOutsideEdges }),
    [showInternalEdges, showCrossEdges, showOutsideEdges]);
  const pointer = useRef<Point | null>(null);
  const previousEntries = useRef<{ canvasId: string; ids: Set<string> } | null>(null);
  const selectionCallback = useRef(onSelectionChange); selectionCallback.current = onSelectionChange;
  const selectionKey = JSON.stringify(multiMode ? [...multiIds].sort() : selected ? [selected.id] : []);
  useEffect(() => { selectionCallback.current?.(JSON.parse(selectionKey) as string[]); }, [canvas.canvasId, selectionKey]);

  const updateView = useCallback((update: (old: View) => View, coalesce = false) => {
    cancelPan();
    if (panDomFrame.current !== null) { cancelAnimationFrame(panDomFrame.current); panDomFrame.current = null; }
    const next = update(viewRef.current);
    viewRef.current = next;
    if (coalesce) {
      if (viewFrame.current === null) viewFrame.current = requestAnimationFrame(() => { viewFrame.current = null; setView(viewRef.current); saveCanvasViewport(viewportCanvasId.current, viewRef.current); });
    } else {
      if (viewFrame.current !== null) cancelAnimationFrame(viewFrame.current); viewFrame.current = null;
      setView(next); saveCanvasViewport(viewportCanvasId.current, next);
    }
  }, [cancelPan]);
  const flushPanView = useCallback(() => {
    if (panDomFrame.current !== null) { cancelAnimationFrame(panDomFrame.current); panDomFrame.current = null; }
    const latest = viewRef.current;
    const committed = panCommitViewRef.current;
    if (latest.x !== committed.x || latest.y !== committed.y || latest.zoom !== committed.zoom) {
      setView(latest);
      saveCanvasViewport(viewportCanvasId.current, latest);
    }
  }, []);
  const panViewDirect = useCallback((next: View, hasFloatingPopup: boolean) => {
    cancelPan();
    viewRef.current = next;
    if (hasFloatingPopup) {
      if (viewFrame.current === null) viewFrame.current = requestAnimationFrame(() => { viewFrame.current = null; setView(viewRef.current); saveCanvasViewport(viewportCanvasId.current, viewRef.current); });
      return;
    }
    if (panDomFrame.current === null) {
      panDomFrame.current = requestAnimationFrame(() => {
        panDomFrame.current = null;
        const v = viewRef.current;
        if (worldElRef.current) worldElRef.current.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.zoom})`;
        if (viewport.current) {
          viewport.current.dataset.panX = String(v.x);
          viewport.current.dataset.panY = String(v.y);
        }
        // Only commit a React re-cull when panning approaches the 340px viewport buffer;
        // ordinary pans stay completely on the compositor with zero React/DOM work.
        const committed = panCommitViewRef.current;
        if (Math.hypot(v.x - committed.x, v.y - committed.y) >= 220) {
          setView(v);
        }
      });
    }
  }, [cancelPan]);
  useEffect(() => () => {
    if (viewFrame.current !== null) cancelAnimationFrame(viewFrame.current);
    if (panDomFrame.current !== null) cancelAnimationFrame(panDomFrame.current);
  }, []);
  useLayoutEffect(() => {
    if (viewFrame.current !== null) cancelAnimationFrame(viewFrame.current); viewFrame.current = null;
    if (panDomFrame.current !== null) cancelAnimationFrame(panDomFrame.current); panDomFrame.current = null;
    cancelPan();
    viewportCanvasId.current = canvas.canvasId;
    const next = loadCanvasViewport(canvas.canvasId, initialView());
    viewRef.current = next; setView(next);
  }, [canvas.canvasId]);
  useEffect(() => {
    const canvasId = canvas.canvasId;
    const flush = () => flushCanvasViewport(canvasId);
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [canvas.canvasId]);
  const zoomAt = useCallback((screen: Point, factor: number, coalesce = false) => {
    clearEnd();
    if (viewRef.current.zoom * factor < .65) setRevealed(old => old.size ? new Set() : old);
    updateView((old) => {
      const zoom = Math.max(0.12, Math.min(3, old.zoom * factor));
      if (zoom === old.zoom) return old;
      return { x: screen.x - (screen.x - old.x) * zoom / old.zoom,
        y: screen.y - (screen.y - old.y) * zoom / old.zoom, zoom };
    }, coalesce);
  }, [updateView]);
  const stopHold = () => { if (holdTimer.current) clearTimeout(holdTimer.current); holdTimer.current = null; };
  const updateGesture = (next: Gesture | null, coalesce = false) => {
    const endingPan = next === null && gestureRef.current?.type === 'pan';
    stopHold(); endCandidate.current = null; readyEnd.current = null; setNearEnd(null); gestureRef.current = next;
    if (endingPan) flushPanView();
    if (coalesce) {
      if (gestureFrame.current === null) gestureFrame.current = requestAnimationFrame(() => { gestureFrame.current = null; setGesture(gestureRef.current); });
    } else { if (gestureFrame.current !== null) cancelAnimationFrame(gestureFrame.current); gestureFrame.current = null; setGesture(next); }
  };
  useEffect(() => () => { if (gestureFrame.current !== null) cancelAnimationFrame(gestureFrame.current); }, []);
  const clearDismiss = () => { if (dismissTimer.current) clearTimeout(dismissTimer.current); dismissTimer.current = null; };
  const clearEnd = () => { stopHold(); endCandidate.current = null; readyEnd.current = null; setNearEnd(null); };
  const clearHover = () => { clearDismiss(); hoverTarget.current = null; setHover(null); setHoveredPlanarRelationId(null); clearEnd(); };
  const dismissPreview = () => { previewRequest.current++; setPopup(old => old?.pinned ? old : null); };
  const scheduleDismiss = () => { clearEnd(); clearDismiss(); dismissTimer.current = setTimeout(() => {
    hoverTarget.current = null; setHover(null); dismissPreview();
  }, 250); };
  const bottomInset = Math.max(0, composerBottomInset);
  const visibleHeight = Math.max(180, viewportSize.height - bottomInset);
  const safeArea = useMemo(() => safeViewportRect(viewportSize, insets, bottomInset), [viewportSize, insets.left, insets.right, bottomInset]);
  const visibleCenter = () => ({ x: safeArea.x + safeArea.width / 2, y: safeArea.y + safeArea.height / 2 });
  const smoothViewTo = useCallback((
    target: View,
    animated = true,
    onSettled?: (finalView: View) => void,
    duration?: number,
    easing?: 'smoothstep' | 'easeOut',
  ) => {
    const start = viewRef.current;
    const zoomRatio = target.zoom / Math.max(0.001, start.zoom);
    if (!animated || (Math.hypot(target.x - start.x, target.y - start.y) < 1 && Math.abs(zoomRatio - 1) < 0.005)) {
      updateView(() => target);
      onSettled?.(target);
      return;
    }
    const pivot = { x: safeArea.x + safeArea.width / 2, y: safeArea.y + safeArea.height / 2 };
    animatePan(t => {
      const next = interpolatePlanarView(start, target, t, pivot);
      viewRef.current = next;
      setView(next);
      saveCanvasViewport(viewportCanvasId.current, next);
      if (t >= 1) onSettled?.(next);
    }, duration, easing);
  }, [animatePan, safeArea.x, safeArea.y, safeArea.width, safeArea.height, updateView]);

  const regionSummaries = useMemo(() => {
    const summaries = new Map<string, { nodeCount: number; regionCount: number }>();
    // Render blocks are parent-first. Accumulate every subtree once, from its leaves up.
    for (let i = natural.blocks.length - 1; i >= 0; i--) {
      const block = natural.blocks[i];
      const parent = summaries.get(block.parentId) ?? { nodeCount: 0, regionCount: 0 };
      const children = summaries.get(block.id);
      parent.nodeCount += (children?.nodeCount ?? 0) + Number(block.kind === 'node');
      parent.regionCount += (children?.regionCount ?? 0) + Number(block.kind !== 'node');
      summaries.set(block.parentId, parent);
    }
    return summaries;
  }, [natural]);
  const detailNeedsNodes = popup?.kind === 'node' || popup?.kind === 'edge';
  const nodeOptions = useMemo(() => detailNeedsNodes ? getCanvasNodeOptions(state, canvas) : [], [state, canvas, detailNeedsNodes]);
  const movingBlock = gesture?.type === 'block' ? gesture : undefined;
  const reconnectId = gesture?.type === 'link' && gesture.snap ? gesture.edgeId : undefined;
  const reconnectEnd = reconnectId && gesture?.type === 'link' ? gesture.end : undefined;
  const reconnectNodeId = reconnectId && gesture?.type === 'link' ? gesture.snap?.id : undefined;
  // Topology-only preview (edge reconnects) is decoupled from coordinate-only block drags so
  // dragging a node or subgraph never rebuilds the full graph GranularityIndex per frame.
  const topologyState = useMemo(() => {
    const replacements = pendingReconnects.filter(change => change.canvasId === canvas.canvasId
      && (change.committedRevision === undefined || graphRevision < change.committedRevision));
    if (reconnectId && reconnectEnd && reconnectNodeId) replacements.push({ token: 0, canvasId: canvas.canvasId,
      edgeId: reconnectId, end: reconnectEnd, nodeId: reconnectNodeId });
    if (!replacements.length) return state;
    return { ...state, edges: state.edges.map(edge => replacements.reduce((current, change) =>
      change.edgeId === edge.edgeId ? { ...current, [change.end === 'source' ? 'sourceNodeId' : 'targetNodeId']: change.nodeId } : current, edge)) };
  }, [state, canvas.canvasId, graphRevision, pendingReconnects, reconnectId, reconnectEnd, reconnectNodeId]);
  const previewState = useMemo(() => {
    let preview = topologyState;
    for (const move of pendingMoves) if (move.canvasId === canvas.canvasId && (move.committedRevision === undefined || graphRevision < move.committedRevision)) {
      preview = previewBlockMove(preview, move.canvasId, move.id, move.parentId, move.point);
    }
    if (movingBlock && (movingBlock.offset.x || movingBlock.offset.y)) preview = previewBlockMove(preview, canvas.canvasId, movingBlock.id, movingBlock.parentId,
      { x: movingBlock.startLocal.x + movingBlock.offset.x, y: movingBlock.startLocal.y + movingBlock.offset.y });
    return preview;
  }, [topologyState, canvas.canvasId, graphRevision, movingBlock, pendingMoves]);
  useEffect(() => {
    setPendingMoves(old => {
      const remaining = old.filter(move => move.canvasId === canvas.canvasId && (move.committedRevision === undefined || graphRevision < move.committedRevision));
      return remaining.length === old.length ? old : remaining;
    });
  }, [canvas.canvasId, graphRevision, pendingMoves]);
  useEffect(() => {
    setPendingReconnects(old => {
      const remaining = old.filter(change => change.canvasId === canvas.canvasId && (change.committedRevision === undefined || graphRevision < change.committedRevision));
      return remaining.length === old.length ? old : remaining;
    });
  }, [canvas.canvasId, graphRevision, pendingReconnects]);
  const topologyCanvas = topologyState.canvases.find((item) => item.canvasId === canvas.canvasId) ?? canvas;
  const previewCanvas = previewState.canvases.find((item) => item.canvasId === canvas.canvasId) ?? canvas;
  const semanticIndex = useMemo(() => buildGranularityIndex(topologyState, topologyCanvas), [topologyState, topologyCanvas]);
  const activeFoldedMembers = useMemo(() => {
    if (!selectedRelationId || selectedFoldedRelation?.id !== selectedRelationId) return null;
    const valid = selectedFoldedRelation.members.filter(m => semanticIndex.edgesById.has(m));
    return valid.length ? valid : null;
  }, [selectedRelationId, selectedFoldedRelation, semanticIndex]);
  const semanticSelection = useMemo(() => {
    const out = new Set<string>([...selectedIds, ...aiTargets]);
    if (selectedRelationId) {
      if (activeFoldedMembers) {
        for (const m of activeFoldedMembers) out.add(m);
      } else {
        out.add(selectedRelationId);
      }
    }
    return out;
  }, [selectedRelationId, activeFoldedMembers, selectedIds, aiTargets]);
  const hasClickedAnchor = useMemo(() => [...clickedSelection].some(id => (selectedIds.has(id) || id === selectedRelationId)
    && (semanticIndex.nodeIds.has(id) || semanticIndex.groupIds.has(id) || semanticIndex.edgesById.has(id) || semanticIndex.relations.has(id)
      || (id === selectedRelationId && Boolean(activeFoldedMembers)))),
    [clickedSelection, selectedIds, selectedRelationId, activeFoldedMembers, semanticIndex]);
  const hasSelectedAnchor = hasClickedAnchor || (multiMode && multiIds.size > 0) || aiTargets.size > 0;
  // Dual-slot selection: User Slot ∪ Active AI Slot. AI segments replace only the AI slot.
  const filterAnchors = semanticSelection;
  const selectedSubsetClosure = useMemo(
    () => (selectedScope ? computeSelectedClosure(semanticIndex, granularity, filterAnchors, edgeVisibility) : null),
    [selectedScope, semanticIndex, granularity, filterAnchors, edgeVisibility],
  );
  const subsetClosureKey = useMemo(() => {
    if (!selectedSubsetClosure) return '';
    return `E:${[...selectedSubsetClosure.entities].sort().join(',')}|X:${[...selectedSubsetClosure.explicitEdges].sort().join(',')}`;
  }, [selectedSubsetClosure]);
  const isNeighborsFocusValid = useCallback((id: string | null | undefined) => {
    if (!id || !isNeighborsEligibleFocus(semanticIndex, id)) return false;
    if (!selectedSubsetClosure) return true;
    if (selectedSubsetClosure.entities.has(id) || selectedSubsetClosure.explicitEdges.has(id)) return true;
    const edge = semanticIndex.edgesById.get(id);
    if (!edge) return false;
    return selectedSubsetClosure.entities.has(edge.sourceNodeId) && selectedSubsetClosure.entities.has(edge.targetNodeId);
  }, [semanticIndex, selectedSubsetClosure]);
  const canNeighbors = isNeighborsFocusValid(neighborhoodFocusId);
  const neighborsDisabledReason = useMemo(() => {
    if (selected?.kind === 'record' || selectedRelationId || (scopeFocusId && (semanticIndex.groupIds.has(scopeFocusId) || semanticIndex.relations.has(scopeFocusId)))) {
      return '仅邻域聚焦节点或关系边；隔离查看子图请用「仅选中」（5）';
    }
    if (selectedScope && neighborhoodFocusId && !canNeighbors) {
      return '请先单击当前选中范围内的节点或关系边（4）';
    }
    return '先单击一个节点或关系边以启用仅邻域（4）';
  }, [selected?.kind, selectedRelationId, scopeFocusId, semanticIndex.groupIds, semanticIndex.relations, selectedScope, neighborhoodFocusId, canNeighbors]);
  useEffect(() => {
    if (selectedScope && !hasSelectedAnchor) setSelectedScope(false);
    if (neighborsOpen && !isNeighborsFocusValid(neighborhoodFocusId)) setNeighborsOpen(false);
  }, [selectedScope, hasSelectedAnchor, neighborsOpen, neighborhoodFocusId, isNeighborsFocusValid]);
  const neighborAnchor = useMemo(() => neighborhoodFocusId ? new Set([neighborhoodFocusId]) : emptySelection, [neighborhoodFocusId]);
  const scope: ObservationScope = neighborsOpen ? 'neighbors' : selectedScope ? 'selected' : 'all';
  const scopeSelection = neighborsOpen ? neighborAnchor : selectedScope ? filterAnchors : emptySelection;
  const subsetSelection = selectedScope && neighborsOpen ? filterAnchors : undefined;
  const [neighborsExpandedAll, setNeighborsExpandedAll] = useState(false);
  const [planarJumpOrigin, setPlanarJumpOrigin] = useState<View>();
  const viewTransitionToken = useRef(0);
  useEffect(() => { setPlanarJumpOrigin(undefined); }, [activeView, scope, selectedScope, canvas.canvasId]);
  useEffect(() => { setNeighborsExpandedAll(false); }, [activeNeighbor, canvas.canvasId]);
  const neighborLimit = neighborsOpen && !neighborsExpandedAll ? 60 : undefined;
  const projectedScene = useMemo(() => activeView === '2d'
    ? projectPlanarGranularity(semanticIndex, granularity, scopeSelection, scope, edgeVisibility, { neighborLimit, subsetSelection })
    : projectSpatialGranularity(semanticIndex, granularity, scopeSelection, scope, edgeVisibility, activeView, { neighborLimit, subsetSelection }),
    [activeView, semanticIndex, granularity, scopeSelection, scope, edgeVisibility, neighborLimit, subsetSelection]);
  const semanticScene = projectedScene;
  const spatialRelations = useMemo(() => spatial ? visibleRelationIndex(semanticIndex, semanticScene) : semanticIndex,
    [spatial, semanticIndex, semanticScene]);
  const revealObjects = (index: typeof semanticIndex, settings: CanvasGranularity, ids: readonly string[]) =>
    revealPlanarObjects(index, settings, ids, spatial && !settings.defaultExpanded && !hasAnyScope);

  useEffect(()=>{
    if(!newEdgeToReveal||!semanticIndex.edgesById.has(newEdgeToReveal))return;
    changeGranularity(old=>revealObjects(semanticIndex,old,[newEdgeToReveal]));
    setNewEdgeToReveal(null);
  },[newEdgeToReveal,semanticIndex]);
  const spatialNatural=useMemo(()=>spatial && previewState!==state
    ?buildRenderModel(previewState,previewCanvas,{zoom:1,ignoreCollapse:true,skipEdges:true})
    :natural,[spatial,previewState,state,previewCanvas,natural]);
  const draggedBlock = movingBlock && (movingBlock.offset.x || movingBlock.offset.y) ? movingBlock.id : undefined;
  const planarPlacements = useMemo(() => {
    const ids = pendingMoves.filter(move => move.canvasId === canvas.canvasId).map(move => move.id);
    if (draggedBlock) ids.push(draggedBlock);
    return withoutPlanarOffsets(granularity, ids).planarPlacements;
  }, [granularity, canvas.canvasId, draggedBlock, pendingMoves]);
  const rawPlanarModel = useMemo(() => spatial ? natural : buildPlanarGranularityModel(previewState, previewCanvas, semanticScene, semanticIndex.parents, planarPlacements),
    [spatial, natural, previewState, previewCanvas, semanticScene, semanticIndex.parents, planarPlacements]);
  const coldNeighborsModel = useMemo(() => (!spatial && neighborsOpen && activeNeighbor
    ? layoutPlanarNeighbors(rawPlanarModel, semanticIndex, semanticScene, activeNeighbor)
    : rawPlanarModel),
    [spatial, neighborsOpen, activeNeighbor, rawPlanarModel, semanticIndex, semanticScene]);

  // 2D 3-Stage Neighbors Focus Transition Choreography (#3):
  // Stage 1: Mount union(prev, next) anchored right at the clicked focus's live 2D position;
  // Stage 2: Smoothly move viewport to center the new focus (distance-capped <= 380ms);
  // Stage 3: Fade out & prune out-of-range old nodes/edges, keeping settled positions losslessly.
  interface PlanarNeighborTransition {
    focusId: string;
    sourceScene: typeof semanticScene;
    closureKey: string;
    mergedModel: RenderModel;
    settledModel: RenderModel;
    enteringNodeIds: ReadonlySet<string>;
    leavingNodeIds: ReadonlySet<string>;
    enteringEdgeIds: ReadonlySet<string>;
    leavingEdgeIds: ReadonlySet<string>;
    pruning: boolean;
    token: number;
  }
  const [planarNeighborTrans, setPlanarNeighborTrans] = useState<PlanarNeighborTransition | null>(null);
  const [settledPlanarNeighbor, setSettledPlanarNeighbor] = useState<{
    focusId: string; scene: typeof semanticScene; model: RenderModel;
  } | null>(null);
  const planarTransToken = useRef(0);
  const planarTransMetaRef = useRef<{ sourceScene: typeof semanticScene; closureKey: string } | null>(null);
  const planarMoveDelayTimer = useRef<number>();
  const planarPruneTimer = useRef<number>();
  const planarInterruptFinalizeRef = useRef<(() => void) | null>(null);
  const livePlanarNeighborRef = useRef<{ focusId: string; model: RenderModel; edgeIds: ReadonlySet<string> } | null>(null);
  useEffect(() => () => {
    window.clearTimeout(planarMoveDelayTimer.current);
    window.clearTimeout(planarPruneTimer.current);
  }, []);

  const clipPlanarModelToScene = (source: RenderModel, targetScene: typeof semanticScene): RenderModel | null => {
    const allowedEdgeIds = new Set(targetScene.edges.map(e => e.edgeId));
    const existingEdgeIds = new Set(source.edges.map(e => e.edge.edgeId));
    for (const id of targetScene.nodeIds) if (!source.blocksById.has(id)) return null;
    for (const id of allowedEdgeIds) if (!existingEdgeIds.has(id)) return null;
    const blocks = source.blocks.filter(b => b.kind === 'node' && targetScene.nodeIds.has(b.id));
    const edges = source.edges.filter(e => allowedEdgeIds.has(e.edge.edgeId));
    return { ...source, blocks, blocksById: new Map(blocks.map(b => [b.id, b])), edges };
  };

  const baseModel = useMemo(() => {
    if (spatial || !neighborsOpen || !activeNeighbor) return rawPlanarModel;
    if (planarNeighborTrans && planarNeighborTrans.focusId === activeNeighbor) {
      if (planarNeighborTrans.sourceScene === semanticScene && planarNeighborTrans.closureKey === subsetClosureKey) {
        return planarNeighborTrans.mergedModel;
      }
      // Selection closure tightened or scene changed mid-transition: clip out-of-bounds objects BEFORE paint (P1-2).
      return clipPlanarModelToScene(planarNeighborTrans.mergedModel, semanticScene) ?? coldNeighborsModel;
    }
    if (settledPlanarNeighbor && settledPlanarNeighbor.focusId === activeNeighbor && settledPlanarNeighbor.scene === semanticScene) {
      return settledPlanarNeighbor.model;
    }
    return coldNeighborsModel;
  }, [spatial, neighborsOpen, activeNeighbor, rawPlanarModel, planarNeighborTrans, settledPlanarNeighbor, semanticScene, subsetClosureKey, coldNeighborsModel]);

  const framePlanarNeighborsModel = useCallback((m: RenderModel, focusId?: string): View | null => {
    if (!m.blocks.length) return null;
    const fitZoom = clamp(
      Math.min((safeArea.width * 0.86) / Math.max(1, m.bounds.width),
        (safeArea.height * 0.82) / Math.max(1, m.bounds.height)),
      0.42, 1.28,
    );
    const boundsCenter = {
      x: m.bounds.x + m.bounds.width / 2,
      y: m.bounds.y + m.bounds.height / 2,
    };
    const focusAnchor = focusId ? planarCameraAnchor(m, visibleRelationIndex(semanticIndex, semanticScene), focusId) : undefined;
    // Blend focal anchor with layout bbox center so the focus sits prominently while the entire
    // neighborhood utilizes the screen evenly (#2).
    const centerWorld = focusAnchor
      ? { x: focusAnchor.x * 0.55 + boundsCenter.x * 0.45, y: focusAnchor.y * 0.55 + boundsCenter.y * 0.45 }
      : boundsCenter;
    const centerScreen = visibleCenter();
    return {
      zoom: fitZoom,
      x: centerScreen.x - centerWorld.x * fitZoom,
      y: centerScreen.y - centerWorld.y * fitZoom,
    };
  }, [safeArea.width, safeArea.height, safeArea.x, safeArea.y, semanticIndex, semanticScene]);

  // Keep anchor pinned on screen when toggling 4/5 (neighbors / selected) or exiting filter mode;
  // when entering 2D neighbors, smoothly expand to generous reading scale (#2).
  const pendingScopePinRef = useRef<{
    anchorId?: string;
    screen?: Point;
    wasInView: boolean;
    nextScope: ObservationScope;
  } | null>(null);
  const prevActiveNeighborRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const pin = pendingScopePinRef.current;
    if (!pin) return;
    pendingScopePinRef.current = null;
    if (spatial) {
      if (activeView === 'sphere' || pin.nextScope === 'neighbors') return;
      if (pin.nextScope === 'all' || pin.wasInView || !pin.anchorId) return;
      focusInSpace(pin.anchorId, { animate: true, preserveZoom: true });
      return;
    }
    if (pin.nextScope === 'neighbors') {
      const target = framePlanarNeighborsModel(baseModel, pin.anchorId);
      if (target) smoothViewTo(target, true, undefined, 320, 'smoothstep');
      return;
    }
    const index = visibleRelationIndex(semanticIndex, semanticScene);
    if (pin.wasInView && pin.anchorId && pin.screen) {
      const newPt = planarCameraAnchor(baseModel, index, pin.anchorId);
      if (newPt) {
        const cur = viewRef.current;
        updateView(() => ({ zoom: cur.zoom, x: pin.screen!.x - newPt.x * cur.zoom, y: pin.screen!.y - newPt.y * cur.zoom }));
      }
      return;
    }
    if (pin.nextScope !== 'all' && !pin.wasInView && pin.anchorId) {
      const newPt = planarCameraAnchor(baseModel, index, pin.anchorId);
      if (newPt) {
        const cur = viewRef.current, center = visibleCenter();
        const zoom = cur.zoom < 0.45 ? 0.65 : cur.zoom;
        smoothViewTo({ zoom, x: center.x - newPt.x * zoom, y: center.y - newPt.y * zoom }, true, undefined, 280, 'easeOut');
      }
    }
  }, [scope, selectedScope, baseModel, canvas.canvasId, framePlanarNeighborsModel]);

  // 2D 3-Stage Neighbors focus switch choreography (#1 / #3):
  // IMPORTANT: runs BEFORE the snapshot-recording effect so `livePlanarNeighborRef` still holds
  // the previous focus's real rendered positions!
  useLayoutEffect(() => {
    const prev = prevActiveNeighborRef.current;
    prevActiveNeighborRef.current = activeNeighbor;
    if (spatial || !neighborsOpen || !activeNeighbor) {
      planarTransToken.current++;
      planarTransMetaRef.current = null;
      window.clearTimeout(planarMoveDelayTimer.current);
      window.clearTimeout(planarPruneTimer.current);
      planarInterruptFinalizeRef.current = null;
      setPlanarNeighborTrans(null);
      setSettledPlanarNeighbor(null);
      if (!activeNeighbor && spatial) setSpatialFocus(previous => previous?.animate ? null : previous);
      return;
    }
    // Initial entry into 2D neighbors is handled by pendingScopePinRef.
    if (!prev || prev === activeNeighbor) return;

    const prevSnap = livePlanarNeighborRef.current;
    if (!prevSnap || prevSnap.focusId === activeNeighbor) {
      const target = framePlanarNeighborsModel(coldNeighborsModel, activeNeighbor);
      if (target) smoothViewTo(target, true, undefined, 320, 'smoothstep');
      return;
    }

    window.clearTimeout(planarMoveDelayTimer.current);
    window.clearTimeout(planarPruneTimer.current);
    const token = ++planarTransToken.current;
    const existingCenters = new Map<string, Point>();
    for (const b of prevSnap.model.blocks) {
      if (b.kind === 'node') existingCenters.set(b.id, { x: b.rect.x + b.rect.width / 2, y: b.rect.y + b.rect.height / 2 });
    }
    let anchorOrigin = existingCenters.get(activeNeighbor);
    if (!anchorOrigin) {
      const edge = semanticIndex.edgesById.get(activeNeighbor);
      if (edge) {
        const a = existingCenters.get(edge.sourceNodeId), b = existingCenters.get(edge.targetNodeId);
        if (a && b) anchorOrigin = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        else anchorOrigin = a ?? b;
      }
    }

    const nextLayout = layoutPlanarNeighbors(rawPlanarModel, semanticIndex, semanticScene, activeNeighbor, {
      anchorOrigin,
      existingCenters,
    });
    const prevNodeIds = new Set(prevSnap.model.blocks.filter(b => b.kind === 'node').map(b => b.id));
    const nextNodeIds = new Set(nextLayout.blocks.filter(b => b.kind === 'node').map(b => b.id));
    const enteringNodeIds = new Set([...nextNodeIds].filter(id => !prevNodeIds.has(id)));
    const leavingNodeIds = new Set([...prevNodeIds].filter(id => !nextNodeIds.has(id)));

    const nextEdgeIds = new Set(nextLayout.edges.map(e => e.edge.edgeId));
    const enteringEdgeIds = new Set([...nextEdgeIds].filter(id => !prevSnap.edgeIds.has(id)));
    const leavingEdgeIds = new Set([...prevSnap.edgeIds].filter(id => !nextEdgeIds.has(id)));

    const mergedBlocks = [...nextLayout.blocks];
    for (const oldBlock of prevSnap.model.blocks) {
      if (oldBlock.kind === 'node' && leavingNodeIds.has(oldBlock.id) && !nextLayout.blocksById.has(oldBlock.id)) {
        mergedBlocks.push(oldBlock);
      }
    }
    const mergedEdges = [...nextLayout.edges];
    for (const oldEdge of prevSnap.model.edges) {
      if (leavingEdgeIds.has(oldEdge.edge.edgeId) && !nextEdgeIds.has(oldEdge.edge.edgeId)) {
        mergedEdges.push(oldEdge);
      }
    }
    const mergedModel: RenderModel = {
      ...nextLayout,
      blocks: mergedBlocks,
      blocksById: new Map(mergedBlocks.map(b => [b.id, b])),
      edges: mergedEdges,
    };

    // Beat 1 (0 ~ 110ms): Mount union(old, new) anchored right at the clicked focus so new
    // neighbors visibly bloom around B BEFORE the camera begins gliding from A to B!
    planarTransMetaRef.current = { sourceScene: semanticScene, closureKey: subsetClosureKey };
    setSettledPlanarNeighbor(null);
    setPlanarNeighborTrans({
      focusId: activeNeighbor,
      sourceScene: semanticScene,
      closureKey: subsetClosureKey,
      mergedModel,
      settledModel: nextLayout,
      enteringNodeIds,
      enteringEdgeIds,
      leavingNodeIds,
      leavingEdgeIds,
      pruning: false,
      token,
    });

    const finalize = () => {
      if (planarTransToken.current !== token) return;
      window.clearTimeout(planarMoveDelayTimer.current);
      window.clearTimeout(planarPruneTimer.current);
      planarTransMetaRef.current = null;
      planarInterruptFinalizeRef.current = null;
      setSettledPlanarNeighbor({ focusId: activeNeighbor, scene: semanticScene, model: nextLayout });
      setPlanarNeighborTrans(null);
    };
    const startPrune = () => {
      if (planarTransToken.current !== token) return;
      window.clearTimeout(planarMoveDelayTimer.current);
      planarInterruptFinalizeRef.current = null;
      if (leavingNodeIds.size === 0 && leavingEdgeIds.size === 0) {
        finalize();
        return;
      }
      setPlanarNeighborTrans(old => old && old.token === token ? { ...old, pruning: true } : old);
      window.clearTimeout(planarPruneTimer.current);
      planarPruneTimer.current = window.setTimeout(finalize, 205);
    };
    // If user manually grabs/scrolls/uses keyboard mid-transition, trigger prune without fighting their camera.
    planarInterruptFinalizeRef.current = startPrune;

    const target = framePlanarNeighborsModel(nextLayout, activeNeighbor);
    if (!target) {
      startPrune();
      return;
    }
    const start = viewRef.current;
    const travelPx = Math.hypot(target.x - start.x, target.y - start.y);
    const duration = Math.round(clamp(280 + Math.sqrt(travelPx) * 8, 300, 440));
    const preMountBeatMs = 110;

    // Beat 2 (after pre-mount beat): Smooth `Shift+click`-style camera glide to new focus!
    planarMoveDelayTimer.current = window.setTimeout(() => {
      if (planarTransToken.current !== token) return;
      smoothViewTo(target, true, startPrune, duration, 'smoothstep');
    }, preMountBeatMs);
    return () => {
      window.clearTimeout(planarMoveDelayTimer.current);
      cancelPan();
    };
  }, [activeNeighbor, neighborsOpen, spatial, canvas.canvasId]);

  // If selection closure tightens or underlying scene changes mid-transition without changing focus,
  // synchronously invalidate old timers and prune out-of-closure objects (P1-2).
  useLayoutEffect(() => {
    const meta = planarTransMetaRef.current;
    if (!meta || spatial || !neighborsOpen || !activeNeighbor) return;
    if (meta.sourceScene === semanticScene && meta.closureKey === subsetClosureKey) return;
    planarTransToken.current++;
    planarTransMetaRef.current = null;
    window.clearTimeout(planarMoveDelayTimer.current);
    window.clearTimeout(planarPruneTimer.current);
    planarInterruptFinalizeRef.current = null;
    cancelPan();
    setPlanarNeighborTrans(prev => {
      if (prev && prev.focusId === activeNeighbor) {
        const clipped = clipPlanarModelToScene(prev.mergedModel, semanticScene);
        if (clipped) setSettledPlanarNeighbor({ focusId: activeNeighbor, scene: semanticScene, model: clipped });
        else setSettledPlanarNeighbor(null);
      }
      return null;
    });
  }, [semanticScene, subsetClosureKey, spatial, neighborsOpen, activeNeighbor, cancelPan]);

  // Record live 2D neighbors layout AFTER the transition effect so switching focus A → B always
  // reads A's true rendered positions and never gets overwritten by B's cold render frame (#1).
  useLayoutEffect(() => {
    if (!spatial && neighborsOpen && activeNeighbor) {
      const prevFocus = livePlanarNeighborRef.current?.focusId;
      if (prevFocus && prevFocus !== activeNeighbor && (!planarNeighborTrans || planarNeighborTrans.focusId !== activeNeighbor)) {
        return;
      }
      livePlanarNeighborRef.current = {
        focusId: activeNeighbor,
        model: baseModel,
        edgeIds: new Set(baseModel.edges.map(e => e.edge.edgeId)),
      };
    } else {
      livePlanarNeighborRef.current = null;
    }
  }, [spatial, neighborsOpen, activeNeighbor, baseModel, planarNeighborTrans]);
  const planarAncestors = useMemo(() => {
    const ids = new Set<string>();
    const include = (id: string) => {
      let group = semanticIndex.groupIds.has(id) ? id : semanticIndex.parents.get(id);
      while (group && !ids.has(group)) {
        ids.add(group);
        group = semanticIndex.parents.get(group);
      }
    };
    if (!spatial) for (const id of selectedRelationId ? [selectedRelationId] : selectedIds) {
      const pair = semanticIndex.relations.get(id), edge = semanticIndex.edgesById.get(id);
      if (pair) { include(pair.sourceSubgraphId); include(pair.targetSubgraphId); }
      else if (edge) { include(edge.sourceNodeId); include(edge.targetNodeId); }
      else if (semanticIndex.groupIds.has(id)) ids.add(id);
      else include(id);
    }
    return ids;
  }, [spatial, semanticIndex, selectedIds, selectedRelationId]);
  const panning2d = !spatial && gesture?.type === 'pan';
  const viewportRect = useMemo(() => canvasViewportBounds(view, viewportSize), [view, viewportSize]);
  const screenOcclusions = useCanvasOcclusions(semanticScene.relations.length > 0 || scope !== 'all', insets.left, insets.right);
  const lastRelationViewportRef = useRef<Rect | null>(null);
  const relationViewport = useMemo(() => {
    if (panning2d && lastRelationViewportRef.current) return lastRelationViewportRef.current;
    const next = {
      x: viewportRect.x + insets.left / view.zoom, y: viewportRect.y,
      width: Math.max(0, viewportSize.width - insets.left - insets.right) / view.zoom, height: viewportRect.height,
    };
    lastRelationViewportRef.current = next;
    return next;
  }, [panning2d, viewportRect, insets.left, insets.right, viewportSize.width, view.zoom]);
  const lastRelationOcclusionsRef = useRef<Rect[] | null>(null);
  const relationOcclusions = useMemo(() => {
    if (panning2d && lastRelationOcclusionsRef.current) return lastRelationOcclusionsRef.current;
    const next = screenOcclusions.map(r => ({
      x: (r.x - view.x) / view.zoom, y: (r.y - view.y) / view.zoom, width: r.width / view.zoom, height: r.height / view.zoom,
    }));
    lastRelationOcclusionsRef.current = next;
    return next;
  }, [panning2d, screenOcclusions, view]);
  const expandedEdgeIds = useMemo(() => [
    ...revealedEdgeIds,
    ...baseModel.edges.filter(e =>
      semanticScene.collapsedGroupIds.has(e.sourceBlockId ?? '') || semanticScene.collapsedGroupIds.has(e.targetBlockId ?? '')).map(e => e.edge.edgeId),
    ...(hover?.kind === 'edge' ? [hover.id] : []),
    ...(popup?.kind === 'edge' ? [popup.id] : []),
    ...(gesture?.type === 'link' && gesture.edgeId ? [gesture.edgeId] : []),
  ], [baseModel.edges, semanticScene.collapsedGroupIds, revealedEdgeIds, hover?.kind === 'edge' ? hover.id : null,
    popup?.kind === 'edge' ? popup.id : null, gesture?.type === 'link' ? gesture.edgeId : null]);
  const routeOptions = useMemo(() => ({ viewport: viewportRect, labels: true, expandedEdgeIds }),
    [viewportRect, expandedEdgeIds]);
  const neighborsMode = neighborsOpen;
  const routed = useEdgeRouting(baseModel, routeOptions, Boolean(gesture && gesture.type !== 'pan'), canvas.canvasId, !spatial && !neighborsMode, panning2d);
  // In 2D neighbors mode only 1-hop edges exist; route & place their labels once per graph/selection
  // change instead of rerouting from scratch on every pan/zoom pixel.
  const neighborsEdges = useMemo(
    () => (!spatial && neighborsMode
      ? routeNeighborsPlanarEdges(baseModel, { labels: true, expandedEdgeIds })
      : null),
    [spatial, neighborsMode, baseModel, expandedEdgeIds],
  );
  const model = useMemo(() => ({ ...baseModel, edges: neighborsEdges ?? routed.edges }), [baseModel, neighborsEdges, routed.edges]);
  const residualRelationOfEdge = useMemo(() => {
    const represented = new Map<string, string>();
    if (!spatial) for (const relation of semanticScene.relations) {
      for (const id of relation.memberEdgeIds) represented.set(id, relation.id);
    }
    return represented;
  }, [spatial, semanticScene.relations]);
  const hoverIncident = useMemo(() => {
    const ids = new Set<string>();
    if (!spatial && hover?.kind === 'node') for (const edge of semanticIndex.incidentEdges.get(hover.id) ?? []) {
      ids.add(edge.edgeId);
      const relation = residualRelationOfEdge.get(edge.edgeId);
      if (relation) ids.add(relation);
    }
    return ids;
  }, [spatial, hover?.id, hover?.kind, residualRelationOfEdge, semanticIndex]);
  const [jumpHoveredEdges, setJumpHoveredEdges] = useState<ReadonlySet<string>>(emptySelection);
  const hoveredEndpoints = useMemo(() => {
    const out = new Set<string>();
    if (!spatial && hoveredPlanarRelationId) {
      const pair = semanticScene.relations.find(r => r.id === hoveredPlanarRelationId);
      if (pair) { out.add(pair.sourceSubgraphId); out.add(pair.targetSubgraphId); }
    }
    if (!spatial && hover?.kind === 'edge') {
      const edge = semanticIndex.edgesById.get(hover.id);
      if (edge) { out.add(edge.sourceNodeId); out.add(edge.targetNodeId); }
    }
    if (!spatial && jumpHoveredEdges.size) {
      for (const edgeId of jumpHoveredEdges) {
        const edge = semanticIndex.edgesById.get(edgeId);
        if (edge) { out.add(edge.sourceNodeId); out.add(edge.targetNodeId); }
        const pair = semanticScene.relations.find(r => r.id === edgeId);
        if (pair) { out.add(pair.sourceSubgraphId); out.add(pair.targetSubgraphId); }
      }
    }
    return out;
  }, [spatial, hoveredPlanarRelationId, semanticScene.relations, hover?.id, hover?.kind, jumpHoveredEdges, semanticIndex]);
  const readingNode = !spatial && !hasAnyScope && !multiMode && selected?.kind === 'node' ? selected.id : undefined;
  const neighborhood = useMemo(() => {
    if (!readingNode) return;
    const incident = new Set<string>(), neighbors = new Set<string>();
    // Visible endpoints respect cross-edge filters, folded representatives and boundary stubs.
    for (const {edge,sourceBlockId,targetBlockId} of model.edges) {
      if (sourceBlockId !== readingNode && targetBlockId !== readingNode) continue;
      incident.add(edge.edgeId);
      const other: string | undefined = sourceBlockId === readingNode ? targetBlockId : sourceBlockId;
      if (other && other !== readingNode) neighbors.add(other);
    }
    return incident.size ? {incident,neighbors} : undefined;
  }, [readingNode,model.edges]);
  const blockIndex = useMemo(() => spatial ? null : indexCanvasObjects(model.blocks, b => b.id, b => b.rect), [spatial, model.blocks]);
  const edgeIndex = useMemo(() => spatial ? null : indexCanvasObjects(model.edges, e => e.edge.edgeId, e => routeBounds(e.route)), [spatial, model.edges]);
  const draggedId = gesture?.type === 'block' ? gesture.id : gesture?.type === 'link' ? gesture.edgeId : undefined;
  const snapId = gesture?.type === 'link' ? gesture.snap?.id : undefined;
  const retained = useMemo(() => {
    const ids = new Set(selectedIds);
    for (const id of [hover?.id, draggedId, snapId, editing.session?.target.id]) if (id) ids.add(id);
    return ids;
  }, [selectedIds, hover?.id, draggedId, snapId, editing.session?.target.id]);
  const prevMountedBlocks = useRef<RenderBlock[]>([]);
  const prevMountedEdges = useRef<RenderEdge[]>([]);
  const cullMargin = Math.min(600, Math.round(340 / Math.max(0.25, view.zoom)));
  const mounted = {
    blocks: useMemo(() => {
      const next = blockIndex?.(viewportRect, cullMargin, retained) ?? [];
      const prev = prevMountedBlocks.current;
      if (next.length === prev.length && next.every((item, i) => item === prev[i])) return prev;
      prevMountedBlocks.current = next;
      return next;
    }, [blockIndex, viewportRect, cullMargin, retained]),
    edges: useMemo(() => {
      const next = edgeIndex?.(viewportRect, cullMargin, retained) ?? [];
      const prev = prevMountedEdges.current;
      if (next.length === prev.length && next.every((item, i) => item === prev[i])) return prev;
      prevMountedEdges.current = next;
      return next;
    }, [edgeIndex, viewportRect, cullMargin, retained]),
  };
  const nodeTitleHeights = useMemo(() => {
    const map = new Map<string, number>();
    if (spatial) return map;
    for (const block of mounted.blocks) {
      if (block.kind !== 'node') continue;
      const node = previewState.nodes[block.id];
      if (node) map.set(block.id, nodeGeometry(node).titleHeight);
    }
    return map;
  }, [spatial, mounted.blocks, previewState.nodes]);
  const readingScale = Math.max(1, 1 / view.zoom);
  const readingLabels = useMemo(() => {
    const labels = new Map<string, EdgeLabel>();
    if (!neighborhood || readingScale === 1) return labels;
    const occupied = new RectangleIndex(mounted.blocks.map(block => block.kind === 'node' ? block.rect : regionHeaderRect(block)));
    const toWorld = (x: number, y: number, width: number, height: number) => ({
      x: (x - view.x) / view.zoom, y: (y - view.y) / view.zoom, width: width / view.zoom, height: height / view.zoom,
    });
    const area = toWorld(insets.left + 8, 64, viewportSize.width - insets.left - insets.right - 16, visibleHeight - 72);
    for (const edge of mounted.edges) {
      if (edge.label && neighborhood.incident.has(edge.edge.edgeId))
        labels.set(edge.edge.edgeId, placeEdgeLabel(edge.route, edge.label.text, occupied, area, readingScale));
    }
    return labels;
  }, [neighborhood, readingScale, mounted.blocks, mounted.edges, view, insets.left, insets.right, viewportSize.width, visibleHeight]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const foreground = useCanvasForeground();
  const targetKey=aiTargetRefs.join('\0');
  const visibleTargets = useRef(targetKey); visibleTargets.current = targetKey;

  const planarFitZoomFor = useCallback((m: RenderModel = baseModel) => {
    if (!m.blocks.length) return 1;
    return clamp(Math.min(safeArea.width / Math.max(m.bounds.width, 1), safeArea.height / Math.max(m.bounds.height, 1)), 0.12, 1.5);
  }, [baseModel, safeArea.width, safeArea.height]);

  const resolvePlanarItems = useCallback((ids: readonly string[], m: RenderModel = baseModel) => {
    const byId = m.blocksById;
    const find = (id: string) => {
      let block = natural.blocksById.get(id);
      const seen = new Set<string>();
      while (block && !byId.has(block.id) && !seen.has(block.id)) {
        seen.add(block.id);
        block = natural.blocksById.get(block.parentId);
      }
      return block ? byId.get(block.id) : undefined;
    };
    const items: Array<{ id: string; rect: RenderBlock['rect'] }> = [];
    const seenIds = new Set<string>();
    const push = (id: string, rect: RenderBlock['rect']) => {
      if (seenIds.has(id)) return;
      seenIds.add(id);
      items.push({ id, rect });
    };
    for (const id of ids) {
      const block = find(id);
      if (block) { push(block.id, block.rect); continue; }
      const edge = semanticIndex.edgesById.get(id);
      if (edge) {
        for (const endId of [edge.sourceNodeId, edge.targetNodeId]) {
          const b = find(endId);
          if (b) push(b.id, b.rect);
        }
        continue;
      }
      const rel = semanticIndex.relations.get(id);
      if (rel) {
        for (const gId of [rel.sourceSubgraphId, rel.targetSubgraphId]) {
          if (gId === canvas.canvasId) push(canvas.canvasId, m.bounds);
          else { const b = find(gId); if (b) push(b.id, b.rect); }
        }
      }
    }
    return items;
  }, [baseModel, natural.blocksById, semanticIndex, canvas.canvasId]);

  const captureViewportSnapshot = useCallback((): ViewportSnapshot => {
    if (spatialRef.current) {
      const report = spatialCameraRef.current;
      return {
        viewKind: activeView,
        anchorId: report?.anchorId,
        camera3d: report ? { mode: report.mode, camera: report.camera, worldAnchor: report.worldAnchor } : undefined,
        zoomRatio: report ? report.camera.zoom / Math.max(1e-5, report.fitZoom) : 1,
      };
    }
    const current = viewRef.current;
    const cx = safeArea.x + safeArea.width / 2;
    const cy = safeArea.y + safeArea.height / 2;
    const world2d = { x: (cx - current.x) / current.zoom, y: (cy - current.y) / current.zoom };
    const nearest = baseModel.blocks
      .map(b => ({ id: b.id, d: Math.hypot(current.x + (b.rect.x + b.rect.width / 2) * current.zoom - cx, current.y + (b.rect.y + b.rect.height / 2) * current.zoom - cy) }))
      .sort((a, b) => a.d - b.d)[0];
    return {
      viewKind: '2d',
      anchorId: nearest?.id,
      world2d,
      view2d: current,
      zoomRatio: current.zoom / Math.max(0.001, planarFitZoomFor(baseModel)),
    };
  }, [activeView, safeArea.x, safeArea.y, safeArea.width, safeArea.height, baseModel, planarFitZoomFor]);

  const restoreViewportSnapshot = useCallback((snap: ViewportSnapshot, animated = true) => {
    if (!spatialRef.current) {
      if (snap.view2d) {
        smoothViewTo(snap.view2d, animated);
        return;
      }
      if (snap.anchorId) {
        const items = resolvePlanarItems([snap.anchorId]);
        if (items.length) {
          const preferredZoom = clamp(planarFitZoomFor() * (snap.zoomRatio ?? 1), 0.35, 1.4);
          const next = framePlanarRects(items.map(i => i.rect), safeArea, viewRef.current.zoom, {
            kind: state.nodes[snap.anchorId] ? 'node' : 'group',
            preferredZoom,
          });
          if (next) { smoothViewTo(next, animated); return; }
        }
      }
      if (snap.camera3d?.mode === 'layered') {
        const zoom = clamp(snap.camera3d.camera.zoom, 0.12, 3);
        const cx = safeArea.x + safeArea.width / 2, cy = safeArea.y + safeArea.height / 2;
        smoothViewTo({
          zoom,
          x: cx - snap.camera3d.camera.target.x * zoom,
          y: cy - snap.camera3d.camera.target.z * zoom,
        }, animated);
      }
      return;
    }
    if (snap.camera3d && snap.camera3d.mode === activeView) {
      setSpatialFocus({ camera: snap.camera3d.camera, animate: animated, sequence: ++spatialSequence.current });
      return;
    }
    if (snap.anchorId) {
      const report = spatialCameraRef.current;
      focusInSpace(snap.anchorId, {
        animate: animated,
        unocclude: activeView === 'sphere',
        preferredZoom: report ? report.fitZoom * (snap.zoomRatio ?? 1) : undefined,
      });
    } else if (activeView === 'layered' && snap.world2d) {
      setSpatialFocus({
        camera: {
          target: { x: snap.world2d.x, y: 0, z: snap.world2d.y },
          yaw: 0,
          pitch: Math.PI / 2,
          zoom: clamp(snap.view2d?.zoom ?? 1, 0.003, 4),
        },
        animate: animated,
        sequence: ++spatialSequence.current,
      });
    } else {
      setSpatialFocus({ fit: true, animate: animated, sequence: ++spatialSequence.current });
    }
  }, [activeView, smoothViewTo, resolvePlanarItems, planarFitZoomFor, safeArea, state.nodes]);

  const revealTargetsIfNeeded = useCallback((refs: readonly string[]) => {
    const ids = refs.flatMap(id => {
      const edge = state.edges.find(e => e.edgeId === id);
      return edge ? [edge.sourceNodeId, edge.targetNodeId] : [id];
    });
    const needed = new Set<string>();
    for (const id of ids) {
      if (!natural.membership.has(id)) continue;
      needed.add(id);
      let parent = natural.parentOf.get(id);
      while (parent && !needed.has(parent)) {
        needed.add(parent);
        parent = natural.parentOf.get(parent);
      }
    }
    const needsDisclosure = [...needed].some(id => !revealed.has(id) || semanticScene.collapsedGroupIds.has(id));
    if (needsDisclosure) {
      changeGranularity(old => revealObjects(semanticIndex, old, refs));
      setRevealed(old => new Set([...old, ...needed]));
      return true;
    }
    return false;
  }, [state.edges, natural.membership, natural.parentOf, revealed, semanticScene.collapsedGroupIds, semanticIndex]);

  const queueAiCameraMove = useCallback((refs: readonly string[], recordOrigin: boolean, forceMove = false) => {
    if (!refs.length) return;
    revealTargetsIfNeeded(refs);
    setPendingAiCamera({ ids: refs, recordOrigin, forceMove, token: ++aiCameraToken.current });
  }, [revealTargetsIfNeeded]);

  // Execute queued AI camera move after any folding/granularity layout update commits.
  useLayoutEffect(() => {
    if (!pendingAiCamera) return;
    const req = pendingAiCamera;
    setPendingAiCamera(null);
    if (!req.ids.length) return;
    if (spatialRef.current) {
      const report = spatialCameraRef.current;
      if (!req.forceMove && report?.isTargetsComfortable(req.ids)) return;
      const preSnap = req.recordOrigin && !aiOriginRef.current ? captureViewportSnapshot() : null;
      if (preSnap) setAiOriginSnapshot(preSnap);
      aiJumpActiveRef.current = true;
      focusInSpace(req.ids, {
        animate: true,
        unocclude: activeView === 'sphere',
        selectReadableCluster: !req.forceMove,
        onSettled: (finalCam) => {
          aiJumpActiveRef.current = false;
          if (preSnap) {
            const latest = spatialCameraRef.current;
            const stillVisible = latest?.isOriginVisible(preSnap.anchorId, preSnap.camera3d?.worldAnchor, preSnap.camera3d?.camera.zoom, false, finalCam);
            if (stillVisible) setAiOriginSnapshot(old => old === preSnap ? { ...old, zoomOnly: true } : old);
          }
        },
      });
      return;
    }
    const items = resolvePlanarItems(req.ids, baseModel);
    if (!items.length) return;
    const { primary } = req.forceMove ? { primary: items } : selectReadablePlanarCluster(items, safeArea, 0.55);
    const rects = primary.map(i => i.rect);
    if (!req.forceMove && isPlanarRectsComfortable(rects, viewRef.current, safeArea, 0.52)) return;
    const kind = primary.length === 1 && state.nodes[primary[0].id] ? 'node' : primary.length === 1 ? 'group' : 'set';
    const targetView = framePlanarRects(rects, safeArea, viewRef.current.zoom, { kind });
    if (!targetView) return;
    const preSnap = req.recordOrigin && !aiOriginRef.current ? captureViewportSnapshot() : null;
    if (preSnap) setAiOriginSnapshot(preSnap);
    aiJumpActiveRef.current = true;
    smoothViewTo(targetView, true, (finalView) => {
      aiJumpActiveRef.current = false;
      if (preSnap && preSnap.world2d) {
        const pt = (preSnap.anchorId ? planarCameraAnchor(baseModel, semanticIndex, preSnap.anchorId) : undefined) ?? preSnap.world2d;
        const sx = finalView.x + pt.x * finalView.zoom, sy = finalView.y + pt.y * finalView.zoom;
        if (pointInRect({ x: sx, y: sy }, safeArea, 10)) {
          setAiOriginSnapshot(old => old === preSnap ? { ...old, zoomOnly: true } : old);
        }
      }
    });
  }, [pendingAiCamera, baseModel]);

  // Dismiss AI return-origin button in 2D ONLY when the original viewport position re-enters view (never merely on panning away).
  useEffect(() => {
    if (spatial || !aiOriginSnapshot || aiJumpActiveRef.current) return;
    const pt = (aiOriginSnapshot.anchorId ? planarCameraAnchor(baseModel, semanticIndex, aiOriginSnapshot.anchorId) : undefined)
      ?? aiOriginSnapshot.world2d;
    if (!pt) return;
    const sx = view.x + pt.x * view.zoom, sy = view.y + pt.y * view.zoom;
    if (!pointInRect({ x: sx, y: sy }, safeArea, 10)) return;
    if (aiOriginSnapshot.zoomOnly && aiOriginSnapshot.view2d) {
      const ratio = view.zoom / Math.max(0.001, aiOriginSnapshot.view2d.zoom);
      if (ratio > 1.22 || ratio < 0.82) return;
    }
    setAiOriginSnapshot(null);
  }, [spatial, view, aiOriginSnapshot, safeArea, baseModel, semanticIndex]);

  // Clear symmetric Shift+click / F focus return only if user manually moved far away in 2D.
  useEffect(() => {
    if (spatial || !focusReturn?.focusedView2d) return;
    const f = focusReturn.focusedView2d;
    const ratio = view.zoom / Math.max(0.001, f.zoom);
    const shift = Math.hypot(view.x - f.x, view.y - f.y);
    if (shift > 180 || ratio > 1.38 || ratio < 0.72) setFocusReturn(null);
  }, [spatial, view, focusReturn]);

  // Handle AI reply panel display button ON/OFF toggle & return-origin button click.
  useLayoutEffect(() => {
    if (!playback) return;
    const togglePending = (playback.toggleTargets ?? 0) > (playback.consumedToggleTargets ?? 0);
    if (togglePending) {
      usePlaybackStore.getState().set(canvas.canvasId, { consumedToggleTargets: playback.toggleTargets });
      if (aiSelection.active) {
        aiSelection.deactivate();
        setAiOriginSnapshot(null);
      } else if (aiTargetRefs.length) {
        aiSelection.activate();
        queueAiCameraMove(aiTargetRefs, true, false);
      }
      return;
    }
    const returnPending = (playback.returnOrigin ?? 0) > (playback.consumedReturnOrigin ?? 0);
    if (returnPending) {
      usePlaybackStore.getState().set(canvas.canvasId, { consumedReturnOrigin: playback.returnOrigin });
      const snap = aiOriginRef.current;
      if (snap) {
        setAiOriginSnapshot(null);
        restoreViewportSnapshot(snap, true);
      }
    }
  }, [playback?.toggleTargets, playback?.consumedToggleTargets, playback?.returnOrigin, playback?.consumedReturnOrigin, canvas.canvasId, aiSelection.active, aiTargetRefs, queueAiCameraMove, restoreViewportSnapshot]);

  // First-visit AI presentation auto-focus.
  useLayoutEffect(()=>{
    if(!targetKey||!playback||gestureRef.current||editing.session||!foreground||settingsOpen||canvasInteractionBlocked())return;
    const explicit=playback.locate > (playback.consumedLocate ?? 0);
    if (explicit) {
      usePlaybackStore.getState().set(canvas.canvasId, { consumedLocate: playback.locate });
      aiSelection.activate();
      queueAiCameraMove(aiTargetRefs, true, false);
      return;
    }
    if (!partId || playback.cursor === 0 || autoFocusHandled || pendingAutoFocus.current.has(partId)
      || presentationPaused && playback.mode !== 'review') return;
    pendingAutoFocus.current.add(partId);
    void useAiStore.getState().command<{ claimed: boolean }>('presentation.claimAutoFocus', { partId, canvasId: canvas.canvasId, sessionId: activeSessionId }, { reportError: false })
      .then(result => {
        const store = useAiStore.getState(), current = usePlaybackStore.getState().byCanvas[canvas.canvasId];
        if (!result.claimed || !alive.current || selectionContext.current.visit !== visit || visibleTargets.current !== targetKey || viewportCanvasId.current !== canvas.canvasId || store.view !== 'canvas'
          || store.activeSessionByCanvas[canvas.canvasId] !== activeSessionId || current?.taskId !== playback.taskId || current.cursor !== playback.cursor
          || current.cameraFollow === false || gestureRef.current || current.interactionBusy || canvasInteractionBlocked()
          || document.visibilityState !== 'visible' || !document.hasFocus()) return;
        queueAiCameraMove(aiTargetRefs, true, false);
      }).catch(() => { if (alive.current) setSelectionNotice('自动定位状态保存失败，可点击回复区的引用按钮查看对象'); })
      .finally(() => pendingAutoFocus.current.delete(partId));
  },[targetKey,canvas.canvasId,activeSessionId,partId,autoFocusHandled,foreground,settingsOpen,playback?.taskId,playback?.cursor,playback?.locate,playback?.consumedLocate,playback?.cameraFollow,playback?.mode,presentationPaused,!!gesture,!!editing.session,queueAiCameraMove]);

  const fitPlanarView = useCallback((animated = true) => {
    const element = viewport.current;
    if (!element) return;
    const rect = baseModel.bounds;
    const zoom = baseModel.blocks.length ? clamp(Math.min(
      (safeArea.width - 16) / Math.max(rect.width, 1),
      (safeArea.height - 16) / Math.max(rect.height, 1)), 0.12, 1.5) : 1;
    const target: View = {
      x: safeArea.x + safeArea.width / 2 - (rect.x + rect.width / 2) * zoom,
      y: safeArea.y + safeArea.height / 2 - (rect.y + rect.height / 2) * zoom,
      zoom,
    };
    smoothViewTo(target, animated);
  }, [baseModel, safeArea, smoothViewTo]);
  useEffect(() => {
    let active = true;
    void editing.finish().then((saved) => {
      if (!active) return;
      setSelectedScope(false); setNeighborsOpen(false); setNeighborhoodFocusId(null); setScopeFocusId(null); setClickedSelection(emptySelection); setMenu(null); setRevealed(new Set()); setActiveView('2d'); setSpatialFocus(null); setSelectedRelationId(null); setGranularityPanel(null); setNewEdgeToReveal(null); setAiOriginSnapshot(null); setFocusReturn(null); setPendingAiCamera(null); setPendingFocusZoom(null); aiJumpActiveRef.current = false; incomingFrame.current = undefined;
      if (saved) { setSelected(null); setMultiMode(false); setMultiIds(new Set()); }
      updateGesture(null); clearHover(); popupRequest.current++; setPopup(null);
    });
    return () => { active = false; };
  }, [canvas.canvasId]);
  useEffect(() => {
    const exists = (id: string) => natural.membership.has(id) || state.edges.some((edge) => edge.edgeId === id && !edge.removed);
    setNeighborhoodFocusId(old => old && !exists(old) && !semanticIndex.groupIds.has(old) && !semanticIndex.relations.has(old) && !spatialRelations.relations.has(old) ? null : old);
    setSelected((old) => old && !exists(old.id) ? null : old);
    setPopup((old) => old && !exists(old.id) ? null : old);
    setMultiIds((old) => [...old].every(exists) ? old : new Set([...old].filter(exists)));
    setSelectedRelationId(old=>old && !semanticIndex.relations.has(old) && !spatialRelations.relations.has(old) ? null : old);
  }, [natural, state.edges, semanticIndex, spatialRelations]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setViewportSize({ width: element.clientWidth, height: element.clientHeight }));
    observer.observe(element); return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const ids = new Set(canvasDirectories(canvas).flatMap((dir) => dir.childIds).filter((id) => Boolean(state.documents[id])));
    const old = previousEntries.current; previousEntries.current = { canvasId: canvas.canvasId, ids };
    if (!old || old.canvasId !== canvas.canvasId) return;
    const added = [...ids].find((id) => !old.ids.has(id));
    if (!added) return;
    if (spatialRef.current) { focusInSpace(added); return; }
    setSelectedScope(false); setNeighborsOpen(false); setSelected(null);
    const block = natural.blocksById.get(added); const element = viewport.current;
    if (!block || !element) return;
    updateView((current) => {
      const left = current.x + block.rect.x * current.zoom; const top = current.y + block.rect.y * current.zoom;
      if (left >= insets.left + 20 && left + block.rect.width * current.zoom <= element.clientWidth - insets.right - 20 && top >= 65 && top + block.rect.height * current.zoom <= element.clientHeight - bottomInset - 16) return current;
      return { ...current, x: (insets.left + element.clientWidth - insets.right) / 2 - (block.rect.x + block.rect.width / 2) * current.zoom,
        y: Math.max(100, (element.clientHeight - bottomInset) / 2) - (block.rect.y + block.rect.height / 2) * current.zoom };
    });
  }, [canvas, state.documents, natural, updateView, bottomInset]);

  useEffect(() => {
    const element = viewport.current;
    if (!element || spatial) return;
    const onWheel = (event: WheelEvent) => {
      if (canvasInteractionBlocked()) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      // Plain wheel directly zooms the 2D canvas (matching 3D Layered & Sphere), while letting
      // scrollable popups, menus, text inputs, and sidebars scroll their own content first.
      if (!event.ctrlKey) {
        if (!element.contains(target)) return;
        if (editable(target) || target.closest('[data-canvas-detail], [data-canvas-popup], .selected-ext-menu, .canvas-edge-jump-menu, .canvas-reply-history')) return;
        let cur: Element | null = target;
        while (cur && cur !== element) {
          const style = window.getComputedStyle(cur);
          const scrollableY = (style.overflowY === 'auto' || style.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight + 1;
          const scrollableX = (style.overflowX === 'auto' || style.overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 1;
          if (scrollableY || scrollableX) return;
          cur = cur.parentElement;
        }
      } else if (!element.contains(target) && !target.closest('[data-canvas-detail], [data-canvas-popup], [data-layout-organize-overlay]')) {
        return;
      }
      event.preventDefault();
      if (gestureRef.current) return;
      const rect = element.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      zoomAt({ x: event.clientX - rect.left, y: event.clientY - rect.top }, Math.exp(-delta * 0.0015), true);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || canvasInteractionBlocked(event.target, true)) return;
      if (event.key === 'Escape') { updateGesture(null); clearHover(); dismissPreview(); return; }
      if (event.ctrlKey && ['Minus', 'Equal', 'NumpadSubtract', 'NumpadAdd'].includes(event.code)) {
        event.preventDefault();
        planarInterruptFinalizeRef.current?.();
        stopCameraFollow(canvas.canvasId);
        if (!gestureRef.current) zoomAt({ x: (insets.left + element.clientWidth - insets.right) / 2, y: Math.max(100, (element.clientHeight - bottomInset) / 2) }, ['Minus', 'NumpadSubtract'].includes(event.code) ? 1 / 1.15 : 1.15);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || gestureRef.current || editable(event.target) || editable(document.activeElement)) return;
      if (event.key === 'Home' && !event.shiftKey) {
        const target = event.target;
        if (target instanceof Element && target !== document.body && target !== document.documentElement &&
          !element.contains(target) && !target.closest('[data-canvas-toolbar]')) return;
        event.preventDefault();
        planarInterruptFinalizeRef.current?.();
        stopCameraFollow(canvas.canvasId);
        fitPlanarView(); return;
      }
      const movement: Record<string, Point> = { a: { x: 42, y: 0 }, w: { x: 0, y: 42 }, s: { x: 0, y: -42 }, d: { x: -42, y: 0 } };
      const delta = movement[event.key.toLowerCase()];
      if (!delta) return;
      event.preventDefault(); planarInterruptFinalizeRef.current?.(); stopCameraFollow(canvas.canvasId); updateView((old) => ({ ...old, x: old.x + delta.x, y: old.y + delta.y }));
    };
    const onBlur = () => { updateGesture(null); clearHover(); dismissPreview(); };
    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKey); window.addEventListener('blur', onBlur);
    return () => { window.removeEventListener('wheel', onWheel); window.removeEventListener('keydown', onKey); window.removeEventListener('blur', onBlur); };
  }, [spatial, zoomAt, updateView, insets.left, insets.right, bottomInset, fitPlanarView]);
  useEffect(() => () => { if (dismissTimer.current) clearTimeout(dismissTimer.current); if (holdTimer.current) clearTimeout(holdTimer.current); }, []);

  useEffect(() => {
    if (!hover || gesture || hoverTarget.current?.id !== hover.id || hoverTarget.current.kind !== hover.kind) return;
    const exists = hover.id === canvas.canvasId || (hover.kind === 'edge' ? model.edges.some((edge) => edge.edge.edgeId === hover.id)
      : hover.kind === 'node' ? natural.membership.has(hover.id) : model.blocks.some((block) => block.id === hover.id));
    if (!exists) { clearHover(); dismissPreview(); return; }
    const frame = requestAnimationFrame(() => {
      // Pointer events can change targets before React commits the next hover.
      // An older frame must not dismiss the preview opened by that event.
      if (hoverTarget.current?.id !== hover.id || hoverTarget.current.kind !== hover.kind) return;
      if (!pointer.current) return;
      const hit = document.elementFromPoint(pointer.current.x, pointer.current.y);
      if (hit?.closest('[data-canvas-detail], [data-canvas-popup]')) return;
      const item = hit?.closest('[data-hover-id]');
      let id = item?.getAttribute('data-hover-id') ?? (hit === viewport.current ? canvas.canvasId : null);
      if (spatial && hit?.closest('[data-granular-view]')) id = hit.closest('[data-space-object]')?.getAttribute('data-space-object') ?? canvas.canvasId;
      if (hit?.hasAttribute('data-edge-hit')) {
        const edge = model.edges.find(edge => edge.edge.edgeId === id);
        if (edge) id = nearestEdge(edge, worldPoint(pointer.current)).edge.edgeId;
      }
      if (id !== hover.id) { clearHover(); dismissPreview(); }
    });
    return () => cancelAnimationFrame(frame);
  }, [view, model, gesture, spatial, hover?.kind, hover?.id]);

  const worldPoint = (client: Point): Point => {
    const rect = viewport.current!.getBoundingClientRect(); const current = viewRef.current;
    return { x: (client.x - rect.left - current.x) / current.zoom, y: (client.y - rect.top - current.y) / current.zoom };
  };
  // Detail positions are offsets in world coordinates from their graph object.
  // Only their position follows the world transform; size and typography stay fixed.
  const detailAnchor = (kind: Hover['kind'], id: string): Point => {
    if (kind === 'edge') {
      const edge = model.edges.find((item) => item.edge.edgeId === id) ?? natural.edges.find((item) => item.edge.edgeId === id);
      return edge ? pointOnRoute(edge.route, .5) : { x: 0, y: 0 };
    }
    return (model.blocksById.get(id) ?? natural.blocksById.get(id))?.anchor ?? { x: 0, y: 0 };
  };
  const attachDetail = (kind: Hover['kind'], id: string, screen: Point, transform = view, edgeAnchor?: Point): Point => {
    const anchor = edgeAnchor ?? detailAnchor(kind, id);
    return { x: (screen.x - transform.x) / transform.zoom - anchor.x, y: (screen.y - transform.y) / transform.zoom - anchor.y };
  };
  const panelPosition = (item: Hover): Point => {
    const anchor = item.edgeAnchor ?? detailAnchor(item.kind, item.id);
    return { x: view.x + (anchor.x + item.position.x) * view.zoom, y: view.y + (anchor.y + item.position.y) * view.zoom };
  };
  // A route can change while its detail controls are being used. Snapshot the
  // edge anchor when opening; keep fields still as endpoints/direction change.
  const detailGeometryKey = (!selected && !hover && !popup) ? '' : JSON.stringify([...new Map([selected, hover, popup].filter((item): item is Hover => Boolean(item))
    .map(item => [`${item.kind}:${item.id}`, item] as const)).values()]
    .sort((a, b) => a.id.localeCompare(b.id)).map(item => [item.kind, item.id, item.edgeAnchor ?? detailAnchor(item.kind, item.id)]));
  useEffect(() => {
    const width = Math.min(detailSize.width, Math.max(230, viewportSize.width - 16));
    // Correct only after graph geometry or available space changes. Ordinary pan
    // and zoom still preserve the existing world-relative attachment behavior.
    const keepReachable = (item: Hover | null): Hover | null => {
      if (!item) return item;
      const limit = item.manual ? viewportSize.height : visibleHeight;
      const height = Math.min(detailSize.height, Math.max(150, limit - 16));
      const point = panelPosition(item);
      const bounded = { x: Math.max(8, Math.min(viewportSize.width - width - 8, point.x)), y: Math.max(8, Math.min(limit - height - 8, point.y)) };
      return point.x === bounded.x && point.y === bounded.y ? item : { ...item, position: attachDetail(item.kind, item.id, bounded, view, item.edgeAnchor) };
    };
    setSelected(keepReachable); setHover(keepReachable); setPopup(keepReachable);
  }, [detailGeometryKey, bottomInset, viewportSize.width, viewportSize.height, detailSize.width, detailSize.height]);
  const detailPosition = (_kind: Hover['kind'], _id: string, cursor: Point): Point => {
    const left = spatial ? insets.left + 8 : 8, right = viewportSize.width - (spatial ? insets.right + 8 : 8);
    const top = spatial ? 64 : 8;
    const width = Math.min(detailSize.width, Math.max(230, right-left));
    const height = Math.min(detailSize.height, Math.max(150, visibleHeight-top-8));
    const x = cursor.x + 16 + width <= right ? cursor.x + 16 : cursor.x - width - 16;
    const y = cursor.y + 16 + height <= visibleHeight - 8 ? cursor.y + 16 : cursor.y - height - 16;
    return { x: Math.max(left, Math.min(right-width, x)),
      y: Math.max(top, Math.min(visibleHeight - height - 8, y)) };
  };
  const openDetail = async (kind: Hover['kind'], id: string, cursor: Point, pinned = false) => {
    clearDismiss();
    // Hover previews never replace a pinned inspector. Alt-click can replace it
    // or pin the current preview in place, without moving its fields.
    if (!pinned && popup?.pinned) return;
    if (popup?.kind === kind && popup.id === id) {
      if (pinned) { popupRequest.current++; setPopup(old => old && { ...old, pinned: true }); }
      return;
    }
    const request = ++popupRequest.current;
    const preview = previewRequest.current;
    if (editing.session?.target.id !== id && !await editing.finish()) return;
    if (request !== popupRequest.current || (!pinned && preview !== previewRequest.current)) return;
    const edgeAnchor = kind === 'edge' ? detailAnchor(kind, id) : undefined;
    setPopup({ kind, id, pinned, edgeAnchor, position: attachDetail(kind, id, detailPosition(kind, id, cursor), view, edgeAnchor) });
  };
  const showHover = (kind: Hover['kind'], id: string, event: ReactPointerEvent, _block?: RenderBlock) => {
    if (gestureRef.current) return;
    setHoveredPlanarRelationId(null);
    hoverTarget.current = { kind, id };
    clearDismiss(); pointer.current = { x: event.clientX, y: event.clientY };
    if (!event.altKey) dismissPreview();
    setHover((old) => {
      const cursor = { x: event.clientX, y: event.clientY };
      if (old?.kind === kind && old.id === id) return old;
      const edgeAnchor = kind === 'edge' ? detailAnchor(kind, id) : undefined;
      return { kind, id, edgeAnchor, position: attachDetail(kind, id, detailPosition(kind, id, cursor), view, edgeAnchor) };
    });
    if (event.altKey) void openDetail(kind, id, { x: event.clientX, y: event.clientY });
    if (kind !== 'edge') clearEnd();
  };
  const spatialKind = (id: string): Hover['kind'] | null => {
    if (state.nodes[id]) return 'node';
    if (id === canvas.canvasId || model.parentOf.has(id)) return 'record';
    return semanticIndex.edgesById.has(id) ? 'edge' : null;
  };
  const altHandlersRef = useRef<{ preview: (event: KeyboardEvent) => void; release: (event: KeyboardEvent) => void }>({
    preview: () => {},
    release: () => {},
  });
  altHandlersRef.current = {
    preview: (event: KeyboardEvent) => {
      if (canvasInteractionBlocked(event.target, true)) return;
      if (event.key !== 'Alt' || event.repeat || gestureRef.current || !pointer.current || editable(document.activeElement)) return;
      const hit = document.elementFromPoint(pointer.current.x, pointer.current.y);
      if (!hit || !viewport.current?.contains(hit)) return;
      const target = hit.closest('[data-hover-id]');
      if (spatial) {
        if (!hit.closest('[data-granular-view]')) return;
        const id = hit.closest('[data-space-object]')?.getAttribute('data-space-object') ?? canvas.canvasId;
        const kind = spatialKind(id);
        if (kind) { event.preventDefault(); void openDetail(kind, id, pointer.current); }
        return;
      }
      if (!target && hit.closest('[data-canvas-interactive]')) return;
      event.preventDefault();
      const kind = (target?.getAttribute('data-hover-kind') ?? 'record') as Hover['kind'];
      const id = target?.getAttribute('data-hover-id') ?? canvas.canvasId;
      void openDetail(kind, id, pointer.current);
    },
    release: (event: KeyboardEvent) => { if (event.key === 'Alt') dismissPreview(); },
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => altHandlersRef.current.preview(event);
    const onKeyUp = (event: KeyboardEvent) => altHandlersRef.current.release(event);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => { window.removeEventListener('keydown', onKeyDown); window.removeEventListener('keyup', onKeyUp); };
  }, []);
  useEffect(() => { clearEnd(); }, [canvas.canvasId, view.x, view.y, view.zoom, state]);
  const selectItem = async (kind: Hover['kind'], id: string, cursor?: Point, force = false, clicked = false): Promise<boolean> => {
    if (multiMode && !force) return false;
    if (editing.session?.target.id !== id && !await editing.finish()) return false;
    if (clicked) {
      setScopeFocusId(id);
      if (isNeighborsEligibleFocus(semanticIndex, id)) setNeighborhoodFocusId(id);
      else if (!neighborsOpen) setNeighborhoodFocusId(null);
    }
    setClickedSelection(clicked ? new Set([id]) : emptySelection);
    setSelectedRelationId(null);
    popupRequest.current++;
    setPopup(old => old?.kind === kind && old.id === id ? old : null);
    if (force) { setMultiMode(false); setMultiIds(new Set()); }
    const block = model.blocksById.get(id);
    const point = cursor ?? pointer.current ?? (block ? { x: view.x + (block.rect.x + block.rect.width / 2) * view.zoom, y: view.y + (block.rect.y + block.rect.height / 2) * view.zoom } : visibleCenter());
    setSelected((old) => old?.kind === kind && old.id === id && !cursor ? old : { kind, id,
      edgeAnchor: kind === 'edge' ? detailAnchor(kind, id) : undefined, position: attachDetail(kind, id, detailPosition(kind, id, point)) });
    return true;
  };
  const activateDetail = async (item: Hover): Promise<boolean> => {
    clearDismiss();
    popupRequest.current++;
    setPopup(old => old?.id === item.id && old.kind === item.kind ? { ...old, pinned: true } : old);
    if (multiMode) return false;
    if (editing.session && editing.session.target.id !== item.id && !await editing.finish()) return false;
    // Promote a hover panel in place. Starting an editor is not a new canvas click.
    if (selected?.id !== item.id) setClickedSelection(emptySelection);
    setSelectedRelationId(null);
    setSelected(old => old?.id === item.id && old.kind === item.kind ? old : { ...item });
    return true;
  };
  const updateMultiSelection = async (kind: Hover['kind'], id: string) => {
    if (!await editing.finish()) return false;
    setSelectedRelationId(null);
    popupRequest.current++;
    setPopup(old => old?.kind === kind && old.id === id ? old : null);
    const nextMulti = new Set(multiMode ? multiIds : selected ? [selected.id] : []);
    const removed = nextMulti.has(id);
    if (removed) nextMulti.delete(id);
    else nextMulti.add(id);
    // Keep neighborhoodFocusId synchronized when not currently locked inside neighbors mode:
    // deselecting the implicit focus object clears/transfers it instead of leaving a stale focus.
    if (!neighborsOpen) {
      if (removed && neighborhoodFocusId === id) {
        const remaining = [...nextMulti].filter(key => isNeighborsEligibleFocus(semanticIndex, key));
        setNeighborhoodFocusId(remaining.length ? remaining[remaining.length - 1] : null);
      } else if (!removed && !neighborhoodFocusId && isNeighborsEligibleFocus(semanticIndex, id)) {
        setNeighborhoodFocusId(id);
      }
    }
    // Ctrl+click exclusively manages the user's own selection slot and never cancels AI references.
    setClickedSelection(old => {
      const next = new Set([...old].filter(key => nextMulti.has(key)));
      if (!removed) next.add(id);
      return next;
    });
    setSelected(null); setMultiMode(true);
    setMultiIds(nextMulti);
    return true;
  };
  const toggleFocusCamera = useCallback(async (id: string) => {
    if (!id || id === canvas.canvasId) return;
    if (!await editing.finish()) return;
    stopCameraFollow(canvas.canvasId);
    setScopeFocusId(id);
    if (isNeighborsEligibleFocus(semanticIndex, id)) setNeighborhoodFocusId(id);
    else if (!neighborsOpen) setNeighborhoodFocusId(null);
    if (semanticIndex.relations.has(id)) {
      if (!multiMode && !selectedScope) {
        setClickedSelection(new Set([id]));
        setSelected(null);
        setSelectedRelationId(id);
      }
    } else {
      const kind: Hover['kind'] = state.nodes[id] ? 'node' : semanticIndex.edgesById.has(id) ? 'edge' : 'record';
      if (!multiMode && !selectedScope) await selectItem(kind, id, undefined, false, true);
    }
    const existing = focusReturnRef.current;
    if (existing && existing.targetId === id) {
      setFocusReturn(null);
      restoreViewportSnapshot(existing.snapshot, true);
      return;
    }
    const snap = existing ? existing.snapshot : captureViewportSnapshot();
    // Commit return target synchronously so a rapid second Shift+click mid-animation still reverses cleanly.
    setFocusReturn({ targetId: id, snapshot: snap });
    revealTargetsIfNeeded([id]);
    setPendingFocusZoom({ id, snapshot: snap, token: ++focusZoomToken.current });
  }, [canvas.canvasId, semanticIndex, multiMode, state.nodes, restoreViewportSnapshot, captureViewportSnapshot, revealTargetsIfNeeded]);

  useLayoutEffect(() => {
    if (!pendingFocusZoom) return;
    const req = pendingFocusZoom;
    setPendingFocusZoom(null);
    if (spatialRef.current) {
      focusInSpace(req.id, {
        animate: true,
        unocclude: activeView === 'sphere',
        onSettled: (cam) => setFocusReturn(old => old && old.targetId === req.id ? { ...old, focusedCamera3d: cam } : old),
      });
      return;
    }
    // Focusing an ordinary edge centers its midpoint with the exact same reading zoom as focusing a node.
    if (semanticIndex.edgesById.has(req.id)) {
      const mid = planarCameraAnchor(model, semanticIndex, req.id) ?? planarCameraAnchor(baseModel, semanticIndex, req.id);
      if (mid) {
        const next = framePlanarRects([{ x: mid.x - 1, y: mid.y - 1, width: 2, height: 2 }], safeArea, viewRef.current.zoom, { kind: 'edge' });
        if (next) {
          smoothViewTo(next, true, (finalView) => setFocusReturn(old => old && old.targetId === req.id ? { ...old, focusedView2d: finalView } : old));
          return;
        }
      }
    }
    const items = resolvePlanarItems([req.id], baseModel);
    if (!items.length) return;
    const kind = state.nodes[req.id] ? 'node' : semanticIndex.groupIds.has(req.id) ? 'group' : 'set';
    const next = framePlanarRects(items.map(i => i.rect), safeArea, viewRef.current.zoom, { kind });
    if (!next) return;
    smoothViewTo(next, true, (finalView) => setFocusReturn(old => old && old.targetId === req.id ? { ...old, focusedView2d: finalView } : old));
  }, [pendingFocusZoom, baseModel]);
  const clickItem = async (kind: Hover['kind'], id: string, cursor?: Point, altKey = false): Promise<boolean> => {
    // Protect the underlying Selected scope anchors when clicking objects inside Selected or Selected ∩ Neighbors (#10).
    if (multiMode || selectedScope) {
      if (!await editing.finish()) return false;
      setScopeFocusId(id);
      if (isNeighborsEligibleFocus(semanticIndex, id)) setNeighborhoodFocusId(id);
      else if (!neighborsOpen) setNeighborhoodFocusId(null);
      popupRequest.current++;
      setPopup(old => old?.kind === kind && old.id === id ? old : null);
      if (selectedIds.has(id)) setClickedSelection(old => new Set([...old, id]));
    } else if (!await selectItem(kind, id, cursor, false, true)) return false;
    if (altKey && cursor) await openDetail(kind, id, cursor, true);
    return !multiMode && !selectedScope;
  };
  const selectByPointer = async (kind: Hover['kind'], id: string, ctrlKey = false): Promise<boolean> => {
    if (ctrlKey) { await updateMultiSelection(kind, id); return false; }
    return clickItem(kind, id);
  };
  const capture = (event: ReactPointerEvent, next: Gesture) => {
    event.preventDefault(); event.stopPropagation();
    if (next.type !== 'edgePress') clearHover();
    viewport.current?.setPointerCapture(event.pointerId); updateGesture(next);
  };
  const backgroundDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('[data-canvas-interactive]'))) return;
    const regionId = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-region-id]')?.dataset.regionId : undefined;
    capture(event, { type: 'pan', regionId, pointerId: event.pointerId, startClient: { x: event.clientX, y: event.clientY }, startView: viewRef.current });
  };
  const blockGesture = (block: RenderBlock, pointerId: number, startClient: Point): Extract<Gesture, { type: 'block' }> | null => {
    const parent = model.blocksById.get(block.parentId);
    if (!parent && block.parentId !== canvas.canvasId) return null;
    // The rendered anchor includes presentation adjustments and legacy implicit placements.
    const origin = parent ? regionContentOrigin(parent) : { x: 0, y: 0 };
    const pos = { x: block.anchor.x - origin.x, y: block.anchor.y - origin.y };
    return { type: 'block', kind: block.kind === 'node' ? 'node' : 'record', pointerId, id: block.id,
      parentId: block.parentId, startClient, startLocal: pos, zoom: view.zoom, offset: { x: 0, y: 0 } };
  };
  const blockDown = (event: ReactPointerEvent, block: RenderBlock) => {
    if (event.button !== 0) return;
    if (event.ctrlKey || event.metaKey) { event.preventDefault(); event.stopPropagation(); selectByPointer(block.kind === 'node' ? 'node' : 'record', block.id, true); return; }
    if (event.shiftKey && !event.metaKey && !event.altKey) { event.preventDefault(); event.stopPropagation(); void toggleFocusCamera(block.id); return; }
    // Disable persistent position dragging in 2D temporary neighbors layout; clicks smoothly switch focus or open detail.
    if (neighborsMode) {
      event.preventDefault();
      event.stopPropagation();
      if (event.altKey) {
        void openDetail(block.kind === 'node' ? 'node' : 'record', block.id, { x: event.clientX, y: event.clientY }, true);
      } else {
        void selectByPointer(block.kind === 'node' ? 'node' : 'record', block.id, false);
      }
      return;
    }
    const next = blockGesture(block, event.pointerId, { x: event.clientX, y: event.clientY });
    if (next) capture(event, next);
  };
  const startEdge = (event: ReactPointerEvent, block: RenderBlock, side?: ConnectionSide) => {
    if (event.button !== 0 && event.button !== 2) return;
    if (event.ctrlKey && event.button === 0) { event.preventDefault(); event.stopPropagation(); selectByPointer('node', block.id, true); return; }
    suppressContextUntil.current = Date.now() + 1000;
    // Which side an edge leaves from is the layout's decision, not the user's:
    // it follows the direction the gesture starts heading in.
    const startSide = side ?? facingSide(block.rect, worldPoint({ x: event.clientX, y: event.clientY }));
    const fixed = portPoint(block.rect, startSide);
    capture(event, { type: 'link', pointerId: event.pointerId, sourceId: block.id, sourceSide: startSide,
      otherId: block.id, fixed, fixedSide: startSide, point: fixed, snap: null, directed: (event.buttons & 3) === 3, hasLeft: Boolean(event.buttons & 1) });
  };
  const closestEnd = (rendered: RenderEdge, point: Point): 'source' | 'target' | null => {
    const candidates = (['source', 'target'] as const).filter((end) => {
      const id = end === 'source' ? rendered.edge.sourceNodeId : rendered.edge.targetNodeId;
      return Boolean(state.nodes[id]) && id === (end === 'source' ? rendered.sourceBlockId : rendered.targetBlockId);
    }).map((end) => ({ end, distance: Math.hypot(rendered[end].x - point.x, rendered[end].y - point.y) * view.zoom })).sort((a, b) => a.distance - b.distance);
    return candidates[0]?.distance < 80 ? candidates[0].end : null;
  };
  const edgeMove = (event: ReactPointerEvent, hit: RenderEdge) => {
    if (gestureRef.current) return;
    const point = worldPoint({ x: event.clientX, y: event.clientY });
    const rendered = event.target instanceof Element && event.target.hasAttribute('data-edge-hit') ? nearestEdge(hit, point) : hit;
    const end = rendered.edge.membershipFor || rendered.aggregateEdgeIds?.length ? null : closestEnd(rendered, point);
    showHover('edge', rendered.edge.edgeId, event);
    if (!end) { clearEnd(); return; }
    const candidate = { edgeId: rendered.edge.edgeId, end };
    if (endCandidate.current?.edgeId === candidate.edgeId && endCandidate.current.end === candidate.end) return;
    clearEnd(); endCandidate.current = candidate;
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null;
      if (gestureRef.current || endCandidate.current !== candidate) return;
      readyEnd.current = candidate; setNearEnd(candidate);
    }, 300);
  };
  /** Hit bands are 14px wide and overlap freely, so the element that receives
   *  the pointer is whichever band was painted last. Resolve by distance: among
   *  the bands under the cursor, the nearest drawn line wins, which is the line
   *  the user aimed at. Convert the screen-space hit width to world units. */
  const nearestEdge = (rendered: RenderEdge, world: Point): RenderEdge => {
    const zoom = viewRef.current.zoom;
    const candidates = edgeIndex?.({ ...world, width: 0, height: 0 }, 7 / zoom);
    if (!candidates || candidates.length < 2) return rendered;
    let best = rendered, bestDistance = distanceToRoute(rendered.route, world);
    for (const other of candidates) {
      if (other.edge.edgeId === rendered.edge.edgeId || other.kind !== rendered.kind) continue;
      const distance = distanceToRoute(other.route, world);
      if (distance < bestDistance - .5 / zoom) { best = other; bestDistance = distance; }
    }
    return best;
  };
  const chooseGroupedEdge = (ids: readonly string[], position: Point, toggle: boolean, details = false) => {
    const byId = new Map(state.edges.map(edge => [edge.edgeId, edge]));
    const items = ids.flatMap(id => {
      const edge = byId.get(id);
      if (!edge || edge.removed) return [];
      return [{ key: id, label: <><GraphNameLabel id={edge.sourceNodeId} name={endpointName(edge.sourceNodeId)} />
        {edge.directed ? ' → ' : ' — '}<GraphNameLabel id={edge.targetNodeId} name={endpointName(edge.targetNodeId)} />
        {edge.edgeContent && ` · ${edge.edgeContent.slice(0, 35)}`}</>,
        run: () => { if (toggle) void selectByPointer('edge', id, true); else void clickItem('edge', id, position, details); } }];
    });
    if (items.length) setMenu({ position, items });
  };
  const edgeDown = (event: ReactPointerEvent, hit: RenderEdge) => {
    // Only a press on a hit band is ambiguous, so only that press is resolved by
    // distance. A press on the label or the endpoint dot already names its
    // relation and must not be stolen by a closer curve.
    const onBand = event.target instanceof Element && event.target.hasAttribute('data-edge-hit');
    const rendered = onBand ? nearestEdge(hit, worldPoint({ x: event.clientX, y: event.clientY })) : hit;
    if (event.button !== 0) return;
    if (rendered.aggregateEdgeIds?.length) {
      event.preventDefault(); event.stopPropagation();
      chooseGroupedEdge(rendered.aggregateEdgeIds, { x: event.clientX, y: event.clientY }, event.ctrlKey, event.altKey); return;
    }
    if (event.ctrlKey) { event.preventDefault(); event.stopPropagation(); selectByPointer('edge', rendered.edge.edgeId, true); return; }
    if (event.shiftKey && !event.metaKey && !event.altKey) { event.preventDefault(); event.stopPropagation(); void toggleFocusCamera(rendered.edge.edgeId); return; }
    const end = rendered.edge.membershipFor ? null : closestEnd(rendered, worldPoint({ x: event.clientX, y: event.clientY }));
    const ready = Boolean(end && readyEnd.current?.edgeId === rendered.edge.edgeId && readyEnd.current.end === end);
    capture(event, { type: 'edgePress', pointerId: event.pointerId, edgeId: rendered.edge.edgeId, end,
      startClient: { x: event.clientX, y: event.clientY }, cancelled: false, ready });
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointer.current = { x: event.clientX, y: event.clientY };
    const current = gestureRef.current;
    if (!current) {
      if (event.target instanceof Element) {
        const region = event.target.closest<HTMLElement>('[data-region-id]');
        if (region) showHover('record', region.dataset.regionId!, event);
        else if (!event.target.closest('[data-canvas-interactive]')) showHover('record', canvas.canvasId, event);
      }
      return;
    }
    if (current.pointerId !== event.pointerId) return;
    event.preventDefault();
    if (current.type === 'pan') { panViewDirect({ ...current.startView, x: current.startView.x + event.clientX - current.startClient.x, y: current.startView.y + event.clientY - current.startClient.y }, Boolean(popup)); }
    else if (current.type === 'block') updateGesture({ ...current, offset: { x: (event.clientX - current.startClient.x) / current.zoom, y: (event.clientY - current.startClient.y) / current.zoom } }, true);
    else if (current.type === 'edgePress') {
      if (Math.hypot(event.clientX - current.startClient.x, event.clientY - current.startClient.y) <= 6) return;
      const rendered = model.edges.find(edge => edge.edge.edgeId === current.edgeId);
      if (!current.cancelled && current.ready && current.end && rendered) {
        const opposite = current.end === 'source' ? 'target' : 'source';
        const point = worldPoint({ x: event.clientX, y: event.clientY });
        clearHover();
        updateGesture({ type: 'link', pointerId: current.pointerId, edgeId: current.edgeId, end: current.end,
          otherId: opposite === 'source' ? rendered.edge.sourceNodeId : rendered.edge.targetNodeId,
          fixed: rendered[opposite], fixedSide: opposite === 'source' ? rendered.sourceSide : rendered.targetSide,
          point, snap: nearestPort(model.blocks.filter(block => block.kind === 'node'), point, view.zoom,
            opposite === 'source' ? rendered.edge.sourceNodeId : rendered.edge.targetNodeId), directed: rendered.edge.directed, hasLeft: true });
      } else updateGesture({ ...current, cancelled: true });
    } else {
      const point = worldPoint({ x: event.clientX, y: event.clientY });
      updateGesture({ ...current, point, snap: nearestPort(model.blocks.filter((block) => block.kind === 'node'), point, view.zoom, current.otherId),
        directed: current.directed || (event.buttons & 3) === 3, hasLeft: current.hasLeft || Boolean(event.buttons & 1) }, true);
      if (event.buttons & 2) suppressContextUntil.current = Date.now() + 1000;
    }
  };
  const commitBlockMove = async (drag: Extract<Gesture, { type: 'block' }>, delta: Point) => {
    const move: PendingMove = { token: ++moveSequence.current, canvasId: canvas.canvasId, id: drag.id, parentId: drag.parentId,
      point: { x: drag.startLocal.x + delta.x, y: drag.startLocal.y + delta.y } };
    // Keep the dropped position visible until its acknowledged graph revision arrives.
    setPendingMoves(old => [...old, move]);
    try {
      const result = await onMoveBlock(move.id, move.parentId, move.point);
      if (result?.ok) changeGranularity(old => withoutPlanarOffsets(old, [move.id]));
      setPendingMoves(old => result?.ok ? old.map(item => item.token === move.token ? { ...item, committedRevision: result.graphRevision } : item)
        : old.filter(item => item.token !== move.token));
    } catch { setPendingMoves(old => old.filter(item => item.token !== move.token)); }
  };
  const commitReconnect = async (edgeId: string, end: 'source' | 'target', nodeId: string, cursor?: Point) => {
    const change: PendingReconnect = { token: ++moveSequence.current, canvasId: canvas.canvasId, edgeId, end, nodeId };
    setPendingReconnects(old => [...old, change]);
    void selectItem('edge', edgeId, cursor);
    try {
      const result = await onReconnectEdge(edgeId, end, nodeId);
      if(result?.ok)setNewEdgeToReveal(edgeId);
      setPendingReconnects(old => result?.ok ? old.map(item => item.token === change.token ? { ...item, committedRevision: result.graphRevision } : item)
        : old.filter(item => item.token !== change.token));
    } catch { setPendingReconnects(old => old.filter(item => item.token !== change.token)); }
  };
  const clickBackground = async (ctrl: boolean, cursor?: Point, detailId?: string) => {
    if (!await editing.finish()) return;
    setGranularityPanel(null);
    popupRequest.current++;
    if (detailId && cursor) await openDetail('record', detailId, cursor, true);
    else setPopup(null);
    // Protect neighbors mode against accidental blank clicks: focus can only be changed,
    // never cleared, until explicitly exiting neighbors mode (4 / toolbar / scope pill).
    if (neighborsOpen) return;
    if (selectedScope && !ctrl) { setScopeFocusId(null); return; }
    if (multiMode && !ctrl) return;
    setSelectedRelationId(null);
    setClickedSelection(emptySelection);
    setSelected(null); setMultiMode(false); setMultiIds(new Set()); setRevealed(new Set());
    setScopeFocusId(null);
    if (!multiMode) setNeighborhoodFocusId(null);
    setSelectedScope(false);
  };
  const onPointerUp = async (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = gestureRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    event.preventDefault(); stopHold();
    const cursor = { x: event.clientX, y: event.clientY };
    updateGesture(null);
    if (viewport.current?.hasPointerCapture(event.pointerId)) viewport.current.releasePointerCapture(event.pointerId);
    if (current.type === 'block') {
      const dx = (event.clientX - current.startClient.x) / current.zoom; const dy = (event.clientY - current.startClient.y) / current.zoom;
      if (Math.abs(dx) + Math.abs(dy) > 2) {
        await commitBlockMove(current, { x: dx, y: dy });
      }
      else void clickItem(current.kind, current.id, cursor, event.altKey);
    } else if (current.type === 'edgePress') {
      if (!current.cancelled) void clickItem('edge', current.edgeId, cursor, event.altKey);
    } else if (current.type === 'link' && current.hasLeft) {
      const snap = nearestPort(model.blocks.filter((block) => block.kind === 'node'), worldPoint({ x: event.clientX, y: event.clientY }), view.zoom, current.otherId);
      if (snap) {
        if (current.edgeId && current.end) {
          await commitReconnect(current.edgeId, current.end, snap.id, cursor);
        }
        else if (current.sourceId && current.sourceSide) {
          try {
            const id = await onCreateEdge({ sourceNodeId: current.sourceId, targetNodeId: snap.id, directed: current.directed });
            if (id) { setNewEdgeToReveal(id); await selectItem('edge', id, cursor, true); }
          } catch { /* The mutation owner exposes errors; no edge is selected before a commit. */ }
        }
      }
    } else if (current.type === 'pan' && Math.hypot(event.clientX - current.startClient.x, event.clientY - current.startClient.y) < 3) {
      await clickBackground(event.ctrlKey, cursor, event.altKey ? current.regionId ?? canvas.canvasId : undefined);
    }
  };
  const navigateTo = async (id: string, forceSelect = false, showDetails = false, clicked = false) => {
    if (id === canvas.canvasId) { if (spatial) setSpatialFocus({ fit: true, animate: true, sequence: ++spatialSequence.current }); else fitPlanarView(true); return; }
    const block = natural.blocksById.get(id);
    const edge = !block ? state.edges.find(item => item.edgeId === id && !item.removed) : undefined;
    const endpoints = edge ? [edge.sourceNodeId, edge.targetNodeId].map(ref => natural.blocksById.get(ref)).filter((item): item is RenderBlock => !!item) : [];
    if (!block && !endpoints.length) return;
    if (!await editing.finish()) return;
    setSelectedRelationId(null);
    changeGranularity(old=>revealObjects(semanticIndex,old,[id]));
    popupRequest.current++;
    setPopup(old => old?.id === id ? old : null);
    clearHover();
    if (!forceSelect && !focusRequest?.forceSelect && !neighborsOpen) { setSelectedScope(false); }
    const targets = block ? [block] : endpoints;
    const ancestors = new Set<string>();
    for (const target of targets) { ancestors.add(target.id); let parent = natural.parentOf.get(target.id);
      while (parent && !ancestors.has(parent)) { ancestors.add(parent); parent = natural.parentOf.get(parent); } }
    setRevealed(ancestors);
    const center = visibleCenter();
    const kind = edge ? 'edge' : block!.kind === 'node' ? 'node' : 'record';
    const changingNeighbor = clicked && activeNeighbor && activeNeighbor !== id && isNeighborsEligibleFocus(semanticIndex, id);
    if (!changingNeighbor) {
      if (spatial) focusInSpace(id, { animate: true, unocclude: activeView === 'sphere' });
      else setPlanarLocation({ canvasId: canvas.canvasId, blockIds: targets.map(target => target.id),
        select: !multiMode || forceSelect && !clicked ? { kind, id, details: showDetails } : undefined });
    }
    if (clicked) {
      setScopeFocusId(id);
      if (isNeighborsEligibleFocus(semanticIndex, id)) setNeighborhoodFocusId(id);
      else if (!neighborsOpen) setNeighborhoodFocusId(null);
    }
    if (!multiMode || forceSelect && !clicked) {
      setClickedSelection(clicked ? new Set([id]) : emptySelection);
      if (forceSelect) { setMultiMode(false); setMultiIds(new Set()); }
      const screen = detailPosition(kind, id, center);
      const item: Hover = { kind, id, position: attachDetail(kind, id, screen) };
      setSelected(item);
      if(showDetails)setPopup({...item,pinned:true});
    }
  };
  useEffect(() => { if (focusRequest) navigateTo(focusRequest.id, focusRequest.forceSelect, false, true); }, [focusRequest?.sequence]);
  useEffect(() => {
    if (!selectionRequest || selectionRequest.canvasId !== canvas.canvasId) return;
    let cancelled = false;
    void editing.finish().then(saved => {
      if (cancelled || useAiStore.getState().canvasSelectionRequest?.sequence !== selectionRequest.sequence) return;
      useAiStore.setState({ canvasSelectionRequest: null });
      if (!saved) { setSelectionNotice('请先保存当前编辑，再定位引用对象'); return; }
      const latest = selectionContext.current;
      if (latest.activeSessionId !== selectionRequest.sessionId || (selectionRequest.partId &&
        (latest.visit !== visit || latest.visit.partId !== selectionRequest.partId))) return;
      const { state, natural } = latest;
      const resolved = resolvePresentationTargets(state, canvas.canvasId, selectionRequest.refs);
      const refs = resolved.available;
      const restoreDuringNeighborhood = selectionRequest.source !== 'ai' && neighborsOpen;
      if (!restoreDuringNeighborhood) changeGranularity(old=>revealObjects(semanticIndex,old,refs));
      if (resolved.notice) setSelectionNotice(selectionRequest.source === 'ai' ? resolved.notice : resolved.notice.replaceAll('本段', '本组').replaceAll('指定', '引用'));
      popupRequest.current++; setPopup(null); clearHover();
      if (selectionRequest.source === 'ai') {
        aiSelection.activate(refs, latest.visit.key);
        usePlaybackStore.getState().set(canvas.canvasId, { cameraFollow: false });
        if (refs.length) queueAiCameraMove(refs, true, false);
        return;
      } else {
        setClickedSelection(emptySelection);
        if (!restoreDuringNeighborhood) { setSelectedScope(false); setNeighborsOpen(false); }
        setSelected(null); setSelectedRelationId(null);
        setMultiMode(refs.length > 0); setMultiIds(new Set(refs));
      }
      usePlaybackStore.getState().set(canvas.canvasId, { cameraFollow: false });
      if (restoreDuringNeighborhood) return;
      const targets = refs.flatMap(id => {
        const block = natural.blocksById.get(id); if (block) return [block];
        const edge = state.edges.find(e => e.edgeId === id && !e.removed);
        return edge ? [edge.sourceNodeId, edge.targetNodeId].flatMap(ref => natural.blocksById.get(ref) ?? []) : [];
      });
      const ancestors = new Set<string>();
      for (const target of targets) {
        ancestors.add(target.id); let parent = natural.parentOf.get(target.id);
        while (parent && !ancestors.has(parent)) { ancestors.add(parent); parent = natural.parentOf.get(parent); }
      }
      setRevealed(ancestors);
      if (targets.length && spatialRef.current) focusInSpace(refs, { animate: true, unocclude: activeView === 'sphere' });
      else if (targets.length) setPlanarLocation({ canvasId: canvas.canvasId, blockIds: targets.map(b => b.id) });
    });
    return () => { cancelled = true; };
  }, [selectionRequest?.sequence, canvas.canvasId]);
  // Focus after disclosure so search and reference navigation use the final
  // positions of groups displaced by an expansion.
  useLayoutEffect(() => {
    if (!planarLocation) return;
    setPlanarLocation(null);
    if (spatial || planarLocation.canvasId !== canvas.canvasId) return;
    const ids = new Set(planarLocation.blockIds);
    const rects = baseModel.blocks.filter(b => ids.has(b.id)).map(b => b.rect);
    if (!rects.length) return;
    const center = visibleCenter();
    const fitted = searchFocusView(rects, { x: safeArea.x + 20, y: safeArea.y + 10, width: Math.max(100, safeArea.width - 40), height: Math.max(100, safeArea.height - 20) }, viewRef.current.zoom);
    smoothViewTo(fitted.view, true);
    if (planarLocation.select) {
      const { kind, id, details } = planarLocation.select;
      const edgeAnchor = kind === 'edge' ? fitted.anchor : undefined;
      const item = { kind, id, edgeAnchor, position: attachDetail(kind, id, detailPosition(kind, id, center), fitted.view, edgeAnchor) };
      setSelected(item);
      if (details) setPopup({ ...item, pinned: true });
    }
  }, [planarLocation, baseModel]);
  const openContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('[data-canvas-detail], [data-canvas-popup], [data-graph-dialog], [data-graph-menu], [data-granularity-panel]') || editable(target)) return;
    event.preventDefault();
    if (Date.now() < suppressContextUntil.current || gestureRef.current?.type === 'link' || target.closest('[data-port-node]')) return;
    const point = worldPoint({ x: event.clientX, y: event.clientY });
    const nodeId = target.closest('[data-node-id]')?.getAttribute('data-node-id');
    const hitEdge = target.closest('[data-edge-id]')?.getAttribute('data-edge-id');
    const hitBand = hitEdge && target.hasAttribute('data-edge-hit') ? model.edges.find(edge => edge.edge.edgeId === hitEdge) : undefined;
    const edgeId = hitBand ? nearestEdge(hitBand, point).edge.edgeId : hitEdge;
    const frameId = target.closest('[data-region-id]')?.getAttribute('data-region-id');
    const region = (frameId ? model.blocksById.get(frameId) : undefined) ?? model.blocks.filter((block) => block.kind !== 'node' && point.x >= block.rect.x && point.x <= block.rect.x + block.rect.width &&
      point.y >= block.rect.y && point.y <= block.rect.y + block.rect.height).sort((a, b) => b.depth - a.depth)[0];
    void showGraphMenu({ x: event.clientX, y: event.clientY }, point, nodeId, edgeId, region);
  };
  const showGraphMenu = async (menuPosition: Point, point: Point | undefined, nodeId?: string | null, edgeId?: string | null, region?: RenderBlock) => {
    const parentId = nodeId ? model.blocksById.get(nodeId)?.parentId ?? canvas.canvasId : region?.id ?? canvas.canvasId;
    const pointForParent = (id: string): Point | undefined => {
      if (!point || spatial) return point;
      if (neighborsOpen) {
        // Never persist temporary 2D neighbors layout coordinates into GraphState (P0-1).
        if (nodeId) {
          const displayedNode = model.blocksById.get(nodeId);
          const canonicalNode = natural.blocksById.get(nodeId);
          if (displayedNode && canonicalNode && (canonicalNode.parentId ?? canvas.canvasId) === id) {
            return {
              x: canonicalNode.rect.x + (point.x - displayedNode.rect.x),
              y: canonicalNode.rect.y + (point.y - displayedNode.rect.y),
            };
          }
        }
        return undefined;
      }
      if (id === canvas.canvasId) return point;
      const displayed = model.blocksById.get(id);
      const canonical = natural.blocksById.get(id);
      return displayed && canonical ? canonicalRegionPoint(point, displayed, canonical) : point;
    };
    if (!await editing.finish()) return;
    const action = (request: Omit<GraphActionRequest, 'origin'>) => () => onAction({ ...request, origin: 'canvas' });
    const pair = edgeId && semanticScene.edges.some(edge => edge.edgeId === edgeId)
      ? semanticIndex.relationOfEdge.get(edgeId) : undefined;
    const items: GraphMenuItem[] = [
      ...(pair ? [{ key: 'collapseEdgeGroup', label: '收起同一组的跨子图边', run: () => collapseRelation(pair) }] : []),
      ...(region && region.id !== canvas.canvasId && !edgeId && !nodeId ? [{
        key: 'foldGroup', label: semanticScene.collapsedGroupIds.has(region.id) ? '展开子图' : '收起子图', run: () => toggleGroup(region.id),
      }] : []),
      { key: 'localGranularity', label: '调整显示粒度…  G', run: () => inspectGranularity(edgeId??nodeId??region?.id) },
      { key: 'createNode', label: '创建节点', run: action({ type: 'createNode', parentId, pointForParent }) },
      { key: 'createEdge', label: '创建边', run: action({ type: 'createEdge', sourceId: nodeId ?? undefined }) },
      { key: 'createSubgraph', label: '创建子图', run: action({ type: 'createSubgraph', parentId, pointForParent }) },
    ];
    const refs = multiMode ? [...multiIds] : selected ? [selected.id] : [];
    if (refs.length) {
      const store = useAiStore.getState();
      const session = store.snapshot?.sessions.find(s => s.id === store.activeSessionByCanvas[canvas.canvasId]);
      const canAdd = !canvas.isDraft && session?.lifecycle === 'active' && session.canvasId === canvas.canvasId && session.mode !== 'temporary';
      items.unshift({ key: 'addToSession', label: canAdd ? '将选中对象添加到当前会话' : '将选中对象添加到当前会话（请先进入可用会话）', disabled: !canAdd,
        run: () => {
          const current = useAiStore.getState(), currentSession = current.snapshot?.sessions.find(s => s.id === current.activeSessionByCanvas[canvas.canvasId]);
          if (!currentSession || currentSession.id !== session?.id || currentSession.lifecycle !== 'active') { setSelectionNotice('当前会话已变化，请重新选择添加'); return; }
          const available = resolvePresentationTargets(current.snapshot?.graph, canvas.canvasId, refs).available;
          if (!available.length) { setSelectionNotice('选中的对象已不在当前画布中'); return; }
          current.addInputGroup(currentSession.id, available);
          setSelected(null); setMultiIds(new Set()); setMultiMode(false); setSelectedScope(false); setPopup(null); clearHover();
        } });
    }
    if (onCreateTemporary) items.push({ key: 'createTemporary', label: canvas.isDraft ? '创建极简临时会话' : '创建临时会话', run: () => onCreateTemporary(menuPosition) });
    if (onOrganize) items.push({ key: 'organize', label: '整理此目录…', run: () => onOrganize(region?.id ?? parentId) });
    const selectedNodes = [...multiIds].filter((id) => Boolean(state.nodes[id]));
    if (multiMode && selectedNodes.length) items.push(
      { key: 'group', label: '根据选中节点创建子图', run: action({ type: 'group', ids: selectedNodes }) },
      { key: 'move', label: '将选中节点移动到…', run: action({ type: 'move', ids: selectedNodes }) });
    if (nodeId && state.nodes[nodeId]?.design) items.push({ key: 'editDesign', label: '编辑设计信息', run: action({ type: 'editDesign', id: nodeId }) });
    if (nodeId) items.push({ key: 'deleteNode', label: '删除节点', danger: true, run: action({ type: 'deleteNode', id: nodeId }) });
    else if (edgeId) { const membership = state.edges.find(edge => edge.edgeId === edgeId)?.membershipFor;
      items.push(membership ? { key: 'editDesign', label: '编辑组合成员', run: action({ type: 'editDesign', id: membership }) } : { key: 'deleteEdge', label: '删除边', danger: true, run: action({ type: 'deleteEdge', id: edgeId }) }); }
    else if (region && (canvasDirectory(canvas, region.id) || state.documents[region.id]?.kind === 'subgraph')) items.push({ key: 'deleteSubgraph', label: '删除子图…', danger: true, run: action({ type: 'deleteSubgraph', id: region.id }) });
    clearHover(); setMenu({ position: menuPosition, items });
  };
  const prepareScopePin = (nextScope: ObservationScope, preferredAnchor?: string) => {
    viewTransitionToken.current++;
    spatialCameraRef.current?.interrupt();
    setSpatialFocus(null);
    planarTransToken.current++;
    planarTransMetaRef.current = null;
    window.clearTimeout(planarMoveDelayTimer.current);
    window.clearTimeout(planarPruneTimer.current);
    planarInterruptFinalizeRef.current = null;
    setPlanarNeighborTrans(null);
    setSettledPlanarNeighbor(null);
    const anchorId = preferredAnchor ?? (nextScope === 'neighbors'
      ? (neighborhoodFocusId ?? undefined)
      : (activeNeighbor ?? scopeFocusId ?? selectedRelationId ?? selected?.id
        ?? (multiMode && multiIds.size ? [...multiIds][0] : undefined)
        ?? (aiSelection.active && aiTargets.size ? [...aiTargets][0] : undefined)));
    let screen: Point | undefined;
    let wasInView = false;
    if (!spatial && anchorId) {
      const pt = planarCameraAnchor(baseModel, visibleRelationIndex(semanticIndex, semanticScene), anchorId);
      if (pt) {
        screen = { x: viewRef.current.x + pt.x * viewRef.current.zoom, y: viewRef.current.y + pt.y * viewRef.current.zoom };
        wasInView = pointInRect(screen, safeArea, 4);
      }
    } else if (spatial && anchorId) {
      wasInView = Boolean(spatialCameraRef.current?.isTargetInView(anchorId));
    }
    pendingScopePinRef.current = activeView === 'sphere' ? null : { anchorId, screen, wasInView, nextScope };
    clearHover();
  };
  const toggleNeighborsOpen = (forced?: boolean) => {
    const next = forced ?? !neighborsOpen;
    if (next && !canNeighbors) return;
    if (!next) setNeighborsExpandedAll(false);
    const nextScope: ObservationScope = next ? 'neighbors' : selectedScope ? 'selected' : 'all';
    prepareScopePin(nextScope, neighborhoodFocusId ?? undefined);
    setNeighborsOpen(next);
  };
  const toggleSelectedScope = (forced?: boolean) => {
    const next = forced ?? !selectedScope;
    if (next && !hasSelectedAnchor) return;
    let nextNeighbors = neighborsOpen;
    if (next && neighborsOpen) {
      // Only keep Neighbors overlaid if the current focus lies inside the newly enabled Selected closure.
      const closure = computeSelectedClosure(semanticIndex, granularity, filterAnchors, edgeVisibility);
      const id = neighborhoodFocusId;
      const edge = id ? semanticIndex.edgesById.get(id) : undefined;
      const inClosure = Boolean(id && (closure.entities.has(id) || closure.explicitEdges.has(id) ||
        (edge && closure.entities.has(edge.sourceNodeId) && closure.entities.has(edge.targetNodeId))));
      if (!inClosure) { nextNeighbors = false; setNeighborsExpandedAll(false); }
    }
    const nextScope: ObservationScope = nextNeighbors ? 'neighbors' : next ? 'selected' : 'all';
    prepareScopePin(nextScope);
    setSelectedScope(next);
    if (nextNeighbors !== neighborsOpen) setNeighborsOpen(nextNeighbors);
  };
  const exitAllScopes = () => {
    setNeighborsExpandedAll(false);
    prepareScopePin('all');
    setNeighborsOpen(false);
    setSelectedScope(false);
  };
  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault(); setDropActive(false);
    const id = event.dataTransfer.getData('application/x-qixue-document');
    if (id) onAddDocument(id, spatial || neighborsOpen ? undefined : worldPoint({ x: event.clientX, y: event.clientY }));
  };

  const directoryNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const item of state.canvases) {
      for (const [id, directory] of canvasDirectoryEntries(item)) {
        if (!names.has(id)) names.set(id, directory.name);
      }
    }
    return names;
  }, [state.canvases]);
  const endpointName = useCallback((id: string) =>
    state.nodes[id]?.name ?? state.documents[id]?.name ?? directoryNames.get(id) ?? id,
  [state.nodes, state.documents, directoryNames]);
  const detailFor = (hover: Hover): CanvasDetail | null => {
    if (hover.kind === 'record' && hover.id === canvas.canvasId) return { kind: 'record', id: canvas.canvasId, title: canvas.canvasName,
      accent: groupAccent(canvas.canvasId), meta: canvas.mode === 'design' ? '设计画布' : '探索画布',
      content: `${natural.blocks.filter(block => block.kind === 'node').length} 个节点 · ${state.edges.filter(edge => !edge.removed && natural.membership.has(edge.sourceNodeId) && natural.membership.has(edge.targetNodeId)).length} 条关系` };
    if (hover.kind === 'node') {
      const node = state.nodes[hover.id];
      if (!node) return null;
      const directory = nodeOptions.find(item => item.id === node.nodeId)?.segments.slice(0, -1);
      return { kind: 'node', id: node.nodeId, title: node.name, content: node.content,
        meta: node.design && DESIGN_LABELS[node.design.type], pathSegments: directory,
        accent: edgeAccents[connectionLevel(connections.get(node.nodeId) ?? 0)] };
    }
    if (hover.kind === 'edge') {
      const edge = state.edges.find((item) => item.edgeId === hover.id); if (!edge) return null;
      const rendered = model.edges.find((item) => item.edge.edgeId === hover.id);
      return { kind: 'edge', id: edge.edgeId, title: `${endpointName(edge.sourceNodeId)} ${edge.directed ? '→' : '—'} ${endpointName(edge.targetNodeId)}`, content: edge.edgeContent, accent: edgeAccents[accentLevel(rendered?.sourceBlockId ?? edge.sourceNodeId)],
        targetAccent: edgeAccents[accentLevel(rendered?.targetBlockId ?? edge.targetNodeId)], meta: `${rendered?.kind === 'outside' ? '另一端在画布外' : rendered?.kind === 'filtered' ? '另一端在画布内，当前被过滤' : '画布内关系'}\n连接点：自动（由当前布局决定）` };
    }
    const block = model.blocksById.get(hover.id) ?? natural.blocksById.get(hover.id);
    if (!block) return null;
    const summary = regionSummaries.get(block.id);
    const folded = semanticScene.collapsedGroupIds.has(block.id);
    return { kind: 'record', id: block.id, title: block.name, accent: groupAccent(block.id),
      content: state.documents[block.id]?.metadata.description ?? canvasDirectory(canvas, block.id)?.description ?? '',
      meta: `${folded ? '已折叠' : '已展开'} · ${summary?.nodeCount ?? 0} 个节点 · ${summary?.regionCount ?? 0} 个下级区域` };

  };
  const linkPreview = gesture?.type === 'link' && gesture.hasLeft ? (() => {
    const moving = gesture.snap?.point ?? gesture.point;
    const movingSide = gesture.snap?.side ?? CONNECTION_SIDES.find((side) => {
      const vector = sideVector(side); return vector.x * (gesture.fixed.x - moving.x) + vector.y * (gesture.fixed.y - moving.y) > 0;
    }) ?? 'left';
    return gesture.end === 'source' ? makeEdgeRoute(moving, gesture.fixed, movingSide, gesture.fixedSide)
      : makeEdgeRoute(gesture.fixed, moving, gesture.fixedSide, movingSide);
  })() : null;
  const renderedEdges = mounted.edges.map((rendered) => {
    if (gesture?.type !== 'link' || gesture.edgeId !== rendered.edge.edgeId || !linkPreview) return rendered;
    // A snapped reconnection already passed through the normal routing model.
    // Only an unsnapped end uses a cursor-following curve.
    if (gesture.snap) return rendered;
    return { ...rendered, source: linkPreview.segments[0][0], target: linkPreview.segments.at(-1)![3], route: linkPreview,
      label: rendered.kind === 'full' ? placeEdgeLabel(linkPreview, rendered.edge.edgeContent, model.blocks.filter((block) => block.kind === 'node').map((block) => block.rect)) : undefined };
  }).sort((a, b) => {
    const priority = (id: string) => revealedEdgeIds.has(id) ? 3 : hover?.kind === 'edge' && hover.id === id ? 2 : hoverIncident.has(id) || neighborhood?.incident.has(id) ? 1 : 0;
    return priority(a.edge.edgeId) - priority(b.edge.edgeId) || Number(a.scope === 'internal') - Number(b.scope === 'internal');
  });
  const edgeOpacity = (rendered: RenderEdge) => {
    const id = rendered.edge.edgeId;
    if (revealedEdgeIds.has(id) || hoverIncident.has(id) || hover?.kind === 'edge' && hover.id === id || gesture?.type === 'link' && gesture.edgeId === id) return 1;
    if (neighborhood) return neighborhood.incident.has(id) ? 1 : lightGrid ? .32 : .22;
    // Fade resting cross-subgraph edges in full 2D view so intra-subgraph structure stays primary (#1).
    if (!selectedScope && !neighborsOpen && rendered.scope === 'cross') return lightGrid ? .50 : .40;
    const dimmed = selectedEdgeId || hover?.kind === 'edge';
    return dimmed ? (lightGrid ? .7 : .4) : 1;
  };
  // Use routed endpoints, including live move/reconnect previews. Shared
  // attachment points get one dot instead of accumulating a brighter halo.
  const connectionPoints = new Map<string, Map<string, Point & { opacity: number }>>();
  for (const rendered of renderedEdges) {
    for (const end of ['source', 'target'] as const) {
      const reconnecting = gesture?.type === 'link' && gesture.edgeId === rendered.edge.edgeId && gesture.end === end;
      const id = reconnecting ? gesture.snap?.id : rendered[`${end}BlockId`];
      if (!id || !state.nodes[id]) continue;
      const point = rendered[end];
      const points = connectionPoints.get(id) ?? new Map<string, Point & { opacity: number }>();
      const key = `${point.x.toFixed(2)},${point.y.toFixed(2)}`;
      points.set(key, { ...point, opacity: Math.max(points.get(key)?.opacity ?? 0, edgeOpacity(rendered)) });
      connectionPoints.set(id, points);
    }
  }
  const details = popup ? [popup] : [];
  const focusCanvas = () => (viewport.current?.querySelector<SVGSVGElement>('[data-granular-view]') ?? viewport.current)?.focus({ preventScroll: true });
  const nameOf = useCallback((id: string) => id === canvas.canvasId ? canvas.canvasName : endpointName(id),
    [canvas.canvasId, canvas.canvasName, endpointName]);
  const objectLabel = useCallback((id: string) => {
    const relation = semanticScene.relations.find(r => r.id === id) ?? semanticIndex.relations.get(id);
    if (relation) {
      const link = `${nameOf(relation.sourceSubgraphId)} ${relation.directed ? '→' : '—'} ${nameOf(relation.targetSubgraphId)}`;
      return `${link} · ${relation.relationCount} 条关系${relation.summary ? ` · ${relation.summary}` : ''}`;
    }
    const edge = semanticIndex.edgesById.get(id);
    if (edge) {
      const content = edge.edgeContent.trim();
      if (content) return content;
      return `${nameOf(edge.sourceNodeId)} ${edge.directed ? '→' : '—'} ${nameOf(edge.targetNodeId)}`;
    }
    return nameOf(id);
  }, [semanticScene.relations, semanticIndex.relations, semanticIndex.edgesById, nameOf]);
  // Neighbors mode keeps the same clean label density as normal mode; details & paths are inspected via Alt.
  const endpointPaths = undefined;
  const setGroupExpanded = (id:string,expanded:boolean) => changeGranularity(old=>updateGroup(old,id,{expanded}));
  const toggleGroup = (id:string) => setGroupExpanded(id,semanticScene.collapsedGroupIds.has(id));
  const preserveNeighborhoodFold = activeNeighbor && projectedScene.collapsedGroupIds.has(activeNeighbor) ? activeNeighbor : undefined;
  const crossAggregation = useMemo(() => crossAggregationState(semanticIndex, granularity), [semanticIndex, granularity]);
  const toggleCrossAggregation = () => changeGranularity(old => {
    const mode = crossAggregationState(semanticIndex, old) === true ? 'expanded' : 'aggregate';
    return setAllRelations(old, mode);
  });
  const underlyingRelationIds = (id: string): string[] => {
    if (semanticIndex.relations.has(id)) return [id];
    const dynamic = spatialRelations.relations.get(id) ?? semanticScene.relations.find(r => r.id === id);
    if (!dynamic) return [];
    const ids = new Set<string>();
    for (const edgeId of dynamic.memberEdgeIds) {
      const relId = semanticIndex.relationOfEdge.get(edgeId);
      if (relId) ids.add(relId);
    }
    return [...ids];
  };
  const setRelation = (id: string, config: RelationSettings) => changeGranularity(old => {
    const targets = underlyingRelationIds(id);
    if (!targets.length) return old;
    let next = old;
    const members: string[] = [];
    for (const relId of targets) {
      next = updateRelation(next, relId, config);
      const list = config.mode === 'expanded' ? semanticIndex.relations.get(relId)?.memberEdgeIds : config.memberIds;
      if (list) members.push(...list);
    }
    if (!members.length) return next;
    // Spatial overview keeps non-member contents folded. A local branch fold
    // must be explicitly opened before revealing members hidden inside it.
    return openPlanarAncestors(semanticIndex, next, members, spatial && !next.defaultExpanded && !hasAnyScope, preserveNeighborhoodFold);
  });
  const expandRelation = (id: string) => {
    if (!underlyingRelationIds(id).length) return;
    setRelation(id, { mode: 'expanded' });
    setGranularityPanel(null);
    clearHover();
  };
  const collapseRelation = (id: string) => {
    if (!underlyingRelationIds(id).length) return;
    setRelation(id, { mode: 'aggregate' });
    setGranularityPanel(null);
    clearHover();
  };
  const toggleRelation = (id:string) => {
    const targets = underlyingRelationIds(id);
    if (!targets.length) return;
    const aggregated = !spatial && semanticScene.relations.some(r => r.id === id);
    const allExpanded = targets.every(relId => relationSettings(granularity, relId).mode === 'expanded');
    setRelation(id, { mode: !aggregated && allExpanded ? 'aggregate' : 'expanded' });
  };
  const openRelation = (id:string,_point?:Point, clicked = true) => {
    void editing.finish().then(ok=>{
      const hasSemantic = semanticIndex.relations.has(id);
      const dynamicRel = spatialRelations.relations.get(id) ?? semanticScene.relations.find(r => r.id === id);
      if(!ok || (!hasSemantic && !dynamicRel))return;
      if (clicked) {
        setScopeFocusId(id);
        if (!neighborsOpen) setNeighborhoodFocusId(null);
      }
      if (!multiMode && !selectedScope) {
        setClickedSelection(clicked ? new Set([id]) : emptySelection);
        setSelected(null);
        setSelectedRelationId(id);
        setSelectedFoldedRelation(!hasSemantic && dynamicRel ? { id, members: dynamicRel.memberEdgeIds } : null);
      }
      setPopup(null); clearHover(); setGranularityPanel(hasSemantic ? id : null);
    });
  };
  const inspectGranularity = (id?:string) => {
    const target=id??selectedRelationId??selected?.id??canvas.canvasId;
    const relation=semanticIndex.relationOfEdge.get(target);
    const local=relation??(semanticIndex.nodeIds.has(target)?semanticIndex.parents.get(target):target);
    setGranularityPanel(local&& (semanticIndex.groupIds.has(local)||semanticIndex.relations.has(local))?local:canvas.canvasId);
  };
  const addToSelectedScope = useCallback((targetIds: readonly string[]) => {
    const valid = targetIds.filter(id =>
      semanticIndex.nodeIds.has(id) || semanticIndex.groupIds.has(id) || semanticIndex.edgesById.has(id));
    if (!valid.length) return;
    stopCameraFollow(canvas.canvasId);
    const baseIds = multiMode ? [...multiIds] : [
      ...(selected ? [selected.id] : []),
      ...(activeFoldedMembers ? activeFoldedMembers : selectedRelationId ? [selectedRelationId] : []),
    ];
    const nextIds = new Set([...baseIds, ...valid]);
    setMultiMode(true);
    setMultiIds(nextIds);
    setSelected(null);
    setSelectedRelationId(null);
    setClickedSelection(old => new Set([...old, ...valid]));
  }, [canvas.canvasId, multiMode, multiIds, selected, selectedRelationId, semanticIndex]);

  const selectedExternalGroups = useMemo(() => {
    if (!isSelectedScope) return [];
    const colorOf = (id: string) => {
      if (semanticIndex.nodeIds.has(id)) {
        return edgeAccents[connectionLevel(connections.get(id) ?? 0)];
      }
      return edgeAccents.neutral;
    };
    return computeSelectedExternalLinks(semanticIndex, semanticScene, granularity, edgeVisibility, nameOf, colorOf);
  }, [isSelectedScope, semanticIndex, semanticScene, granularity, edgeVisibility, nameOf, connections, edgeAccents]);

  const planarExternalCapsules = useMemo<PositionedExternalCapsule[]>(() => {
    if (spatial || !isSelectedScope || !selectedExternalGroups.length || panning2d) return [];
    const list: PositionedExternalCapsule[] = [];
    for (const group of selectedExternalGroups) {
      const block = baseModel.blocksById.get(group.anchorId);
      if (!block) continue;
      const sx = view.x + (block.rect.x + block.rect.width) * view.zoom + 6;
      const sy = view.y + (block.rect.y + block.rect.height / 2) * view.zoom;
      if (!pointInRect({ x: sx, y: sy }, safeArea, 4)) continue;
      list.push({ anchorId: group.anchorId, at: { x: sx, y: sy }, items: group.items });
    }
    return list;
  }, [spatial, isSelectedScope, selectedExternalGroups, panning2d, baseModel.blocksById, view.x, view.y, view.zoom, safeArea]);

  const handleEdgeJump = useCallback((targetId: string) => {
    if (!targetId) return;
    stopCameraFollow(canvas.canvasId);
    // In `selected` mode, clicking a long-edge jump arrow also adds an unselected endpoint into multi-selection.
    if (isSelectedScope && !selectedIds.has(targetId) && selectedRelationId !== targetId) {
      const baseIds = multiMode ? [...multiIds] : [
        ...(selected ? [selected.id] : []),
        ...(selectedRelationId ? [selectedRelationId] : []),
      ];
      setMultiMode(true);
      setMultiIds(new Set([...baseIds, targetId]));
      setSelected(null);
      setSelectedRelationId(null);
      setClickedSelection(old => new Set([...old, targetId]));
    }
    if (spatialRef.current) {
      focusInSpace(targetId, { animate: true, preserveZoom: true, unocclude: activeView === 'sphere' });
      return;
    }
    const pt = planarCameraAnchor(baseModel, visibleRelationIndex(semanticIndex, semanticScene), targetId)
      ?? planarCameraAnchor(natural, semanticIndex, targetId);
    if (!pt) return;
    const cur = viewRef.current;
    const cx = safeArea.x + safeArea.width / 2;
    const cy = safeArea.y + safeArea.height / 2;
    setPlanarJumpOrigin(old => old ?? cur);
    smoothViewTo({ zoom: cur.zoom, x: cx - pt.x * cur.zoom, y: cy - pt.y * cur.zoom }, true);
  }, [canvas.canvasId, isSelectedScope, selectedIds, selectedRelationId, multiMode, multiIds, selected, activeView, baseModel, natural, semanticIndex, semanticScene, safeArea.x, safeArea.y, safeArea.width, safeArea.height, smoothViewTo]);

  // Long-edge jump cards belong strictly to pure `selected` scope (real cross-canvas positions);
  // Neighbors mode compacts all edges directly without needing jump cards (#7).
  const planarJumpWorldRoutes = useMemo(() => {
    if (spatial || !isSelectedScope) return [];
    const list: Array<Omit<JumpableEdge, 'screenPoints'> & { worldPoints: Point[] }> = [];
    const paths = new Map<string, string>();
    const details = (id: string, farId: string): JumpTargetDetails => {
      const targetKind = semanticIndex.nodeIds.has(id) ? 'node' : 'subgraph';
      const owner = semanticIndex.parents.get(id);
      let targetSubgraphPath: string | undefined;
      if (owner && owner !== semanticIndex.parents.get(farId)) {
        targetSubgraphPath = paths.get(owner);
        if (targetSubgraphPath === undefined) {
          const names: string[] = [];
          let group: string | undefined = owner;
          while (group && names.length < 2 && (group !== canvas.canvasId || !names.length)) {
            const raw = objectLabel(group);
            const concise = names.length > 0 ? (raw.split(/[｜|]/)[0]?.trim() || raw) : raw;
            names.unshift(concise);
            group = semanticIndex.parents.get(group);
          }
          targetSubgraphPath = names.join(' / ');
          paths.set(owner, targetSubgraphPath);
        }
      }
      return { targetKind, targetSubgraphPath, accentColor: graphNameAppearance(state, id, targetKind, lightGrid).accent };
    };
    const addRoute = (edgeId: string, sourceId: string, targetId: string, worldPoints: Point[], label?: string) => {
      list.push({ edgeId, sourceId, targetId, worldPoints,
        sourceName: sourceId ? objectLabel(sourceId) : '', targetName: targetId ? objectLabel(targetId) : '',
        sourceDetails: sourceId ? details(sourceId, targetId) : undefined,
        targetDetails: targetId ? details(targetId, sourceId) : undefined,
        edgeLabel: label?.trim().replace(/\s+/g, ' ').slice(0, 32) || undefined,
      });
    };
    for (const rendered of model.edges) {
      if (rendered.kind !== 'full' || !rendered.sourceBlockId || !rendered.targetBlockId || !rendered.route.segments.length) continue;
      addRoute(rendered.edge.edgeId, rendered.sourceBlockId, rendered.targetBlockId,
        samplePlanarRouteWorld(rendered.route.segments), rendered.edge.edgeContent);
    }
    if (semanticScene.relations.length) {
      const { paths } = buildPlanarRelationRoutes(baseModel.blocks, canvas.canvasId, canvas.canvasName, baseModel.bounds, semanticScene.relations);
      for (const { relation, route } of paths) {
        if (!route.segments.length) continue;
        const srcId = relation.sourceSubgraphId === canvas.canvasId ? '' : relation.sourceSubgraphId;
        const dstId = relation.targetSubgraphId === canvas.canvasId ? '' : relation.targetSubgraphId;
        if (!srcId && !dstId) continue;
        addRoute(relation.id, srcId, dstId, samplePlanarRouteWorld(route.segments), relation.summary);
      }
    }
    return list;
  }, [spatial, isSelectedScope, model.edges, semanticScene.relations, baseModel.blocks, baseModel.bounds, canvas.canvasId,
    canvas.canvasName, objectLabel, semanticIndex, state, lightGrid]);

  const planarEdgeJumpCards = useMemo(() => {
    if (!planarJumpWorldRoutes.length || Boolean(gesture)) return [];
    const isSel = (id: string) => selectedIds.has(id) || selectedRelationId === id;
    const list = planarJumpWorldRoutes.map(item => ({
      ...item,
      screenPoints: item.worldPoints.map(p => ({ x: view.x + p.x * view.zoom, y: view.y + p.y * view.zoom })),
      isSelectedScope,
      isSelected: isSel,
    }));
    const top = Math.max(safeArea.y, scopePillTop + 33);
    const frame = { ...safeArea, y: top, height: Math.max(80, safeArea.y + safeArea.height - top) };
    return computeEdgeJumpCards(list, frame);
  }, [planarJumpWorldRoutes, gesture, view, isSelectedScope, selectedIds, selectedRelationId, safeArea, scopePillTop]);

  const planarAiAnchors = useMemo(() => {
    if (spatial || !aiSelection.active || !aiTargets.size) return [];
    const list = [];
    for (const id of aiTargets) {
      const resolved = resolvePlanarItems([id], baseModel);
      const pt = resolved.length
        ? {
            x: resolved.reduce((s, item) => s + item.rect.x + item.rect.width / 2, 0) / resolved.length,
            y: resolved.reduce((s, item) => s + item.rect.y + item.rect.height / 2, 0) / resolved.length,
          }
        : planarCameraAnchor(baseModel, semanticIndex, id) ?? planarCameraAnchor(natural, semanticIndex, id);
      if (!pt) continue;
      list.push({ id, name: objectLabel(id), point: pt });
    }
    return list;
  }, [spatial, aiSelection.active, aiTargets, resolvePlanarItems, baseModel, natural, semanticIndex, objectLabel]);
  const planarOffscreenArrows = useMemo(() => computeOffscreenArrows(planarAiAnchors.map(({ id, name, point }) => ({
    id, name, screen: { x: view.x + point.x * view.zoom, y: view.y + point.y * view.zoom },
  })), safeArea), [planarAiAnchors, view, safeArea]);

  const switchView = async (next: CanvasViewKind) => {
    const token=++viewTransitionToken.current;
    spatialCameraRef.current?.interrupt();
    if(next===activeView)return;
    if(!await editing.finish() || token!==viewTransitionToken.current || viewportCanvasId.current!==canvas.canvasId)return;
    updateGesture(null);clearHover();setPopup(null);setMenu(null);setDropActive(false);
    aiJumpActiveRef.current = false;
    // Shared stage box matching GranularSpatialCanvas's projection frame (left=insets.left, top=40)
    // so 2D ↔ layered keeps sub-pixel alignment.
    const stageLeft = insets.left, stageTop = 40;
    const stageW = Math.max(1, viewportSize.width - stageLeft - insets.right);
    const stageH = Math.max(1, viewportSize.height - stageTop - bottomInset);
    const stageCenter = { x: stageLeft + stageW / 2, y: stageTop + stageH / 2 };

    const activeIds = activeNeighbor ? [activeNeighbor]
      : multiMode && multiIds.size ? [...multiIds]
      : selectedRelationId ? [selectedRelationId]
      : selected?.id ? [selected.id]
      : aiSelection.active && aiTargets.size ? [...aiTargets]
      : hasAnyScope ? [...scopeSelection]
      : [];
    const hasSelection = activeIds.length > 0;
    const nextPlanarScene = spatial && next === '2d'
      ? projectPlanarGranularity(semanticIndex, granularity, scopeSelection, scope, edgeVisibility, { neighborLimit, subsetSelection })
      : semanticScene;
    const rawNextPlanar = spatial && next === '2d'
      ? buildPlanarGranularityModel(previewState, previewCanvas, nextPlanarScene, semanticIndex.parents, granularity.planarPlacements)
      : baseModel;
    // Apply temporary 2D neighbors layout before computing transfer zoom so 3D → 2D Neighbors
    // uses the real compact neighborhood bounds instead of shrinking to full-canvas zoom (#8).
    const planarFrame = spatial && next === '2d' && neighborsOpen && activeNeighbor
      ? layoutPlanarNeighbors(rawNextPlanar, semanticIndex, nextPlanarScene, activeNeighbor)
      : rawNextPlanar;
    const screenPoint = (id: string) => planarCameraAnchor(planarFrame, semanticIndex, id);
    const fullFit2d = planarFitZoomFor(natural);

    if(!spatial){
      const current = viewRef.current;
      const activePts = activeIds.map(key => screenPoint(key)).filter((pt): pt is Point => Boolean(pt));
      const allSelectedInView = activePts.length > 0 && activePts.every(pt =>
        pointInRect({ x: current.x + pt.x * current.zoom, y: current.y + pt.y * current.zoom }, safeArea, 6));
      const nearestBlock = (blocks: readonly RenderBlock[]) => blocks
        .map(b => ({ id: b.id, d: Math.hypot(current.x + (b.rect.x + b.rect.width / 2) * current.zoom - stageCenter.x, current.y + (b.rect.y + b.rect.height / 2) * current.zoom - stageCenter.y) }))
        .sort((a, b) => a.d - b.d)[0];
      const nodeBlocks = planarFrame.blocks.filter(b => b.kind === 'node');
      const centerId = (nearestBlock(nodeBlocks) ?? nearestBlock(planarFrame.blocks))?.id;
      let id = activeIds[0];
      const primaryPt = id ? screenPoint(id) : undefined;
      const primaryInView = Boolean(primaryPt && pointInRect({ x: current.x + primaryPt.x * current.zoom, y: current.y + primaryPt.y * current.zoom }, safeArea, 6));
      if(!id || !primaryPt || (activeIds.length === 1 && !primaryInView)){
        id = centerId;
      }
      const p = id ? screenPoint(id) : undefined;
      const overviewRatio = current.zoom / Math.max(0.001, neighborsOpen ? planarFitZoomFor(planarFrame) : fullFit2d);
      incomingFrame.current = {
        id,
        centerId,
        ids: activeIds.length > 1 ? activeIds : undefined,
        u: p ? clamp((current.x + p.x * current.zoom - stageLeft) / stageW, 0.08, 0.92) : 0.5,
        v: p ? clamp((current.y + p.y * current.zoom - stageTop) / stageH, 0.08, 0.92) : 0.5,
        worldZoom: current.zoom,
        worldCenter: { x: (stageCenter.x - current.x) / current.zoom, y: (stageCenter.y - current.y) / current.zoom },
        overviewRatio,
        zoomRatio: overviewRatio,
        hasSelection,
        allSelectedInView,
        fromMode: '2d',
        scope,
      };
    } else {
      const frame = spatialFrame.current;
      incomingFrame.current = frame;
      if (next === '2d') {
        const targetIds = frame?.ids?.length ? frame.ids : activeIds.length ? activeIds : frame?.id ? [frame.id] : [];
        const items = resolvePlanarItems(targetIds, planarFrame);
        const primaryId = neighborsOpen ? (activeIds[0] ?? frame?.id ?? frame?.centerId)
          : frame?.fromMode === 'sphere'
          ? (frame.centerId ?? frame.id ?? targetIds[0])
          : (frame?.id ?? frame?.centerId ?? targetIds[0]);
        const primaryAnchor = primaryId ? screenPoint(primaryId) : undefined;
        const stageRect = { x: stageLeft, y: stageTop, width: stageW, height: stageH };
        if (neighborsOpen && planarFrame.blocks.length) {
          // Generous reading scale based on the temporary 2D neighbors layout bounds (#2 / #8).
          const fitNeighborsZoom = clamp(
            Math.min((safeArea.width * 0.86) / Math.max(1, planarFrame.bounds.width),
              (safeArea.height * 0.82) / Math.max(1, planarFrame.bounds.height)),
            0.42, 1.28,
          );
          const ratio = clamp(frame?.overviewRatio ?? 1, 0.82, 1.35);
          const zoom = clamp(fitNeighborsZoom * ratio, Math.min(0.68, fitNeighborsZoom), 1.32);
          const boundsCenter = {
            x: planarFrame.bounds.x + planarFrame.bounds.width / 2,
            y: planarFrame.bounds.y + planarFrame.bounds.height / 2,
          };
          const pt = primaryAnchor
            ? { x: primaryAnchor.x * 0.55 + boundsCenter.x * 0.45, y: primaryAnchor.y * 0.55 + boundsCenter.y * 0.45 }
            : boundsCenter;
          updateView(() => ({
            zoom,
            x: safeArea.x + safeArea.width / 2 - pt.x * zoom,
            y: safeArea.y + safeArea.height / 2 - pt.y * zoom,
          }));
        } else {
          const next2d = transferToPlanarView(items, primaryAnchor, frame, stageRect, fullFit2d, viewRef.current);
          if (next2d) updateView(() => next2d);
        }
      }
    }
    cancelPan();focusAfterSwitch.current=true;setSpatialFocus(null);setActiveView(next);
  };
  const shortcuts = useRef<(event: KeyboardEvent)=>void>(()=>{});
  shortcuts.current = event => {
    if(event.key==='Escape'&&!event.isComposing)viewTransitionToken.current++;
    const command=canvasDisplayCommand(event);
    if(!command || gestureRef.current || canvasInteractionBlocked(event.target,true))return;
    const el=event.target instanceof Element?event.target:null;
    if(el&&el!==document.body&&el!==document.documentElement&&!viewport.current?.contains(el)&&!el.closest('[data-canvas-toolbar]'))return;
    if(el?.closest('[data-canvas-detail],[data-graph-menu]') || (!event.shiftKey && event.code==='Space' && el?.closest('button,summary')))return;
    const target=activeNeighbor??selectedRelationId??selected?.id??(aiSelection.active&&aiTargets.size?[...aiTargets][0]:undefined);
    const pair=selectedRelationId??(target?semanticIndex.relationOfEdge.get(target):undefined);
    const group=target&&(semanticIndex.groupIds.has(target)?target:semanticIndex.parents.get(target));
    const order:CanvasViewKind[]=['2d','layered','sphere'];
    if(command==='toggle'&&!pair&&!group || command==='locate'&&!target)return;
    if(command==='selected' && !selectedScope && !hasSelectedAnchor ||
      command==='neighbors' && !neighborsOpen && !canNeighbors)return;
    event.preventDefault();stopCameraFollow(canvas.canvasId);
    switch(command){
      case '2d':case 'layered':case 'sphere':void switchView(command);break;
      case 'next':case 'previous':void switchView(order[(order.indexOf(activeView)+(command==='next'?1:2))%3]);break;
      case 'selected':toggleSelectedScope();break;
      case 'neighbors':toggleNeighborsOpen();break;
      case 'toggle':if(pair)toggleRelation(pair);else if(group)toggleGroup(group);break;
      case 'internal':setShowInternalEdges(v=>!v);break;
      case 'cross':setShowCrossEdges(v=>!v);break;
      case 'outside':setShowOutsideEdges(v=>!v);break;
      case 'allGroups':changeGranularity(old=>{
        const nextExpanded=!old.defaultExpanded;
        const next=setAllGroups(old,nextExpanded);
        if(!nextExpanded){
          // When a canvas wraps all chapters inside one single top-level document, keep that
          // sole outer wrapper open so Shift+Space folds directly into chapter star-cores.
          const rootChildren=semanticIndex.children.get(semanticIndex.rootId)??[];
          if(rootChildren.length===1&&semanticIndex.groupIds.has(rootChildren[0])&&
            (semanticIndex.children.get(rootChildren[0])??[]).some(cid=>semanticIndex.groupIds.has(cid))){
            return updateGroup(next,rootChildren[0],{expanded:true});
          }
        }
        return next;
      });break;
      case 'allRelations':toggleCrossAggregation();break;
      case 'fit':
        if(spatial){spatialCameraRef.current?.interrupt();setSpatialFocus({fit:true,animate:true,sequence:++spatialSequence.current});}
        else if(baseModel.blocks.length){
          planarInterruptFinalizeRef.current?.();
          const z=planarFitZoomFor(baseModel);
          const cx=baseModel.bounds.x+baseModel.bounds.width/2,cy=baseModel.bounds.y+baseModel.bounds.height/2;
          smoothViewTo({zoom:z,x:safeArea.x+safeArea.width/2-cx*z,y:safeArea.y+safeArea.height/2-cy*z},true);
        }
        break;
      case 'inspect':if(granularityPanel){setGranularityPanel(null);focusCanvas();}else inspectGranularity();break;
      case 'locate':void toggleFocusCamera(target!);break;
    }
  };
  useEffect(()=>{
    const run=(event:KeyboardEvent)=>shortcuts.current(event);
    window.addEventListener('keydown',run);
    return ()=>window.removeEventListener('keydown',run);
  },[]);
  const stablePlanarHandlersRef = useRef({
    blockDown,
    toggleGroup,
    selectByPointer,
    toggleFocusCamera,
    clickItem,
    clearHover,
    dismissPreview,
    openRelation,
    expandRelation,
    toggleRelation,
  });
  stablePlanarHandlersRef.current = {
    blockDown,
    toggleGroup,
    selectByPointer,
    toggleFocusCamera,
    clickItem,
    clearHover,
    dismissPreview,
    openRelation,
    expandRelation,
    toggleRelation,
  };
  const onRegionBorderDown = useCallback((event: ReactPointerEvent<HTMLDivElement>, block: RenderBlock) => {
    stablePlanarHandlersRef.current.blockDown(event, block);
  }, []);
  const onRegionToggle = useCallback((id: string) => {
    stablePlanarHandlersRef.current.toggleGroup(id);
  }, []);
  const onRegionSelect = useCallback((event: ReactMouseEvent<HTMLButtonElement>, block: RenderBlock) => {
    const h = stablePlanarHandlersRef.current;
    if (event.ctrlKey || event.metaKey) { void h.selectByPointer('record', block.id, true); return; }
    if (event.shiftKey && !event.altKey) { void h.toggleFocusCamera(block.id); return; }
    void h.clickItem('record', block.id, { x: event.clientX, y: event.clientY }, event.altKey);
  }, []);
  const onPlanarRelationHover = useCallback((id: string | null) => {
    if (id) { stablePlanarHandlersRef.current.clearHover(); stablePlanarHandlersRef.current.dismissPreview(); }
    setHoveredPlanarRelationId(id);
  }, []);
  const onPlanarRelationOpen = useCallback((id: string, point?: Point, clicked?: boolean) => {
    stablePlanarHandlersRef.current.openRelation(id, point, clicked);
  }, []);
  const onPlanarRelationShiftFocus = useCallback((id: string) => {
    void stablePlanarHandlersRef.current.toggleFocusCamera(id);
  }, []);
  const onPlanarRelationExpand = useCallback((id: string) => {
    stablePlanarHandlersRef.current.expandRelation(id);
  }, []);
  const onPlanarRelationToggle = useCallback((id: string) => {
    stablePlanarHandlersRef.current.toggleRelation(id);
  }, []);
  const selectSpatialItem = (id: string | null, toggle = false, client?: Point, altKey = false) => {
    if (id) {
      const kind = state.nodes[id] ? 'node' : semanticIndex.groupIds.has(id) ? 'record' : 'edge';
      const position = client ?? visibleCenter();
      if (toggle) void updateMultiSelection(kind, id);
      else void clickItem(kind, id, position, altKey);
    } else void clickBackground(toggle, client, altKey ? canvas.canvasId : undefined);
  };

  return <GraphAppearanceProvider state={state} light={lightGrid}><CanvasEditingProvider value={editing}><div ref={viewport} tabIndex={-1} data-canvas-viewport data-canvas-mode={spatial ? '3d' : '2d'} data-canvas-view={activeView} data-canvas-id={canvas.canvasId} data-canvas-zoom={view.zoom} data-pan-x={view.x} data-pan-y={view.y} data-canvas-bottom-inset={bottomInset}
    onPointerDownCapture={() => { cancelPan(); planarInterruptFinalizeRef.current?.(); aiJumpActiveRef.current = false; stopCameraFollow(canvas.canvasId); }}
    onWheelCapture={() => { cancelPan(); planarInterruptFinalizeRef.current?.(); aiJumpActiveRef.current = false; stopCameraFollow(canvas.canvasId); }}
    data-neighborhood-focus={activeNeighbor ?? undefined} data-canvas-scope={scope} data-selected-scope={selectedScope || undefined} data-neighbors-open={neighborsOpen || undefined} data-selected-id={selectedRelationId ?? selected?.id ?? ''} data-selected-kind={selectedRelationId ? 'relation' : selected?.kind ?? ''} data-selected-mode={multiMode ? 'multi' : selected || selectedRelationId ? 'single' : 'none'} data-selected-count={multiMode ? multiIds.size : selected || selectedRelationId ? 1 : 0}
    data-route-cache-hits={routed.stats?.cacheHits ?? 0} data-rerouted-edges={routed.stats?.rerouted ?? 0} data-route-fallbacks={routed.stats?.fallbacks ?? 0}
    data-route-version={routed.sequence} data-route-validated={routed.stats?.validated ?? 0} data-route-ready={spatial || neighborsMode || Boolean(routed.stats)}
    data-pending-routes={routed.stats?.pending ?? 0}
    data-mounted-blocks={mounted.blocks.length} data-mounted-edges={mounted.edges.length}
    className="absolute inset-0 z-0 overflow-hidden touch-none select-none" style={{ userSelect: 'none', cursor: gesture?.type === 'pan' ? 'grabbing' : undefined }}
    onPointerDown={spatial ? undefined : backgroundDown} onPointerMove={spatial ? undefined : onPointerMove} onPointerUp={spatial ? undefined : onPointerUp}
    onPointerLeave={spatial ? undefined : scheduleDismiss}
    onPointerCancel={spatial ? undefined : () => updateGesture(null)} onLostPointerCapture={spatial ? undefined : () => updateGesture(null)}
    onContextMenu={spatial ? undefined : openContextMenu}
    onDragOver={(event) => { if (!spatial && event.dataTransfer.types.includes('application/x-qixue-document')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDropActive(true); } }}
    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropActive(false); }} onDrop={spatial ? undefined : drop}>
    {activeView !== '2d' ? <GranularSpatialCanvas endpointPaths={endpointPaths} natural={spatialNatural} index={semanticIndex} projectedIndex={spatialRelations} scene={semanticScene} mode={activeView} scope={scope}
      canvasId={canvas.canvasId} canvasName={canvas.canvasName} selectedId={selectedRelationId ?? selected?.id ?? null}
      neighborhoodFocus={activeNeighbor} scopeFocusId={isSelectedScope ? selectedScopeFocusId : activeNeighbor} aiTargets={aiTargets} aiTargetsActive={aiSelection.active} hoveredId={hover?.id} occlusions={screenOcclusions} onExpandRelation={expandRelation}
      selectedIds={semanticSelection} manualSelectedIds={selectedIds} editorOpen={Boolean(editing.session)}
      lightGrid={lightGrid} insets={{ left: insets.left, right: insets.right, bottom: bottomInset }}
      initialFrame={incomingFrame.current} onFrame={frame => { spatialFrame.current = frame; }} focusRequest={spatialFocus}
      nameOf={objectLabel} onEdgeJump={handleEdgeJump}
      onCameraReport={report => {
        spatialCameraRef.current = report;
        const origin = aiOriginRef.current;
        if (origin && !aiJumpActiveRef.current && report.isOriginVisible(origin.anchorId, origin.camera3d?.worldAnchor, origin.camera3d?.camera.zoom, origin.zoomOnly)) {
          setAiOriginSnapshot(null);
        }
      }}
      onUserCameraMove={cam => {
        const fr = focusReturnRef.current;
        if (fr?.focusedCamera3d) {
          const prev = fr.focusedCamera3d;
          const ratio = cam.zoom / Math.max(1e-5, prev.zoom);
          const ang = Math.abs(cam.yaw - prev.yaw) + Math.abs(cam.pitch - prev.pitch);
          const dist = Math.hypot(cam.target.x - prev.target.x, cam.target.y - prev.target.y, cam.target.z - prev.target.z) * cam.zoom;
          if (ratio > 1.38 || ratio < 0.72 || ang > 0.75 || dist > 180) setFocusReturn(null);
        }
      }}
      onJumpAiTargets={ids => queueAiCameraMove(ids, false, true)}
      onShiftFocus={id => void toggleFocusCamera(id)}
      externalLinks={isSelectedScope ? selectedExternalGroups : undefined}
      onAddToSelection={addToSelectedScope}
      onSelect={(id,toggle,point,alt) => {
        if(id && (semanticIndex.relations.has(id) || spatialRelations.relations.has(id))) openRelation(id,point,!toggle);
        else selectSpatialItem(id,toggle,point,alt);
      }}
      onToggle={id => {
        if(semanticIndex.relations.has(id) || spatialRelations.relations.has(id)) toggleRelation(id);
        else if(semanticIndex.groupIds.has(id)) toggleGroup(id);
      }}
      onBeginMove={(block,pointerId,point)=>{
        if(activeView!=='layered'||editing.session||gestureRef.current)return false;
        const move=blockGesture(block,pointerId,point);
        if(!move)return false;
        updateGesture(move);clearHover();return true;
      }}
      onMoveBlock={(offset,done)=>{
        const move=gestureRef.current;
        if(move?.type!=='block')return;
        if(done){
          updateGesture(null);
          if(offset && (offset.x||offset.y))void commitBlockMove(move,offset);
        }else if(offset)updateGesture({...move,offset},true);
      }}
      onConnect={async(sourceNodeId,targetNodeId,directed)=>{
        const id=await onCreateEdge({sourceNodeId,targetNodeId,directed});
        if(id){setNewEdgeToReveal(id);await selectItem('edge',id,undefined,true);}
      }}
      onReconnect={commitReconnect}
      onContextMenu={(id,point,world,region) => {
        if(id && semanticIndex.relations.has(id)) { openRelation(id,point,false); return; }
        if(id && spatialRelations.relations.has(id)) { expandRelation(id); return; }
        const block=id ? natural.blocksById.get(id) : undefined;
        const edge=id && semanticIndex.edgesById.get(id);
        void showGraphMenu(point,world,block?.kind==='node'?id:undefined,edge?edge.edgeId:undefined,region??(block?.kind==='node'?undefined:block));
      }}
      onHoverObject={(id,event) => {
        if(id && !semanticIndex.relations.has(id) && !spatialRelations.relations.has(id)){
          const kind=spatialKind(id);
          if(kind)showHover(kind,id,event);
        } else {clearHover();dismissPreview();}
      }}
      onLeaveObject={scheduleDismiss} /> : <>
    <CanvasReviewOverlay canvasId={canvas.canvasId} model={model} liveEdges={previewState.edges} view={view} />
    {dropActive && <div className="absolute inset-3 z-30 pointer-events-none rounded-2xl border-2 border-dashed border-blue-400/70 bg-blue-400/5" />}
    <div ref={worldElRef} data-canvas-world className="absolute left-0 top-0 pointer-events-none" style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`, transformOrigin: '0 0',
      '--neighbor-ring': 1.4 / view.zoom + 'px' } as CSSProperties}>
      {mounted.blocks.filter(block => block.kind !== 'node').sort((a, b) => a.depth - b.depth).map(block =>
        <CanvasRegion key={block.id} block={block} accent={groupAccent(block.id)} zoom={view.zoom} document={state.documents[block.id]?.kind === 'document'}
          active={isSelectedScope ? (selectedScopeFocusId === block.id || hover?.id === block.id) : (multiMode ? (hover?.id === block.id || hoveredEndpoints.has(block.id)) : (planarAncestors.has(block.id) || hover?.id === block.id || hoveredEndpoints.has(block.id) || !!neighborhood?.neighbors.has(block.id)))}
          selected={isSelectedScope ? selectedScopeFocusId === block.id : selectedIds.has(block.id)}
          focused={activeNeighbor === block.id} onBorderDown={onRegionBorderDown} onToggle={onRegionToggle}
          onSelect={onRegionSelect} />)}
      <svg className="absolute left-0 top-0 overflow-visible pointer-events-none" width="1" height="1" style={{ zIndex: 100 }}>
        <defs>
          {Object.entries(edgeAccents).map(([level, color]) =>
            <marker key={level} id={`${paintId}-arrow-${level}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 L 2 5 z" fill={color} /></marker>)}
        </defs>
        {!isSelectedScope && mounted.blocks.filter((block) => aiTargets.has(block.id)).map((block) => <g key={`ai:${block.id}`} data-ai-highlighted={block.id}><rect x={block.rect.x - 3} y={block.rect.y - 3} width={block.rect.width + 6} height={block.rect.height + 6} rx={12} fill="none" stroke={edgeAccents.ai} strokeWidth={2 / view.zoom} /></g>)}
        {renderedEdges.map((rendered, index) => {
          const { edge, kind, source, target, freeEnd } = rendered;
          const readingLabel = readingLabels.get(edge.edgeId);
          const label = readingLabel ?? rendered.label, scale = readingLabel ? readingScale : 1;
          const edgeSelected = isSelectedScope ? selectedScopeFocusId === edge.edgeId : (selectedEdgeId === edge.edgeId || multiIds.has(edge.edgeId));
          const edgeHovered = (hover?.kind === 'edge' && hover.id === edge.edgeId) || jumpHoveredEdges.has(edge.edgeId);
          const active = edgeSelected || edgeHovered;
          const hoverRelated = hoverIncident.has(edge.edgeId);
          const incident = neighborhood?.incident.has(edge.edgeId);
          const aiHighlighted = !isSelectedScope && aiTargets.has(edge.edgeId);
          const dragging = gesture?.type === 'link' && gesture.edgeId === edge.edgeId;
          const indicator = nearEnd?.edgeId === edge.edgeId ? rendered[nearEnd.end] : null;
          const arrowLevel = dragging ? 'drag' : aiHighlighted ? 'ai' : active ? 'active' : kind === 'outside' ? 'outside' : accentLevel(rendered.targetBlockId);
          const sourceColor = edgeAccents[accentLevel(rendered.sourceBlockId)], targetColor = edgeAccents[arrowLevel];
          const solid = dragging || aiHighlighted || active || kind === 'outside';
          const gradient = !solid && sourceColor !== targetColor && (source.x !== target.x || source.y !== target.y);
          const stroke = gradient ? `url(#${paintId}-edge-${index})` : solid ? targetColor : sourceColor;
          const edgeEntering = Boolean(planarNeighborTrans?.enteringEdgeIds.has(edge.edgeId));
          const edgeLeaving = Boolean(planarNeighborTrans?.pruning && planarNeighborTrans.leavingEdgeIds.has(edge.edgeId));
          return <g key={edge.edgeId} data-canvas-interactive data-hover-id={edge.edgeId} data-hover-kind="edge" data-edge-id={edge.edgeId}
            data-neighbor-focus={activeNeighbor === edge.edgeId || undefined}
            data-neighbor-entering={edgeEntering || undefined} data-neighbor-leaving={edgeLeaving || undefined}
            data-selected={edgeSelected} data-preselected={edgeHovered}
            data-hover-related={hoverRelated || undefined} data-ai-highlighted={aiHighlighted ? edge.edgeId : undefined}
            data-aggregate-count={rendered.aggregateEdgeIds?.length ?? 1} data-route-fallback={rendered.route.fallback || undefined}
            data-route-provisional={rendered.route.provisional || undefined}
            data-edge-scope={rendered.scope} data-edge-kind={kind} data-reading-incident={incident} opacity={edgeOpacity(rendered)}
            onPointerEnter={(event) => edgeMove(event, rendered)} onPointerMove={(event) => edgeMove(event, rendered)} onPointerLeave={scheduleDismiss}
            onPointerDown={(event) => edgeDown(event, rendered)}>
            {gradient && <linearGradient id={`${paintId}-edge-${index}`} gradientUnits="userSpaceOnUse"
              x1={source.x} y1={source.y} x2={target.x} y2={target.y}>
              <stop offset="0" stopColor={sourceColor} /><stop offset="1" stopColor={targetColor} />
            </linearGradient>}
            <path data-edge-visible data-reconnect-preview={dragging || undefined} data-reconnect-preview-mode={dragging ? gesture.snap ? 'snapped' : 'free' : undefined} d={rendered.route.path} fill="none" stroke={stroke}
              vectorEffect="non-scaling-stroke"
              strokeWidth={edgeSelected ? 2.6 : active || aiHighlighted ? 2.2 : (incident || hoverRelated) ? 1.85 : 1.4} strokeDasharray={kind === 'outside' ? '5 5' : undefined} strokeLinecap="round" strokeLinejoin="round"
              markerEnd={edge.directed ? `url(#${paintId}-arrow-${arrowLevel})` : undefined}
              style={{ filter: active ? 'drop-shadow(0 0 3px #9bbff560)' : undefined }} />
            {freeEnd && <circle cx={freeEnd === 'target' ? target.x : source.x} cy={freeEnd === 'target' ? target.y : source.y} r={3 / view.zoom} fill={kind === 'outside' ? '#94a3b8' : '#93c5fd'} />}
            {indicator && !dragging && <circle data-edge-end-indicator cx={indicator.x} cy={indicator.y} r={7 / view.zoom} fill="#0b1220" stroke="#fbbf24" strokeWidth={2 / view.zoom} />}
            {dragging && gesture?.type === 'link' && <circle cx={gesture.end === 'source' ? source.x : target.x} cy={gesture.end === 'source' ? source.y : target.y} r={6 / view.zoom} fill="#34d399" />}
            {label && (incident !== false || active || hoverRelated || aiHighlighted || editing.session?.target.id === edge.edgeId) &&
              (edge.edgeContent?.trim() || rendered.aggregateEdgeIds || active || hoverRelated) && <g data-edge-label style={{ pointerEvents: 'all', cursor: 'pointer' }}>
              {Math.hypot(label.anchor.x - label.point.x, label.anchor.y - label.point.y) > Math.max(18, label.rect.height * .8) &&
                <line x1={label.anchor.x} y1={label.anchor.y} x2={label.point.x} y2={label.point.y} stroke="#7287a5" strokeOpacity=".5" strokeWidth="0.8" />}
              <rect className="canvas-edge-label-face" x={label.rect.x} y={label.rect.y} width={label.rect.width} height={label.rect.height} rx={6 * scale} fill="#0d1727" stroke={active ? '#9bbff580' : '#9bbff520'} />
              <foreignObject x={label.rect.x / scale} y={label.rect.y / scale} width={label.rect.width / scale} height={label.rect.height / scale} transform={scale === 1 ? undefined : `scale(${scale})`}>
                {rendered.aggregateEdgeIds || edge.membershipFor ? <div className="px-2 h-full overflow-hidden text-center text-slate-300"><CanvasTextPreview zoom={view.zoom * scale} textRole="edge" {...canvasTextMetrics('edge', view.zoom * scale)} center>{label.text}</CanvasTextPreview></div> :
                  <CanvasTextField target={{ kind: 'edge', id: edge.edgeId, field: 'edgeContent' }} value={edge.edgeContent} surface="canvas"
                    zoom={view.zoom * scale} fontSize={11} wrap maxLines={3}
                    className="px-2 h-full text-center text-[11px] leading-[22px] text-slate-300" placeholder="关系" onActivate={(ctrl) => selectByPointer('edge', edge.edgeId, ctrl)} />}
              </foreignObject>
            </g>}
          </g>;
        })}
        {/* Hit bands sit above every label, so the line you can see is always
            the line you can click. A label that covers another relation's path
            used to make that relation impossible to select in a dense cluster. */}
        {renderedEdges.map((rendered) => {
          const { edge } = rendered;
          const edgeSelected = isSelectedScope ? selectedScopeFocusId === edge.edgeId : (selectedEdgeId === edge.edgeId || multiIds.has(edge.edgeId));
          return <g key={`hit:${edge.edgeId}`} data-canvas-interactive data-hover-id={edge.edgeId} data-hover-kind="edge" data-edge-id={edge.edgeId}
            data-selected={edgeSelected} data-route-fallback={rendered.route.fallback || undefined}
            data-route-provisional={rendered.route.provisional || undefined}
            data-aggregate-count={rendered.aggregateEdgeIds?.length ?? 1}
            onPointerEnter={(event) => edgeMove(event, rendered)} onPointerMove={(event) => edgeMove(event, rendered)} onPointerLeave={scheduleDismiss}
            onPointerDown={(event) => edgeDown(event, rendered)}>
            <path data-edge-hit data-edge-hit-layer d={rendered.route.path} fill="none" stroke="transparent" strokeWidth={14 / view.zoom}
              style={{ pointerEvents: 'stroke', cursor: nearEnd?.edgeId === edge.edgeId ? 'crosshair' : 'pointer' }} />
          </g>;
        })}
        <PlanarSubgraphRelations endpointPaths={endpointPaths} renderedEdges={emptyRenderedEdges} blocks={baseModel.blocks} rootId={canvas.canvasId} rootName={canvas.canvasName} bounds={baseModel.bounds}
          relations={semanticScene.relations} neighborhoodFocus={activeNeighbor} selectedId={isSelectedScope ? (selectedScopeFocusId && semanticIndex.relations.has(selectedScopeFocusId) ? selectedScopeFocusId : null) : selectedRelationId} zoom={view.zoom} light={lightGrid} activeInk={edgeAccents.active}
          panning={panning2d}
          hoveredId={hoveredPlanarRelationId} related={hoverIncident} onHover={onPlanarRelationHover}
          visibleArea={relationViewport} occlusions={relationOcclusions} onOpen={onPlanarRelationOpen} onShiftFocus={onPlanarRelationShiftFocus} onExpand={onPlanarRelationExpand} onToggle={onPlanarRelationToggle} />
        {linkPreview && gesture?.type === 'link' && !gesture.edgeId && <path data-link-preview d={linkPreview.path} fill="none" stroke={gesture.snap ? edgeAccents.drag : edgeAccents.high} strokeWidth="2.5" strokeDasharray="6 4" markerEnd={gesture.directed ? `url(#${paintId}-arrow-${gesture.snap ? 'drag' : 'high'})` : undefined} />}
      </svg>
      {mounted.blocks.filter((block) => block.kind === 'node').map((block) => {
        const preselected = hover?.kind === 'node' && hover.id === block.id;
        const portsVisible = preselected || selectedIds.has(block.id) || gesture?.type === 'link';
        const connectionCount = connections.get(block.id) ?? 0;
        const level = connectionLevel(connectionCount);
        const pointSize = 8 / Math.max(view.zoom, .65);
        const titleLine = canvasTextMetrics('title', view.zoom).lineHeight;
        const paddingY = Math.min(8, Math.max(0, (block.rect.height - 2 - titleLine) / 2));
        const titleHeight = Math.min(block.rect.height - 2 - paddingY * 2,
          view.zoom < .55 ? titleLine : Math.max(nodeTitleHeights.get(block.id) ?? titleLine, titleLine));
        const nodeEntering = Boolean(planarNeighborTrans?.enteringNodeIds.has(block.id));
        const nodeLeaving = Boolean(planarNeighborTrans?.pruning && planarNeighborTrans.leavingNodeIds.has(block.id));
        return <div key={block.id} data-canvas-interactive data-node-id={block.id} data-hover-id={block.id} data-hover-kind="node"
          data-selected={isSelectedScope ? selectedScopeFocusId === block.id : selectedIds.has(block.id)} data-preselected={preselected} data-hover-related={hoveredEndpoints.has(block.id) || undefined}
          data-neighbor-focus={activeNeighbor === block.id || undefined}
          data-neighbor-entering={nodeEntering || undefined} data-neighbor-leaving={nodeLeaving || undefined}
          data-reading-neighbor={!isSelectedScope && neighborhood?.neighbors.has(block.id) || undefined}
          data-connection-count={connectionCount} data-connection-level={level}
          className="canvas-node absolute pointer-events-auto cursor-grab active:cursor-grabbing"
          style={{ '--node-accent': edgeAccents[level], left: block.rect.x, top: block.rect.y, width: block.rect.width, height: block.rect.height, zIndex: 110 + block.depth } as CSSProperties}
          onPointerDown={(event) => blockDown(event, block)} onDragStart={(event) => event.preventDefault()}
          onPointerEnter={(event) => showHover('node', block.id, event, block)} onPointerMove={(event) => { if (!gestureRef.current) showHover('node', block.id, event, block); }} onPointerLeave={scheduleDismiss}>
          {state.nodes[block.id]?.design && <span data-design-badge className="absolute -top-2 right-2 rounded border border-slate-600 bg-slate-900 px-1 text-[10px] leading-4 text-blue-200 pointer-events-none">{DESIGN_LABELS[state.nodes[block.id].design!.type]}</span>}
          <div className={`h-full px-3 overflow-hidden rounded-xl flex flex-col ${block.content ? '' : 'justify-center'}`} style={{ paddingTop: paddingY, paddingBottom: paddingY }}>
            <CanvasTextField target={{ kind: 'node', id: block.id, field: 'name' }} value={block.name} surface="canvas" multiline={false}
              zoom={view.zoom} fontSize={14} maxLines={view.zoom < .55 ? 1 : undefined} wrap
              style={{ height: titleHeight, flexShrink: 0 }}
              className="canvas-node-title" placeholder="未命名节点" onActivate={(ctrl) => selectByPointer('node', block.id, ctrl)} />
            {block.content && <CanvasTextField target={{ kind: 'node', id: block.id, field: 'content' }} value={block.content} surface="canvas"
              zoom={view.zoom} fontSize={12} wrap
              className="canvas-node-summary mt-1 flex-1 min-h-0" onActivate={(ctrl) => selectByPointer('node', block.id, ctrl)} />}
          </div>
          {neighborsMode && block.parentId !== canvas.canvasId && (
            <span className="canvas-neighbor-subtag pointer-events-none" aria-hidden="true">
              {nameOf(block.parentId).split(/[｜|]/)[0]?.trim() || nameOf(block.parentId)}
            </span>
          )}
          {Array.from(connectionPoints.get(block.id) ?? []).map(([key, point]) => <span key={key} aria-hidden="true" data-node-connection-point
            className="canvas-node-connection-point" style={{ left: point.x - block.rect.x - 1, top: point.y - block.rect.y - 1, width: pointSize, height: pointSize, opacity: point.opacity }} />)}
          {/* One handle: there is no side to pick, so four handles would only
              ask a question the app already answers. */}
          {(() => {
            const snapped = gesture?.type === 'link' && gesture.snap?.id === block.id;
            return <button type="button" data-canvas-interactive data-port-node={block.id} data-port-side="auto" aria-label={`从${block.name}拖出关系`}
              data-snapped={Boolean(snapped)} className={`canvas-node-port absolute rounded-full transition-opacity ${portsVisible ? 'opacity-100' : 'opacity-0'}`}
              style={{ left: block.rect.width / 2 - 1 - 6 / view.zoom, top: -1 - 6 / view.zoom, width: 12 / view.zoom, height: 12 / view.zoom, cursor: 'crosshair' }}
              onPointerDown={(event) => startEdge(event, block)} />;
          })()}
        </div>;
      })}
    </div>
    </>}
    {!(spatial ? semanticScene.nodeIds.size || semanticScene.groupIds.size > 1 : model.blocks.length) && <div className="canvas-empty-view" style={{ left: insets.left, right: insets.right, bottom: bottomInset }}>
      {hasAnyScope && natural.blocks.length > 0 ? <>
        <span role="status">当前范围内没有选中的对象</span>
        <button type="button" data-canvas-interactive onClick={() => {
          exitAllScopes();
          focusCanvas();
        }}>显示全部对象</button>
      </> : natural.blocks.length ? <>
        <span role="status">当前子图内容已收缩</span>
        <button type="button" data-canvas-interactive onClick={()=>setGroupExpanded(canvas.canvasId,true)}>展开根图内容</button>
      </> : <span role="status">右键创建节点，或从右侧拖入图文档</span>}
    </div>}
    {!spatial && isSelectedScope && planarExternalCapsules.length > 0 &&
      <SelectedExternalCapsules capsules={planarExternalCapsules} safeArea={safeArea} onAdd={addToSelectedScope} />}
    {!spatial && isSelectedScope && (planarEdgeJumpCards.length > 0 || planarJumpOrigin) &&
      <CanvasEdgeJumpArrows cards={planarEdgeJumpCards} onJump={handleEdgeJump}
        onHoverEdges={ids => setJumpHoveredEdges(ids?.length ? new Set(ids) : emptySelection)}
        returnAt={planarJumpOrigin ? { x: safeArea.x + safeArea.width / 2 - 56, y: safeArea.y + safeArea.height - 57 } : undefined}
        onReturn={planarJumpOrigin ? () => {
          smoothViewTo(planarJumpOrigin, true);
          setPlanarJumpOrigin(undefined);
          focusCanvas();
        } : undefined}/>}
    {!spatial && planarOffscreenArrows.length > 0 && <CanvasOffscreenArrows clusters={planarOffscreenArrows} onJump={ids => queueAiCameraMove(ids, false, true)} />}
    {hasAnyScope && <div className="canvas-scope-pill" data-canvas-scope-pill={scope} style={{ left: controlInsets.left + 12, right: controlInsets.right + 16, top: scopePillTop }}>
      <div ref={scopePillRef} className="canvas-scope-pill-inner" data-canvas-interactive onPointerDown={e => e.stopPropagation()}>
        <span className="canvas-scope-pill-label" title={neighborsOpen && activeNeighbor ? objectLabel(activeNeighbor) : undefined}>
          {selectedScope && neighborsOpen ? <>
            <strong>仅选中</strong> · {filterAnchors.size} 项
            <span className="canvas-scope-pill-sep" aria-hidden="true">›</span>
            <strong>仅邻域</strong>{activeNeighbor ? ` · ${objectLabel(activeNeighbor)}` : ''}
            {semanticScene.edges.length === 0 && <span className="canvas-scope-pill-hint">（当前选中范围内无相邻边）</span>}
          </> : neighborsOpen ? <>
            <strong>仅邻域</strong>{activeNeighbor ? ` · ${objectLabel(activeNeighbor)}` : ''}
          </> : <>
            <strong>仅选中</strong> · {filterAnchors.size} 项
          </>}
        </span>
        {neighborsOpen && (semanticScene.hiddenExternalNeighbors ?? 0) > 0 && (
          <button type="button" className="canvas-scope-pill-expand" data-neighbors-expand-all
            onClick={() => setNeighborsExpandedAll(true)}>
            已显示 {(semanticScene.totalExternalNeighbors ?? 0) - (semanticScene.hiddenExternalNeighbors ?? 0)}/{semanticScene.totalExternalNeighbors} 外邻 · 展开全部
          </button>
        )}
        {selectedScope && neighborsOpen && (
          <button type="button" className="canvas-scope-pill-exit" data-neighbors-return-selected
            aria-label="退回仅选中范围" title="退出仅邻域，返回仅选中范围（4）"
            onClick={() => { toggleNeighborsOpen(false); focusCanvas(); }}>
            退回仅选中
          </button>
        )}
        <button type="button" className="canvas-scope-pill-exit" aria-label="退出过滤，显示全部对象"
          title="退出所有过滤，显示全部对象"
          onClick={() => { exitAllScopes(); focusCanvas(); }}>
          <X size={12} aria-hidden="true" />显示全部
        </button>
      </div>
    </div>}
    {multiMode && <div className="absolute z-20 rounded border border-blue-400/30 bg-slate-950/80 px-3 py-1.5 text-xs text-blue-100 pointer-events-none" style={{ left: controlInsets.left + 12, top: hasAnyScope ? scopePillTop + 38 : 16 }}>多选 {multiIds.size} 项 · Ctrl 添加/取消 · Ctrl + 单击空白退出</div>}
    {scopeNotice && <div role="status" data-canvas-scope-notice className="canvas-scope-notice" style={{ left: insets.left, right: insets.right, bottom: bottomInset + 12 }}><span>{scopeNotice}</span></div>}
    {selectionNotice && <div role="status" data-canvas-selection-notice className="absolute top-24 z-30 max-w-sm rounded-lg border border-amber-300/30 bg-slate-950/95 px-3 py-2 text-xs text-amber-100" style={{ right: insets.right + 16 }}>{selectionNotice}</div>}
    {editing.error && <div role="alert" data-canvas-edit-error className="absolute top-16 z-30 max-w-sm rounded-lg border border-red-400/40 bg-slate-950/95 px-3 py-2 text-xs text-red-200" style={{ right: insets.right + 16 }}>{editing.error}</div>}
    {createPortal(<div ref={toolbarRef} data-canvas-interactive data-canvas-toolbar className="canvas-toolbar fixed top-4 z-[170] flex flex-wrap items-center justify-end gap-1 p-1"
      style={{ right: controlInsets.right + 16, width: 'max-content', maxWidth: `calc(100% - ${controlInsets.left + controlInsets.right + 32}px)` }}>
      {!multiMode && selected && (selected.kind === 'node' || selected.kind === 'edge') &&
        <button type="button" data-canvas-edit-selected={selected.id} aria-label="编辑选中对象" title="编辑选中对象"
          onClick={() => void openDetail(selected.kind, selected.id, visibleCenter(), true)}><Pencil size={16} aria-hidden="true" /></button>}
      <CanvasDisplayOptions
        activeView={activeView}
        onViewChange={next => { stopCameraFollow(canvas.canvasId); void switchView(next); }}
        neighborsActive={neighborsOpen}
        selectedScopeActive={selectedScope}
        canNeighbors={canNeighbors}
        neighborsDisabledReason={neighborsDisabledReason}
        canSelected={hasSelectedAnchor}
        onToggleNeighbors={() => { stopCameraFollow(canvas.canvasId); toggleNeighborsOpen(); }}
        onToggleSelected={() => { stopCameraFollow(canvas.canvasId); toggleSelectedScope(); }}
        aggregation={crossAggregation} onAggregation={toggleCrossAggregation}
        edges={[
          { id: 'cross', label: '跨子图边', key: 'X', shown: showCrossEdges, onChange: setShowCrossEdges },
          { id: 'internal', label: '子图内边', key: 'I', shown: showInternalEdges, onChange: setShowInternalEdges },
        ]} />
      <button type="button" aria-label="另存为画布" title="另存为画布" onClick={onSaveCanvas}><Save size={16} aria-hidden="true" /></button>
      <CanvasSearch state={state} canvas={canvas} onLocate={id => { void navigateTo(id, true, false, true); }} />
    </div>,document.body)}
    {granularityPanel && (semanticIndex.groupIds.has(granularityPanel)||semanticIndex.relations.has(granularityPanel)) &&
      <GranularityPanel id={granularityPanel} index={semanticIndex} settings={granularity} name={nameOf}
        style={{right:controlInsets.right+16}} onChoose={id=>{if(semanticIndex.relations.has(id))openRelation(id);else {setGranularityPanel(id);void clickItem('record',id,visibleCenter());}}}
        onGroup={(id,patch)=>changeGranularity(old=>updateGroup(old,id,patch))}
        onRelation={setRelation}
        onLocate={id=>{void navigateTo(id,true,false,true);}} onClose={()=>{setGranularityPanel(null);focusCanvas();}}/>}
    {details.map((item) => {
      const detail = detailFor(item); if (!detail) return null;
      const isSelected = Boolean(item.pinned);
      return <CanvasDetailPanel key={`${item.kind}:${item.id}`} detail={detail} position={panelPosition(item)} size={detailSize} selected={isSelected}
        maxWidth={viewportSize.width - (spatial ? insets.left + insets.right : 0) - 16} maxHeight={(item.manual?viewportSize.height:visibleHeight) - (spatial && !item.manual ? 72 : 16)}
        edge={item.kind === 'edge' ? state.edges.find((edge) => edge.edgeId === item.id) : undefined}
        designDetails={item.kind === 'node' && state.nodes[item.id]?.design ? <DesignDetails data={state.nodes[item.id].design!} endpointName={id => natural.membership.has(id) ? endpointName(id) : '当前画布外的关联内容'} onEdit={() => onAction({ type: 'editDesign', origin: 'canvas', id: item.id })} /> : undefined}
        nodeOptions={nodeOptions} endpointName={endpointName} onEdgeChange={(patch) => onUpdateEdge(item.id, patch)}
        dependencyLinks={item.kind==='node' && <NodeDependencyLinks nodeId={item.id} edges={state.edges} options={nodeOptions} onLocate={id=>{void navigateTo(id,true,true,true);}} />}
        onActivate={() => activateDetail(item)} onClose={() => { void editing.finish().then((saved) => { if (!saved) return; popupRequest.current++; setPopup(null); clearHover(); }); }}
        onMove={(position) => {
          const offset = attachDetail(item.kind, item.id, { x: position.x,
            y: Math.max(8,Math.min(viewportSize.height-Math.min(detailSize.height,viewportSize.height-16)-8,position.y)) }, view, item.edgeAnchor);
          setPopup((old) => old?.id === item.id && old.kind === item.kind ? { ...old, position: offset, manual: true, pinned: true } : old);
        }}
        onResize={(size) => { setPopup(old=>old?.id===item.id&&old.kind===item.kind?{...old,manual:true,pinned:true}:old);
          setDetailSize((old) => old.width === size.width && old.height === size.height ? old : size); }} onEnter={clearDismiss} onLeave={scheduleDismiss} />;
    })}
    {menu && <GraphContextMenu position={menu.position} items={menu.items} onClose={() => setMenu(null)} />}
  </div></CanvasEditingProvider></GraphAppearanceProvider>;
}
