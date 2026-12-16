import {useCallback,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type PointerEvent as ReactPointerEvent,type SyntheticEvent} from 'react';
import type {RenderBlock,RenderModel} from '../../v3/layout';
import type {Point,Rect} from '../../v3/types';
import {projectedEdgeEndpoints,type GranularityIndex,type GranularityProjection,type ObservationScope} from '../canvasGranularity';
import type {EndpointPaths} from '../neighborhoodPaths';
import {EdgePathLabels} from './EdgePathLabels';
import {CanvasOffscreenArrows} from './CanvasOffscreenArrows';
import {CanvasEdgeJumpArrows} from './CanvasEdgeJumpArrows';
import {SelectedExternalCapsules,type PositionedExternalCapsule} from './SelectedExternalCapsules';
import type {ExternalExpansionGroup} from '../selectedExternalLinks';
import {computeEdgeJumpArrows} from '../edgeJumpArrows';
import {buildSpatialWorld,spatialAnchor,spatialLines,type SpatialLine,type SpatialMode,type SpatialWorld} from '../granularSpatialGeometry';
import {createSpatialProjection,DEFAULT_SPATIAL_CAMERA,orbitSpatialCamera,panSpatialCamera,rollGlobeCamera,shiftSpatialCameraScreen,SPHERE_PITCH_BOUNDS,zoomSpatialCamera,type SpatialCamera} from '../spatialProjection';
import {asCameraPoint,computeOffscreenArrows,faceSpherePoint,fitSpatialScene,frameSpatialTargets,interpolateSpatialCamera,isSpatialTargetsComfortable,pointInRect,safeViewportRect,transferToSpatialCamera,type TransferFrame} from '../canvasFraming';
import type {WorldPoint} from '../spatialGeometry/layout.mjs';
import {useSpatialPointer,type LinkHandle,type SpatialEditActions} from '../useSpatialPointer';
import {useCameraTransition} from '../useCameraTransition';
import {fitNeighborCamera} from '../neighborCamera';
import {findVisiblePath} from '../spatialPath';
import {SpatialPathPanel} from './SpatialPathPanel';
import {pickSphericalLine,platformCorners as corners,prepareSpatialInk,projectSpatialInk} from '../projectSpatialInk';
import {batchOrbitInk,openOrbitArrow,showsOrbitArrow} from '../batchOrbitInk';
import {planSpatialInformationRefresh} from '../spatialInformationRefresh';
import {estimateCaptionWidth,placeClusterBadge,prepareCrossSubgraphCues,projectCrossSubgraphCues} from '../crossSubgraphCues';
import {darkEdgeAccents,lightEdgeAccents,useGraphAppearance} from '../graphAppearance';
import {createCaptionMeasurer,placePlatformTitle,type PlatformTitlePlacement} from '../spatialGeometry/shellTitles';
import {computeDeckVisuals,type DeckVisualGeometry} from '../spatialGeometry/deckVisuals';
import {labelOnPolyline,polylineLabel} from '../spatialGeometry/polylineLabel';
import {relationLabelBounds} from '../planarRelationLabel';
import {RectangleIndex} from '../../v3/rectangleIndex';
import {localNebulaLayout} from '../spatialGeometry/localNebulaLayout';
import {sphereAnchor} from '../spatialGeometry/sphericalBundles';
import {projectSphericalFrames,smoothCurveSvg} from '../spatialGeometry/sphericalFrameInk';
import {length,origin,scale,subtract} from '../spatialGeometry/worldVectors';
import './granular-spatial.css';

export interface SpatialViewFrame extends TransferFrame {
  neighborhood?: {
    canvasId: string;
    focus: string;
    nodes: SpatialWorld['nodes'];
    camera: SpatialCamera;
    center: WorldPoint;
    keepOrientationUntil: number;
  };
}
export interface SpatialFocusRequest {
  id?: string;
  ids?: readonly string[];
  sequence: number;
  fit?: boolean;
  animate?: boolean;
  unocclude?: boolean;
  preserveZoom?: boolean;
  selectReadableCluster?: boolean;
  camera?: SpatialCamera;
  anchorUV?: { u: number; v: number };
  preferredZoom?: number;
  onSettled?: (camera: SpatialCamera) => void;
}
export interface SpatialCameraReport {
  mode: SpatialMode;
  camera: SpatialCamera;
  fitZoom: number;
  interrupt: () => void;
  setFlatten: (amount: number) => void;
  anchorId?: string;
  worldAnchor?: WorldPoint;
  isTargetInView: (id: string) => boolean;
  isTargetsComfortable: (ids: readonly string[]) => boolean;
  isOriginVisible: (anchorId?: string, worldPoint?: WorldPoint, zoom?: number, zoomOnly?: boolean, overrideCamera?: SpatialCamera) => boolean;
}
export interface GranularSpatialProps extends Pick<SpatialEditActions,'onBeginMove'|'onMoveBlock'|'onConnect'|'onReconnect'> {
  size:{width:number;height:number};
  preparedLines?:SpatialLine[];
  natural:RenderModel; index:GranularityIndex; scene:GranularityProjection; mode:SpatialMode; scope?:ObservationScope; canvasId:string;canvasName?:string;
  projectedIndex?:GranularityIndex;occlusions?:readonly Rect[];
  endpointPaths?:ReadonlyMap<string,EndpointPaths>;
  selectedId:string|null;selectedIds:ReadonlySet<string>;lightGrid:boolean;
  aiTargets?:ReadonlySet<string>;aiTargetsActive?:boolean;hoveredId?:string|null;
  neighborhoodFocus?:string|null;scopeFocusId?:string|null;
  manualSelectedIds?:ReadonlySet<string>;transferIds:readonly string[];editorOpen?:boolean;
  insets?:{left:number;right:number;bottom:number};initialFrame?:SpatialViewFrame|null;
  onFrame?:(frame:SpatialViewFrame)=>void;
  onCameraReport?:(report:SpatialCameraReport)=>void;
  onUserCameraMove?:(camera:SpatialCamera)=>void;
  onJumpAiTargets?:(ids:readonly string[])=>void;
  onEdgeJump?:(targetId:string)=>void;
  onShiftFocus?:(id:string,client:Point)=>void;
  externalLinks?:readonly ExternalExpansionGroup[];
  onAddToSelection?:(ids:readonly string[])=>void;
  focusRequest?:SpatialFocusRequest|null;
  nameOf?:(id:string)=>string;
  onSelect:(id:string|null,toggle?:boolean,client?:Point,altKey?:boolean)=>void;
  onToggle:(id:string)=>void;onExpandRelation?:(id:string)=>void;onContextMenu?:(id:string|null,client:Point,world?:Point,region?:RenderBlock)=>void;
  onHoverObject?:(id:string|null,event:ReactPointerEvent)=>void;onLeaveObject?:()=>void;
}

const groupCaption=(name:string)=>name.length>24?name.slice(0,23)+'…':name;
const sphereChapterCaption=(name:string,expanded:boolean)=>{
  if(expanded)return groupCaption(name);
  const head=name.split(/[｜|]/)[0]?.trim()||name;
  return head.length>12?head.slice(0,11)+'…':head;
};
const nodeCaption=(name:string)=>name.length>18?name.slice(0,17)+'…':name;
const round1=(v:number)=>Math.round(v*10)/10;
const svgPath=(points:readonly Point[])=>'M'+points.map(p=>round1(p.x)+','+round1(p.y)).join(' L');
function svgBezierPath(segs:readonly [Point,Point,Point,Point][]){
  if(!segs.length)return '';
  let d=`M${round1(segs[0][0].x)},${round1(segs[0][0].y)}`;
  for(const [,c1,c2,p3] of segs){
    d+=` C${round1(c1.x)},${round1(c1.y)} ${round1(c2.x)},${round1(c2.y)} ${round1(p3.x)},${round1(p3.y)}`;
  }
  return d;
}
function nodeCoreRadius(level:'low'|'medium'|'high'|undefined,selected:boolean,nebula=false){
  if(nebula){
    const base=level==='high'?8.8:level==='medium'?7.5:6.4;
    return selected?base+1.4:base;
  }
  const base=level==='high'?5:level==='medium'?4.3:3.6;
  return selected?base+1:base;
}
function recenterNebulaWorld(world:SpatialWorld,offset:WorldPoint):SpatialWorld{
  const nodes=world.shape.nodes.map(n=>({...n,p:subtract(n.p,offset)}));
  const groups=world.shape.groups.map(g=>({...g,center:subtract(g.center,offset)}));
  return {
    ...world,
    nebulaCenter:origin,
    shape:{...world.shape,nodes,groups},
    nodes:new Map(nodes.map(n=>[n.id,n])),
    groups:new Map(groups.map(g=>[g.id,g])),
  };
}
function mergeTransitionWorld(
  prevWorld:SpatialWorld,
  nextWorld:SpatialWorld,
  leavingNodeIds:ReadonlySet<string>,
):SpatialWorld{
  const nodes=[...nextWorld.shape.nodes];
  for(const id of leavingNodeIds){
    const oldNode=prevWorld.nodes.get(id);
    if(oldNode&&!nextWorld.nodes.has(id))nodes.push(oldNode);
  }
  return {
    ...nextWorld,
    shape:{...nextWorld.shape,nodes},
    nodes:new Map(nodes.map(n=>[n.id,n])),
  };
}
function mergeTransitionScene(
  prevScene:GranularityProjection,
  nextScene:GranularityProjection,
  leavingNodeIds:ReadonlySet<string>,
  leavingEdgeIds:ReadonlySet<string>,
):GranularityProjection{
  const nodeIds=new Set(nextScene.nodeIds);
  for(const id of leavingNodeIds)nodeIds.add(id);
  const edgeIds=new Set(nextScene.edges.map(e=>e.edgeId));
  const edges=[...nextScene.edges];
  for(const e of prevScene.edges){
    if(leavingEdgeIds.has(e.edgeId)&&!edgeIds.has(e.edgeId)){
      edges.push(e);
      edgeIds.add(e.edgeId);
    }
  }
  return {...nextScene,nodeIds,edges};
}
function middle(points:WorldPoint[]):WorldPoint{
  const i=(points.length-1)>>1,a=points[i],b=points[points.length>>1];
  return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,z:(a.z+b.z)/2};
}
function nearestPolylineRatio(points:readonly Point[],target:Point){
  if(points.length<2)return 0.5;
  const lengths=[0];
  for(let i=1;i<points.length;i++)lengths.push(lengths[i-1]+Math.hypot(points[i].x-points[i-1].x,points[i].y-points[i-1].y));
  const full=lengths[lengths.length-1];
  if(full<1)return 0.5;
  let bestDist=Infinity,bestRatio=0.5;
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],dx=b.x-a.x,dy=b.y-a.y;
    const len2=dx*dx+dy*dy||1;
    const t=Math.max(0,Math.min(1,((target.x-a.x)*dx+(target.y-a.y)*dy)/len2));
    const px=a.x+t*dx,py=a.y+t*dy;
    const d=Math.hypot(target.x-px,target.y-py);
    if(d<bestDist){bestDist=d;bestRatio=(lengths[i-1]+t*(lengths[i]-lengths[i-1]))/full;}
  }
  return bestRatio;
}
function samplePolylineAt(points:readonly Point[],ratio:number){
  if(points.length<2)return undefined;
  const lengths=[0];
  for(let i=1;i<points.length;i++)lengths.push(lengths[i-1]+Math.hypot(points[i].x-points[i-1].x,points[i].y-points[i-1].y));
  const full=lengths[lengths.length-1];
  if(full<12)return undefined;
  const distance=full*Math.max(0.08,Math.min(0.92,ratio));
  const idx=lengths.findIndex(l=>l>=distance);
  const i=idx>0?idx:points.length-1;
  const a=points[i-1],b=points[i],dx=b.x-a.x,dy=b.y-a.y;
  const segLen=lengths[i]-lengths[i-1]||1;
  const t=(distance-lengths[i-1])/segLen;
  return {x:a.x+t*dx,y:a.y+t*dy,angle:((Math.atan2(dy,dx)*180/Math.PI+270)%180)-90};
}
export function fitWorld(world:SpatialWorld,width:number,height:number,scene?:GranularityProjection){
  return fitSpatialScene(world,scene,width,height);
}
interface StoredSpatialCamera extends SpatialCamera {
  layerGap?: number;
}
const savedCameras=new Map<string,StoredSpatialCamera>();
function loadCamera(key:string,mode:SpatialMode,currentLayerGap?:number,spacing?:number):SpatialCamera|undefined{
  const resolve=(cam:StoredSpatialCamera|null|undefined):SpatialCamera|undefined=>{
    const [minPitch,maxPitch]=mode==='sphere'?SPHERE_PITCH_BOUNDS:[0.14,Math.PI/2];
    if(!cam||!cam.target||!(cam.zoom>0&&cam.zoom<=8)||cam.pitch<minPitch||cam.pitch>Math.PI/2||
      ![cam.zoom,cam.pitch,cam.yaw,cam.target.x,cam.target.y,cam.target.z].every(Number.isFinite))return undefined;
    if(currentLayerGap&&currentLayerGap>0){
      const prevGap=cam.layerGap&&Number.isFinite(cam.layerGap)&&cam.layerGap>0
        ?cam.layerGap
        :spacing&&spacing>0?spacing*2:undefined;
      if(prevGap&&Math.abs(prevGap-currentLayerGap)/prevGap>0.01){
        return {target:{x:cam.target.x,y:cam.target.y*(currentLayerGap/prevGap),z:cam.target.z},yaw:cam.yaw,pitch:cam.pitch,zoom:cam.zoom};
      }
    }
    return {target:cam.target,yaw:cam.yaw,pitch:Math.min(cam.pitch,maxPitch),zoom:cam.zoom};
  };
  const known=resolve(savedCameras.get(key));
  if(known)return known;
  try{
    return resolve(JSON.parse(localStorage.getItem(key)??'null') as StoredSpatialCamera|null);
  }catch{ /* A session camera still works in storage-limited windows. */ }
  return undefined;
}
function objectId(target:EventTarget|null){return target instanceof Element?target.closest('[data-space-object]')?.getAttribute('data-space-object')??null:null;}

// Ports paint above edge hit bands, while nodes still paint above ports.
// Mirror only transient CSS state across the two SVG groups without running
// projection or rendering the whole scene on every hover transition.
function matchPortHighlight(event:SyntheticEvent<SVGSVGElement>){
  if(!(event.target instanceof Element))return;
  const owner=event.target.closest<SVGGElement>('[data-port-line],[data-port-endpoints],[data-spatial-relation-expand]');
  if(!owner)return;
  const related=(event.nativeEvent as MouseEvent|FocusEvent).relatedTarget;
  if(related instanceof Node&&owner.contains(related))return;
  const focus=event.type==='focus'||event.type==='blur',on=event.type==='focus'||event.type==='pointerover';
  if(focus&&on&&!owner.matches(':focus-visible'))return;
  const id=owner.dataset.spaceObject!;
  for(const peer of ['data-port-line','data-port-endpoints','data-spatial-relation-expand']){
    if(!owner.hasAttribute(peer))event.currentTarget.querySelector('['+peer+'='+CSS.escape(id)+']')?.toggleAttribute(focus?'data-peer-focus':'data-peer-hover',on);
  }
}

