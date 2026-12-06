import type {GranularityIndex, GranularityProjection} from './canvasGranularity';
import type {SpatialLine, SpatialWorld} from './granularSpatialGeometry';
import type {WorldPoint} from './spatialGeometry/layout.mjs';
import {spreadProjectedPoints, type Outline, type ScreenDot} from './spatialGeometry/screenSpread.mjs';
import type { ProjectedPoint as ScreenPoint } from './spatialProjection';
import type { Rect } from '../v3/types';
import { origin } from './spatialGeometry/worldVectors';

export interface SpatialInkFocusOptions {
  hoveredId?: string | null;
  /** Additional explicitly highlighted edge IDs (e.g. hovering a long-edge jump arrow/card). */
  extraHighlightedIds?: ReadonlySet<string>;
  aiTargets?: ReadonlySet<string>;
  pathEdgeIds?: ReadonlySet<string>;
  /** In `selected` scope, highlight strictly the single focus object itself (group focus highlights only its border/shell). */
  strictFocusOnly?: boolean;
  /** In 3D `neighbors` scope, highlight active/hovered objects cleanly without dimming peers (#6 / #9). */
  noDimming?: boolean;
  /** Override mounted group set (used in 3D `neighbors` scope to omit non-focus expanded shells/platforms). */
  visibleGroupIds?: ReadonlySet<string>;
}

export interface SpatialInkPrepared {
  groups: SpatialWorld['shape']['groups'];
  nodes: SpatialWorld['shape']['nodes'];
  sphere: boolean;
  pathEdgeIds?: ReadonlySet<string>;
  pathMode: boolean;
  strictFocusOnly: boolean;
  activeSeeds: Set<string>;
  explicitSelectedEdges: Set<string>;
  explicitSelectedRelations: Set<string>;
  selectedResidual: Set<string>;
  focalNodes: Set<string>;
  relatedNodes: Set<string>;
  focalGroups: Set<string>;
  relatedGroups: Set<string>;
  incidentEdgeIds: Set<string>;
  incidentRelationIds: Set<string>;
  hasMeaningfulFocus: boolean;
  focusedLayerDepths: Set<number>;
  important: Set<string>;
  residual: Map<string, GranularityProjection['relations'][number]>;
  lineBounds: Map<string, { center: WorldPoint; radius: number }>;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export function frontHemisphereWeight(relativeDepth: number) {
  const t = clamp01((relativeDepth + 0.09) / 0.17);
  return t * t * (3 - 2 * t);
}

function lineBound(points: WorldPoint[]) {
  let x0=Infinity,y0=Infinity,z0=Infinity,x1=-Infinity,y1=-Infinity,z1=-Infinity;
  for(const p of points){
    x0=Math.min(x0,p.x);y0=Math.min(y0,p.y);z0=Math.min(z0,p.z);
    x1=Math.max(x1,p.x);y1=Math.max(y1,p.y);z1=Math.max(z1,p.z);
  }
  return {center:{x:(x0+x1)/2,y:(y0+y1)/2,z:(z0+z1)/2},radius:Math.hypot(x1-x0,y1-y0,z1-z0)/2};
}

function edgeInk(points:ScreenPoint[], emphasized:boolean, dashed=false, alphaOverride?:number, widthOverride?:number) {
  return {points,width:widthOverride??(emphasized?2.2:1.25),alpha:alphaOverride??(emphasized?1:.74),dashed,occluded:false};
}

export function platformCorners(g:SpatialWorld['shape']['groups'][number]):WorldPoint[] {
  return [[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b])=>({
    x:g.center.x+a*g.halfWidth,y:g.center.y+b*g.halfHeight,z:g.center.z
  }));
}

/** Precompute camera-invariant focus, context, and degree sets so 60fps 3D camera
 *  motion only runs projection, screen-spread, and depth attenuation. */
