import type { ProtocolMessage } from '../domain';
import { compactFigures } from '@/shared/figures';

/** Project only completed turns. Stored messages, evidence offsets, actively executing calls
 * and explicit archive reads must remain byte-for-byte intact. */
function transform(text:string, fn:(row:Record<string,unknown>)=>void) {
  try {
    const value=JSON.parse(text);
    if (!value || typeof value!=='object' || Array.isArray(value)) return text;
    const before=JSON.stringify(value);
    fn(value);
    const after=JSON.stringify(value);
    return before===after ? text : after;
  } catch { return text; }
}

function argsFor(name:string,text:string) {
  if (name==='task_finish' || name==='ui_present') return transform(text,args=>{
    if(typeof args.text==='string') args.text=compactFigures(args.text);
  });
  if (name!=='graph_edit' || !text.includes('figure')) return text;
  const visit=(items:unknown)=>{
    if(!Array.isArray(items))return;
    for (const op of items) {
      if(!op || typeof op!=='object')continue;
      if(op.op==='patchText' && op.field==='figureSource') {
        delete op.oldText;
        delete op.newText;
        op.sourceOmitted=true;
      }
      if(typeof op.figure?.source==='string') {
        const {kind,description}=op.figure;
        op.figure={kind,description,sourceOmitted:true};
      }
      visit(op.children);
    }
  };
  return transform(text,args=>visit(args.operations));
}
function resultFor(name:string,text:string) {
  if(name!=='graph_read'||!text.includes('figureSource'))return text;
  return transform(text,row=>{
    const data=(row.data ?? row) as {items?:unknown};
    if(Array.isArray(data?.items)) for(const item of data.items) {
      if (typeof item?.figureSource==='string') {
        delete item.figureSource;
        item.figureSourceOmitted=true;
      }
    }
  });
}
function archived(text:string) {
  return transform(text,outer=>{
    const row=outer.historical_material as Record<string,unknown>|undefined;
    if(typeof row?.content!=='string'||row.start!==undefined||row.end!==undefined)return;
    row.content=transform(row.content,record=>{
      if(record.role==='assistant'&&typeof record.text==='string')record.text=compactFigures(record.text);
      if(typeof record.function!=='string')return;
      if(typeof record.arguments==='string')record.arguments=argsFor(record.function,record.arguments);
      if(typeof record.result==='string')record.result=resultFor(record.function,record.result);
    });
  });
}

export function figureHistory(messages:ProtocolMessage[]):ProtocolMessage[] {
  if (!messages.some(m=>/tuji-|figure/i.test(m.content) || m.toolCalls?.some(c=>/tuji-|figure/i.test(c.arguments))))return messages;
  const names=new Map(messages.flatMap(m=>m.toolCalls??[]).map(c=>[c.id,c.name]));
  return messages.map(m=>{
    if(m.role==='assistant') return {...m,content:compactFigures(m.content),
      ...(m.toolCalls?{toolCalls:m.toolCalls.map(c=>({...c,arguments:argsFor(c.name,c.arguments)}))}:{})};
    if(m.role==='tool') return {...m,content:resultFor(names.get(m.toolCallId??'')??'',m.content)};
    if(m.role==='user' && m.content.includes('"historical_material"'))return {...m,content:archived(m.content)};
    return m;
  });
}