export function GranularSpatialCanvas(props:GranularSpatialProps){
  return <SpatialScene key={JSON.stringify([props.canvasId,props.mode])} {...props}/>;
}
function SpatialScene(props:GranularSpatialProps){
  const {natural,scene:propScene,mode,selectedId,selectedIds}=props;
  const index=props.projectedIndex??props.index;
  // Both Layered 3D and Sphere 3D share the unified compact subgraph-clustered 3D nebula in Neighbors mode (7A).
  const isNebula=props.scope==='neighbors'&&Boolean(props.neighborhoodFocus);
  const isSelectedScope=props.scope==='selected';
  const svg=useRef<SVGSVGElement>(null);
  const paintId=useId().replace(/:/g,'');
  const appearance=useGraphAppearance();
  const palette=props.lightGrid?lightEdgeAccents:darkEdgeAccents;
  const sphereFrameAccent=props.lightGrid?'#2e6699':'#7ec2ff';
  // The SVG fills the observed parent. Use that same size from the first
  // render instead of mounting the new scene once at zero and measuring again.
  const {size}=props;
  const dragLockedGapRef=useRef<number|undefined>(undefined);
  const naturalWorld=useMemo(()=>buildSpatialWorld(
    natural,props.index,mode,props.canvasName??'画布',
    dragLockedGapRef.current?{fixedLayerGap:dragLockedGapRef.current}:undefined,
  ),[natural,props.index,mode,props.canvasName]);
  const worldGapRef=useRef(naturalWorld.shape.layerGap);
  worldGapRef.current=naturalWorld.shape.layerGap;
  // Detect a single sole wrapper container directly under root (e.g. a master topic card)
  // so its child chapters act as the primary visual territories on the hollow sphere.
  const soleWrapperId=useMemo(()=>{
    if(naturalWorld.shape.surface)return naturalWorld.shape.surface.soleWrapperId;
    const rootChildren=index.children.get(index.rootId)??[];
    if(rootChildren.length!==1)return undefined;
    const only=rootChildren[0];
    if(!index.groupIds.has(only))return undefined;
    return (index.children.get(only)??[]).some(id=>index.groupIds.has(id))?only:undefined;
  },[index,naturalWorld.shape.surface]);
  const primaryChapters=useMemo(()=>{
    const container=soleWrapperId??index.rootId;
    const ids=(index.children.get(container)??[]).filter(id=>index.groupIds.has(id))
      .sort((a,b)=>(naturalWorld.groups.get(a)?.name??a).localeCompare(naturalWorld.groups.get(b)?.name??b,'zh-Hans-CN'));
    return new Map(ids.map(id=>[id,sphereFrameAccent]));
  },[index,soleWrapperId,naturalWorld.groups,sphereFrameAccent]);
  const left=props.insets?.left??0,top=40;
  const width=Math.max(1,size.width-left-(props.insets?.right??0)),height=Math.max(1,size.height-top-(props.insets?.bottom??0));
  const safeArea=useMemo(()=>safeViewportRect(size,{left:props.insets?.left??0,right:props.insets?.right??0},props.insets?.bottom??0),
    [size,props.insets?.left,props.insets?.right,props.insets?.bottom]);
  const visibleGroupIds=useMemo(()=>{
    if(props.scope!=='neighbors')return undefined;
    // Shell-free compact 3D nebula shared by Layered 3D & Sphere 3D Neighbors mode (7A).
    return new Set<string>();
  },[props.scope]);
  const key='qixue:granular-camera:'+JSON.stringify([props.canvasId,mode]);
  const [storedCamera]=useState(()=>loadCamera(key,mode,mode==='layered'?naturalWorld.shape.layerGap:undefined,naturalWorld.shape.spacing));
  const savedAllCameraRef=useRef(storedCamera);
  const cameraOnLastFrame=useRef({...storedCamera??DEFAULT_SPATIAL_CAMERA,
    yaw:props.initialFrame?.yaw??storedCamera?.yaw??DEFAULT_SPATIAL_CAMERA.yaw});
  const [manual,applyCamera]=useState<SpatialCamera|undefined>(()=>props.initialFrame||isNebula?undefined:storedCamera);
  const entryYaw=useMemo(()=>isNebula?cameraOnLastFrame.current.yaw:0,[isNebula,props.neighborhoodFocus]);
  const fullWorldFit=useMemo(()=>fitSpatialScene(naturalWorld,undefined,width,height),[naturalWorld,width,height]);
  const baseNebulaWorld=useMemo(()=>{
    if(isNebula&&visibleGroupIds&&props.neighborhoodFocus){
      return localNebulaLayout(naturalWorld,index,propScene,props.neighborhoodFocus,visibleGroupIds,entryYaw);
    }
    return naturalWorld;
  },[isNebula,visibleGroupIds,props.neighborhoodFocus,naturalWorld,index,propScene,entryYaw]);
  interface NebulaTransitionState {
    focus:string;
    sourceScene:GranularityProjection;
    scene:GranularityProjection;
    world:SpatialWorld;
    targetWorld:SpatialWorld;
    targetCenter:WorldPoint;
    enteringNodeIds:ReadonlySet<string>;
    enteringEdgeIds:ReadonlySet<string>;
    leavingNodeIds:ReadonlySet<string>;
    leavingEdgeIds:ReadonlySet<string>;
    pruning:boolean;
    token:number;
  }
  const [nebulaTransition,setNebulaTransition]=useState<NebulaTransitionState|null>(null);
  // The two modes have different full layouts. Reuse the visible local cluster,
  // not a new solution seeded from the other mode's full graph.
  const [arrival]=useState(()=>{
    const old=props.initialFrame?.neighborhood;
    if(!isNebula||!old||old.canvasId!==props.canvasId||old.focus!==props.neighborhoodFocus||
      !baseNebulaWorld.shape.nodes.every(n=>old.nodes.has(n.id)))return;
    const nodes=baseNebulaWorld.shape.nodes.map(n=>({...n,p:subtract(old.nodes.get(n.id)!.p,old.center)}));
    const world={...baseNebulaWorld,shape:{...baseNebulaWorld.shape,nodes},nodes:new Map(nodes.map(n=>[n.id,n]))};
    // No horizontal decks are present here. The shared cluster can be
    // inspected from below in either mode without snapping to the horizon.
    const camera={...old.camera,target:subtract(old.camera.target,asCameraPoint(old.center))};
    return {world,camera,focus:old.focus,keepOrientationUntil:old.keepOrientationUntil};
  });
  const [settledNebula,setSettledNebula]=useState<{focus:string;scene:GranularityProjection;world:SpatialWorld}|null>(
    ()=>arrival?{focus:arrival.focus,scene:propScene,world:arrival.world}:null);
  const nebulaTransToken=useRef(0);
  const nebulaTransMetaRef=useRef<{focus:string;sourceScene:GranularityProjection;world:SpatialWorld;targetCenter:WorldPoint}|null>(null);
  const nebulaMoveDelayTimer=useRef<number>();
  const nebulaPruneTimer=useRef<number>();
  const nebulaInterruptPruneRef=useRef<(()=>void)|null>(null);
  const nebulaInterruptFinalizeRef=useRef<(()=>void)|null>(null);
  const liveNebulaSnapshotRef=useRef<{focus:string;world:SpatialWorld;scene:GranularityProjection}|null>(null);
  const transitionMatchesScene=Boolean(
    isNebula&&nebulaTransition&&nebulaTransition.focus===props.neighborhoodFocus&&nebulaTransition.sourceScene===propScene,
  );
  const transitionStaleSameFocus=Boolean(
    isNebula&&nebulaTransition&&nebulaTransition.focus===props.neighborhoodFocus&&nebulaTransition.sourceScene!==propScene,
  );
  const activeTransition=transitionMatchesScene?nebulaTransition:null;
  const scene=activeTransition?activeTransition.scene:propScene;
  const world=useMemo(()=>{
    if(activeTransition)return activeTransition.world;
    if(transitionStaleSameFocus&&nebulaTransition){
      // Selection closure tightened or scene changed mid-transition: synchronously strip out-of-bounds
      // nodes BEFORE paint while keeping surviving nodes at their live transition positions (P1-2).
      const allPresent=[...propScene.nodeIds].every(id=>nebulaTransition.world.nodes.has(id));
      if(allPresent){
        const keptNodes=nebulaTransition.world.shape.nodes.filter(n=>propScene.nodeIds.has(n.id));
        return {
          ...nebulaTransition.world,
          shape:{...nebulaTransition.world.shape,nodes:keptNodes},
          nodes:new Map(keptNodes.map(n=>[n.id,n])),
        };
      }
      return baseNebulaWorld;
    }
    return isNebula&&settledNebula&&settledNebula.focus===props.neighborhoodFocus&&settledNebula.scene===propScene
      ?settledNebula.world
      :baseNebulaWorld;
  },[activeTransition,transitionStaleSameFocus,nebulaTransition,propScene,baseNebulaWorld,isNebula,settledNebula,props.neighborhoodFocus]);
  const globe=world.shape.surface;
  const [dragging,setDragging]=useState(false);
  const [wheelZooming,setWheelZooming]=useState(false);
  const [inertiaActive,setInertiaActive]=useState(false);
  const wheelEnd=useRef<number>();
  const {animate,cancel:cancelMotion,animating:cameraAnimating}=useCameraTransition();
  const [flatten,applyFlatten]=useState(0);
  const inMotion=dragging||wheelZooming||cameraAnimating||inertiaActive||flatten>0;
  const inkSize=scene.nodeIds.size+scene.edges.length+scene.relations.length;
  const denseGlobe=Boolean(globe&&inkSize>=2700);
  const progressiveInk=Boolean(globe&&inkSize>=1200);
  const [restoredInk,setRestoredInk]=useState<{scene:GranularityProjection;count:number}>();
  const restored=restoredInk?.scene===scene?restoredInk.count:0;
  const refiningInk=progressiveInk&&!inMotion&&restored<=inkSize;
  useEffect(()=>{
    if(!progressiveInk)return;
    if(inMotion){setRestoredInk(undefined);return;}
    // Restore SVG hit bands and gradients over several frames on dense graphs.
    // Until each part is restored, its batched ink stays in the same position.
    let drawn=0,frame:number;
    const reveal=()=>{
      drawn=drawn===inkSize?inkSize+1:Math.min(drawn+112,inkSize);
      setRestoredInk({scene,count:drawn});
      if(drawn<=inkSize)frame=requestAnimationFrame(reveal);
    };
    frame=requestAnimationFrame(reveal);
    return ()=>cancelAnimationFrame(frame);
  },[progressiveInk,inMotion,scene,inkSize]);
  const captions=useMemo(()=>({
    group:createCaptionMeasurer('600 12px system-ui, sans-serif'),
    node:createCaptionMeasurer('12px system-ui, sans-serif'),
  }),[]);
  const lines=useMemo(()=>props.preparedLines??spatialLines(world,index,scene,props.scope??'all'),
    [world,index,scene,props.scope,props.preparedLines]);
  const nodePaint=useMemo(()=>new Map([...index.nodeIds].map(id=>[id,appearance(id,'node',props.lightGrid)])),
    [index.nodeIds,appearance,props.lightGrid]);
  const groupPaint=useMemo(()=>new Map([...index.groupIds].map(id=>{
    const resolved=appearance(id,id===index.rootId?'root':undefined,props.lightGrid);
    if(mode==='sphere'&&id!==index.rootId&&resolved.kind!=='document'){
      return [id,sphereFrameAccent];
    }
    return [id,resolved.accent];
  })),[index,appearance,props.lightGrid,mode,sphereFrameAccent]);
  const nodeAccent=useCallback((id:string)=>nodePaint.get(id)?.accent??palette.neutral,[nodePaint,palette.neutral]);
  const linePaint=useMemo(()=>new Map(lines.map((line,i)=>{
    const pair=index.relations.get(line.id),edge=index.edgesById.get(line.id);
    const sourceId=pair?.sourceSubgraphId??line.displayIds?.[0]??edge?.sourceNodeId;
    const targetId=pair?.targetSubgraphId??line.displayIds?.[1]??edge?.targetNodeId;
    const color=(id:string|undefined)=>id?(nodePaint.get(id)?.accent??groupPaint.get(id)):undefined;
    const source=color(sourceId)??palette.neutral;
    const target=color(targetId)??palette.neutral;
    return [line.id,{source,target,gradientId:paintId+'-line-'+i}];
  })),[index,lines,groupPaint,nodePaint,palette,paintId]);
  const lineById=useMemo(()=>new Map(lines.map(l=>[l.id,l])),[lines]);
  const anchors=useCallback((id:string|null|undefined)=>{
    if(!id)return undefined;
    const obj=spatialAnchor(world,id);
    if(obj)return obj;
    const line=lineById.get(id);
    if(line)return middle(line.points);
    // A fully opened relation has no remaining aggregate line. Its group
    // centers still provide a stable focus for a transfer or locate action.
    const relation=index.relations.get(id),edge=index.edgesById.get(id);
    const ends=relation?[relation.sourceSubgraphId,relation.targetSubgraphId]:edge?projectedEdgeEndpoints(scene,edge):[];
    const source=ends[0]?sphereAnchor(world,ends[0]):undefined;
    const target=ends[1]?sphereAnchor(world,ends[1]):undefined;
    return source&&target?middle([source,target]):source??target;
  },[world,lineById,index,scene]);
  const fit=useMemo(()=>globe&&!isSelectedScope?fullWorldFit:fitSpatialScene(world,scene,width,height,undefined,visibleGroupIds),
    [world,scene,width,height,globe,isSelectedScope,fullWorldFit,visibleGroupIds]);
  const userCameraMoveRef=useRef(props.onUserCameraMove);userCameraMoveRef.current=props.onUserCameraMove;
  // Tilt the outgoing decks towards the page without overwriting the user's camera.
  const pose=manual??fit;
  const camera=useMemo(()=>{
    if(!flatten)return pose;
    const flat=interpolateSpatialCamera(pose,{...pose,yaw:0,pitch:Math.PI/2},flatten);
    const focus=props.transferIds.length===1?anchors(props.transferIds[0]):undefined;
    if(!focus)return flat;
    const position=asCameraPoint(focus);
    const before=createSpatialProjection(pose,{width,height}).point(position);
    if(!pointInRect({x:before.x+left,y:before.y+top},safeArea,6))return flat;
    const after=createSpatialProjection(flat,{width,height}).point(position);
    return shiftSpatialCameraScreen(flat,before.x-after.x,before.y-after.y);
  },[pose,flatten,props.transferIds,anchors,width,height,left,safeArea]);
  const keepOrientationUntil=useRef(arrival?.keepOrientationUntil??0);
  const ref=useRef(camera);
  const setFlatten=useCallback((amount:number)=>{
    // Interruption should hand the pointer the exact pose it just saw,
    // including any partial tilt, instead of restoring the pre-switch pose.
    if(amount===0)applyCamera(ref.current);
    applyFlatten(amount);
  },[]);
  const pendingCamRef=useRef<{cam:SpatialCamera;byUser:boolean}|null>(null);
  const camRafRef=useRef<number|null>(null);
  if(!pendingCamRef.current)ref.current=camera;
  const flushPendingCamera=useCallback(()=>{
    if(camRafRef.current!==null){cancelAnimationFrame(camRafRef.current);camRafRef.current=null;}
    const pending=pendingCamRef.current;
    if(!pending)return;
    pendingCamRef.current=null;
    ref.current=pending.cam;
    applyCamera(pending.cam);
    if(pending.byUser)userCameraMoveRef.current?.(pending.cam);
  },[]);
  const globeVelRef=useRef<{vx:number;vy:number;t:number}>({vx:0,vy:0,t:0});
  const inertiaRafRef=useRef<number|null>(null);
  const stopInertia=useCallback(()=>{
    if(inertiaRafRef.current!==null){
      cancelAnimationFrame(inertiaRafRef.current);
      inertiaRafRef.current=null;
      setInertiaActive(false);
    }
    globeVelRef.current={vx:0,vy:0,t:0};
  },[]);
  useEffect(()=>()=>{
    if(camRafRef.current!==null)cancelAnimationFrame(camRafRef.current);
    if(inertiaRafRef.current!==null)cancelAnimationFrame(inertiaRafRef.current);
    window.clearTimeout(wheelEnd.current);
    window.clearTimeout(nebulaMoveDelayTimer.current);
    window.clearTimeout(nebulaPruneTimer.current);
  },[]);
  const interrupt=useCallback(()=>{
    stopInertia();
    flushPendingCamera();
    cancelMotion();
    window.clearTimeout(nebulaMoveDelayTimer.current);
    nebulaInterruptPruneRef.current?.();
  },[stopInertia,flushPendingCamera,cancelMotion]);
  const setManual=useCallback((next:Parameters<typeof applyCamera>[0],byUser=false,coalesce=false)=>{
    cancelMotion();
    if(byUser)keepOrientationUntil.current=performance.now()+1800;
    const base=pendingCamRef.current?.cam??ref.current;
    const resolved=typeof next==='function'?next(base):next;
    if(!resolved){
      if(camRafRef.current!==null){cancelAnimationFrame(camRafRef.current);camRafRef.current=null;}
      pendingCamRef.current=null;
      applyCamera(undefined);
      return;
    }
    ref.current=resolved;
    if(coalesce){
      pendingCamRef.current={cam:resolved,byUser:Boolean(byUser||pendingCamRef.current?.byUser)};
      if(camRafRef.current===null){
        camRafRef.current=requestAnimationFrame(()=>{
          camRafRef.current=null;
          flushPendingCamera();
        });
      }
      return;
    }
    if(camRafRef.current!==null){cancelAnimationFrame(camRafRef.current);camRafRef.current=null;}
    pendingCamRef.current=null;
    applyCamera(resolved);
    if(byUser)userCameraMoveRef.current?.(resolved);
  },[cancelMotion,flushPendingCamera]);
  const moveCameraTo=useCallback((
    targetCam:SpatialCamera,
    animated=true,
    onSettled?:(cam:SpatialCamera)=>void,
    duration=300,
    easing:'smoothstep'|'easeOut'='smoothstep',
  )=>{
    if(camRafRef.current!==null){cancelAnimationFrame(camRafRef.current);camRafRef.current=null;}
    pendingCamRef.current=null;
    if(!animated){
      cancelMotion();
      ref.current=targetCam;
      applyCamera(targetCam);
      onSettled?.(targetCam);
      return;
    }
    const start=ref.current;
    const samePose=Math.abs(start.zoom-targetCam.zoom)<1e-4&&Math.abs(start.yaw-targetCam.yaw)<1e-4&&
      Math.abs(start.pitch-targetCam.pitch)<1e-4&&Math.hypot(start.target.x-targetCam.target.x,
      start.target.y-targetCam.target.y,start.target.z-targetCam.target.z)<0.5;
    if(samePose){
      cancelMotion();
      ref.current=targetCam;
      applyCamera(targetCam);
      onSettled?.(targetCam);
      return;
    }
    animate(t=>{
      const next=interpolateSpatialCamera(start,targetCam,t,mode==='sphere'&&!isNebula);
      ref.current=next;
      applyCamera(next);
      if(t>=1)onSettled?.(next);
    },duration,easing);
  },[animate,cancelMotion,mode,isNebula]);
  const manualSelection=props.manualSelectedIds??selectedIds;
  // Separate actual user selection from AI targets so AI highlights never masquerade as data-selected.
  const manualSelected=useMemo(()=>new Set(selectedId?[...manualSelection,selectedId]:manualSelection),[selectedId,manualSelection]);
  const selected=useMemo(()=>new Set(selectedId?[...selectedIds,selectedId]:selectedIds),[selectedId,selectedIds]);
  const visualSelected=useMemo(()=>isSelectedScope?new Set(props.scopeFocusId?[props.scopeFocusId]:[]):manualSelected,
    [isSelectedScope,props.scopeFocusId,manualSelected]);
  const initial=useRef(props.initialFrame);
  const first=useRef(true);
  useLayoutEffect(()=>{
    if(!size.width||!first.current)return;
    first.current=false;
    const frame=initial.current;
    if(arrival){setManual(arrival.camera);return;}
    if(!frame){
      if(manual){
        if(mode==='sphere')return;
        const anchor=anchors(selectedId);
        if(!anchor)return;
        const q=createSpatialProjection(manual,{width,height}).point(asCameraPoint(anchor));
        if(q.x>=0&&q.x<=width&&q.y>=0&&q.y<=height)return;
        setManual(panSpatialCamera(manual,width*.5-q.x,height*.5-q.y));
      } else {
        // Lock the initial camera on mount so scene changes (e.g. switching neighbor focus) never silently re-zoom.
        setManual(isNebula?fitSpatialScene(world,scene,width,height,cameraOnLastFrame.current):fit);
      }
      return;
    }
    const transferred=transferToSpatialCamera(world,index,scene,frame,fullWorldFit,{width,height},mode);
    if(frame.fromMode==='2d'&&mode==='layered'&&!isNebula){
      setManual(transferred);
      // Start pixel-aligned with 2D (zero jump), then glide gently to an inviting 3D tilt so
      // stacked glass decks and vertical depth reveal immediately. Any user input interrupts cleanly.
      const hasMultiLayers=world.shape.groups.some(g=>g.depth>0);
      const tilted:SpatialCamera={
        ...transferred,
        yaw:hasMultiLayers?-0.22:-0.14,
        pitch:hasMultiLayers?1.04:1.14,
      };
      const focus=frame.hasSelection&&frame.allSelectedInView&&frame.id?anchors(frame.id):undefined;
      if(focus){
        const point=createSpatialProjection(tilted,{width,height}).point(asCameraPoint(focus));
        moveCameraTo(shiftSpatialCameraScreen(tilted,width*frame.u-point.x,height*frame.v-point.y),true,undefined,275,'easeOut');
      }else moveCameraTo(tilted,true,undefined,275,'easeOut');
    } else if(mode==='sphere'&&world.shape.surface&&frame.fromMode!=='sphere'){
      // Smoothly turn the globe from an approachable entry angle so the active 2D/layered
      // subgraph glides front-and-center; any pointer or wheel input interrupts cleanly.
      const [minPitch,maxPitch]=SPHERE_PITCH_BOUNDS;
      const clampPitch=(v:number)=>Math.max(minPitch,Math.min(maxPitch,v));
      const startCam:SpatialCamera=frame.fromMode==='layered'&&frame.yaw!==undefined&&frame.pitch!==undefined
        ?interpolateSpatialCamera(
          {target:origin,yaw:frame.yaw,pitch:clampPitch(frame.pitch),zoom:Math.min(transferred.zoom,fullWorldFit.zoom*0.95)},
          transferred,0.84,true,
        )
        :{
          target:origin,
          yaw:transferred.yaw-0.28,
          pitch:clampPitch(transferred.pitch+0.10),
          zoom:transferred.zoom*0.94,
        };
      setManual(startCam);
      moveCameraTo(transferred,true,undefined,280,'easeOut');
    } else if(mode==='layered'&&frame.fromMode==='sphere'&&!isNebula){
      // The full globe and full deck stack can have very different extents. Keep
      // an isolated chapter readable instead of fitting all the hidden chapters.
      const targets=frame.ids?.length?frame.ids:frame.id?[frame.id]:[];
      const focused=frame.scope==='selected'&&frame.readingZoom===undefined&&targets.length
        ?frameSpatialTargets(world,index,scene,targets,transferred,{width,height},mode)
        :undefined;
      const end=focused&&focused.zoom>transferred.zoom?focused:transferred;
      setManual({...end,pitch:Math.min(Math.PI/2,end.pitch+.14),zoom:end.zoom*.95});
      moveCameraTo(end,true,undefined,250,'easeOut');
    } else {
      setManual(transferred);
    }
  },[size.width,manual,fit,anchors,fullWorldFit,width,height,selectedId,world,index,scene,mode,isNebula,setManual,moveCameraTo]);

  const neighborhoodId=props.neighborhoodFocus;
  const priorScope=useRef({nebula:isNebula,scope:props.scope,focus:neighborhoodId});
  const lastPersistable=useRef<SpatialCamera>();

  // Unified 3D Neighbors scope entry, 3-stage focus choreography (#1), and exit restoration
  // for BOTH Layered 3D and Sphere 3D views (7A).
  // IMPORTANT: Must run BEFORE the liveNebulaSnapshotRef recording effect below so `prevSnap`
  // still holds the outgoing focus's real on-screen positions instead of the new cold layout.
  useLayoutEffect(()=>{
    if(!size.width)return;
    const previous=priorScope.current;
    priorScope.current={nebula:isNebula,scope:props.scope,focus:neighborhoodId};
    const scopeChanged=previous.scope!==props.scope;
    const refocused=isNebula&&previous.nebula&&Boolean(neighborhoodId)&&previous.focus!==neighborhoodId;
    if(!scopeChanged&&!refocused)return;
    const current=ref.current;
    stopInertia();
    flushPendingCamera();
    cancelMotion();
    window.clearTimeout(nebulaMoveDelayTimer.current);
    window.clearTimeout(nebulaPruneTimer.current);
    nebulaTransMetaRef.current=null;
    nebulaInterruptPruneRef.current=null;
    nebulaInterruptFinalizeRef.current=null;

    if(isNebula&&neighborhoodId&&visibleGroupIds){
      if(!previous.nebula){
        // Entering 3D Neighbors from overview/selected: save pre-neighbors camera and frame cleanly.
        savedAllCameraRef.current=current;
        setNebulaTransition(null);
        setSettledNebula(null);
        const fitted=fitSpatialScene(baseNebulaWorld,propScene,width,height,current);
        setManual(fitted);
        return;
      }
      // 3-Stage Neighbors Focus Transition (#1):
      // Beat 1 (0 ~ 110ms): Mount union(prev, next) anchored at clicked focus's live 3D position
      //                     with surviving nodes rock-steady while new 1-hop neighbors fade in;
      // Beat 2 (110ms -> +300-440ms): Smooth `smoothstep` camera glide to frame the new focus;
      // Beat 3 (on arrival, ~205ms): Fade out & prune out-of-range old nodes/edges, then recenter origin losslessly.
      const prevSnap=liveNebulaSnapshotRef.current;
      if(!prevSnap){
        setNebulaTransition(null);
        setSettledNebula(null);
        moveCameraTo(fitSpatialScene(baseNebulaWorld,propScene,width,height,current),true,undefined,320,'smoothstep');
        return;
      }
      const token=++nebulaTransToken.current;
      const prevPositions=new Map<string,WorldPoint>();
      for(const n of prevSnap.world.shape.nodes)prevPositions.set(n.id,n.p);
      const findPrevAnchor=(id:string):WorldPoint|undefined=>{
        const direct=prevPositions.get(id);
        if(direct)return direct;
        const e=index.edgesById.get(id);
        if(e){
          const a=prevPositions.get(e.sourceNodeId),b=prevPositions.get(e.targetNodeId);
          if(a&&b)return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,z:(a.z+b.z)/2};
          return a??b;
        }
        return undefined;
      };
      const targetCenter=findPrevAnchor(neighborhoodId)??origin;
      const nextWorld=localNebulaLayout(naturalWorld,index,propScene,neighborhoodId,visibleGroupIds,current.yaw,{
        anchorCenter:targetCenter,
        prevPositions,
      });
      const prevEdgeIds=new Set(prevSnap.scene.edges.map(e=>e.edgeId));
      const nextEdgeIds=new Set(propScene.edges.map(e=>e.edgeId));
      const enteringNodeIds=new Set([...propScene.nodeIds].filter(id=>!prevSnap.scene.nodeIds.has(id)));
      const leavingNodeIds=new Set([...prevSnap.scene.nodeIds].filter(id=>!propScene.nodeIds.has(id)));
      const enteringEdgeIds=new Set([...nextEdgeIds].filter(id=>!prevEdgeIds.has(id)));
      const leavingEdgeIds=new Set([...prevEdgeIds].filter(id=>!nextEdgeIds.has(id)));

      const mergedWorld=mergeTransitionWorld(prevSnap.world,nextWorld,leavingNodeIds);
      const mergedScene=mergeTransitionScene(prevSnap.scene,propScene,leavingNodeIds,leavingEdgeIds);
      nebulaTransMetaRef.current={focus:neighborhoodId,sourceScene:propScene,world:mergedWorld,targetCenter};
      setSettledNebula(null);
      setNebulaTransition({
        focus:neighborhoodId,
        sourceScene:propScene,
        scene:mergedScene,
        world:mergedWorld,
        targetWorld:nextWorld,
        targetCenter,
        enteringNodeIds,
        enteringEdgeIds,
        leavingNodeIds,
        leavingEdgeIds,
        pruning:false,
        token,
      });

      const finalize=()=>{
        if(nebulaTransToken.current!==token)return;
        window.clearTimeout(nebulaMoveDelayTimer.current);
        window.clearTimeout(nebulaPruneTimer.current);
        nebulaTransMetaRef.current=null;
        nebulaInterruptPruneRef.current=null;
        nebulaInterruptFinalizeRef.current=null;
        flushPendingCamera();
        const recentered=recenterNebulaWorld(nextWorld,targetCenter);
        const shift=asCameraPoint(targetCenter);
        const latest=ref.current;
        const recenteredCam:SpatialCamera={
          ...latest,
          target:{x:latest.target.x-shift.x,y:latest.target.y-shift.y,z:latest.target.z-shift.z},
        };
        setSettledNebula({focus:neighborhoodId,scene:propScene,world:recentered});
        setNebulaTransition(null);
        ref.current=recenteredCam;
        applyCamera(recenteredCam);
      };

      const startPrune=()=>{
        if(nebulaTransToken.current!==token)return;
        window.clearTimeout(nebulaMoveDelayTimer.current);
        nebulaInterruptPruneRef.current=null;
        if(leavingNodeIds.size===0&&leavingEdgeIds.size===0){
          finalize();
          return;
        }
        setNebulaTransition(old=>old&&old.token===token?{...old,pruning:true}:old);
        window.clearTimeout(nebulaPruneTimer.current);
        nebulaPruneTimer.current=window.setTimeout(finalize,205);
      };

      nebulaInterruptPruneRef.current=startPrune;
      nebulaInterruptFinalizeRef.current=finalize;

      // Beat 1: Keep a consistent 110ms orientation beat on every real focus switch (P1-5).
      const preMountBeatMs=110;
      nebulaMoveDelayTimer.current=window.setTimeout(()=>{
        if(nebulaTransToken.current!==token)return;
        const latestCam=ref.current;
        const edge=index.edgesById.get(neighborhoodId);
        const focusIds=edge?[edge.sourceNodeId,edge.targetNodeId]:[neighborhoodId];
        const points=new Map(nextWorld.shape.nodes.map(n=>[n.id,asCameraPoint(n.p)]));
        const fitted=fitNeighborCamera(latestCam,'sphere',points,focusIds,
          orientation=>fitSpatialScene(nextWorld,propScene,width,height,orientation),
          performance.now()<keepOrientationUntil.current||window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        const prevProj=createSpatialProjection(latestCam,{width,height}).point(asCameraPoint(targetCenter));
        const travelPx=Math.hypot(prevProj.x-width/2,prevProj.y-height/2);
        const duration=Math.round(Math.max(300,Math.min(440,280+Math.sqrt(travelPx)*8)));
        moveCameraTo(fitted,true,startPrune,duration,'smoothstep');
      },preMountBeatMs);
      return;
    }

    // Exiting 3D Neighbors (or toggling Selected scope).
    nebulaTransToken.current++;
    setNebulaTransition(null);
    setSettledNebula(null);
    const restored=previous.nebula?savedAllCameraRef.current??fullWorldFit:current;
    if(isSelectedScope){
      const ids=selected.size?[...selected]:props.scopeFocusId?[props.scopeFocusId]:[];
      const next=frameSpatialTargets(naturalWorld,index,propScene,ids,restored,{width,height},mode);
      setManual(restored);
      if(next)moveCameraTo(next,true,undefined,240,'easeOut');
      return;
    }
    if(previous.nebula){
      if(mode==='layered'){
        moveCameraTo(restored,true,undefined,260,'easeOut');
        return;
      }
      setManual(restored);
      let active=selectedId??previous.focus;
      while(active&&(index.nodeIds.has(active)||index.groupIds.has(active))&&!propScene.nodeIds.has(active)&&!propScene.groupIds.has(active)){
        active=index.parents.get(active);
      }
      const relationId=active&&index.relationOfEdge.get(active);
      const related=relationId&&active&&propScene.relations.some(r=>r.id===relationId&&r.memberEdgeIds.includes(active!));
      const point=active?sphereAnchor(naturalWorld,active)??(related?anchors(relationId):anchors(active)):undefined;
      if(!point||!length(point))return;
      const proj=createSpatialProjection(restored,{width,height}).point;
      const q=proj(asCameraPoint(point));
      if(q.depth>=proj(origin).depth&&pointInRect({x:q.x+left,y:q.y+top},safeArea,8))return;
      const follow={...restored,...faceSpherePoint(point,restored),target:origin,zoom:Math.min(restored.zoom,fullWorldFit.zoom*1.15)};
      moveCameraTo(follow,true,undefined,260,'easeOut');
    }
  },[mode,size.width,isNebula,isSelectedScope,props.scope,props.scopeFocusId,neighborhoodId,visibleGroupIds,baseNebulaWorld,naturalWorld,propScene,index,width,height,
    selected,selectedId,anchors,fullWorldFit,left,top,safeArea,stopInertia,flushPendingCamera,cancelMotion,setManual,moveCameraTo]);

  // If selection closure tightens or underlying scene changes mid-transition without changing focus,
  // synchronously invalidate old timers, clip out-of-bounds objects, and recenter origin losslessly (P1-2).
  useLayoutEffect(()=>{
    const meta=nebulaTransMetaRef.current;
    if(!meta||!isNebula||!neighborhoodId||meta.focus!==neighborhoodId||meta.sourceScene===propScene)return;
    nebulaTransToken.current++;
    nebulaTransMetaRef.current=null;
    window.clearTimeout(nebulaMoveDelayTimer.current);
    window.clearTimeout(nebulaPruneTimer.current);
    nebulaInterruptPruneRef.current=null;
    nebulaInterruptFinalizeRef.current=null;
    flushPendingCamera();
    cancelMotion();
    const allPresent=[...propScene.nodeIds].every(id=>meta.world.nodes.has(id));
    if(allPresent){
      const keptNodes=meta.world.shape.nodes.filter(n=>propScene.nodeIds.has(n.id));
      const trimmed:SpatialWorld={
        ...meta.world,
        shape:{...meta.world.shape,nodes:keptNodes},
        nodes:new Map(keptNodes.map(n=>[n.id,n])),
      };
      const recentered=recenterNebulaWorld(trimmed,meta.targetCenter);
      const shift=asCameraPoint(meta.targetCenter);
      const latest=ref.current;
      const recenteredCam:SpatialCamera={
        ...latest,
        target:{x:latest.target.x-shift.x,y:latest.target.y-shift.y,z:latest.target.z-shift.z},
      };
      setSettledNebula({focus:neighborhoodId,scene:propScene,world:recentered});
      setNebulaTransition(null);
      ref.current=recenteredCam;
      applyCamera(recenteredCam);
    } else {
      setSettledNebula(null);
      setNebulaTransition(null);
      const fitted=fitSpatialScene(baseNebulaWorld,propScene,width,height,ref.current);
      ref.current=fitted;
      applyCamera(fitted);
    }
  },[isNebula,neighborhoodId,propScene,baseNebulaWorld,width,height,flushPendingCamera,cancelMotion]);

  // Keep live snapshot of rendered 3D nebula world AFTER the transition effect above so rapid focus
  // switches A → B → C start cleanly from actual on-screen positions and never read a cold frame (#1).
  useLayoutEffect(()=>{
    if(isNebula&&neighborhoodId){
      const prevFocus=liveNebulaSnapshotRef.current?.focus;
      if(prevFocus&&prevFocus!==neighborhoodId&&(!nebulaTransition||nebulaTransition.focus!==neighborhoodId))return;
      liveNebulaSnapshotRef.current={focus:neighborhoodId,world,scene};
    } else {
      liveNebulaSnapshotRef.current=null;
    }
  },[isNebula,neighborhoodId,world,scene,nebulaTransition]);
  useLayoutEffect(()=>{
    cameraOnLastFrame.current=ref.current;
  },[camera]);
  useEffect(()=>{
    if(!size.width||isNebula||flatten>0||camera!==ref.current)return;
    const withMeta=(cam:SpatialCamera):StoredSpatialCamera=>mode==='layered'?{...cam,layerGap:worldGapRef.current}:cam;
    lastPersistable.current=camera;
    savedCameras.set(key,withMeta(camera));
    const persist=()=>{try{localStorage.setItem(key,JSON.stringify(withMeta(camera)));}catch{/* memory cache is sufficient */}};
    const timer=window.setTimeout(persist,250);return ()=>window.clearTimeout(timer);
  },[camera,key,mode,size.width,isNebula,flatten]);
  useEffect(()=>()=>{
    const cam=lastPersistable.current;
    if(priorScope.current.nebula||!cam)return;
    try{localStorage.setItem(key,JSON.stringify(mode==='layered'?{...cam,layerGap:worldGapRef.current}:cam));}catch{/* optional persistence */}
  },[key,mode]);
  const projection=createSpatialProjection(camera,{width,height});
  function project(p:WorldPoint){const q=projection.point(asCameraPoint(p));return {x:q.x+left,y:q.y+top,depth:q.depth};}
  const usedFocus=useRef<number>();
  const prevFocusRequestRef=useRef({request:props.focusRequest,scope:props.scope});
  useEffect(()=>{
    const previous=prevFocusRequestRef.current;
    if(previous.request&&!props.focusRequest&&previous.scope===props.scope)cancelMotion();
    prevFocusRequestRef.current={request:props.focusRequest,scope:props.scope};
  },[props.focusRequest,cancelMotion,props.scope]);
  useEffect(()=>{
    const request=props.focusRequest;
    if(!size.width||!request||usedFocus.current===request.sequence)return;
    if(request.camera){
      usedFocus.current=request.sequence;
      moveCameraTo(request.camera,request.animate!==false,request.onSettled);
      return;
    }
    if(request.fit){
      usedFocus.current=request.sequence;
      const fitted=fitSpatialScene(world,globe&&!isSelectedScope?undefined:scene,width,height,ref.current,visibleGroupIds);
      moveCameraTo(fitted,request.animate!==false,request.onSettled);
      return;
    }
    const ids=request.ids?.length?request.ids:request.id?[request.id]:[];
    if(!ids.length)return;
    const next=frameSpatialTargets(world,index,scene,ids,ref.current,{width,height},mode,{
      unocclude:request.unocclude??(mode==='sphere'),
      preserveZoom:request.preserveZoom,
      preferredZoom:request.preferredZoom,
      anchorUV:request.anchorUV,
      selectReadableCluster:request.selectReadableCluster,
      visibleGroupIds,
    });
    if(!next){
      const p=anchors(ids[0]);
      if(!p)return;
      usedFocus.current=request.sequence;
      moveCameraTo({...ref.current,target:asCameraPoint(p)},request.animate!==false,request.onSettled);
      return;
    }
    usedFocus.current=request.sequence;
    moveCameraTo(next,request.animate!==false,request.onSettled);
  },[anchors,world,index,scene,mode,width,height,props.focusRequest,size.width,moveCameraTo,visibleGroupIds,globe,isSelectedScope]);
  const [hitHover,setHitHover]=useState<{id:string;at:Point}|null>(null);
  const [committedHover,setCommittedHover]=useState<{id:string;at:Point}|null>(null);
  const [jumpHoveredEdges,setJumpHoveredEdges]=useState<ReadonlySet<string>|undefined>(undefined);
  const [shiftHeld,setShiftHeld]=useState(false);
  const pointerPressed=useRef(false);
  const hoverTimer=useRef<ReturnType<typeof setTimeout>>();
  const lastHoverEventRef=useRef<ReactPointerEvent|null>(null);
  const onHoverObjectRef=useRef(props.onHoverObject);onHoverObjectRef.current=props.onHoverObject;
  const onLeaveObjectRef=useRef(props.onLeaveObject);onLeaveObjectRef.current=props.onLeaveObject;
  const hovered=hitHover?.id??props.hoveredId;
  const leaveHover=()=>{
    clearTimeout(hoverTimer.current);hoverTimer.current=undefined;
    lastHoverEventRef.current=null;
    setHitHover(null);setCommittedHover(null);
    props.onLeaveObject?.();
  };
  useEffect(()=>()=>clearTimeout(hoverTimer.current),[]);
  useEffect(()=>{
    const onKeyDown=(e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!e.isComposing)interrupt();
      if(e.key==='Shift')setShiftHeld(true);
    };
    const onKeyUp=(e:KeyboardEvent)=>{if(e.key==='Shift')setShiftHeld(false);};
    const onBlur=()=>{setShiftHeld(false);pointerPressed.current=false;setCommittedHover(null);};
    window.addEventListener('keydown',onKeyDown);window.addEventListener('keyup',onKeyUp);window.addEventListener('blur',onBlur);
    return ()=>{window.removeEventListener('keydown',onKeyDown);window.removeEventListener('keyup',onKeyUp);window.removeEventListener('blur',onBlur);};
  },[interrupt]);
  // Unified monotonic hover dwell across Layered (70ms) and Sphere (3-tier occlusion delay:
  // 70ms front shell / 240ms hollow sphere core / 380ms back hemisphere).
  const hoverDwellMs=useMemo(()=>{
    if(!hovered)return 70;
    if(!globe)return 70;
    const originDepth=project(origin).depth;
    const nodeObj=world.nodes.get(hovered);
    if(nodeObj)return project(nodeObj.p).depth<originDepth?380:70;
    const grpObj=world.groups.get(hovered);
    if(grpObj&&grpObj.parent!=null)return project(grpObj.center).depth<originDepth?380:70;
    const lineObj=lineById.get(hovered);
    if(lineObj){
      if(lineObj.inSphereCore)return 240;
      const midPt=middle(lineObj.points);
      return project(midPt).depth<originDepth?380:70;
    }
    return 70;
  },[hovered,globe,world,lineById,camera,width,height,left,top]);
  useEffect(()=>{
    if(!hovered||pointerPressed.current||dragging||wheelZooming){
      setCommittedHover(null);
      return;
    }
    const targetId=hovered;
    const targetAt=hitHover?.id===targetId?hitHover.at:{x:left+width/2,y:top+height/2};
    const timer=window.setTimeout(()=>{
      if(!pointerPressed.current){
        setCommittedHover({id:targetId,at:targetAt});
        if(lastHoverEventRef.current)onHoverObjectRef.current?.(targetId,lastHoverEventRef.current);
      }
    },hoverDwellMs);
    return ()=>window.clearTimeout(timer);
  },[hovered,hoverDwellMs,dragging,wheelZooming]);
  useEffect(()=>{
    if(hitHover&&!scene.nodeIds.has(hitHover.id)&&!scene.groupIds.has(hitHover.id)&&!lineById.has(hitHover.id)&&
      !scene.relations.some(pair=>pair.memberEdgeIds.includes(hitHover.id))){
      setHitHover(null);
      setCommittedHover(null);
    }
  },[scene,lineById,hitHover]);
  const neighbors=useMemo(()=>{
    const nodes=new Set<string>(),edges=new Set<string>(),groups=new Set<string>(),summaries=new Set<string>();
    const focus=new Set(isSelectedScope?[]:manualSelected);
    if(hovered)focus.add(hovered);
    for(const id of focus){
      if(index.groupIds.has(id))continue;
      const pair=index.relations.get(id);
      if(pair){groups.add(pair.sourceSubgraphId);groups.add(pair.targetSubgraphId);}
      if(index.nodeIds.has(id))nodes.add(id);
      const originals=index.nodeIds.has(id)?index.incidentEdges.get(id)??[]:
        index.edgesById.has(id)?[index.edgesById.get(id)!]:[];
      for(const edge of originals){
        edges.add(edge.edgeId);
        for(const end of [edge.sourceNodeId,edge.targetNodeId]){
          (index.groupIds.has(end)?groups:nodes).add(end);
        }
        const pair=index.relationOfEdge.get(edge.edgeId);
        if(pair)summaries.add(pair);
      }
    }
    return {nodes,edges,groups,summaries};
  },[isSelectedScope,manualSelected,hovered,index]);
  const focusIds=useMemo(()=>isSelectedScope?visualSelected:props.neighborhoodFocus&&!manualSelected.has(props.neighborhoodFocus)
    ?new Set([...manualSelected,props.neighborhoodFocus]):manualSelected,[isSelectedScope,visualSelected,manualSelected,props.neighborhoodFocus]);
  const pair=useMemo(()=>{
    if(props.editorOpen||manualSelection.size!==2)return null;
    const ids=[...manualSelection];
    return ids.every(id=>scene.nodeIds.has(id))?ids:null;
  },[manualSelection,scene.nodeIds,props.editorOpen]);
  const pairKey=JSON.stringify(pair);
  const [trace,setTrace]=useState<{pairKey:string;reversed:boolean;step:string|null}|null>(null);
  const beforeStep=useRef<{camera:SpatialCamera;scope?:ObservationScope;focus?:string|null}|null>(null);
  const tracing=!!pair&&trace?.pairKey===pairKey;
  const from=pair?.[tracing&&trace.reversed?1:0],to=pair?.[tracing&&trace.reversed?0:1];
  const path=useMemo(()=>{
    if(!tracing||!from||!to)return undefined;
    // Scope and disclosure determine connectivity. Orbiting changes the ink,
    // but the highlighted path through the same original edges stays valid.
    const originals=lines.flatMap(line=>{
      const e=index.edgesById.get(line.id);
      return line.kind==='edge'&&e&&!scene.edgeEndpoints?.has(e.edgeId)&&scene.nodeIds.has(e.sourceNodeId)&&scene.nodeIds.has(e.targetNodeId)
        ?[{edge:e,kind:'full' as const,sourceBlockId:e.sourceNodeId,targetBlockId:e.targetNodeId}]:[];
    });
    return findVisiblePath(originals,from,to);
  },[tracing,from,to,lines,index,scene.nodeIds,scene.edgeEndpoints]);
  const pathIds=useMemo(()=>new Set(path?.map(step=>step.edge.edgeId)),[path]);
  const activeStep=tracing?trace.step:null;
  const activeHoverId=!pointerPressed.current&&!dragging&&!wheelZooming
    ?(isNebula?(hovered??null):(committedHover?.id??null))
    :null;
  const inkOptions=useMemo(()=>({
    hoveredId:activeHoverId,
    extraHighlightedIds:jumpHoveredEdges,
    aiTargets:isSelectedScope||!props.aiTargetsActive?undefined:props.aiTargets,
    pathEdgeIds:tracing&&pathIds.size?pathIds:undefined,
    strictFocusOnly:isSelectedScope,
    noDimming:isNebula,
    visibleGroupIds,
  }),[activeHoverId,jumpHoveredEdges,isSelectedScope,isNebula,props.aiTargetsActive,props.aiTargets,tracing,pathIds,visibleGroupIds]);
  const preparedInk=useMemo(()=>prepareSpatialInk(world,index,scene,lines,focusIds,inkOptions),
    [world,index,scene,lines,focusIds,inkOptions]);
  const {groups,nodes,lines:lineDraw}=useMemo(()=>projectSpatialInk(world,index,scene,lines,project,camera.zoom,focusIds,inkOptions,preparedInk,{
    view:{x:-80,y:-30,width:size.width+160,height:size.height+60},inMotion,hoveredId:activeHoverId,
  }),[world,index,scene,lines,camera,width,height,left,focusIds,inkOptions,preparedInk,size.width,size.height,inMotion,activeHoverId]);
  const restoreStep=useCallback(()=>{
    const saved=beforeStep.current;
    if(saved&&saved.scope===props.scope&&saved.focus===neighborhoodId)moveCameraTo(saved.camera,true);
    beforeStep.current=null;
  },[moveCameraTo,neighborhoodId,props.scope]);
  useEffect(()=>{
    if(trace&&trace.pairKey!==pairKey){restoreStep();setTrace(null);}
    else if(activeStep&&!pathIds.has(activeStep)){restoreStep();setTrace(t=>t&&{...t,step:null});}
  },[trace,pairKey,activeStep,pathIds,restoreStep]);
  const sendFrame=useRef(props.onFrame);sendFrame.current=props.onFrame;
  const sendReport=useRef(props.onCameraReport);sendReport.current=props.onCameraReport;
  useLayoutEffect(()=>{
    if(!size.width)return;
    const activeIds=props.transferIds;
    let id:string|null=activeIds[0]??null,p=anchors(id);
    if(!pointerPressed.current){
      const hasSelection=activeIds.length>0;
      const activePoints=activeIds.map(key=>anchors(key)).filter((pt):pt is WorldPoint=>Boolean(pt));
      const hiddenOnGlobe=globe&&activeIds.length===1&&index.nodeIds.has(activeIds[0])
        && !nodes.some(n=>n.id===activeIds[0]&&!n.occluded);
      const allSelectedInView=!hiddenOnGlobe&&activePoints.length>0&&activePoints.every(pt=>pointInRect(project(pt),safeArea,6));
      let centerId:string|null=null,centerPoint:WorldPoint|undefined;
      const screenCx=left+width/2,screenCy=top+height/2;
      // In sphere mode, strongly prefer unoccluded front-facing objects near viewport center
      // (breaking close distance ties by larger depth = closer to camera) so switching views
      // never jumps to an occluded rear-hemisphere node.
      const pickNearestNode=(requireFront:boolean)=>{
        let bestId:string|null=null,bestPt:WorldPoint|undefined,bestDist=Infinity,bestDepth=-Infinity;
        for(const n of nodes){
          if(requireFront&&n.occluded)continue;
          const d=Math.hypot(n.at.x-screenCx,n.at.y-screenCy);
          if(d<bestDist-16||(Math.abs(d-bestDist)<=16&&n.at.depth>bestDepth)){
            bestDist=d;bestDepth=n.at.depth;bestPt=n.p;bestId=n.id;
          }
        }
        return bestId?{id:bestId,p:bestPt!}:null;
      };
      const pickedNode=(mode==='sphere'?pickNearestNode(true):null)??pickNearestNode(false);
      if(pickedNode){
        centerId=pickedNode.id;centerPoint=pickedNode.p;
      } else {
        const pickNearestGroup=(requireFront:boolean)=>{
          let bestId:string|null=null,bestPt:WorldPoint|undefined,bestDist=Infinity,bestDepth=-Infinity;
          for(const g of groups){
            if(g.id===index.rootId&&groups.length>1)continue;
            if(requireFront&&g.occluded)continue;
            const xy=project(g.center);
            const d=Math.hypot(xy.x-screenCx,xy.y-screenCy);
            if(d<bestDist-16||(Math.abs(d-bestDist)<=16&&xy.depth>bestDepth)){
              bestDist=d;bestDepth=xy.depth;bestPt=g.center;bestId=g.id;
            }
          }
          return bestId?{id:bestId,p:bestPt!}:null;
        };
        const pickedGroup=(mode==='sphere'?pickNearestGroup(true):null)??pickNearestGroup(false);
        if(pickedGroup){centerId=pickedGroup.id;centerPoint=pickedGroup.p;}
      }
      if(!p||(props.scope!=='neighbors'&&hasSelection&&activeIds.length===1&&!allSelectedInView)){
        id=centerId;p=centerPoint;
      }
      const overviewRatio=camera.zoom/Math.max(1e-5,isNebula?fit.zoom:fullWorldFit.zoom);
      const unit=(n:number)=>Math.max(.08,Math.min(.92,n));
      const q=p?projection.point(asCameraPoint(p)):{x:width/2,y:height/2};
      sendFrame.current?.({
        id:id??undefined,
        centerId:centerId??undefined,
        ids:activeIds.length>1?[...activeIds]:undefined,
        u:unit(q.x/Math.max(1,width)),
        v:unit(q.y/Math.max(1,height)),
        worldZoom:camera.zoom,
        worldCenter:{x:camera.target.x,y:camera.target.z},
        overviewRatio,
        zoomRatio:overviewRatio,
        hasSelection,
        allSelectedInView,
        yaw:camera.yaw,
        pitch:camera.pitch,
        fromMode:mode,
        scope:props.scope,
        neighborhood:isNebula&&props.neighborhoodFocus?{
          canvasId:props.canvasId,focus:props.neighborhoodFocus,nodes:world.nodes,camera,
          center:world.nebulaCenter??origin,keepOrientationUntil:keepOrientationUntil.current,
        }:undefined,
      });
    }
    sendReport.current?.({
      mode,camera,fitZoom:isNebula?fit.zoom:fullWorldFit.zoom,interrupt,setFlatten,anchorId:id??undefined,worldAnchor:p,
      isTargetInView:(targetId)=>{
        const pt=anchors(targetId);
        return Boolean(pt&&pointInRect(project(pt),safeArea,4));
      },
      isTargetsComfortable:(ids)=>isSpatialTargetsComfortable(world,index,ids,camera,{width,height},{left,top},safeArea,scene),
      isOriginVisible:(anchorId,worldPoint,origZoom,zoomOnly,overrideCamera)=>{
        const pt=(anchorId?anchors(anchorId):undefined)??worldPoint;
        if(!pt)return false;
        const activeCam=overrideCamera??camera;
        const proj=overrideCamera?createSpatialProjection(overrideCamera,{width,height}).point:projection.point;
        const raw=proj(asCameraPoint(pt));
        const scr={x:raw.x+left,y:raw.y+top};
        if(!pointInRect(scr,safeArea,10))return false;
        if(zoomOnly&&origZoom){
          const ratio=activeCam.zoom/Math.max(1e-5,origZoom);
          if(ratio>1.25||ratio<0.8)return false;
        }
        return true;
      },
    });
  },[camera,dragging,world,index,scene,nodes,groups,fullWorldFit,fit.zoom,width,height,left,top,safeArea,anchors,selectedId,
    props.neighborhoodFocus,props.transferIds,globe,props.scope,mode,size.width,isNebula,interrupt,setFlatten]);
  const blocks=useMemo(()=>new Map(natural.blocks.filter(b=>scene.groupIds.has(b.id)||scene.nodeIds.has(b.id)).map(b=>[b.id,b])),[natural,scene]);
  const handles:LinkHandle[]=[];
  const selectedNode=nodes.find(n=>n.id===selectedId);
  const selectedLine=selectedId&&lineDraw.find(l=>l.id===selectedId&&l.kind!=='relation');
  const edge=selectedId&&index.edgesById.get(selectedId);
  if(selectedNode&&!props.editorOpen&&manualSelection.size<=1){
    const fixed=selectedNode.at;
    const coreR=nodeCoreRadius(nodePaint.get(selectedNode.id)?.level,true,isNebula);
    handles.push({end:'create',owner:selectedNode.id,fixedId:selectedNode.id,fixed,at:{x:fixed.x,y:fixed.y-(coreR+14.5)}});
  }else if(selectedLine&&edge&&!edge.membershipFor&&!props.editorOpen&&manualSelection.size<=1){
    const pts=selectedLine.screen;
    const endStart=pts[0],endStop=pts.at(-1)!;
    const spanPx=Math.hypot(endStop.x-endStart.x,endStop.y-endStart.y);
    const chordDx=endStop.x-endStart.x,chordDy=endStop.y-endStart.y;
    const chordLen=spanPx||1;
    const normX=-chordDy/chordLen,normY=chordDx/chordLen;
    for(const end of ['source','target'] as const){
      const isSource=end==='source',id=isSource?edge.sourceNodeId:edge.targetNodeId;
      if(!scene.nodeIds.has(id))continue;
      const coreR=nodeCoreRadius(nodePaint.get(id)?.level,false,isNebula);
      const endpoint=isSource?endStart:endStop;
      const neighborPt=isSource?(pts[1]??endStop):(pts[pts.length-2]??endStart);
      const fixed=isSource?endStop:endStart;
      const minClearSpan=coreR*2+24;
      let at:Point;
      if(spanPx<minClearSpan){
        // On short 3D edges, stagger source & target handles along opposite sides of the edge normal
        // so both handles remain mounted & grabbable without obscuring either endpoint node (P2-2).
        const sideSign=isSource?-1:1;
        const along=spanPx>=4?spanPx*0.22:0;
        const dirX=spanPx>=4?(isSource?chordDx/chordLen:-chordDx/chordLen):0;
        const dirY=spanPx>=4?(isSource?chordDy/chordLen:-chordDy/chordLen):0;
        const lateral=Math.max(11,coreR+7.5);
        at={
          x:endpoint.x+dirX*along+normX*sideSign*lateral,
          y:endpoint.y+dirY*along+normY*sideSign*lateral,
        };
      } else {
        const dx=neighborPt.x-endpoint.x,dy=neighborPt.y-endpoint.y;
        const segLen=Math.hypot(dx,dy)||1;
        // Offset the reconnect handle inward along the edge so it NEVER covers the endpoint node (#6).
        const inset=Math.min(spanPx*0.30,coreR+14);
        at={x:endpoint.x+(dx/segLen)*inset,y:endpoint.y+(dy/segLen)*inset};
      }
      handles.push({end,owner:edge.edgeId,fixedId:isSource?edge.targetNodeId:edge.sourceNodeId,fixed,at});
    }
  }
  // Always orbit around the viewport center (decoupled from selection so clicking a corner node
  // never turns the multi-layer board into an off-center barn door). If repeated tilted wheel-zooming
  // drifted `camera.target.y` outside the deck stack, seamlessly anchor to the viewport-center
  // intersection on the nearest deck altitude (0px jump) whenever pitch is comfortably above horizon.
  const layeredAltitudeRange=useMemo(()=>{
    if(mode!=='layered'||isNebula||!world.shape.groups.length)return null;
    let minY=Infinity,maxY=-Infinity;
    for(const g of world.shape.groups){
      if(g.center.z<minY)minY=g.center.z;
      if(g.center.z>maxY)maxY=g.center.z;
    }
    return Number.isFinite(minY)?{minY,maxY}:null;
  },[mode,isNebula,world.shape.groups]);
  const resolveCenterOrbitPivot=useCallback((cam:SpatialCamera)=>{
    if(!layeredAltitudeRange||Math.sin(cam.pitch)<0.35)return undefined;
    const clampedY=Math.max(layeredAltitudeRange.minY,Math.min(layeredAltitudeRange.maxY,cam.target.y));
    if(Math.abs(clampedY-cam.target.y)<1e-3)return undefined;
    const projObj=createSpatialProjection(cam,{width,height});
    const onDeck=projObj.onPlane({x:width/2,y:height/2},clampedY);
    return {x:onDeck.x,y:clampedY,z:onDeck.y};
  },[layeredAltitudeRange,width,height]);
  const panCamera=(cam:SpatialCamera,dx:number,dy:number)=>{
    if(globe)return rollGlobeCamera(cam,dx,dy,globe.radius*cam.zoom);
    return mode==='sphere'?shiftSpatialCameraScreen(cam,dx,dy):panSpatialCamera(cam,dx,dy);
  };
  const zoomCamera=useCallback((cam:SpatialCamera,factor:number,at?:Point)=>{
    // Locked-center rolling giant globe: wheel strictly scales the globe around the viewport center.
    if(globe){
      const minZoom=Math.max(0.002,fullWorldFit.zoom*0.42);
      const maxZoom=Math.max(8,fullWorldFit.zoom*14);
      const nextZoom=Math.max(minZoom,Math.min(maxZoom,cam.zoom*factor));
      return {...cam,target:origin,zoom:nextZoom};
    }
    return zoomSpatialCamera(cam,factor,at,{width,height});
  },[globe,fullWorldFit.zoom,width,height]);
  const globeDepth=globe?project(origin).depth:0;
  const openSurfaceGroups=useMemo(()=>new Set([...scene.groupIds].filter(id=>!scene.collapsedGroupIds.has(id))),[scene.groupIds,scene.collapsedGroupIds]);
  const denseLightDraw=Boolean(globe&&lineDraw.length>600);
  const resolveCanvasHit=(globe&&(refiningInk||inMotion||denseGlobe||denseLightDraw))||(!globe&&inMotion&&nodes.length>=150)?(point:Point)=>{
    for(let i=nodes.length-1;i>=0;i--){
      const node=nodes[i];
      if(Math.hypot(node.at.x-point.x,node.at.y-point.y)<=nodeCoreRadius(nodePaint.get(node.id)?.level,false,isNebula)+2)return {id:node.id,edge:false};
    }
    if(!globe)return undefined;
    const id=pickSphericalLine(lineDraw,point,globeDepth);
    return id?{id,edge:true}:undefined;
  }:undefined;
  const pointer=useSpatialPointer({
    ...props, surface:svg, handles, blocks, setDragging, moveBlocks:mode==='layered'&&(!props.scope||props.scope==='all'),
    disablePan:Boolean(globe),
    canMoveBlock:id=>!world.displayOffsets?.has(id),
    onShiftFocus:props.onShiftFocus,
    onBeginMove:(block,pointerId,client)=>{
      const started=props.onBeginMove(block,pointerId,client);
      if(started){
        if(mode==='layered')dragLockedGapRef.current=worldGapRef.current;
        setManual(ref.current);
      }
      return started;
    },
    onMoveBlock:(offset,done)=>{
      props.onMoveBlock(offset,done);
      if(done)dragLockedGapRef.current=undefined;
    },
    projection:{...projection,onPlane:(p,h)=>projection.onPlane({x:p.x-left,y:p.y-top},h)},
    heightOf:id=>spatialAnchor(world,id)?.z??0,
    menuRegionAt:(point)=>{
      let best:RenderBlock|undefined,nearest=-Infinity;
      if(globe){
        const dir=projection.onSphere({x:point.x-left,y:point.y-top},globe.radius);
        const id=dir&&globe.regionAt({x:dir.x,y:dir.z,z:dir.y},openSurfaceGroups);
        return id?blocks.get(id):undefined;
      }
      if(isNebula)return undefined;
      for(const g of groups){
        const block=blocks.get(g.id);
        if(!block||best&&block.depth<best.depth)continue;
        const center=project(g.center);
        const p=projection.onPlane({x:point.x-left,y:point.y-top},g.center.z);
        if(Math.abs(p.x-g.center.x)>g.halfWidth||Math.abs(p.y-g.center.y)>g.halfHeight)continue;
        if(!best||block.depth>best.depth||center.depth>nearest){best=block;nearest=center.depth;}
      }
      return best;
    },
    resolveEdgeHit:globe?(point,id)=>pickSphericalLine(lineDraw,point,globeDepth,id)??id:undefined,resolveCanvasHit,
    onMenu:(client,p,id,region)=>{
      const offset=id?world.displayOffsets?.get(id):undefined;
      const point=offset?{x:p.x-offset.dx,y:p.y-offset.dy}:p;
      props.onContextMenu?.(id??region?.id??null,client,mode==='layered'&&!isNebula?point:undefined,region);
    },
    onHoverObject:(id,e)=>{
      if(id){
        clearTimeout(hoverTimer.current);hoverTimer.current=undefined;
        lastHoverEventRef.current=e;
        if(id!==hitHover?.id){
          const rect=e.currentTarget.getBoundingClientRect();
          setHitHover({id,at:{x:e.clientX-rect.left,y:e.clientY-rect.top}});
        } else if(committedHover?.id===id){
          onHoverObjectRef.current?.(id,e);
        }
      }else if(hitHover&&!hoverTimer.current){
        hoverTimer.current=setTimeout(()=>{
          hoverTimer.current=undefined;
          lastHoverEventRef.current=null;
          setHitHover(null);
          setCommittedHover(null);
          onLeaveObjectRef.current?.();
        },90);
      }
    },onHoverEdge:()=>{},onLeaveObject:leaveHover,
    pan:(dx,dy)=>{nebulaInterruptFinalizeRef.current?.();setManual(cam=>panCamera(cam??fit,dx,dy),true,true);},
    orbit:(dx,dy)=>{
      nebulaInterruptFinalizeRef.current?.();
      if(globe){
        const now=performance.now();
        const prev=globeVelRef.current;
        const dt=prev.t>0?Math.max(4,Math.min(48,now-prev.t)):16;
        const vx=dx/dt,vy=dy/dt;
        globeVelRef.current={vx:prev.t>0?prev.vx*0.45+vx*0.55:vx,vy:prev.t>0?prev.vy*0.45+vy*0.55:vy,t:now};
        setManual(cam=>{
          const cur=cam??fit;
          return rollGlobeCamera(cur,dx,dy,globe.radius*cur.zoom);
        },true,true);
        return;
      }
      setManual(cam=>{
        const cur=cam??fit;
        const pivot=resolveCenterOrbitPivot(cur);
        return orbitSpatialCamera(cur,dx,dy,pivot,isNebula||mode==='sphere'?SPHERE_PITCH_BOUNDS:undefined);
      },true,true);
    },
    pinch:(center,ratio,dx,dy)=>{
      nebulaInterruptFinalizeRef.current?.();
      setManual(cam=>{
        const cur=cam??fit;
        if(globe)return rollGlobeCamera(zoomCamera(cur,ratio),dx,dy,globe.radius*cur.zoom*ratio);
        return panCamera(zoomCamera(cur,ratio,{x:center.x-left,y:center.y-top}),dx,dy);
      },true,true);
    }
  });
  const startGlobeInertia=useCallback(()=>{
    if(!globe)return;
    const {vx,vy,t}=globeVelRef.current;
    const age=performance.now()-t;
    const speed=Math.hypot(vx,vy);
    const zoomRatio=ref.current.zoom/Math.max(1e-5,fullWorldFit.zoom);
    // Gentle flick inertia at overview/mid-zoom; crisp immediate stop when zoomed in closely for precision.
    const dampMult=zoomRatio>2.4?0:zoomRatio>1.5?0.45:0.82;
    if(age>65||speed<0.24||dampMult<=0){globeVelRef.current={vx:0,vy:0,t:0};return;}
    setInertiaActive(true);
    let curVx=vx*dampMult,curVy=vy*dampMult,lastTime=performance.now();
    const step=(now:number)=>{
      const dt=Math.max(4,Math.min(34,now-lastTime));
      lastTime=now;
      const decay=Math.pow(0.89,dt/16);
      curVx*=decay;curVy*=decay;
      if(Math.hypot(curVx,curVy)<0.025){inertiaRafRef.current=null;setInertiaActive(false);return;}
      const cur=ref.current;
      const next=rollGlobeCamera(cur,curVx*dt,curVy*dt,globe.radius*cur.zoom);
      ref.current=next;
      applyCamera(next);
      inertiaRafRef.current=requestAnimationFrame(step);
    };
    inertiaRafRef.current=requestAnimationFrame(step);
  },[globe,fullWorldFit.zoom]);
  const activePointer=useRef(pointer);activePointer.current=pointer;
  useEffect(()=>{
    const cancel=()=>{if(activePointer.current.contacts.current.size)activePointer.current.cancel();};
    window.addEventListener('blur',cancel);return ()=>{window.removeEventListener('blur',cancel);cancel();};
  },[]);
  useEffect(()=>{
    const el=svg.current;if(!el)return;
    const wheel=(e:WheelEvent)=>{
      const content=e.target instanceof Element?e.target.closest('.spatial-hover-copy'):null;
      if(content&&content.scrollHeight>content.clientHeight)return;
      e.preventDefault();const rect=el.getBoundingClientRect();
      nebulaInterruptFinalizeRef.current?.();
      stopInertia();
      setWheelZooming(true);
      window.clearTimeout(wheelEnd.current);
      wheelEnd.current=window.setTimeout(()=>setWheelZooming(false),140);
      setManual(cam=>zoomCamera(cam??fit,Math.exp(-Math.max(-300,Math.min(300,e.deltaY))*.002),
        {x:e.clientX-rect.left-left,y:e.clientY-rect.top-top}),true,true);};
    el.addEventListener('wheel',wheel,{passive:false});return ()=>el.removeEventListener('wheel',wheel);
  },[left,top,fit,setManual,zoomCamera,stopInertia]);
  const reconnecting=pointer.link&&selectedLine?selectedLine.id:null;
  const statusColor=(id:string)=>id===reconnecting?palette.drag:!isSelectedScope&&props.aiTargetsActive&&props.aiTargets?.has(id)?palette.ai:
    id===hovered?palette.active:undefined;
  const visible=(p:Point)=>p.x>-80&&p.y>-30&&p.x<size.width+80&&p.y<size.height+30;
  const lineVisible=(pts:readonly Point[])=>{
    if(!size.width||!pts.length)return true;
    let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
    for(const p of pts){
      if(p.x<minX)minX=p.x;if(p.x>maxX)maxX=p.x;
      if(p.y<minY)minY=p.y;if(p.y>maxY)maxY=p.y;
    }
    return maxX>=-80&&minX<=size.width+80&&maxY>=-30&&minY<=size.height+30;
  };
  const visibleLines=useMemo(()=>lineDraw.filter(l=>
    visualSelected.has(l.id)||pathIds.has(l.id)||props.neighborhoodFocus===l.id||lineVisible(l.screen)
  ),[lineDraw,visualSelected,pathIds,props.neighborhoodFocus,size.width,size.height]);
  const preparedCues=useMemo(
    ()=>props.scope==='neighbors'?null:prepareCrossSubgraphCues(world,index,scene,lines,visibleGroupIds,props.scope,props.neighborhoodFocus),
    [world,index,scene,lines,visibleGroupIds,props.scope,props.neighborhoodFocus],
  );
  // In shell-free neighbors mode, attach lightweight subgraph short-name tags to nodes instead of nested shells/decks.
  const neighborSubtagByNode=useMemo(()=>{
    if(props.scope!=='neighbors')return null;
    const map=new Map<string,{shortName:string;name:string;color:string}>();
    for(const n of world.shape.nodes){
      if(!scene.nodeIds.has(n.id))continue;
      const owner=n.owner;
      if(!owner||owner===index.rootId)continue;
      const g=world.groups.get(owner);
      if(!g)continue;
      const head=g.name.split(/[｜|]/)[0]?.trim()||g.name;
      const shortName=head.length>12?head.slice(0,11)+'…':head;
      map.set(n.id,{shortName,name:g.name,color:groupPaint.get(owner)??palette.neutral});
    }
    return map;
  },[props.scope,world,scene.nodeIds,index.rootId,groupPaint,palette.neutral]);
  const crossCues=useMemo(()=>{
    if(!preparedCues)return null;
    const nodeById=new Map(nodes.map(n=>[n.id,n]));
    const activeGroupIds=new Set<string>();
    const activeEdgeIds=new Set<string>();
    const touch=(id:string|null|undefined)=>{
      if(!id)return;
      if(index.groupIds.has(id))activeGroupIds.add(id);
      const owner=world.nodes.get(id)?.owner;
      if(owner&&owner!==index.rootId)activeGroupIds.add(owner);
      const line=lineById.get(id);
      if(line?.crossSubgraph){
        activeEdgeIds.add(id);
        activeGroupIds.add(line.crossSubgraph.sourceGroupId);
        activeGroupIds.add(line.crossSubgraph.targetGroupId);
      }
    };
    touch(hovered);
    touch(props.neighborhoodFocus);
    for(const id of visualSelected)touch(id);
    for(const id of pathIds)touch(id);
    return projectCrossSubgraphCues(
      preparedCues,world,mode,project,camera.zoom,camera.pitch,visibleLines,nodeById,groupPaint,
      {activeGroupIds,activeEdgeIds,selectedNodeIds:visualSelected,neighborhoodFocus:props.neighborhoodFocus,fallbackColor:palette.neutral},
    );
  },[preparedCues,world,index.groupIds,mode,camera,width,height,left,top,visibleLines,nodes,groupPaint,hovered,props.neighborhoodFocus,visualSelected,pathIds,lineById,palette.neutral]);
  const detailRatio=refiningInk?restored/inkSize:1;
  const detailedLines=refiningInk
    ?new Set(visibleLines.slice(visibleLines.length-Math.floor(visibleLines.length*detailRatio)).map(line=>line.id)):undefined;
  const batchMotionRef=useRef<GranularityProjection>();
  const batchMotion=inMotion&&(Boolean(globe)||visibleLines.length>=36||batchMotionRef.current===scene);
  useLayoutEffect(()=>{batchMotionRef.current=batchMotion?scene:undefined;},[batchMotion,scene]);
  const batchLines=batchMotion||refiningInk||denseLightDraw;
  const lineHasOwnInk=(id:string)=>visualSelected.has(id)||statusColor(id)||props.neighborhoodFocus===id||jumpHoveredEdges?.has(id)||pathIds.has(id);
  const batches=batchLines?batchOrbitInk(visibleLines,pathIds,id=>
    detailedLines?.has(id)||lineHasOwnInk(id)?undefined:linePaint.get(id)?.source,Boolean(globe)):null;
  const renderMotion=inMotion;
  const simplifyDetails=inMotion||refiningInk;
  const [,setInformationTick]=useState(0);
  const refreshClock=useRef<{scene:GranularityProjection;clock:ReturnType<typeof planSpatialInformationRefresh>['clock']}>();
  const refreshPlan=planSpatialInformationRefresh(refreshClock.current?.scene===scene?refreshClock.current.clock:undefined,
    camera,performance.now(),inMotion,mode==='sphere',dragging&&!wheelZooming);
  const {refresh:refreshInformation,checkAt}=refreshPlan;
  useLayoutEffect(()=>{
    if(checkAt===undefined)return;
    const timer=window.setTimeout(()=>setInformationTick(t=>t+1),Math.max(0,Math.ceil(checkAt-performance.now())));
    return ()=>window.clearTimeout(timer);
  },[scene,checkAt]);

  type NodeLabel={left:boolean;offsetX:number;subtag?:boolean;fallback?:boolean;box?:Rect};
  type DeckTitle=Pick<PlatformTitlePlacement,'cornerIdx'|'align'|'dy'>&{box:Rect};
  type SphereTitle={x:number;y:number;align:'start'|'end'|'middle';text:string;width:number;pill:boolean};
  const frozenInformation=useRef<{scene:GranularityProjection;nodes:Map<string,NodeLabel>;decks:Map<string,DeckTitle>;
    sphere:Map<string,SphereTitle&{box:Rect}>;counts:Map<string,number>}>();
  const previousInformation=inMotion&&frozenInformation.current?.scene===scene?frozenInformation.current:undefined;
  const frame=useMemo(()=>({x:left,y:top,width,height}),[left,top,width,height]);
  const readableNode=(n:typeof nodes[number])=>!n.occluded||n.labelPriority===3;
  const starSize=(id:string)=>scene.collapsedGroupIds.has(id)
    ?7.5+Math.min(4,Math.log2(1+(naturalWorld.shape.surface?.patches.get(id)?.nodeCount??0))*0.66):3.6;
  // A settled camera can reuse the full labels as successive ink batches arrive.
  const information=useMemo(()=>{
    const labels=new Map<string,NodeLabel>();
    const layeredTitles=new Map<string,{x:number;y:number;align:'start'|'end'}>();
    const sphereTitles=new Map<string,SphereTitle>();
    const nextLayeredTitles=new Map<string,DeckTitle>();
    const nextSphereTitles=new Map<string,SphereTitle&{box:Rect}>();
    const nextCounts=new Map<string,number>();
    const rows=new Map<number,Rect[]>();
    const hudOcclusions=props.occlusions??[];
    const labelObstacles=refreshInformation&&(scene.relations.length||props.endpointPaths?.size)?new RectangleIndex([...hudOcclusions],128):null;
    const hitsHud=(box:Rect)=>hudOcclusions.some(o=>
      o.x+o.width+4>box.x&&box.x+box.width>o.x-4&&o.y+o.height+4>box.y&&box.y+box.height>o.y-4);
    const boxOnScreen=(box:Rect)=>box.x<frame.x+frame.width&&box.y<frame.y+frame.height&&
      box.x+box.width>frame.x&&box.y+box.height>frame.y;
    const offsetBox=(box:Rect,at:Point,direction=1)=>({...box,x:box.x+direction*at.x,y:box.y+direction*at.y});
    function reserve(box:Rect,check=false){
      const start=Math.floor(box.y/24),end=Math.floor((box.y+box.height)/24);
      for(let i=start;check&&i<=end;i++){
        if(rows.get(i)?.some(b=>b.x+b.width>=box.x&&box.x+box.width>=b.x&&b.y+b.height>=box.y&&box.y+box.height>=b.y))return false;
      }
      for(let i=start;i<=end;i++){let row=rows.get(i);if(!row)rows.set(i,row=[]);row.push(box);}
      labelObstacles?.add(box);
      return true;
    }
    const keepBox=(box:Rect)=>{
      if(!boxOnScreen(box))return false;
      if(refreshInformation)reserve(box);
      return true;
    };
    const importantNode=(n:typeof nodes[number])=>n.id===hovered||n.labelPriority>=2||focusIds.has(n.id)||visualSelected.has(n.id);
    const visibleNodes=nodes.filter(n=>visible(n.at));
    // Pre-project layered deck quads and visual slab geometry once per frame for both title LOD and painting.
    const deckGeometries=new Map<string,{poly:Point[];visuals:DeckVisualGeometry}>();
    if(mode==='layered'){
      for(const g of groups){
        const poly=corners(g).map(project);
        deckGeometries.set(g.id,{poly,visuals:computeDeckVisuals(poly,g.depth,camera.yaw,camera.pitch,g.parent==null)});
      }
    }
    const sphereMarks=mode==='sphere'
      ?groups.filter(g=>(isNebula||g.parent!=null)&&!(globe&&g.id===soleWrapperId&&!scene.collapsedGroupIds.has(g.id)))
      :[];
    const sphereTitleAnchor=new Map<string,{at:Point;occluded:boolean}>();
    for(const g of sphereMarks){
      const collapsed=scene.collapsedGroupIds.has(g.id);
      if(globe&&!collapsed){
        const titleDir=globe.patches.get(g.id)?.titleDir;
        const at=titleDir?project(scale(titleDir,globe.radius)):g.at;
        const occluded=((at.depth-globeDepth)/globe.radius)<-0.02;
        sphereTitleAnchor.set(g.id,{at,occluded});
        continue;
      }
      sphereTitleAnchor.set(g.id,{at:g.at,occluded:g.occluded});
      if(!visible(g.at))continue;
      if(g.occluded&&!collapsed&&!(focusIds.has(g.id)||hovered===g.id))continue;
      if(refreshInformation){
        const r=starSize(g.id)+2;
        reserve({x:g.at.x-r,y:g.at.y-r,width:2*r,height:2*r});
      }
    }
    const globeZoomRatio=globe?camera.zoom/Math.max(1e-5,fullWorldFit.zoom):1;
    const globeZoomedIn=Boolean(globe&&globeZoomRatio>1.45);
    const globeScreenDiameter=globe?globe.radius*camera.zoom*2:0;
    const globeNodeLabelCap=globe
      ?Math.round(Math.min(48,Math.max(10,globeScreenDiameter/36)*(globeZoomRatio>1.25?Math.min(2.6,globeZoomRatio):1)))
      :Infinity;
    let globeExtraLabels=0;
    const relationLines=scene.relations.length?visibleLines.filter(l=>l.kind==='relation'):[];
    const relationCounts:Array<{id:string;count:number;width:number;position:NonNullable<ReturnType<typeof samplePolylineAt>>;
      dimmed:boolean;highlighted:boolean;related:boolean}>=[];
    const countWidth=(count:number)=>Math.max(20,String(count).length*7+10);
    const addCount=(line:typeof visibleLines[number],position:NonNullable<ReturnType<typeof samplePolylineAt>>)=>{
      relationCounts.push({id:line.id,count:line.count,width:countWidth(line.count),position,dimmed:line.dimmed,
        highlighted:line.highlighted,related:neighbors.summaries.has(line.id)});
    };
    const retainedCounts=new Set<string>();
    if(previousInformation){
      for(const n of visibleNodes){
        const saved=previousInformation.nodes.get(n.id);
        if(!saved?.box||!readableNode(n)||!keepBox(offsetBox(saved.box,n.at)))continue;
        labels.set(n.id,saved);
        if(globe&&!importantNode(n))globeExtraLabels++;
      }
      for(const [id,saved] of previousInformation.decks){
        const corner=deckGeometries.get(id)?.poly[saved.cornerIdx];
        if(!corner||!keepBox(offsetBox(saved.box,corner)))continue;
        layeredTitles.set(id,{x:corner.x+(saved.align==='end'?-5:5),y:corner.y+saved.dy,align:saved.align});
        nextLayeredTitles.set(id,saved);
      }
      for(const g of sphereMarks){
        const saved=previousInformation.sphere.get(g.id), anchor=sphereTitleAnchor.get(g.id);
        if(!saved||!anchor)continue;
        const emph=focusIds.has(g.id)||hovered===g.id||(!isSelectedScope&&props.aiTargetsActive&&props.aiTargets?.has(g.id));
        const nearRimStar=Boolean(globe&&scene.collapsedGroupIds.has(g.id)&&!scene.nodeIds.size&&((g.at.depth-globeDepth)/globe.radius>-.28));
        if((anchor.occluded&&!emph&&!nearRimStar)||!keepBox(offsetBox(saved.box,anchor.at)))continue;
        sphereTitles.set(g.id,{...saved,x:anchor.at.x+saved.x,y:anchor.at.y+saved.y});
        nextSphereTitles.set(g.id,saved);
      }
      for(const line of relationLines){
        const ratio=previousInformation.counts.get(line.id);
        if(ratio===undefined)continue;
        const position=samplePolylineAt(line.screen,ratio);
        if(!position||!keepBox(relationLabelBounds(position,countWidth(line.count),16)))continue;
        addCount(line,position);
        retainedCounts.add(line.id);
        nextCounts.set(line.id,ratio);
      }
    }
    if(refreshInformation)for(const n of visibleNodes){
      if(!readableNode(n)||n.dimmed||globe&&!(n.labelPriority>=3||n.id===hovered||visualSelected.has(n.id)))continue;
      const r=Math.max(5,Math.ceil(nodeCoreRadius(nodePaint.get(n.id)?.level,visualSelected.has(n.id),isNebula)+1));
      reserve({x:n.at.x-r,y:n.at.y-r,width:r*2,height:r*2});
    }
    const labelCandidates=refreshInformation
      ?visibleNodes.filter(n=>readableNode(n)&&n.labelPriority>=0)
        .sort((a,b)=>{
          const h=Number(b.id===hovered||visualSelected.has(b.id))-Number(a.id===hovered||visualSelected.has(a.id));
          if(h)return h;
          if(b.labelPriority!==a.labelPriority)return b.labelPriority-a.labelPriority;
          if(globe){
            const deg=(index.incidentEdges.get(b.id)?.length??0)-(index.incidentEdges.get(a.id)?.length??0);
            if(deg)return deg;
            if(Math.abs(b.at.depth-a.at.depth)>4)return b.at.depth-a.at.depth;
          }
          return a.id.localeCompare(b.id);
        })
      :[];
    if(denseGlobe&&refreshInformation){
      const firstUnfocused=labelCandidates.findIndex(n=>!importantNode(n));
      if(firstUnfocused>=0)labelCandidates.length=Math.min(labelCandidates.length,Math.max(firstUnfocused,104));
    }
    const placeNodeLabel=(n:typeof nodes[number])=>{
      if(labels.has(n.id))return;
      const isImportantFocus=importantNode(n);
      if(globe&&!isImportantFocus&&globeExtraLabels>=globeNodeLabelCap)return;
      const singleCue=crossCues?.singletonByNode.get(n.id);
      const neighborSubtag=neighborSubtagByNode?.get(n.id);
      const tagShortName=singleCue?.shortName??neighborSubtag?.shortName;
      const isSel=visualSelected.has(n.id);
      const coreR=nodeCoreRadius(nodePaint.get(n.id)?.level,isSel,isNebula);
      const visualR=Math.max(
        coreR,
        isSel?coreR+4.4:0,
        props.neighborhoodFocus===n.id?coreR+7.2:0,
        singleCue?singleCue.radius+1.2:0,
      );
      const offsetX=Math.max(8,Math.ceil(visualR+5));
      const w=Math.ceil(captions.node(nodeCaption(n.name)).advance*1.06)+10;
      const subW=tagShortName?estimateCaptionWidth(tagShortName,10)+14:0;
      const tallW=Math.max(w,subW);
      const padX=globe&&!isImportantFocus?8:2;
      const padY=globe&&!isImportantFocus?5:0;
      const tryBox=(box:Rect)=>pointInRect({x:box.x,y:box.y},safeArea,-6)&&box.x+box.width<=safeArea.x+safeArea.width+6&&
        (isImportantFocus||!hitsHud(box))&&reserve(box,true);
      const place=(box:Rect,left:boolean,subtag?:boolean)=>{
        labels.set(n.id,{left,offsetX,subtag,box:offsetBox(box,n.at,-1)});
        if(globe&&!isImportantFocus)globeExtraLabels++;
      };
      if(tagShortName){
        const rightTall={x:n.at.x+offsetX-2,y:n.at.y-13,width:tallW+4,height:32};
        if(tryBox(rightTall)){place(rightTall,false,true);return;}
        const leftTall={x:n.at.x-offsetX-tallW-2,y:n.at.y-13,width:tallW+4,height:32};
        if(tryBox(leftTall)){place(leftTall,true,true);return;}
      }
      const rightBox={x:n.at.x+offsetX-padX,y:n.at.y-13-padY,width:w+padX*2,height:20+padY*2};
      const leftBox={...rightBox,x:n.at.x-offsetX-w-padX};
      if(tryBox(rightBox)){
        place(rightBox,false);
      }else if(tryBox(leftBox)){
        place(leftBox,true);
      }else if(focusIds.has(n.id)||n.id===hovered){
        labels.set(n.id,{left:false,offsetX,fallback:true,box:offsetBox(rightBox,n.at,-1)});
      }
    };
    const rankFirst=(n:typeof nodes[number])=>n.id===hovered||n.labelPriority>=3||visualSelected.has(n.id);
    if(refreshInformation){
      for(const n of labelCandidates)if(rankFirst(n))placeNodeLabel(n);
    }else{
      for(const n of visibleNodes){
        if(labels.has(n.id)||!readableNode(n)||!rankFirst(n))continue;
        const isSel=visualSelected.has(n.id);
        const coreR=nodeCoreRadius(nodePaint.get(n.id)?.level,isSel,isNebula);
        const visualR=Math.max(coreR,isSel?coreR+4.4:0,props.neighborhoodFocus===n.id?coreR+7.2:0);
        labels.set(n.id,{left:false,offsetX:Math.max(8,Math.ceil(visualR+5))});
      }
    }
    const clusterVisible=(cue:NonNullable<typeof crossCues>['clusters'][number])=>{
      if(cue.polygon)return lineVisible(cue.polygon);
      if(!cue.center||cue.screenRadius===undefined)return false;
      const r=cue.screenRadius;
      return cue.center.x+r>=-80&&cue.center.x-r<=size.width+80&&cue.center.y+r>=-30&&cue.center.y-r<=size.height+30;
    };
    const clusterBadges=new Map<string,Point>();
    if(crossCues?.clusters.length&&refreshInformation){
      const visibleNodeIds=new Set(visibleNodes.map(n=>n.id));
      for(const cue of crossCues.clusters){
        if(!clusterVisible(cue)||!cue.memberNodeIds.some(id=>visibleNodeIds.has(id)))continue;
        clusterBadges.set(cue.groupId,placeClusterBadge(cue,frame,reserve));
      }
    }
    if(mode==='layered'&&refreshInformation){
      const priority=(g:typeof groups[number])=>{
        if(visualSelected.has(g.id)||hovered===g.id||props.neighborhoodFocus===g.id)return 3;
        if(!g.dimmed&&(neighbors.groups.has(g.id)||g.parent==null))return 2;
        if(!g.dimmed)return 1;
        return 0;
      };
      const ordered=[...groups].sort((a,b)=>{
        const pa=priority(a),pb=priority(b);
        if(pa!==pb)return pb-pa;
        if(a.depth!==b.depth)return a.depth-b.depth;
        const ga=deckGeometries.get(a.id)?.visuals,gb=deckGeometries.get(b.id)?.visuals;
        const areaA=(ga?.spanW??0)*(ga?.spanH??0),areaB=(gb?.spanW??0)*(gb?.spanH??0);
        if(Math.abs(areaB-areaA)>64)return areaB-areaA;
        return a.id.localeCompare(b.id);
      });
      for(const g of ordered){
        if(layeredTitles.has(g.id))continue;
        const geom=deckGeometries.get(g.id);
        if(!geom)continue;
        const prio=priority(g);
        // Hide titles only on truly tiny far decks so dimmed decks stay softly readable on click (#4).
        if(prio===0&&(geom.visuals.spanW<76||geom.visuals.spanH<46))continue;
        if(prio<=1&&geom.visuals.spanW<64&&geom.visuals.spanH<44)continue;
        const ink=captions.group(groupCaption(g.name));
        let bounds:Rect|undefined;
        const tryReserve=(box:Rect,allowHud=false)=>{
          if((!allowHud&&hitsHud(box))||!reserve(box,true))return false;
          bounds=box;
          return true;
        };
        let placed=placePlatformTitle(geom.poly,ink,frame,box=>tryReserve(box));
        if(!placed&&prio>=3)placed=placePlatformTitle(geom.poly,ink,frame,box=>tryReserve(box,true));
        if(placed){
          layeredTitles.set(g.id,{x:placed.x,y:placed.y,align:placed.align});
          nextLayeredTitles.set(g.id,{...placed,box:offsetBox(bounds!,geom.poly[placed.cornerIdx],-1)});
        }
      }
    }
    const sphereMarkPriority=(g:typeof groups[number])=>{
      if(focusIds.has(g.id)||hovered===g.id||(!isSelectedScope&&props.aiTargetsActive&&props.aiTargets?.has(g.id)))return 4;
      if(scene.collapsedGroupIds.has(g.id))return 3;
      if(primaryChapters.has(g.id))return 2;
      return 1;
    };
    if(refreshInformation)for(const g of [...sphereMarks].sort((a,b)=>{
      const p=sphereMarkPriority(b)-sphereMarkPriority(a);
      if(p)return p;
      if(Math.abs(b.at.depth-a.at.depth)>4)return b.at.depth-a.at.depth;
      return a.id.localeCompare(b.id);
    })){
      if(sphereTitles.has(g.id))continue;
      const collapsed=scene.collapsedGroupIds.has(g.id);
      const anchorInfo=sphereTitleAnchor.get(g.id)??{at:g.at,occluded:g.occluded};
      if(!visible(anchorInfo.at))continue;
      const isPrimary=primaryChapters.has(g.id);
      const parentEmph=Boolean(g.parent&&(focusIds.has(g.parent)||hovered===g.parent));
      const emph=focusIds.has(g.id)||hovered===g.id||(!isSelectedScope&&props.aiTargetsActive&&props.aiTargets?.has(g.id));
      const nearRimStar=Boolean(globe&&collapsed&&scene.nodeIds.size===0&&((g.at.depth-globeDepth)/globe.radius>-0.28));
      if(anchorInfo.occluded&&!emph&&!nearRimStar)continue;
      if(globe&&!collapsed&&!isPrimary&&!globeZoomedIn&&!emph&&!parentEmph)continue;
      const text=globe?sphereChapterCaption(g.name,emph||globeZoomedIn):groupCaption(g.name);
      const pill=Boolean(globe&&!collapsed&&isPrimary||globe&&collapsed);
      const textW=Math.ceil(captions.group(text).advance);
      const w=pill?textW+20:textW+8;
      const h=pill?21:19;
      const offset=starSize(g.id)+(pill?8:7);
      const ax=anchorInfo.at.x,ay=anchorInfo.at.y;
      const candidates:Array<{x:number;y:number;align:'start'|'end'|'middle';box:Rect}>=pill&&!collapsed
        ?[
          {x:ax,y:ay-4,align:'middle',box:{x:ax-w/2-2,y:ay-4-h/2-2,width:w+4,height:h+4}},
          {x:ax,y:ay-16,align:'middle',box:{x:ax-w/2-2,y:ay-16-h/2-2,width:w+4,height:h+4}},
          {x:ax+offset,y:ay,align:'start',box:{x:ax+offset-2,y:ay-h/2-2,width:w+4,height:h+4}},
        ]
        :!collapsed&&globe
        ?[
          {x:ax,y:ay-2,align:'middle',box:{x:ax-w/2-2,y:ay-2-h/2-2,width:w+4,height:h+4}},
          {x:ax+offset,y:ay,align:'start',box:{x:ax+offset-2,y:ay-h/2-2,width:w+4,height:h+4}},
        ]
        :[
          {x:ax+offset,y:ay,align:'start',box:{x:ax+offset-4,y:ay-h/2-2,width:w+4,height:h+4}},
          {x:ax-offset,y:ay,align:'end',box:{x:ax-offset-w,y:ay-h/2-2,width:w+4,height:h+4}},
          {x:ax,y:ay-offset-8,align:'middle',box:{x:ax-w/2-2,y:ay-offset-8-h/2-2,width:w+4,height:h+4}},
        ];
      const place=(x:number,y:number,align:SphereTitle['align'],box:Rect)=>{
        sphereTitles.set(g.id,{x,y,align,text,width:w,pill});
        nextSphereTitles.set(g.id,{x:x-ax,y:y-ay,align,text,width:w,pill,box:offsetBox(box,anchorInfo.at,-1)});
      };
      for(const cand of candidates){
        if(!pointInRect({x:cand.box.x,y:cand.box.y},safeArea,-10)||cand.box.x+cand.box.width>safeArea.x+safeArea.width+10||
          hitsHud(cand.box)||!reserve(cand.box,true))continue;
        place(cand.x,cand.y,cand.align,cand.box);
        break;
      }
      if((emph||(collapsed&&!anchorInfo.occluded))&&!sphereTitles.has(g.id)){
        const centered=pill&&!collapsed, x=ax+(centered?0:offset);
        place(x,ay,centered?'middle':'start',{x:centered?x-w/2:x,y:ay-h/2,width:w,height:h});
      }
    }
    if(refreshInformation)for(const n of labelCandidates)if(!rankFirst(n))placeNodeLabel(n);

    if(labelObstacles){
      const candidates=relationLines.filter(line=>!retainedCounts.has(line.id)).sort((a,b)=>
        Number(b.highlighted)-Number(a.highlighted)||(globe?b.count-a.count:0)||a.id.localeCompare(b.id));
      if(globe&&scene.nodeIds.size>500){
        const budget=Math.max(24,Math.floor(width*height/15000))-retainedCounts.size;
        const important=candidates.findIndex(line=>!line.highlighted);
        if(important>=0)candidates.length=Math.min(candidates.length,Math.max(budget,important));
      }
      for(const line of relationLines){
        for(const p of [line.screen[0],line.screen.at(-1)!])labelObstacles.add({x:p.x-4,y:p.y-4,width:8,height:8});
      }
      for(const line of candidates){
        const width=countWidth(line.count);
        let position;
        if(mode==='sphere'){
          position=labelOnPolyline(line.screen,frame,width,16,box=>!labelObstacles.collides(box,2));
          if(!position&&line.highlighted)position=labelOnPolyline(line.screen,frame,width,16,box=>!hitsHud(box));
        }else{
          const xs=line.screen.map(p=>p.x),ys=line.screen.map(p=>p.y),x=Math.min(...xs),y=Math.min(...ys);
          const masks=labelObstacles.query({x,y,width:Math.max(...xs)-x,height:Math.max(...ys)-y},width);
          const spans=line.runs.filter(run=>!run.occluded);
          const obstacleSets=line.highlighted?[masks,hudOcclusions]:[masks];
          for(const obstacles of obstacleSets){
            for(const span of spans){
              position=polylineLabel(span.points,frame,obstacles,width,16);
              if(position)break;
            }
            if(position)break;
          }
        }
        if(!position)continue;
        labelObstacles.add(relationLabelBounds(position,width,16));
        addCount(line,position);
        nextCounts.set(line.id,nearestPolylineRatio(line.screen,position));
      }
    }else for(const line of relationLines){
      if(!line.highlighted||retainedCounts.has(line.id))continue;
      const position=samplePolylineAt(line.screen,.5);
      if(position&&visible(position))addCount(line,position);
    }
    const nextFreeze=refreshInformation?{scene,nodes:new Map([...labels].filter(([,label])=>label.box)),
      decks:nextLayeredTitles,sphere:nextSphereTitles,counts:nextCounts}:undefined;
    return {labels,layeredTitles,sphereTitles,sphereMarks,deckGeometries,clusterBadges,clusterVisible,relationCounts,labelObstacles,nextFreeze};
  },[refreshInformation,previousInformation,scene,nodes,groups,visibleLines,frame,safeArea,size.width,size.height,camera,
    isNebula,mode,globe,globeDepth,fullWorldFit.zoom,denseGlobe,naturalWorld.shape.surface,soleWrapperId,primaryChapters,
    props.occlusions,props.endpointPaths,props.neighborhoodFocus,props.aiTargets,props.aiTargetsActive,isSelectedScope,
    hovered,visualSelected,focusIds,nodePaint,crossCues,neighborSubtagByNode,index.incidentEdges,captions,neighbors]);
  const {labels,layeredTitles,sphereTitles,sphereMarks,deckGeometries,clusterBadges,clusterVisible,relationCounts,labelObstacles,nextFreeze}=information;
  useLayoutEffect(()=>{
    if(inMotion||nextFreeze!==frozenInformation.current)refreshClock.current={scene,clock:refreshPlan.clock};
    if(nextFreeze)frozenInformation.current=nextFreeze;
  });

  const batchDots=Boolean(simplifyDetails&&nodes.length>=150);
  const anchorCutoff=refiningInk?nodes.length-Math.floor(nodes.length*detailRatio):nodes.length;
  const orbitDots=new Map<string,{color:string;radius:number;alpha:number;paths:string[]}>();
  const shownNodes=nodes.filter((n,i)=>{
    if(!visible(n.at))return false;
    if(!batchDots||i>=anchorCutoff||n.labelPriority>=3||visualSelected.has(n.id)||labels.has(n.id))return true;
    const paint=nodePaint.get(n.id);
    const alpha=n.alpha<.31?.22:n.alpha<.58?.44:.86;
    const color=nodeAccent(n.id),radius=nodeCoreRadius(paint?.level,false,isNebula);
    const key=color+'/'+radius+'/'+alpha;
    let dots=orbitDots.get(key);
    if(!dots)orbitDots.set(key,dots={color,radius,alpha,paths:[]});
    dots.paths.push('M'+Math.round(n.at.x*10)/10+','+Math.round(n.at.y*10)/10+'h.03');
    return false;
  });

  const sphereFrameInk=globe?projectSphericalFrames({
    frames:globe.frames,
    radius:globe.radius,
    viewDir:{x:projection.direction.x,y:projection.direction.z,z:projection.direction.y},
    project,
    zoom:camera.zoom,
    viewport:{width:size.width,height:size.height},
    openGroups:openSurfaceGroups,
    primaryChapters,
    soleWrapperId,
    layoutKind:globe.layoutKind,
    groupColor:id=>groupPaint.get(id)??palette.neutral,
    focusIds,
    relatedGroups:preparedInk.relatedGroups,
    dimmedGroups:new Set(groups.filter(g=>g.dimmed).map(g=>g.id)),
    hovered:hovered??null,
    aiTargets:!isSelectedScope&&props.aiTargetsActive?props.aiTargets:undefined,
    simpleInk:simplifyDetails,
    lightGrid:props.lightGrid,
  }):null;
  const mountedGroupSet=useMemo(()=>new Set(groups.map(g=>g.id)),[groups]);
  const offscreenArrows=useMemo(()=>{
    if(!props.aiTargetsActive||!props.aiTargets?.size||!size.width)return [];
    const list=[];
    for(const id of props.aiTargets){
      const pt=anchors(id);
      if(!pt)continue;
      const screen=project(pt);
      list.push({id,name:props.nameOf?.(id)??world.nodes.get(id)?.name??world.groups.get(id)?.name??id,screen});
    }
    return computeOffscreenArrows(list,safeArea);
  },[props.aiTargetsActive,props.aiTargets,size.width,anchors,camera,width,height,left,top,safeArea,props.nameOf,world]);
  const edgeJumpArrows=useMemo(()=>{
    // Long-edge jump arrows belong strictly to `selected` scope (preserving real cross-canvas coordinates);
    // Neighbors mode compacts all 1-hop edges cleanly without needing jump arrows (#7).
    if(props.scope!=='selected'||!size.width||renderMotion)return [];
    const list=[];
    const isSel=(id:string)=>manualSelection.has(id)||selectedId===id;
    const name=(id:string)=>props.nameOf?.(id)??world.nodes.get(id)?.name??world.groups.get(id)?.name??id;
    for(const l of lineDraw){
      if(l.screen.length<2||l.kind==='outside'||!l.displayIds)continue;
      const [sourceId,targetId]=l.displayIds;
      list.push({edgeId:l.id,sourceId,targetId,sourceName:name(sourceId),targetName:name(targetId),
        screenPoints:l.screen,isSelectedScope,isSelected:isSel});
    }
    return computeEdgeJumpArrows(list,safeArea);
  },[props.scope,size.width,renderMotion,lineDraw,props.nameOf,world,isSelectedScope,manualSelection,selectedId,safeArea]);
  const activePreview=committedHover&&hitHover?.id===committedHover.id?{id:committedHover.id,at:hitHover.at}:committedHover;
  const previewNode=activePreview&&blocks.get(activePreview.id),previewEdge=activePreview&&index.edgesById.get(activePreview.id);
  const previewGroup=activePreview&&index.groupIds.has(activePreview.id)?world.groups.get(activePreview.id):undefined;
  const previewPair=activePreview&&index.relations.get(activePreview.id);
  const previewTitle=previewNode?.kind==='node'?previewNode.name:previewEdge?
    [world.nodes.get(previewEdge.sourceNodeId)?.name??world.groups.get(previewEdge.sourceNodeId)?.name??previewEdge.sourceNodeId,
      previewEdge.directed?' → ':' — ',world.nodes.get(previewEdge.targetNodeId)?.name??world.groups.get(previewEdge.targetNodeId)?.name??previewEdge.targetNodeId].join(''):
    previewPair?lineById.get(previewPair.id)?.name:previewGroup?previewGroup.name:undefined;
  const previewContent=previewNode?.kind==='node'?previewNode.content:previewEdge?.edgeContent;
  const previewMeta=useMemo(()=>{
    if(!activePreview)return undefined;
    const breadcrumb=(startGroup:string|undefined)=>{
      const parts:string[]=[];
      let cur=startGroup;
      while(cur&&cur!==index.rootId&&cur!==soleWrapperId){
        const name=world.groups.get(cur)?.name;
        if(name)parts.unshift(name.split(/[｜|]/)[0]?.trim()||name);
        cur=index.parents.get(cur);
      }
      return parts.join(' / ');
    };
    if(previewNode?.kind==='node'){
      const pathStr=breadcrumb(world.nodes.get(activePreview.id)?.owner);
      return pathStr?`子图：${pathStr}`:undefined;
    }
    if(previewEdge){
      const cross=lineById.get(activePreview.id)?.crossSubgraph;
      if(cross){
        const src=breadcrumb(cross.sourceGroupId)||world.groups.get(cross.sourceGroupId)?.name||cross.sourceGroupId;
        const dst=breadcrumb(cross.targetGroupId)||world.groups.get(cross.targetGroupId)?.name||cross.targetGroupId;
        return `跨子图：${src} ⇄ ${dst}`;
      }
      const ownerPath=breadcrumb(world.nodes.get(previewEdge.sourceNodeId)?.owner);
      return ownerPath?`子图内：${ownerPath}`:undefined;
    }
    if(previewGroup){
      const nCount=naturalWorld.shape.surface?.patches.get(previewGroup.id)?.nodeCount;
      const collapsed=scene.collapsedGroupIds.has(previewGroup.id);
      const parts:string[]=[];
      if(collapsed)parts.push('已折叠星核 · 双击展开');
      if(nCount!==undefined)parts.push(`${nCount} 个节点`);
      return parts.join(' · ')||undefined;
    }
    return undefined;
  },[activePreview,previewNode,previewEdge,previewGroup,world,index.rootId,index.parents,soleWrapperId,lineById,naturalWorld.shape.surface,scene.collapsedGroupIds]);
  const previewWidth=Math.min(width,260);
  const previewPos=activePreview&&{left:Math.max(left+8,activePreview.at.x+previewWidth+14<left+width?activePreview.at.x+14:activePreview.at.x-previewWidth-14),
    top:Math.max(10,activePreview.at.y+128<top+height?activePreview.at.y+12:activePreview.at.y-124)};
  return <><svg ref={svg} className={'granular-spatial '+(props.lightGrid?'light':'dark')} tabIndex={0} role="application"
    style={{'--active':palette.active} as CSSProperties}
    aria-label={isNebula?'局部三维星云':mode==='sphere'?'星轨球体三维图谱':'多层平面三维图谱'} data-granular-view={mode} data-spatial-scene
    data-sphere-layout={isNebula?'nebula':globe?'surface':undefined} data-dragging={dragging||undefined} data-in-motion={inMotion||undefined}
    data-refining-ink={refiningInk||undefined}
    data-spatial-yaw={camera.yaw} data-spatial-pitch={camera.pitch} data-spatial-zoom={camera.zoom}
    data-spatial-target={[camera.target.x,camera.target.y,camera.target.z].join(',')}
    data-routed-originals={scene.edges.length} data-coarse-relations={scene.relations.length}
    onPointerOver={matchPortHighlight} onPointerOut={matchPortHighlight}
    onFocus={matchPortHighlight} onBlur={matchPortHighlight}
    onPointerDownCapture={()=>{pointerPressed.current=true;setCommittedHover(null);interrupt();}} onPointerDown={e=>{
      if(e.button===0 && (e.ctrlKey||e.metaKey) && e.target instanceof Element &&
        index.groupIds.has(objectId(e.target)??'') && !e.target.matches('.group-pick, .group-name')) return;
      pointer.down(e);
    }} onPointerMove={e=>{if(e.shiftKey!==shiftHeld)setShiftHeld(e.shiftKey);pointer.move(e);}}
    onPointerUp={e=>{flushPendingCamera();pointerPressed.current=false;pointer.release(e,false);startGlobeInertia();}} onPointerCancel={e=>{flushPendingCamera();pointerPressed.current=false;stopInertia();pointer.release(e,true);}}
    onLostPointerCapture={e=>{if(!pointer.contacts.current.has(e.pointerId))return;flushPendingCamera();pointerPressed.current=false;stopInertia();pointer.release(e,true);}} onPointerLeave={leaveHover}
    onClick={e=>{if(e.detail===0)props.onSelect(objectId(e.target),e.ctrlKey||e.metaKey,{x:e.clientX,y:e.clientY},e.altKey);}}
    onDoubleClick={e=>{const target=document.elementFromPoint(e.clientX,e.clientY);
      const picked=objectId(target);
      const rect=svg.current!.getBoundingClientRect();
      const at={x:e.clientX-rect.left,y:e.clientY-rect.top};
      const id=globe&&picked&&target?.closest('.line-hit')?pickSphericalLine(lineDraw,at,globeDepth,picked)
        :picked??(target===svg.current?resolveCanvasHit?.(at)?.id:undefined);
      if(!id){nebulaInterruptFinalizeRef.current?.();moveCameraTo(fitSpatialScene(world,globe&&!isSelectedScope?undefined:scene,width,height,globe?.layoutKind==='cap'?undefined:ref.current,visibleGroupIds),true);return;}
      if(index.groupIds.has(id)||index.relations.has(id))props.onToggle(id);
      else props.onSelect(id,false,{x:e.clientX,y:e.clientY},true);}}
    onContextMenu={pointer.contextMenu}
    onKeyDown={e=>{
      if(e.defaultPrevented||e.nativeEvent.isComposing)return;
      const id=objectId(e.target);
      if(id&&e.key==='Enter'){e.preventDefault();props.onSelect(id,e.ctrlKey||e.metaKey);return;}
      if(e.ctrlKey||e.altKey||e.metaKey)return;
      if(pointer.contacts.current.size){
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();pointerPressed.current=false;interrupt();pointer.cancel();}
        return;
      }
      const delta=({ArrowLeft:[-32,0],ArrowRight:[32,0],ArrowUp:[0,-32],ArrowDown:[0,32]} as Record<string,number[]>)[e.key];
      if(delta){
        nebulaInterruptFinalizeRef.current?.();
        stopInertia();
        if(globe){
          setManual(cam=>{const cur=cam??fit;return rollGlobeCamera(cur,delta[0],delta[1],globe.radius*cur.zoom);},true);
        } else {
          const cur=ref.current;
          const pivot=resolveCenterOrbitPivot(cur);
          setManual(e.shiftKey?panCamera(cur,delta[0],delta[1])
            :orbitSpatialCamera(cur,delta[0],delta[1],pivot,isNebula||mode==='sphere'?SPHERE_PITCH_BOUNDS:undefined),true);
        }
      }else if(e.key==='+'||e.key==='='||e.key==='-'){nebulaInterruptFinalizeRef.current?.();stopInertia();setManual(zoomCamera(ref.current,e.key==='-'?1/1.2:1.2),true);}
      else if(e.key==='Home'){nebulaInterruptFinalizeRef.current?.();stopInertia();moveCameraTo(fitSpatialScene(world,globe&&!isSelectedScope?undefined:scene,width,height,globe?.layoutKind==='cap'?undefined:ref.current,visibleGroupIds),true);}
      else if(e.key==='Escape'){interrupt();beforeStep.current=null;setTrace(null);if(!props.neighborhoodFocus)props.onSelect(null);}
      else return;
      e.preventDefault();e.stopPropagation();
    }}>
    {globe&&(()=>{const center=project(origin);return <circle className="sphere-reference" data-sphere-reference
      cx={center.x} cy={center.y} r={globe.radius*camera.zoom} aria-hidden="true"/>;})()}
    {sphereFrameInk&&(simplifyDetails
      ?<g className="sphere-patch-motion" pointerEvents="none" aria-hidden="true" data-sphere-frame-batches={sphereFrameInk.motionBatches.length}>
        {sphereFrameInk.motionBatches.map(b=><path key={b.key} className="sphere-patch-ink" d={b.paths.join(' ')}
          style={{stroke:b.color,strokeWidth:b.width,strokeOpacity:b.alpha}}/>)}
      </g>
      :sphereFrameInk.restItems.map(item=><g key={item.id} className="sphere-patch"
        data-space-object={item.id} data-sphere-patch={item.id} data-sphere-tier={item.tier}
        data-selected={visualSelected.has(item.id)||undefined} data-hovered={hovered===item.id||undefined}
        style={{'--group-color':item.color} as CSSProperties}>
        {item.fillPath&&<path className="sphere-patch-fill" d={item.fillPath} fillOpacity={item.fillAlpha}/>}
        <path className="group-pick" d={item.strokePath}/>
        <path className={'sphere-patch-ink sphere-patch-tier-'+item.tier} d={item.strokePath}
          style={{strokeWidth:item.strokeWidth,strokeOpacity:item.strokeAlpha,strokeDasharray:item.dashed?'4 3':undefined}}/>
      </g>))}
    {mode==='layered'&&groups.map(g=>{
      const geom=deckGeometries.get(g.id);
      const poly=geom?.poly??[];
      const polyPts=poly.map(p=>(Math.round(p.x*10)/10)+','+(Math.round(p.y*10)/10)).join(' ');
      const on=visualSelected.has(g.id);
      const isFocusedDeck=on||hovered===g.id||props.neighborhoodFocus===g.id;
      const parentDeck=isFocusedDeck&&g.parent!=null&&mountedGroupSet.has(g.parent)?world.groups.get(g.parent):undefined;
      const anchorFootprint=parentDeck&&Math.abs(g.center.z-parentDeck.center.z)>1
        ?corners(g).map(c=>project({x:c.x,y:c.y,z:parentDeck.center.z}))
        :undefined;
      const showAnchors=Boolean(anchorFootprint&&poly.length===4&&Math.hypot(anchorFootprint[0].x-poly[0].x,anchorFootprint[0].y-poly[0].y)>=4);
      const depthTier=Math.min(4,g.depth);
      return <g key={g.id} data-space-object={g.id} data-spatial-group={g.id} data-spatial-block={g.id} data-spatial-level={g.depth}
        data-depth-tier={depthTier} data-world={`${g.center.x},${g.center.y},${g.center.z}`}
        data-occluded={g.occluded||undefined} data-covered={g.occluded&&!focusIds.has(g.id)||undefined}
        data-dimmed={g.dimmed||undefined} data-hovered={hovered===g.id||undefined}
        data-neighbor-focus={props.neighborhoodFocus===g.id||undefined} data-selected={on} data-related={neighbors.groups.has(g.id)||undefined} data-collapsed={scene.collapsedGroupIds.has(g.id)||undefined}
        role="button" tabIndex={0} aria-label={g.name+' · 第 '+g.depth+' 层'} className="granular-group"
        style={{'--group-color':groupPaint.get(g.id),'--group-dim-alpha':g.dimAlpha,'--group-depth-cue':g.depthCue} as CSSProperties}>
            {showAnchors&&anchorFootprint&&<g className="group-anchors" aria-hidden="true" pointerEvents="none">
              <polygon className="group-anchor-footprint" points={anchorFootprint.map(p=>(Math.round(p.x*10)/10)+','+(Math.round(p.y*10)/10)).join(' ')}/>
              {poly.map((topPt,i)=><g key={i}>
                <line className="group-anchor-pillar" x1={topPt.x} y1={topPt.y} x2={anchorFootprint[i].x} y2={anchorFootprint[i].y}/>
                <circle className="group-anchor-foot" cx={anchorFootprint[i].x} cy={anchorFootprint[i].y} r={2}/>
              </g>)}
            </g>}
            {geom?.visuals.skirts.map((skirt,i)=><polygon key={i} className={'group-skirt group-skirt-'+skirt.shade} points={skirt.points} aria-hidden="true" pointerEvents="none"/>)}
            <polygon className="group-glass" points={polyPts} aria-hidden="true" pointerEvents="none"/>
            <polygon className="group-pick" points={polyPts}/>
            <polygon className="group-face" points={polyPts}/>
            {geom?.visuals.topSheen&&<line className="group-sheen" x1={geom.visuals.topSheen.x1} y1={geom.visuals.topSheen.y1} x2={geom.visuals.topSheen.x2} y2={geom.visuals.topSheen.y2} aria-hidden="true" pointerEvents="none"/>}
            {geom?.visuals.bevels&&<path className="group-bevel" d={geom.visuals.bevels} aria-hidden="true" pointerEvents="none"/>}
      </g>;
    })}
    {mode==='layered'&&layeredTitles.size>0&&<g className="layered-group-titles">
      {groups.map(g=>{
        const lbl=layeredTitles.get(g.id);
        if(!lbl)return null;
        const on=visualSelected.has(g.id);
        return <text key={g.id} className="group-name" data-space-object={g.id} data-spatial-group-title={g.id}
          data-selected={on} data-dimmed={g.dimmed||undefined} data-hovered={hovered===g.id||undefined}
          data-neighbor-focus={props.neighborhoodFocus===g.id||undefined}
          x={lbl.x} y={lbl.y} textAnchor={lbl.align}
          style={{'--group-color':groupPaint.get(g.id),'--group-dim-alpha':g.dimAlpha,'--group-depth-cue':g.depthCue} as CSSProperties}>
          {groupCaption(g.name)}
        </text>;
      })}
    </g>}
    {crossCues?.clusters.map(cue=>{
      if(!clusterVisible(cue))return null;
      return <g key={cue.groupId} className="cross-cue-cluster" data-cross-cue-cluster={cue.groupId}
        data-occluded={cue.occluded||undefined} data-cue-active={cue.active||undefined} data-cue-dimmed={cue.dimmed||undefined}
        aria-hidden="true" style={{'--cue-color':cue.color} as CSSProperties}>
        {cue.mode==='layered'&&cue.polygon
          ?<>
            <polygon className="cross-cue-deck" points={cue.polygon.map(p=>p.x.toFixed(1)+','+p.y.toFixed(1)).join(' ')}/>
            {cue.cornerBevels?.map(([a,b],i)=><line key={i} className="cross-cue-bevel" x1={a.x} y1={a.y} x2={b.x} y2={b.y}/>)}
          </>
          :cue.center&&cue.screenRadius
          ?<>
            <circle className="cross-cue-shell" cx={cue.center.x} cy={cue.center.y} r={cue.screenRadius}/>
            <ellipse className="cross-cue-equator" cx={cue.center.x} cy={cue.center.y} rx={cue.screenRadius} ry={cue.equatorRy}/>
            {cue.orbitalArcs?.map((d,i)=>d?<path key={i} className="cross-cue-orbital" d={d}/>:null)}
          </>
          :null}
      </g>;
    })}
    {shownNodes.filter(n=>labels.get(n.id)?.fallback).map(n=><text key={n.id} data-space-object={n.id} aria-hidden="true"
      opacity="0" x={n.at.x+(labels.get(n.id)!.offsetX)} y={n.at.y+4}>{nodeCaption(n.name)}</text>)}
    {batches&&<g className="granular-line" pointerEvents="none" aria-hidden="true" data-orbit-batches={batches.styles.length}>
      {batches.styles.map(batch=><path key={batch.key} className="line-ink" data-occluded={batch.occluded||undefined} d={batch.paths.join('')}
        style={{stroke:batch.stroke,strokeWidth:batch.width,strokeOpacity:batch.alpha}}/>)}
    </g>}
    {mode==='layered'&&visibleLines.map(line=>line.branches?.map(branch=>{
      if(!branch.ink)return null;
      if(batches?.ids.has(line.id)&&!branch.highlighted)return null;
      const ids=branch.memberEdgeIds,selectedObject=ids.length===1?ids[0]:line.id;
      const color=linePaint.get(line.id)![branch.side];
      const points=branch.screen.map(p=>p.x+','+p.y).join(' ');
      return <g key={JSON.stringify([line.id,branch.nodeId])} className="granular-line relation-branch"
        data-relation-branch={line.id} data-branch-node={branch.nodeId} data-branch-side={branch.side}
        data-branch-members={branch.membersJson} data-member-count={ids.length} data-directed={line.directed}
        data-space-object={selectedObject} data-ink-role="branch" data-highlighted={branch.highlighted||neighbors.nodes.has(branch.nodeId)}
        style={{'--line-target':color} as CSSProperties}
        aria-label={branch.description} role="button" tabIndex={0}>
        {!renderMotion&&<polyline className="line-hit" points={points}/>}<polyline className="line-ink" points={points}
          style={{strokeWidth:Math.min(branch.ink.width,branch.highlighted?1.6:1.1),strokeOpacity:branch.ink.alpha}}/>
      </g>;
    }))}
    {visibleLines.map(l=>{
      if(batches?.ids.has(l.id))return null;
      const arrowLine=l.deckRoute?.trunk??l.screen;
      const mid=Math.max(1,Math.floor(arrowLine.length/2)),a=arrowLine[mid-1],b=arrowLine[mid];
      if(!a||!b)return null;
      const at={x:(a.x+b.x)/2,y:(a.y+b.y)/2};
      const angle=Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI;
      const onPath=pathIds.has(l.id);
      const ink=linePaint.get(l.id)!;
      if(denseGlobe&&!l.highlighted&&l.kind==='edge'&&!l.crossSubgraph&&!lineHasOwnInk(l.id)){
        const arrow=showsOrbitArrow(l,Boolean(globe))?openOrbitArrow(arrowLine):'';
        const sparseD=l.screenBeziers?.length?svgBezierPath(l.screenBeziers):svgPath(l.screen);
        return <path key={l.id} data-space-object={l.id} data-spatial-edge={l.id} data-granular-line={l.kind}
          data-directed={l.directed} className="sphere-sparse-stroke" role="button" tabIndex={0} aria-label={l.name}
          d={sparseD+arrow} stroke={ink.source} strokeWidth={l.runs[0]?.width} opacity={l.arrowAlpha}/>;
      }
      const from=l.screen[0],to=l.screen.at(-1)!;
      const gradient=(!globe||!inMotion||l.highlighted)&&ink.source!==ink.target&&(from.x!==to.x||from.y!==to.y)&&l.kind!=='outside';
      const target=l.kind==='outside'?palette.outside:ink.target;
      const runs=onPath?[{points:l.screen,alpha:1,width:l.id===activeStep?3.6:2.6,dashed:false,occluded:false}]:l.runs;
      const smoothStroke=l.screenBeziers?.length
        ?svgBezierPath(l.screenBeziers)
        :(!renderMotion&&globe&&l.screen.length>=3?smoothCurveSvg(l.screen,false):'');
      const hitPath=renderMotion?'':(smoothStroke||svgPath(l.screen));
      const lineEntering=Boolean(activeTransition?.enteringEdgeIds.has(l.id));
      const lineLeaving=Boolean(activeTransition?.pruning&&activeTransition.leavingEdgeIds.has(l.id));
      return <g key={l.id} data-space-object={l.id} data-granular-line={l.kind} data-member-count={l.count}
        data-spherical-bundle={globe&&Boolean(l.motionPoints)||undefined} data-compacted-edge={l.compacted||undefined}
        data-port-line={l.deckRoute||l.kind==='relation'?l.id:undefined}
        data-semantic-relation={l.kind==='relation'?l.id:undefined} data-count={l.count} data-directed={l.directed}
        data-path-hop={onPath||undefined} data-path-step={l.id===activeStep||undefined}
        data-neighbor-entering={lineEntering||undefined} data-neighbor-leaving={lineLeaving||undefined}
        data-neighbor-focus={props.neighborhoodFocus===l.id||undefined} data-ink-role={l.role} data-selected={visualSelected.has(l.id)} data-spatial-edge={l.kind==='relation'?undefined:l.id} aria-label={l.name} tabIndex={0} role="button"
        data-highlighted={l.highlighted} data-related={(l.kind==='relation'?neighbors.summaries:neighbors.edges).has(l.id)||undefined} className={'granular-line '+l.kind}
        style={{'--line-target':target,'--line-stroke':gradient?'url(#'+ink.gradientId+')':l.kind==='outside'?target:ink.source,
          '--state-color':l.kind==='relation'?undefined:statusColor(l.id)} as CSSProperties}>
        {gradient&&<linearGradient id={ink.gradientId} gradientUnits="userSpaceOnUse" x1={from.x} y1={from.y} x2={to.x} y2={to.y}>
          <stop offset="0" stopColor={ink.source}/><stop offset="1" stopColor={ink.target}/>
        </linearGradient>}
        {!renderMotion&&<path d={hitPath} className="line-hit"/>}
        {l.deckRoute&&runs[0]?(['source','trunk','target'] as const).map(part=><polyline key={part}
          className="line-ink" data-original-section={part} points={l.deckRoute![part].map(p=>p.x+','+p.y).join(' ')}
          style={{strokeWidth:part==='trunk'?runs[0].width:Math.min(runs[0].width,1.6),strokeOpacity:runs[0].alpha}}/>):
        runs.map((r,i)=><path key={i} className="line-ink" data-occluded={r.occluded||undefined}
          d={runs.length===1&&!r.occluded&&hitPath?hitPath:(smoothStroke||svgPath(r.points))}
          style={{strokeWidth:l.kind==='relation'?`calc(${r.width}px + var(--relation-width-add, 0px))`:r.width,
            strokeOpacity:r.alpha,strokeDasharray:r.dashed?'4 5':l.kind==='outside'&&!visualSelected.has(l.id)?'6 4':undefined}}/>)}
        {l.compacted&&<path className="compacted-edge-mark" d={svgPath(l.screen.slice(4,11))}/>}
        {showsOrbitArrow(l,Boolean(globe))&&<path className="line-arrow" opacity={onPath?1:l.arrowAlpha} pointerEvents="none" d="M-4,-3 L4,0 L-4,3 Z" transform={`translate(${at.x} ${at.y}) rotate(${angle})`}/>}
        {l.kind==='outside'&&visible(at)&&<text className="relation-count" x={at.x+4} y={at.y-4} opacity={l.arrowOccluded?.36:1}>画布外</text>}
      </g>;
    })}
    {(!globe||!inMotion)&&visibleLines.map(l=>{
      if((globe&&(denseGlobe||batches?.ids.has(l.id)))||(inMotion&&batches?.ids.has(l.id)))return null;
      const summary=l.kind==='relation';
      if(!summary&&!l.deckRoute)return null;
      const trunk=l.deckRoute?.trunk??l.screen,start=trunk[0],end=trunk[trunk.length-1];
      const ink=linePaint.get(l.id)!;
      return <g key={l.id} data-port-endpoints={l.id} data-relation-ports={summary?l.id:undefined} data-space-object={l.id}
        data-highlighted={l.highlighted} aria-hidden="true" className={'granular-line '+l.kind}
        pointerEvents={mode==='sphere'?'none':undefined} style={{'--state-color':summary?undefined:statusColor(l.id)} as CSSProperties}>
        <circle className="rim-socket" style={{'--port-color':ink.source} as CSSProperties} data-relation-port={summary?'source':undefined} data-original-port={summary?undefined:'source'}
          cx={start.x} cy={start.y} r={3.4} opacity={l.runs[0]?.alpha}/>
        <circle className="rim-socket" style={{'--port-color':ink.target} as CSSProperties} data-relation-port={summary?'target':undefined} data-original-port={summary?undefined:'target'}
          cx={end.x} cy={end.y} r={3.4} opacity={l.runs[l.runs.length-1]?.alpha}/>
      </g>;
    })}
    {crossCues?.singletons.filter(s=>visible(s.center)).map(s=><g key={s.nodeId} className="cross-cue-arc-group"
      data-cross-cue-singleton={s.groupId} data-occluded={s.occluded||undefined} data-cue-active={s.active||undefined} data-cue-dimmed={s.dimmed||undefined}
      aria-hidden="true" style={{'--cue-color':s.color} as CSSProperties}>
      {s.fullRing
        ?<circle className="cross-cue-arc-ring" cx={s.center.x} cy={s.center.y} r={s.radius}/>
        :<>
          {s.outerArcPath&&<path className="cross-cue-arc-outer" d={s.outerArcPath}/>}
          {s.arcPath&&<path className="cross-cue-arc-main" d={s.arcPath}/>}
        </>}
    </g>)}
    {crossCues?.sockets.filter(sk=>visible(sk.at)).map(sk=><g key={sk.key} className="cross-cue-socket"
      data-cross-boundary-marker={sk.edgeId} data-cross-socket-group={sk.groupId}
      data-occluded={sk.occluded||undefined} data-cue-active={sk.active||undefined} data-cue-dimmed={sk.dimmed||undefined}
      aria-hidden="true" style={{'--cue-color':sk.color} as CSSProperties}>
      <circle className="cross-cue-socket-halo" cx={sk.at.x} cy={sk.at.y} r={sk.radius+2.1}/>
      <circle className="cross-cue-socket-core" cx={sk.at.x} cy={sk.at.y} r={sk.radius}/>
    </g>)}
    {!globe&&sphereMarks.filter(g=>!scene.collapsedGroupIds.has(g.id)&&!sphereTitles.has(g.id)&&visible(g.at)).map(g=>{
      const r=starSize(g.id),{x,y}=g.at;
      return <g key={g.id} className="sphere-group-marker" data-space-object={g.id} data-spatial-group={g.id} data-spatial-block={g.id}
        data-spatial-level={g.depth} data-selected={visualSelected.has(g.id)} data-neighbor-focus={props.neighborhoodFocus===g.id||undefined}
        data-occluded={g.occluded||undefined} data-dimmed={g.dimmed||undefined} data-hovered={g.id===hovered||undefined}
        data-world={`${g.center.x},${g.center.y},${g.center.z}`} aria-label={g.name} tabIndex={0} role="button"
        opacity={g.depthCue*(g.dimmed?.42:.78)} style={{'--group-color':groupPaint.get(g.id)} as CSSProperties}>
        <circle className="group-pick" cx={x} cy={y} r={r+5}/>
        <circle className="sphere-patch-anchor" cx={x} cy={y} r={r}/>
      </g>;
    })}
    {orbitDots.size>0&&<g pointerEvents="none" aria-hidden="true">
      {[...orbitDots].map(([key,dot])=><path key={key} fill="none" d={dot.paths.join('')} stroke={dot.color}
        strokeWidth={dot.radius*2} strokeOpacity={dot.alpha} strokeLinecap="round"/>)}
    </g>}
    {shownNodes.map(n=>{
      const label=labels.get(n.id);
      const singleCue=crossCues?.singletonByNode.get(n.id);
      const subtagInfo=singleCue??neighborSubtagByNode?.get(n.id);
      const isSel=visualSelected.has(n.id);
      const isHoverHighlight=isNebula&&hovered===n.id;
      const level=nodePaint.get(n.id)?.level;
      const color=nodeAccent(n.id);
      const coreR=nodeCoreRadius(level,isSel||isHoverHighlight,isNebula);
      const haloR=coreR+(isNebula?4.8:level==='high'?4.2:level==='medium'?3.2:2.4);
      const textX=label?n.at.x+(label.left?-label.offsetX:label.offsetX):n.at.x+Math.round(coreR+4);
      const nodeEntering=Boolean(activeTransition?.enteringNodeIds.has(n.id));
      const nodeLeaving=Boolean(activeTransition?.pruning&&activeTransition.leavingNodeIds.has(n.id));
      if(denseGlobe&&!label&&!isSel&&n.labelPriority<3){
        return <circle key={n.id} className="granular-dot node-core" data-space-object={n.id} data-spatial-block={n.id}
          data-granular-node={n.id} data-spatial-point={n.id} data-occluded={n.occluded||undefined}
          data-world={`${n.p.x},${n.p.y},${n.p.z}`} data-anchor-x={n.at.anchorX} data-anchor-y={n.at.anchorY}
          data-connection-level={level} role="button" tabIndex={0} aria-label={n.name}
          cx={n.at.x} cy={n.at.y} r={coreR} fill={color} opacity={n.alpha}/>;
      }
      return <g key={n.id} data-space-object={n.id} data-spatial-block={n.id} data-granular-node={n.id} data-spatial-point={n.id}
        data-occluded={n.occluded||undefined} pointerEvents={mode==='sphere'||isNebula||readableNode(n)?undefined:'none'}
        data-neighbor-focus={props.neighborhoodFocus===n.id||undefined}
        data-neighbor-entering={nodeEntering||undefined} data-neighbor-leaving={nodeLeaving||undefined}
        data-world={`${n.p.x},${n.p.y},${n.p.z}`} data-selected={isSel||isHoverHighlight} data-hovered={hovered===n.id||undefined} role="button" tabIndex={0} aria-label={n.name} className="granular-dot"
        data-connection-level={level} data-ai-highlighted={!isSelectedScope&&props.aiTargetsActive&&props.aiTargets?.has(n.id)||undefined} data-related={neighbors.nodes.has(n.id)||undefined}
        data-anchor-x={n.at.anchorX} data-anchor-y={n.at.anchorY} opacity={n.alpha}
        style={{'--node-color':color,'--ai-color':palette.ai} as CSSProperties}>
        {!n.dimmed&&<circle aria-hidden="true" className="node-halo" cx={n.at.x} cy={n.at.y} r={haloR} pointerEvents="none"/>}
        <circle className="node-core" cx={n.at.x} cy={n.at.y} r={coreR} fill="var(--node-color)"/>
        {!n.dimmed&&(level==='high'||level==='medium'||isSel||isHoverHighlight||isNebula)&&<circle aria-hidden="true" className="node-spark" cx={n.at.x-coreR*0.24} cy={n.at.y-coreR*0.24} r={level==='high'||isSel||isHoverHighlight?2.0:1.4} pointerEvents="none"/>}
        {(isSel||isHoverHighlight)&&<circle aria-hidden="true" className="selected-ring" cx={n.at.x} cy={n.at.y} r={coreR+(isNebula?4.2:3.6)}/>}
        {props.neighborhoodFocus===n.id&&<circle aria-hidden="true" className="neighbor-focus-ring" cx={n.at.x} cy={n.at.y} r={coreR+(isNebula?7.6:6.4)}/>}
        {label&&<text x={textX} y={n.at.y+4}
          textAnchor={label.left?'end':'start'} pointerEvents={label.fallback?'none':undefined}>{nodeCaption(n.name)}</text>}
        {label?.subtag&&subtagInfo&&<text className="cross-cue-subtag" x={textX} y={n.at.y+17}
          textAnchor={label.left?'end':'start'} style={{'--cue-color':subtagInfo.color} as CSSProperties}>
          {label.left?<>{subtagInfo.shortName}<tspan className="cross-cue-subtag-dot"> •</tspan></>:<><tspan className="cross-cue-subtag-dot">• </tspan>{subtagInfo.shortName}</>}
        </text>}
      </g>;
    })}
    {sphereMarks.filter(g=>scene.collapsedGroupIds.has(g.id)&&visible(g.at)||sphereTitles.has(g.id)).map(g=>{
      const r=starSize(g.id),collapsed=scene.collapsedGroupIds.has(g.id);
      const label=sphereTitles.get(g.id),{x,y}=g.at;
      const pillRect=label?.pill?{
        x:label.align==='middle'?label.x-label.width/2:label.align==='end'?label.x-label.width:label.x,
        y:label.y-10.5,width:label.width,height:21,
      }:undefined;
      return <g key={g.id} className="sphere-group-marker" data-space-object={g.id} data-spatial-group={g.id} data-spatial-block={g.id}
        data-spatial-level={g.depth} data-star-core={collapsed||undefined} data-collapsed={collapsed||undefined}
        data-selected={visualSelected.has(g.id)} data-neighbor-focus={props.neighborhoodFocus===g.id||undefined}
        data-occluded={g.occluded||undefined} data-dimmed={g.dimmed||undefined} data-hovered={g.id===hovered||undefined}
        data-world={`${g.center.x},${g.center.y},${g.center.z}`} aria-label={g.name} tabIndex={0} role="button"
        opacity={g.depthCue*(g.dimmed?.52:1)} style={{'--group-color':groupPaint.get(g.id)} as CSSProperties}>
        {collapsed&&<>
          <circle className="group-pick" cx={x} cy={y} r={r+6}/>
          <circle className="star-core-glass" cx={x} cy={y} r={r}/>
          <ellipse className="star-core-orbit" cx={x} cy={y} rx={r+4.5} ry={r*0.48} transform={`rotate(-32 ${x} ${y})`}/>
          <ellipse className="star-core-orbit star-core-orbit-outer" cx={x} cy={y} rx={r+6.2} ry={r*0.62} transform={`rotate(25 ${x} ${y})`}/>
          <circle className="star-core-light" cx={x} cy={y} r={r*0.34}/>
        </>}
        {!collapsed&&!globe&&<>
          <circle className="group-pick" cx={x} cy={y} r={r+6}/>
          <circle className="sphere-patch-anchor" cx={x} cy={y} r={r}/>
        </>}
        {label&&(pillRect
          ?<g className="sphere-chapter-pill">
            <rect className="sphere-chapter-pill-bg" x={pillRect.x} y={pillRect.y} width={pillRect.width} height={pillRect.height} rx={10.5}/>
            <circle className="sphere-chapter-pill-dot" cx={pillRect.x+8.5} cy={label.y} r={2.8}/>
            <text className="group-name sphere-chapter-pill-text" x={pillRect.x+15} y={label.y+4} textAnchor="start">{label.text}</text>
          </g>
          :<text className="group-name" x={label.x} y={label.y+4} textAnchor={label.align}>{label.text}</text>)}
      </g>;
    })}
    {crossCues?.clusters.map(cue=>{
      const pos=clusterBadges.get(cue.groupId);
      if(!pos)return null;
      const halfW=cue.badgeWidth/2,halfH=cue.badgeHeight/2;
      return <g key={cue.groupId} className="cross-cue-badge" data-cross-cue-badge={cue.groupId}
        data-occluded={cue.occluded||undefined} data-cue-active={cue.active||undefined} data-cue-dimmed={cue.dimmed||undefined}
        aria-hidden="true" transform={`translate(${pos.x.toFixed(1)} ${pos.y.toFixed(1)})`}
        style={{'--cue-color':cue.color} as CSSProperties}>
        <rect className="cross-cue-badge-bg" x={-halfW} y={-halfH} width={cue.badgeWidth} height={cue.badgeHeight} rx={5.5}/>
        <circle className="cross-cue-badge-dot" cx={-halfW+8.5} cy={0} r={2.6}/>
        <text className="cross-cue-badge-text" x={-halfW+14.5} y={0} dominantBaseline="central">{cue.shortName}</text>
      </g>;
    })}
    {props.endpointPaths?.size&&!renderMotion&&labelObstacles ? <EdgePathLabels paths={props.endpointPaths} frame={frame} light={props.lightGrid}
      lines={lineDraw.filter(l=>l.screen.length>1).map(l=>({id:l.id,source:l.screen[0],target:l.screen[l.screen.length-1],
        hideSource:!pathIds.has(l.id)&&l.runs[0]?.occluded,hideTarget:!pathIds.has(l.id)&&l.runs.at(-1)?.occluded}))}
      obstacles={labelObstacles.rects} /> : null}
    {relationCounts.map(({id,count,width,position,dimmed,highlighted,related})=><g key={id} data-space-object={id} data-spatial-relation-expand={id}
      data-dimmed={dimmed||undefined} data-highlighted={highlighted||undefined} data-related={related||undefined} data-single={count===1||undefined}
      role="button" tabIndex={0} aria-label={'展开 '+count+' 条关系'} className="spatial-count-button"
      style={{color:linePaint.get(id)?.target}} transform={`translate(${position.x} ${position.y}) rotate(${position.angle})`}
      onPointerDown={e=>{if(e.button===0)e.stopPropagation();}} onClick={e=>{e.stopPropagation();(props.onExpandRelation??props.onToggle)(id);}}
      onDoubleClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();(props.onExpandRelation??props.onToggle)(id);}}}>
      <rect x={-width/2} y={-8} width={width} height="16" rx="8"/><text className="relation-count" textAnchor="middle" dominantBaseline="central">{count}</text>
    </g>)}
    {pointer.link&&<line data-spatial-link-preview x1={pointer.link.from.x} y1={pointer.link.from.y}
      x2={pointer.link.to.x} y2={pointer.link.to.y} pointerEvents="none"
      stroke={pointer.link.snapped?palette.drag:palette.high} strokeWidth="2" strokeDasharray="5 3"/>}
    {!pointer.link&&handles.map(h=><g key={h.end} data-spatial-handle={h.end} className="granular-link-handle"
      aria-label={h.end==='create'?'拖到另一知识节点创建关系':h.end==='source'?'拖动更换起点':'拖动更换终点'}
      transform={`translate(${h.at.x} ${h.at.y})`}>
      <circle className="handle-hit" r={8}/>
      <circle className="handle-face" r={h.end==='create'?6.2:5}/>
      {h.end==='create'
        ?<path className="handle-glyph" d="M-2.8,0 H2.8 M0,-2.8 V2.8" pointerEvents="none"/>
        :<circle className="handle-dot" r={1.8} pointerEvents="none"/>}
    </g>)}
  </svg>
    {from&&to&&<div className={'granular-path-layer'+(props.lightGrid?' light':'')} style={{left,top,width,height}}>
      <SpatialPathPanel start={from} end={to} current={activeStep} steps={path}
        nameOf={id=>world.nodes.get(id)?.name??id}
        onStart={()=>setTrace({pairKey,reversed:false,step:null})}
        onSwap={()=>{restoreStep();setTrace({pairKey,reversed:!trace?.reversed,step:null});}}
        onFocus={id=>{
          if(!pathIds.has(id))return;
          beforeStep.current??={camera:ref.current,scope:props.scope,focus:neighborhoodId};
          const next=frameSpatialTargets(world,index,scene,[id],ref.current,{width,height},mode,{unocclude:mode==='sphere',visibleGroupIds});
          if(next)moveCameraTo(next,true);
          else {
            const p=anchors(id);
            if(p)moveCameraTo({...ref.current,target:asCameraPoint(p)},true);
          }
          setTrace(t=>t&&{...t,step:id});
        }}
        onClose={()=>{restoreStep();setTrace(null);svg.current?.focus({preventScroll:true});}}/>
    </div>}
    {isSelectedScope&&!renderMotion&&props.externalLinks&&props.externalLinks.length>0&&props.onAddToSelection&&(()=>{
      const nodeScreen=new Map(nodes.map(n=>[n.id,n]));
      const capsules:PositionedExternalCapsule[]=[];
      for(const ext of props.externalLinks){
        const nd=nodeScreen.get(ext.anchorId);
        if(!nd||nd.occluded)continue;
        const at={x:nd.at.x+16,y:nd.at.y-12};
        if(!pointInRect(at,safeArea,4))continue;
        capsules.push({anchorId:ext.anchorId,at,items:ext.items});
      }
      return capsules.length>0?<SelectedExternalCapsules capsules={capsules} safeArea={safeArea} onAdd={props.onAddToSelection}/>:null;
    })()}
    {denseLightDraw&&!inMotion&&<div className="sphere-dense-badge" role="status" style={{left:left+14,bottom:(props.insets?.bottom??0)+14}}>
      精简绘制 · 保留 {scene.edges.length} 条边
    </div>}
    {activePreview&&previewPos&&previewTitle&&!renderMotion&&<div
      className={'spatial-hover-overlay'+(props.lightGrid?' light':'')}
      style={{'--active':palette.active} as CSSProperties}>
      <div className="spatial-hover-copy" data-space-object={activePreview.id} data-spatial-hover-label={activePreview.id}
        style={{left:previewPos.left,top:previewPos.top,maxWidth:previewWidth}}>
        <strong>{previewTitle}</strong>
        {previewMeta&&<small className="spatial-hover-meta">{previewMeta}</small>}
        {previewContent&&<span>{previewContent}</span>}
      </div>
    </div>}
    {edgeJumpArrows.length>0&&<CanvasEdgeJumpArrows arrows={edgeJumpArrows}
      onHoverEdges={ids=>setJumpHoveredEdges(ids?.length?new Set(ids):undefined)}
      onJump={targetId=>{
      if(props.onEdgeJump)props.onEdgeJump(targetId);
      else {
        const next=frameSpatialTargets(world,index,scene,[targetId],ref.current,{width,height},mode,{preserveZoom:true,unocclude:mode==='sphere',visibleGroupIds});
        if(next)moveCameraTo(next,true);
      }
    }}/>}
    {offscreenArrows.length>0&&<CanvasOffscreenArrows clusters={offscreenArrows} onJump={ids=>{
      if(props.onJumpAiTargets)props.onJumpAiTargets(ids);
      else {
        const next=frameSpatialTargets(world,index,scene,ids,ref.current,{width,height},mode,{unocclude:mode==='sphere',visibleGroupIds});
        if(next)moveCameraTo(next,true);
      }
    }}/>}
  </>;
}
