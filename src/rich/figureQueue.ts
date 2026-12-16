import type { FigureInput } from '@/shared/figures';
import type { Diagram } from './compileFigure';

export type Preview = Omit<Diagram,'svg'> & { url:string };
type Result = {preview?: Preview; error?:string};
type Job = {key:string; input:FigureInput; light:boolean; listeners:Set<(r:Result)=>void>};
const cached = new Map<string,Preview>();
const jobs = new Map<string,Job>();
const pending: Job[] = [];
let running = 0;

function next() {
  while (running < 2 && pending.length) {
    const job = pending.shift()!;
    if (!job.listeners.size) { jobs.delete(job.key); continue; }
    running++;
    let worker: Worker | undefined;
    let done = false;
    const finish = (result: Result) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      worker?.terminate();
      running--;
      jobs.delete(job.key);
      if (result.preview) {
        if (cached.size >= 32) cached.delete(cached.keys().next().value!);
        cached.set(job.key,result.preview);
      }
      for (const listener of job.listeners) listener(result);
      next();
    };
    const timeout = setTimeout(()=>finish({error:'绘制超时，请精简图源'}),5000);
    try {
      worker = new Worker(new URL('./figure.worker.ts',import.meta.url),{type:'module'});
      worker.onmessage = ({data}:{data:{diagram?:Diagram;error?:string}}) => {
        if (!data.diagram) return finish({error:data.error || '图源无效'});
        const {width,height,svg} = data.diagram;
        finish({preview:{width,height,url:'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.replace(/[\ud800-\udfff]/gu,'�'))}});
      };
      worker.onerror = () => finish({error:'绘图组件未能加载'});
      worker.postMessage({input:job.input,light:job.light});
    } catch { finish({error:'此窗口暂时无法绘图'}); }
  }
}
export function previewFigure(input:FigureInput,light:boolean,update:(result:Result)=>void) {
  const key = JSON.stringify([light,input.kind,input.source]);
  const preview = cached.get(key);
  if (preview) { update({preview}); return; }
  let job = jobs.get(key);
  if (!job) {
    job = {key,input,light,listeners:new Set()};
    jobs.set(key,job);
    pending.push(job);
  }
  job.listeners.add(update);
  next();
  return () => { job.listeners.delete(update); };
}
