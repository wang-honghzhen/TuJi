import { useEffect, useMemo, useState } from 'react';
import { ImagePlus, PencilLine, Save, Trash2 } from 'lucide-react';
import { useAiStore } from '@/ai/client';
import { getCanvasPaths } from '@/v3/paths';
import { figureKinds, figureProblem, type FigureInput, type NodeFigure } from '@/shared/figures';
import { trackCanvasMutation } from '@/new/canvasEditFlush';
import { Figure, Modal } from './Figure';

function save(canvasId:string,id:string,expectedKey:string|null,figure:FigureInput|null) {
  const store=useAiStore.getState();
  return trackCanvasMutation(canvasId,store.command('graph.mutate',{
    canvasId,operationId:'user-op:'+crypto.randomUUID(),expectedGraphRevision:store.snapshot?.graphRevision,
    command:{type:'setNodeFigure',id,expectedKey,figure}
  }));
}
const errorText=(e:unknown)=>e instanceof Error?e.message:'保存失败，请重新打开配图。';

function ChooseNode({input,canvasId,close}:{input:FigureInput;canvasId:string;close:()=>void}) {
  const graph=useAiStore(s=>s.snapshot?.graph);
  const nodes=useMemo(()=>{
    const canvas=graph?.canvases.find(c=>c.canvasId===canvasId);
    return graph && canvas ? getCanvasPaths(graph,canvas).filter(p=>p.kind==='node').map(n=>({...n,key:graph.nodes[n.id]?.figure?.key??null})): [];
  },[graph,canvasId]);
  const [query,search]=useState('');
  const [selected,select]=useState<typeof nodes[number]>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const matches=nodes.filter(n=>n.path.toLowerCase().includes(query.trim().toLowerCase()));
  const submit=async()=>{
    if(!selected)return;
    setBusy(true);
    try {await save(canvasId,selected.id,selected.key,input);close();} catch(e){setError(errorText(e));setBusy(false);}
  };
  return <Modal label="保存配图到节点" close={()=>{if(!busy)close();}}>
    <div className="tj-picker">
      <p>{input.description}</p>
      <input type="search" placeholder="按节点名或路径查找" aria-label="查找节点" value={query} onChange={e=>search(e.target.value)}/>
      <div className="tj-options">
        {matches.slice(0,160).map(n=><button type="button" key={n.id} aria-pressed={selected?.id===n.id} onClick={()=>select(n)}>{n.path}{n.key?' · 已有配图':''}</button>)}
        {!matches.length && <span>没有匹配的节点</span>}
        {matches.length>160 && <span>仅列出前 160 项，请输入更具体的名称。</span>}
      </div>
      {selected && <p>{selected.key?'将替换原配图，正文保留。':'仅添加配图，正文保留。'} {selected.path}</p>}
      {error && <p role="alert">{error}</p>}
      <button className="tj-primary" disabled={!selected||busy} onClick={()=>void submit()}>{busy?'正在保存…':selected?.key?'确认替换配图':'保存到节点'}</button>
    </div>
  </Modal>;
}
export function SaveToNode({input,canvasId}:{input:FigureInput;canvasId:string}) {
  const [open,set]=useState(false);
  const available=useAiStore(s=>s.snapshot?.graph?.canvases.some(c=>c.canvasId===canvasId));
  if(!available || figureProblem(input))return null;
  return <><button type="button" title="保存到节点" aria-label="保存到节点" onClick={()=>set(true)}><Save size={14}/></button>
    {open && <ChooseNode input={input} canvasId={canvasId} close={()=>set(false)}/>}</>;
}

function Editor({canvasId,id,initial,initialKey,close}:{canvasId:string;id:string;initial?:FigureInput;initialKey:string|null;close:()=>void}) {
  const [draft,change]=useState<FigureInput>(initial??{kind:'svg',source:'',description:''});
  const [expectedKey]=useState(initialKey);
  const [preview,setPreview]=useState(initial);
  const [removing,confirmRemoval]=useState(false);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const submit=async()=>{
    if (!removing) {
      const issue=figureProblem(draft);
      if(issue){setError(issue);return;}
    }
    setBusy(true);
    try {await save(canvasId,id,expectedKey,removing?null:draft); close();} catch(e){setError(errorText(e));setBusy(false);}
  };
  return <Modal label={initial?'编辑配图':'添加配图'} close={()=>{if(!busy)close();}}>
    <div className="tj-edit">
      <section>
        <div className="tj-bar">{figureKinds.map(k=><button key={k} aria-pressed={draft.kind===k} onClick={()=>change({...draft,kind:k})}>{k.toUpperCase()}</button>)}</div>
        <input value={draft.description} onChange={e=>change({...draft,description:e.target.value})} maxLength={240} placeholder="图注 · 简要描述图意，便于搜索和 AI 阅读" aria-label="图注"/>
        <textarea aria-label="配图源码" spellCheck={false} value={draft.source} onChange={e=>change({...draft,source:e.target.value})}
          placeholder={draft.kind==='svg'?'<svg viewBox="0 0 720 420">…</svg>':draft.kind==='html'?'<div data-width="720" data-height="420" style="padding:24px">…</div>':'flowchart LR\n  A[开始] --> B[结束]'}/>
        <small>每节点一张图，最多 16 KiB。仅静态图形、行内布局样式和基础图表。</small>
      </section>
      <section>{preview ? <Figure input={preview}/> : <p>填写图注和源码后，点击预览检查效果。</p>}</section>
    </div>
    <div className="tj-bar">
      {initialKey && <button onClick={()=>confirmRemoval(!removing)}><Trash2 size={14}/>{removing?'取消移除':'移除配图'}</button>}
      {error && <span role="alert">{error}</span>}
      <button onClick={()=>{setError('');setPreview(draft);}}>预览</button>
      <button className="tj-primary" disabled={busy} onClick={()=>void submit()}>{busy?'保存中…':removing?'确认移除':'保存配图'}</button>
    </div>
  </Modal>;
}

export function NodeArtwork({canvasId,id,figure}:{canvasId:string;id:string;figure?:NodeFigure}) {
  const [open,set]=useState(false);
  const [asset,update]=useState<{key:string;source?:string;error?:string}>();
  useEffect(()=>{
    if(!figure)return;
    let live=true;
    const key=figure.key;
    useAiStore.getState().command<{source:string}>('figure.read',{canvasId,nodeId:id,key})
      .then(({source})=>{if(live)update({key,source});},e=>{if(live)update({key,error:errorText(e)});});
    return ()=>{live=false;};
  },[id,canvasId,figure?.key]);
  const ready=figure && asset?.key===figure.key ? asset : undefined;
  const input=ready?.source && figure ? {kind:figure.kind,description:figure.description,source:ready.source} : undefined;
  return <div className="tj-node-art">
    {input ? <Figure input={input} actions={<button title="编辑配图" aria-label="编辑配图" onClick={()=>set(true)}><PencilLine size={14}/></button>}/>
      : figure && !ready?.error ? <small>{figure.description} · 加载中…</small> :
      <button type="button" className="tj-add" onClick={()=>set(true)}><ImagePlus size={13}/>{ready?.error?'图源暂不可用 · 重新配图':'添加配图'}</button>}
    {open && <Editor canvasId={canvasId} id={id} initial={input} initialKey={figure?.key??null} close={()=>set(false)}/>}
  </div>;
}
