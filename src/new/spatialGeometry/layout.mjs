// XY is the document plane, Z is physical height. All lengths are in the
// original document's world units. Only these transient objects acquire Z.
import { sphericalSurface } from './sphericalSurface.mjs';

const dist = (a,b) => Math.hypot(a.x-b.x, a.y-b.y, a.z-b.z);
const midpoint = r => ({x:r.x+r.width/2,y:r.y+r.height/2});

function nodeSpacing(positions) {
  const nearest = [];
  for (const points of positions.values()) for (let i=0;i<points.length;i+=Math.max(1,Math.floor(points.length/256))) {
    const p=points[i];
    let length = Infinity;
    for (const q of points) if (p !== q) length = Math.min(length,dist(p,q));
    if (Number.isFinite(length) && length>0) nearest.push(length);
  }
  nearest.sort((a,b)=>a-b);
  const mid = Math.floor(nearest.length/2);
  return nearest.length ? (nearest[mid]+nearest[Math.floor((nearest.length-1)/2)])/2 : null;
}

function hierarchy(data) {
  const groups = new Map(data.groups.map(g=>[g.id,g]));
  const children = new Map(data.groups.map(g=>[g.id,[]]));
  const owned = new Map(data.groups.map(g=>[g.id,[]]));
  for (const g of data.groups) if (g.parent!=null) children.get(g.parent).push(g);
  for (const n of data.nodes) owned.get(n.owner).push(n);
  return {groups,children,owned};
}

// Longest directed distance to a sink after contracting each directed cycle.
// An undirected component or a pure cycle acquires no artificial height.
function localRanks(data,tree) {
  const node = new Map(data.nodes.map(n=>[n.id,n]));
  const outgoing = new Map(data.nodes.map(n=>[n.id,[]]));
  for (const e of data.edges) if (e.directed && node.get(e.source).owner===node.get(e.target).owner)
    outgoing.get(e.source).push(e.target);
  const height = new Map();
  for (const nodes of tree.owned.values()) {
    let next=0;
    const visitOrder=new Map(), low=new Map(), pending=[], active=new Set(), component=new Map(), parts=[];
    function visit(id) {
      visitOrder.set(id,next); low.set(id,next++); pending.push(id); active.add(id);
      for (const to of outgoing.get(id)) {
        if (!visitOrder.has(to)) {visit(to); low.set(id,Math.min(low.get(id),low.get(to)));}
        else if (active.has(to)) low.set(id,Math.min(low.get(id),visitOrder.get(to)));
      }
      if (low.get(id)!==visitOrder.get(id)) return;
      const members=[];
      do {const v=pending.pop(); active.delete(v); component.set(v,parts.length); members.push(v);} while(members.at(-1)!==id);
      parts.push(members);
    }
    nodes.forEach(n=>{if (!visitOrder.has(n.id)) visit(n.id);});
    const ranks=[];
    for (const members of parts) {
      let rank=0;
      for (const id of members) for (const to of outgoing.get(id)) {
        const target=component.get(to);
        if (target !== ranks.length) rank=Math.max(rank,1+ranks[target]);
      }
      ranks.push(rank);
    }
    const maxRank=ranks.reduce((a,b)=>Math.max(a,b),0);
    if (maxRank) for (const n of nodes) height.set(n.id, .36*(ranks[component.get(n.id)]/maxRank-.5));
  }
  return height;
}

function resolveLayerGap(data, spacing, layerGapOption) {
  if (typeof layerGapOption === 'number') return spacing * layerGapOption;
  const { minMultiplier = 2.5, maxMultiplier = 5, targetSpanRatio = 0.25, fixedGap } = layerGapOption ?? {};
  if (typeof fixedGap === 'number' && Number.isFinite(fixedGap) && fixedGap > 0) return fixedGap;
  const minGap = spacing * minMultiplier;
  const maxGap = Math.max(minGap, spacing * maxMultiplier);
  let minDepth = Infinity, maxDepth = -Infinity, rootSpan = 0;
  for (const g of data.groups) {
    if (g.depth < minDepth) minDepth = g.depth;
    if (g.depth > maxDepth) maxDepth = g.depth;
    if (g.parent == null) rootSpan = Math.max(rootSpan, g.rect.width, g.rect.height);
  }
  if (!rootSpan) {
    for (const g of data.groups) rootSpan = Math.max(rootSpan, g.rect.width, g.rect.height);
  }
  const depthSpan = Number.isFinite(minDepth) ? maxDepth - minDepth : 0;
  if (depthSpan <= 0 || rootSpan <= 0) return minGap;
  const desired = (rootSpan * targetSpanRatio) / depthSpan;
  return Math.max(minGap, Math.min(maxGap, desired));
}

function planar(data,tree,mode,spacing,layerGapOption) {
  const layerGap=resolveLayerGap(data,spacing,layerGapOption);
  const ranks=mode==='offset'?localRanks(data,tree):new Map();
  const groups=data.groups.map(g=>{
    const halfWidth=g.rect.width/2,halfHeight=g.rect.height/2;
    return {...g,shape:'plane',center:{...midpoint(g.rect),z:g.depth*layerGap},halfWidth,halfHeight,radius:Math.hypot(halfWidth,halfHeight)};
  });
  const nodes=data.nodes.map(n=>{
    const depth=tree.groups.get(n.owner).depth;
    const baselineZ=(depth+(ranks.get(n.id)??0))*spacing;
    return {...n,p:{x:n.x,y:n.y,z:baselineZ+depth*(layerGap-spacing)}};
  });
  return {groups,nodes,spacing,layerGap};
}

// Count links between the two branches immediately under their common owner.
function branchLinks(data,tree) {
  const chains=new Map();
  function groupChain(id) {
    if (!chains.has(id)) {
      const parent=tree.groups.get(id).parent;
      chains.set(id,parent==null?[id]:[...groupChain(parent),id]);
    }
    return chains.get(id);
  }
  for (const id of tree.groups.keys()) groupChain(id);
  for (const n of data.nodes) chains.set(n.id,[...groupChain(n.owner),n.id]);
  const links=new Map([...tree.groups.keys()].map(id=>[id,new Map()]));
  for(const e of data.edges) {
    const a=chains.get(e.source),b=chains.get(e.target);
    if(!a||!b)continue;
    let i=0;while(i<a.length && i<b.length && a[i]===b[i]) i++;
    if (!i || i===a.length || i===b.length) continue;
    const neighbors=links.get(a[i-1]);
    for(const [from,to] of [[a[i],b[i]],[b[i],a[i]]]) {
      if (!neighbors.has(from)) neighbors.set(from,new Map());
      const peers=neighbors.get(from);
      peers.set(to,(peers.get(to)??0)+1);
    }
  }
  return links;
}

export function layout(data,mode,layerGapMultiplier=1) {
  if (!['plane','offset','sphere'].includes(mode)) throw new RangeError('Unknown layout: '+mode);
  const tree=hierarchy(data);
  const spacing=nodeSpacing(new Map([...tree.owned].map(([g,ns])=>[g,ns.map(n=>({x:n.x,y:n.y,z:0}))])))??140;
  return mode==='sphere'
    ? sphericalSurface(data,tree,spacing,branchLinks(data,tree))
    : planar(data,tree,mode,spacing,layerGapMultiplier);
}