export function prepareSpatialInk(
  world: SpatialWorld,
  index: GranularityIndex,
  scene: GranularityProjection,
  lines: SpatialLine[],
  selected: ReadonlySet<string>,
  options: SpatialInkFocusOptions = {},
): SpatialInkPrepared {
  const mountedGroupIds=options.visibleGroupIds??scene.groupIds;
  const groups=world.shape.groups.filter(g=>mountedGroupIds.has(g.id));
  const sphere=Boolean(world.shape.surface||world.nebula);
  const nodes=world.shape.nodes.filter(n=>scene.nodeIds.has(n.id));
  const residual=new Map(scene.relations.map(r=>[r.id,r]));
  const selectedResidual=new Set<string>();

  const pathEdgeIds=options.pathEdgeIds;
  const pathMode=Boolean(pathEdgeIds && pathEdgeIds.size>0);
  const strictFocusOnly=Boolean(options.strictFocusOnly && !pathMode);
  const activeSeeds=new Set<string>(selected);
  if(options.hoveredId)activeSeeds.add(options.hoveredId);
  if(options.extraHighlightedIds)for(const id of options.extraHighlightedIds)activeSeeds.add(id);
  if(!strictFocusOnly && options.aiTargets)for(const id of options.aiTargets)activeSeeds.add(id);

  const focalNodes=new Set<string>(), relatedNodes=new Set<string>();
  const focalGroups=new Set<string>(), relatedGroups=new Set<string>();
  const explicitSelectedEdges=new Set<string>(), explicitSelectedRelations=new Set<string>();
  const incidentEdgeIds=new Set<string>(), incidentRelationIds=new Set<string>();
  const addAncestors=(id:string|undefined, targetSet:Set<string>)=>{
    let cur=id && index.groupIds.has(id)?id:id?index.parents.get(id):undefined;
    while(cur && !targetSet.has(cur)){
      targetSet.add(cur);
      cur=index.parents.get(cur);
    }
  };
  // Subtree descendants of a selected group remain clearly visible (context), without
  // pretending every child node & external edge was individually selected.
  const addSubtreeContext=(groupId:string)=>{
    const stack=[groupId];
    while(stack.length){
      const id=stack.pop()!;
      if(index.groupIds.has(id)){
        if(id!==groupId)relatedGroups.add(id);
        for(const child of index.children.get(id)??[])stack.push(child);
      }else if(index.nodeIds.has(id)){
        relatedNodes.add(id);
      }
    }
  };

  if(pathMode && pathEdgeIds){
    for(const edgeId of pathEdgeIds){
      explicitSelectedEdges.add(edgeId);
      incidentEdgeIds.add(edgeId);
      const edge=index.edgesById.get(edgeId);
      if(edge){
        focalNodes.add(edge.sourceNodeId);focalNodes.add(edge.targetNodeId);
        addAncestors(edge.sourceNodeId,focalGroups);addAncestors(edge.targetNodeId,focalGroups);
      }
    }
  } else if(strictFocusOnly) {
    // Only the explicit focus object highlights; a group focus highlights strictly its own border/shell.
    for(const id of activeSeeds){
      if(id===index.rootId)continue;
      if(index.nodeIds.has(id)) focalNodes.add(id);
      else if(index.groupIds.has(id)) focalGroups.add(id);
      else if(index.edgesById.has(id)) { explicitSelectedEdges.add(id); incidentEdgeIds.add(id); }
      else if(index.relations.has(id)) { explicitSelectedRelations.add(id); incidentRelationIds.add(id); }
    }
  } else {
    const focalGroupMembers = new Set<string>();
    const collectGroupMembers = (groupId: string) => {
      const stack = [groupId];
      while (stack.length) {
        const cur = stack.pop()!;
        for (const child of index.children.get(cur) ?? []) {
          if (index.groupIds.has(child)) stack.push(child);
          else if (index.nodeIds.has(child)) focalGroupMembers.add(child);
        }
      }
    };
    for(const id of activeSeeds){
      if(id===index.rootId)continue;
      if(index.nodeIds.has(id)){
        focalNodes.add(id);
        addAncestors(id,relatedGroups);
      } else if(index.groupIds.has(id)){
        focalGroups.add(id);
        addSubtreeContext(id);
        if(sphere)collectGroupMembers(id);
        addAncestors(id,relatedGroups);
      }
      const edge=index.edgesById.get(id);
      if(edge){
        explicitSelectedEdges.add(id);
        incidentEdgeIds.add(id);
        // Endpoints of a selected edge stay clearly readable as context, without cascading
        // into focalNodes (which would light up every 2-hop edge touching those endpoints).
        relatedNodes.add(edge.sourceNodeId);relatedNodes.add(edge.targetNodeId);
        addAncestors(edge.sourceNodeId,relatedGroups);addAncestors(edge.targetNodeId,relatedGroups);
        const pairId=index.relationOfEdge.get(id);
        if(pairId&&residual.get(pairId)?.memberEdgeIds.includes(id))selectedResidual.add(pairId);
      }
      const pair=index.relations.get(id);
      if(pair){
        explicitSelectedRelations.add(id);
        incidentRelationIds.add(id);
        relatedGroups.add(pair.sourceSubgraphId);relatedGroups.add(pair.targetSubgraphId);
        addAncestors(pair.sourceSubgraphId,relatedGroups);addAncestors(pair.targetSubgraphId,relatedGroups);
      }
    }
    if(focalNodes.size || focalGroups.size){
      for(const line of lines){
        const e=index.edgesById.get(line.id);
        if(e){
          const [source,target]=line.displayIds??[e.sourceNodeId,e.targetNodeId];
          const touchesFocalNode=focalNodes.has(source)||focalNodes.has(target)||focalGroups.has(source)||focalGroups.has(target);
          const touchesFocalGroup=sphere&&focalGroupMembers.size>0&&(focalGroupMembers.has(e.sourceNodeId)||focalGroupMembers.has(e.targetNodeId));
          const insideSelectedGroup=focalGroups.size>0&&(
            (relatedNodes.has(e.sourceNodeId)||focalNodes.has(e.sourceNodeId))&&
            (relatedNodes.has(e.targetNodeId)||focalNodes.has(e.targetNodeId))
          );
          if(touchesFocalNode||touchesFocalGroup){
            incidentEdgeIds.add(line.id);
            relatedNodes.add(e.sourceNodeId);relatedNodes.add(e.targetNodeId);
            addAncestors(e.sourceNodeId,relatedGroups);addAncestors(e.targetNodeId,relatedGroups);
          } else if(insideSelectedGroup){
            incidentEdgeIds.add(line.id);
          }
        } else if(line.kind==='relation'){
          const pair=index.relations.get(line.id);
          if(pair && (focalGroups.has(pair.sourceSubgraphId)||focalGroups.has(pair.targetSubgraphId)||
            focalNodes.has(pair.sourceSubgraphId)||focalNodes.has(pair.targetSubgraphId))){
            incidentRelationIds.add(line.id);
            relatedGroups.add(pair.sourceSubgraphId);relatedGroups.add(pair.targetSubgraphId);
            addAncestors(pair.sourceSubgraphId,relatedGroups);addAncestors(pair.targetSubgraphId,relatedGroups);
          }
        }
      }
    }
  }

  const hasMeaningfulFocus = !strictFocusOnly && !options.noDimming && (pathMode || focalNodes.size > 0 || focalGroups.size > 0 || explicitSelectedEdges.size > 0 || explicitSelectedRelations.size > 0);
  // In layered mode, track which depth levels own focused objects so non-focused layers gently recede.
  const focusedLayerDepths = new Set<number>();
  if(!sphere && hasMeaningfulFocus){
    for(const g of groups){
      if(g.parent!=null && (focalGroups.has(g.id) || relatedGroups.has(g.id))) focusedLayerDepths.add(g.depth);
    }
  }

  const important=new Set<string>();
  const degrees=nodes.map(n=>index.incidentEdges.get(n.id)?.length??0).sort((a,b)=>a-b);
  const threshold=Math.max(3,degrees[Math.floor(degrees.length*.9)]??3);
  for(const n of nodes)if((index.incidentEdges.get(n.id)?.length??0)>=threshold)important.add(n.id);
  const lineBounds=new Map<string,{center:WorldPoint;radius:number}>();
  if(sphere)for(const line of lines)lineBounds.set(line.id,lineBound(line.points));

  return {
    groups, nodes, sphere, pathEdgeIds, pathMode, strictFocusOnly, activeSeeds,
    explicitSelectedEdges, explicitSelectedRelations, selectedResidual,
    focalNodes, relatedNodes, focalGroups, relatedGroups, incidentEdgeIds, incidentRelationIds,
    hasMeaningfulFocus, focusedLayerDepths, important, residual, lineBounds,
  };
}

