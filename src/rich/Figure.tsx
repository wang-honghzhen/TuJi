import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Code2, Copy, Download, Expand, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { figureProblem, type FigureInput } from '@/shared/figures';
import { previewFigure, type Preview } from './figureQueue';

export function Modal({label,children,close}:{label:string;children:ReactNode;close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  return createPortal(<dialog className="tj-modal" ref={dialog} aria-label={label} aria-modal="true"
    onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()} onWheel={e=>e.stopPropagation()}
    onKeyDown={e=>e.stopPropagation()} onCancel={e=>{e.preventDefault();close();}}>
    <header><strong>{label}</strong><button type="button" aria-label="关闭" onClick={close}><X size={18}/></button></header>
    {children}
  </dialog>,document.body);
}

export function CopyText({text,label='复制'}:{text:string;label?:string}) {
  const [state,set]=useState('');
  const copy=async()=>{
    try {await navigator.clipboard.writeText(text);set('已复制');} catch {set('复制失败');}
    setTimeout(()=>set(''),1800);
  };
  return <button type="button" onClick={()=>void copy()}>{state==='已复制'?<Check size={14}/>:<Copy size={14}/>}{state||label}</button>;
}

export async function imageBlob(image:HTMLImageElement) {
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx=canvas.getContext('2d');
  if (!ctx) throw new Error('图片转换失败');
  ctx.drawImage(image,0,0);
  return new Promise<Blob>((resolve,reject)=>canvas.toBlob(blob=>blob ? resolve(blob) : reject(new Error('图片转换失败')),'image/png'));
}
function Viewer({input,preview,close}:{input:FigureInput;preview?:Preview;close:()=>void}) {
  const [source,toggle] = useState(!preview);
  const [message,setMessage] = useState('');
  const [scale,zoom] = useState(1);
  const [offset,move] = useState({x:0,y:0});
  const drag = useRef<{x:number;y:number}>();
  const img = useRef<HTMLImageElement>(null);
  const change = (n:number)=>zoom(current=>Math.min(16,Math.max(.25,current*n)));
  const save = async (copy:boolean)=>{
    try {
      const blob=await imageBlob(img.current!);
      if(copy) {
        await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
        setMessage('已复制图片');
      } else {
        const a=document.createElement('a');
        a.href=URL.createObjectURL(blob);a.download='图记-'+input.kind+'.png';a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),10000);setMessage('已导出 PNG');
      }
    } catch {setMessage('操作失败，可切换源码后复制');}
    setTimeout(()=>setMessage(''),2500);
  };
  return <Modal label={input.description} close={close}>
    <div className="tj-bar">
      {preview && <button type="button" onClick={()=>toggle(v=>!v)}><Code2 size={15}/>{source?'查看图画':'查看源码'}</button>}
      {source ? <CopyText text={input.source} label="复制源码"/> : <>
        <button title="缩小" onClick={()=>change(.8)}><ZoomOut size={16}/></button>
        <button title="适应窗口" onClick={()=>{move({x:0,y:0});zoom(1);}}><RotateCcw size={14}/>{Math.round(scale*100)}%</button>
        <button title="放大" onClick={()=>change(1.25)}><ZoomIn size={16}/></button>
        <button onClick={()=>void save(true)}><Copy size={14}/>复制图片</button>
        <button onClick={()=>void save(false)}><Download size={14}/>导出 PNG</button>
      </>}
      <span role="status">{message}</span>
    </div>
    {source ? <pre className="tj-raw">{input.source}</pre> : <div className="tj-zoom"
      onWheel={e=>{e.stopPropagation();change(e.deltaY>0?.9:1.1);}}
      onPointerDown={e=>{drag.current={x:e.clientX-offset.x,y:e.clientY-offset.y};e.currentTarget.setPointerCapture(e.pointerId);}}
      onPointerMove={e=>{if(drag.current)move({x:e.clientX-drag.current.x,y:e.clientY-drag.current.y});}}
      onLostPointerCapture={()=>{drag.current=undefined;}}>
      <img ref={img} src={preview?.url} alt={input.description} draggable={false}
        style={{transform:'translate('+offset.x+'px,'+offset.y+'px) scale('+scale+')'}}/>
    </div>}
  </Modal>;
}

export function Figure({input,actions}:{input:FigureInput;actions?:ReactNode}) {
  const root=useRef<HTMLElement>(null);
  const [result,setResult]=useState<{preview?:Preview;error?:string}>({});
  const [open,setOpen]=useState(false);
  const [visible,setVisible]=useState(false);
  const [light,setLight]=useState(false);
  const {source,kind,description}=input;
  useEffect(()=>{
    const node=root.current!;
    if (typeof IntersectionObserver==='undefined') {setVisible(true);return;}
    const observer=new IntersectionObserver(entries=>setVisible(entries.some(e=>e.isIntersecting)),{rootMargin:'90px'});
    observer.observe(node);
    return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    if (!visible) return;
    const canvas=document.querySelector('[data-workspace-background]');
    const refresh=()=>setLight(canvas?.getAttribute('data-workspace-background')==='white-grid');
    refresh();
    const observer=new MutationObserver(refresh);
    if(canvas)observer.observe(canvas,{attributes:true,attributeFilter:['data-workspace-background']});
    return ()=>observer.disconnect();
  },[visible]);
  useEffect(()=>{
    if (!visible && !open) return;
    setResult({});
    const error=figureProblem({kind,source,description});
    if(error){setResult({error});return;}
    return previewFigure({kind,source,description},light,setResult);
  },[source,kind,description,visible,open,light]);
  return <figure className="tj-figure" ref={root} data-light={light}>
    {result.error ? <details className="tj-error"><summary>{result.error} · 展开源码</summary><pre>{source}</pre></details> :
      <button type="button" className="tj-preview" aria-label={'放大查看 · '+description} disabled={!result.preview} onClick={()=>setOpen(true)}>
        {result.preview ? <><img draggable={false} src={result.preview.url} alt={description} onError={()=>setResult({error:'绘制失败'})}/><Expand size={15}/></> : <span>正在绘制…</span>}
      </button>}
    <figcaption><span>{description}</span><button type="button" onClick={()=>setOpen(true)} title="查看图画与源码">{kind.toUpperCase()} <Code2 size={13}/></button>{actions}</figcaption>
    {open && <Viewer input={input} preview={result.preview} close={()=>setOpen(false)}/>}
  </figure>;
}
