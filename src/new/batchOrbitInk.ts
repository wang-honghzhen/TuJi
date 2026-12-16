import type { projectSpatialInk } from './projectSpatialInk';

type DrawLine = ReturnType<typeof projectSpatialInk>['lines'][number];
interface StrokeBatch {
  key:string;
  width:number;
  stroke:string;
  alpha:number;
  occluded:boolean;
  paths:string[];
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const polylinePath = (points: readonly {x:number;y:number}[]) => {
  let path = '';
  for (const {x,y} of points) path += (path ? 'L' : 'M') + r1(x) + ',' + r1(y);
  return path;
};

export function openOrbitArrow(points: readonly {x:number;y:number}[]) {
  const mid = Math.max(1, Math.floor(points.length / 2)), a = points[mid - 1], b = points[mid];
  if (!a || !b) return '';
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (!length) return '';
  const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
  const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
  return polylinePath([
    { x: x - 4 * dx - 3 * dy, y: y - 4 * dy + 3 * dx },
    { x: x + 4 * dx, y: y + 4 * dy },
    { x: x - 4 * dx + 3 * dy, y: y - 4 * dy - 3 * dx },
  ]);
}

export const showsOrbitArrow = (line: Pick<DrawLine, 'directed' | 'kind' | 'highlighted' | 'contextVisible' | 'crossSubgraph'>, surface: boolean) =>
  line.directed && (!surface || line.kind === 'relation' || line.highlighted || line.contextVisible || !line.crossSubgraph);

/** Combines strokes with the same paint into a single SVG path (using exact cubic Beziers when available). */
export function batchOrbitInk(lines:DrawLine[],pathIds:ReadonlySet<string>,solidStroke:(id:string)=>string|undefined,
  surface=false) {
  const ids=new Set<string>(),styles=new Map<string,StrokeBatch>();
  const pushPolyline=(stroke:string,width:number,alpha:number,occluded:boolean,points:readonly {x:number;y:number}[],arrow='')=>{
    if(points.length<2)return;
    const qWidth=Math.round(width*2)/2;
    const qAlpha=surface?(alpha<0.14?0.10:alpha<0.38?0.24:0.65):(alpha<0.24?0.16:alpha<0.52?0.36:alpha<0.78?0.62:0.86);
    const key=[stroke,qWidth,qAlpha,occluded?1:0].join('/');
    let batch=styles.get(key);
    if(!batch){batch={key,stroke,width:qWidth,alpha:qAlpha,occluded,paths:[]};styles.set(key,batch);}
    batch.paths.push(polylinePath(points)+arrow);
  };
  for(const line of lines){
    if(line.kind==='outside'||line.highlighted||pathIds.has(line.id))continue;
    const stroke=solidStroke(line.id);
    if(!stroke)continue;
    ids.add(line.id);
    const arrow=showsOrbitArrow(line,surface)?openOrbitArrow(line.deckRoute?.trunk??line.screen):'';
    if(!surface&&line.deckRoute&&line.runs[0]){
      const r=line.runs[0];
      pushPolyline(stroke,Math.min(r.width,1.5),r.alpha*0.85,!!r.occluded,line.deckRoute.source);
      pushPolyline(stroke,r.width,r.alpha,!!r.occluded,line.deckRoute.trunk,arrow);
      pushPolyline(stroke,Math.min(r.width,1.5),r.alpha*0.85,!!r.occluded,line.deckRoute.target);
      continue;
    }
    if(!surface&&line.branches?.length){
      for(const br of line.branches){
        if(br.ink&&!br.highlighted)pushPolyline(stroke,Math.min(br.ink.width,1.1),br.ink.alpha*0.65,false,br.screen);
      }
    }
    for(const [i,run] of line.runs.entries()){
      const width=surface?(line.kind==='relation'?Math.min(2.6,run.width):1.15):(line.kind==='relation'?Math.min(2.4,run.width):run.width);
      const qAlpha=surface?(run.alpha<0.14?0.10:run.alpha<0.38?0.24:0.65):(run.alpha<0.24?0.16:run.alpha<0.52?0.36:run.alpha<0.78?0.62:0.86);
      const effAlpha=!surface&&line.kind==='relation'?Math.round(qAlpha*0.62*20)/20:qAlpha;
      const qWidth=Math.round(width*2)/2;
      const key=[stroke,qWidth,effAlpha,run.occluded?1:0].join('/');
      let batch=styles.get(key);
      if(!batch){batch={key,stroke,width:qWidth,alpha:effAlpha,occluded:!!run.occluded,paths:[]};styles.set(key,batch);}
      const direction=i===0?arrow:'';
      if(line.screenBeziers?.length){
        let subpath=`M${r1(line.screenBeziers[0][0].x)},${r1(line.screenBeziers[0][0].y)}`;
        for(const [,c1,c2,p3] of line.screenBeziers){
          subpath+=`C${r1(c1.x)},${r1(c1.y)} ${r1(c2.x)},${r1(c2.y)} ${r1(p3.x)},${r1(p3.y)}`;
        }
        batch.paths.push(subpath+direction);
      } else {
        batch.paths.push(polylinePath(run.points)+direction);
      }
    }
  }
  return {ids,styles:Array.from(styles.values()).sort((a,b)=>a.alpha-b.alpha)};
}