/** Sketch in CSS pixels. Geometry and semantic endpoints are read-only throughout the frame. */
export function projectSpatialInk(world:SpatialWorld,index:GranularityIndex,scene:GranularityProjection,
  lines:SpatialLine[],project:(p:WorldPoint)=>ScreenPoint,scale:number,selected:ReadonlySet<string>,
  options:SpatialInkFocusOptions={},preparedOverride?:SpatialInkPrepared,
  frame?:{view:Rect;inMotion:boolean;hoveredId?:string|null}) {
  const prep = preparedOverride ?? prepareSpatialInk(world, index, scene, lines, selected, options);
  const {
    groups, nodes, sphere, pathEdgeIds, pathMode, strictFocusOnly, activeSeeds,
    explicitSelectedEdges, explicitSelectedRelations, selectedResidual,
    focalNodes, relatedNodes, focalGroups, relatedGroups, incidentEdgeIds, incidentRelationIds,
    hasMeaningfulFocus, focusedLayerDepths, important, residual, lineBounds,
  } = prep;
  const member=(id:string)=>residual.has(index.relationOfEdge.get(id)??'');

  const points:ScreenDot[]=nodes.map(node=>{
    const p=project(node.p);
    return {...p,id:node.id,anchorX:p.x,anchorY:p.y};
  });
  const groupCenters=groups.map(g=>project(g.center));
  const surfaceRadius=world.shape.surface?.radius;
  const equator=surfaceRadius?project(origin).depth:0;
  const surfaceDepth=(depth:number)=>(depth-equator)/(surfaceRadius??1);

  // Continuous front-to-back depth range for orthographic depth cue in both sphere and layered modes.
  let far=Infinity, near=-Infinity;
  for(const p of points){ if(p.depth<far)far=p.depth; if(p.depth>near)near=p.depth; }
  for(const c of groupCenters){ if(c.depth<far)far=c.depth; if(c.depth>near)near=c.depth; }
  const depthRange = near - far;
  const hasDepthCue = depthRange > 1e-4;
  const proximity = (depth: number) => depthRange > 1e-6 ? clamp01((depth - far) / depthRange) : 0.5;

  if(!sphere){
    const outlines:Outline[]=groups.map(g=>{
      const corners=platformCorners(g).map(project),xs=corners.map(p=>p.x),ys=corners.map(p=>p.y);
      return {corners,left:Math.min(...xs),right:Math.max(...xs),top:Math.min(...ys),bottom:Math.max(...ys)};
    });
    spreadProjectedPoints(points,outlines,{preferred:focalNodes,important,pinned:focalNodes});
  }
  const dots=sphere?undefined:new Map(points.map(point=>[point.id,point]));
  const nodeDraw=nodes.map((n,i)=>{
    const at=points[i];
    const depth=surfaceDepth(at.depth);
    const occluded=Boolean(surfaceRadius&&depth<0);
    const isFocal=focalNodes.has(n.id);
    const isNeighbor=!pathMode && relatedNodes.has(n.id);
    const dimmed=hasMeaningfulFocus && !isFocal && !isNeighbor;
    let alpha:number;
    if(isFocal||frame?.hoveredId===n.id) alpha=1;
    else if(surfaceRadius){
      const front=frontHemisphereWeight(depth);
      alpha=(0.14+0.12*clamp01(depth+1))*(1-front)+(0.78+0.22*clamp01(depth))*front;
      if(dimmed)alpha=Math.max(front>0.35?0.38:0.12,alpha*0.48);
    }
    else if(isNeighbor) alpha=.96;
    else if(dimmed){
      if(sphere) alpha=.38+.18*proximity(at.depth);
      else {
        const ownerDepth=world.groups.get(n.owner)?.depth;
        alpha=ownerDepth!==undefined && focusedLayerDepths.has(ownerDepth)?.48:.34;
      }
    } else if(sphere){
      alpha=.61+.38*proximity(at.depth);
    } else {
      alpha=hasDepthCue?.78+.21*proximity(at.depth):.97;
    }
    // Keep non-focal nodes eligible for soft muted labels (`labelPriority = 0`) instead of erasing all text on click (#4).
    const labelPriority=isFocal||frame?.hoveredId===n.id?3:isNeighbor?2:!dimmed&&important.has(n.id)?1:!dimmed?0.5:0;
    return {...n,at,alpha,labelPriority,occluded,dimmed};
  }).sort((a,b)=>sphere?Number(b.labelPriority!==3)-Number(a.labelPriority!==3)||a.at.depth-b.at.depth:a.at.depth-b.at.depth);

  const lineDraw=lines.flatMap(line=>{
    const bound=lineBounds.get(line.id);
    if(bound&&frame){
      const p=project(bound.center), r=bound.radius*scale+36, v=frame.view;
      if(p.x+r<v.x||p.x-r>v.x+v.width||p.y+r<v.y||p.y-r>v.y+v.height)return [];
    }
    const pairId=index.relationOfEdge.get(line.id);
    const relationSelected=explicitSelectedEdges.has(line.id) || explicitSelectedRelations.has(line.id) || frame?.hoveredId===line.id;
    const isOnPath=Boolean(pathEdgeIds?.has(line.id));
    const highlighted=isOnPath||relationSelected||(!strictFocusOnly&&(
      (!surfaceRadius||!frame?.inMotion)&&!!pairId&&explicitSelectedRelations.has(pairId)||selectedResidual.has(line.id)
    ));
    const samples=frame?.inMotion&&!highlighted&&line.motionPoints?line.motionPoints:line.points;
    const screen=samples.map(project);
    const screenBeziers=line.bezierSegments
      ?line.bezierSegments.map(seg=>[project(seg[0]),project(seg[1]),project(seg[2]),project(seg[3])] as [ScreenPoint,ScreenPoint,ScreenPoint,ScreenPoint])
      :undefined;
    if(!sphere&&line.kind!=='relation'&&line.displayIds&&screen.length>=2){
      const from=dots?.get(line.displayIds[0]),to=dots?.get(line.displayIds[1]);
      if(from)screen[0]=from;
      if(to)screen[screen.length-1]=to;
    }
    // A disclosed original stays one selectable path. Its inner pieces
    // follow the spread dots while the two published rim points stay fixed.
    let deckRoute;
    if(line.trunkPoints){
      const start=line.points.indexOf(line.trunkPoints[0]),end=start+line.trunkPoints.length-1;
      deckRoute={source:screen.slice(0,start+1),trunk:screen.slice(start,end+1),target:screen.slice(end)};
    }
    const role=line.kind==='relation'?'trunk':member(line.id)?'branch':
      index.edgeScopes.get(line.id)==='internal'?'internal':'single';
    const branches=line.branches?.map(branch=>{
      const at=dots!.get(branch.nodeId)!;
      const fromNode=branch.side==='source';
      const gate=fromNode?screen[0]:screen[screen.length-1];
      const points=branch.points.map((p,i)=>{
        if(i===0)return fromNode?at:gate;
        if(i===branch.points.length-1)return fromNode?gate:at;
        return project(p);
      });
      const memberSelected=activeSeeds.size>0&&(branch.memberEdgeIds.some(id=>activeSeeds.has(id))||focalNodes.has(branch.nodeId));
      const active=relationSelected||memberSelected;
      const branchAlpha=hasMeaningfulFocus&&!active?.2:undefined;
      const ink=edgeInk(points,active,true,branchAlpha);
      return {...branch,screen:points,ink,highlighted:active};
    });
    const isIncident=incidentEdgeIds.has(line.id) || (line.kind==='relation' && incidentRelationIds.has(line.id));
    // Strictly distinguish directly highlighted/selected edges from context-incident edges:
    // incident edges remain un-dimmed and crisp, while `highlighted` is reserved for direct
    // selection, path trace, or relation expansion so Ctrl+selecting a neighbor edge visibly reacts.
    const contextVisible = !strictFocusOnly && !pathMode && isIncident;
    const dimmed=hasMeaningfulFocus && !highlighted && !contextVisible;

    let baseAlpha:number|undefined;
    let baseWidth:number|undefined;
    const mid=Math.floor(screen.length/2);
    const depth=mid>0?(screen[mid].depth+screen[mid-1].depth)/2:screen[mid]?.depth??equator;
    const relativeDepth=surfaceDepth(depth);
    if(highlighted) { baseAlpha=1; baseWidth=line.kind==='relation'?2.8:2.5; }
    else if(surfaceRadius){
      const front=frontHemisphereWeight(relativeDepth);
      const isRelation=line.kind==='relation';
      const isCross=line.kind==='edge'&&Boolean(line.crossSubgraph);
      if(contextVisible){
        // Focused / hover-spotlight incident edges leap forward clearly against the quiet background.
        baseAlpha=0.46+0.48*front;
        baseWidth=isRelation?1.8+Math.min(2.2,Math.log2(Math.max(1,line.count))*0.52):1.85;
      }else if(isRelation){
        const low=0.16+0.12*clamp01(relativeDepth+1);
        const high=0.54+0.34*clamp01(relativeDepth+0.26);
        baseAlpha=(low+(high-low)*front)*(dimmed?0.20:1);
        baseWidth=1.45+Math.min(2.3,Math.log2(Math.max(1,line.count))*0.55);
      }else if(isCross){
        // Holten HEB optical stacking: lone resting cross-chapter edges stay gossamer-light so
        // bundled high-traffic rivers glow naturally without turning the core into a yarn ball.
        const low=0.03+0.025*clamp01(relativeDepth+1);
        const high=0.105+0.115*clamp01(relativeDepth+0.24);
        baseAlpha=(low+(high-low)*front)*(dimmed?0.28:1);
        baseWidth=0.95;
      }else{
        // Intra-subgraph shell edges stay gently readable locally and recede sharply on spotlight.
        const low=0.04+0.035*clamp01(relativeDepth+1);
        const high=0.22+0.20*clamp01(relativeDepth+0.24);
        baseAlpha=(low+(high-low)*front)*(dimmed?0.18:1);
        baseWidth=1.1;
      }
    }
    else if(contextVisible) { baseAlpha=.88; baseWidth=1.55; }
    else if(dimmed) baseAlpha=sphere?(pathMode?.10:.14):(pathMode?.12:.18);
    else if(screen.length>=2 && (sphere || hasDepthCue)){
      baseAlpha=sphere ? .56+.36*proximity(depth) : .56+.28*proximity(depth);
    }

    // A disclosed original has normal ink even while its siblings remain aggregated.
    const ink=edgeInk(screen,highlighted,false,baseAlpha,baseWidth);
    const runs=screen.length<2?[]:[ink];
    const arrowOccluded=Boolean(surfaceRadius&&relativeDepth<0&&!highlighted);
    return [{...line,branches,screen,screenBeziers,deckRoute,runs,role,highlighted,contextVisible,dimmed,arrowOccluded,arrowAlpha:ink.alpha,depth}];
  }).sort((a,b)=>Number(a.highlighted)-Number(b.highlighted)||
    (surfaceRadius?a.depth-b.depth:Number(a.kind==='relation')-Number(b.kind==='relation')));

  const groupDraw=groups.map((g,i)=>{
    const at=groupCenters[i];
    const rel=surfaceDepth(at.depth);
    const occluded=Boolean(surfaceRadius&&g.parent!=null&&rel<0);
    const isForeground=g.parent==null || focalGroups.has(g.id) || (!pathMode && relatedGroups.has(g.id));
    const dimmed=hasMeaningfulFocus && !isForeground;
    const dimAlpha=dimmed?(sphere?(occluded?.15:.34):focusedLayerDepths.has(g.depth)?.54:.36):undefined;
    const centerDepth=at.depth;
    const emph=activeSeeds.has(g.id)||focalGroups.has(g.id)||frame?.hoveredId===g.id;
    const depthCue=surfaceRadius&&g.parent!=null&&!emph ? .19+.81*frontHemisphereWeight(rel)
      : hasDepthCue&&!dimmed&&!sphere ? .78+.22*proximity(centerDepth) : 1;
    return {...g,at,occluded,dimmed,dimAlpha,centerDepth,depthCue};
  });
  // For parallel horizontal decks viewed from above, higher world Z is strictly closer at every
  // overlapping pixel. Sort ascending by depth (and far-to-near within a level) so deeper glass
  // fills never suffer reverse-occlusion against child decks.
  if(!sphere){
    groupDraw.sort((a,b)=>a.depth-b.depth || a.centerDepth-b.centerDepth || a.id.localeCompare(b.id));
  }
  else groupDraw.sort((a,b)=>a.centerDepth-b.centerDepth);
  return {groups:groupDraw,nodes:nodeDraw,lines:lineDraw};
}

function cubicPointToChordErr(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / Math.sqrt(len2);
}

export function pickSphericalLine(lines: ReturnType<typeof projectSpatialInk>['lines'], at: {x:number;y:number},
  equator: number, fallback?: string) {
  let id=fallback, bestTier=3, bestDist=Infinity, bestDepth=-Infinity;
  const testSegment=(line: ReturnType<typeof projectSpatialInk>['lines'][number], ax:number, ay:number, ad:number, bx:number, by:number, bd:number, tol:number, isCoreInterior:boolean)=>{
    if(at.x<Math.min(ax,bx)-tol||at.x>Math.max(ax,bx)+tol||at.y<Math.min(ay,by)-tol||at.y>Math.max(ay,by)+tol)return;
    const dx=bx-ax,dy=by-ay;
    const t=clamp01(((at.x-ax)*dx+(at.y-ay)*dy)/(dx*dx+dy*dy||1));
    const distSq=(at.x-ax-dx*t)**2+(at.y-ay-dy*t)**2;
    if(distSq>tol*tol)return;
    const depth=ad+(bd-ad)*t;
    // Strict 3-tier priority (M2 #5): 0 = front hemisphere shell, 1 = hollow sphere core, 2 = back hemisphere.
    // A valid front hit ALWAYS beats any core or back hit regardless of 0–2px distance delta.
    const tier=isCoreInterior?1:depth>=equator?0:2;
    const effectiveDist=distSq-(line.highlighted?0.35:0);
    if(tier<bestTier||(tier===bestTier&&(effectiveDist<bestDist-0.18||(Math.abs(effectiveDist-bestDist)<=0.18&&depth>bestDepth)))){
      id=line.id;bestTier=tier;bestDist=effectiveDist;bestDepth=depth;
    }
  };
  for(const line of lines){
    const tolerance=line.kind==='relation'?6:line.crossSubgraph?4.5:5.5;
    if(line.screenBeziers?.length){
      // Evaluate the EXACT rendered cubic Bezier control points with screen-error-bounded adaptive subdivision
      // so picking matches visible curves to <0.35px at any zoom, both idle and during motion (P1-7).
      const segs=line.screenBeziers;
      const totalSegs=segs.length;
      for(let s=0;s<totalSegs;s++){
        const [p0,c1,c2,p3]=segs[s];
        const minX=Math.min(p0.x,c1.x,c2.x,p3.x)-tolerance;
        const maxX=Math.max(p0.x,c1.x,c2.x,p3.x)+tolerance;
        if(at.x<minX||at.x>maxX)continue;
        const minY=Math.min(p0.y,c1.y,c2.y,p3.y)-tolerance;
        const maxY=Math.max(p0.y,c1.y,c2.y,p3.y)+tolerance;
        if(at.y<minY||at.y>maxY)continue;
        const flatErr=Math.max(cubicPointToChordErr(c1,p0,p3),cubicPointToChordErr(c2,p0,p3));
        const steps=Math.min(28,Math.max(1,Math.ceil(Math.sqrt(flatErr/0.30))));
        let px=p0.x,py=p0.y,pd=p0.depth;
        for(let k=1;k<=steps;k++){
          const u=k/steps,iu=1-u;
          const b0=iu*iu*iu,b1=3*iu*iu*u,b2=3*iu*u*u,b3=u*u*u;
          const nx=b0*p0.x+b1*c1.x+b2*c2.x+b3*p3.x;
          const ny=b0*p0.y+b1*c1.y+b2*c2.y+b3*p3.y;
          const nd=b0*p0.depth+b1*c1.depth+b2*c2.depth+b3*p3.depth;
          const midFrac=(s+(k-0.5)/steps)/totalSegs;
          const isCoreInterior=Boolean(line.inSphereCore&&midFrac>0.08&&midFrac<0.92);
          testSegment(line,px,py,pd,nx,ny,nd,tolerance,isCoreInterior);
          px=nx;py=ny;pd=nd;
        }
      }
      continue;
    }
    for(let i=1;i<line.screen.length;i++){
      const a=line.screen[i-1], b=line.screen[i];
      const isCoreInterior=Boolean(line.inSphereCore&&i>1&&i<line.screen.length-1);
      testSegment(line,a.x,a.y,a.depth,b.x,b.y,b.depth,tolerance,isCoreInterior);
    }
  }
  return id;
}
