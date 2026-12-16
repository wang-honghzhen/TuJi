import { Fragment, memo, useMemo, type ReactNode } from 'react';
import { Marked, type Tokens, type Token } from 'marked';
import katex from 'katex';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import cpp from 'highlight.js/lib/languages/cpp';
import java from 'highlight.js/lib/languages/java';
import xml from 'highlight.js/lib/languages/xml';
import sql from 'highlight.js/lib/languages/sql';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import { figureSpans, MAX_MESSAGE_BYTES, MAX_MESSAGE_FIGURES } from '@/shared/figures';
import { CopyText, Figure } from './Figure';
import { SaveToNode } from './NodeFigure';

for (const [name,language] of Object.entries({javascript,typescript,python,cpp,java,xml,sql,json,bash,css})) hljs.registerLanguage(name,language);
hljs.registerAliases('c',{languageName:'cpp'});
const md = new Marked({gfm:true,breaks:true,extensions:[
  {name:'formulaBlock',level:'block',start:s=>s.search(/(?:^|\n)(?:\$\$|\\\[)/),
    tokenizer(s) {
      const m=/^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(s);
      if (m) return {type:'formulaBlock',raw:m[0],text:(m[1]??m[2]).trim()};
    }},
  {name:'formula',level:'inline',start:s=>s.search(/\$|\\\(|\\\[/),
    tokenizer(s) {
      const m=/^(?:\$\$([^\n]+?)\$\$|\$(?![\s$])((?:\\.|[^\n$\\])+?)(?<!\s)\$(?!\d)|\\\((.+?)\\\)|\\\[(.+?)\\\])/.exec(s);
      if (m) return {type:'formula',raw:m[0],text:m[1]??m[2]??m[3]??m[4],display:!!(m[1]||m[4])};
    }}
]});

function code(text:string,lang:string) {
  let highlighted='';
  if (text.length<=16000 && lang && hljs.getLanguage(lang)) {
    try {highlighted=hljs.highlight(text,{language:lang,ignoreIllegals:true}).value;} catch { /* plain code */ }
  }
  return <div className="tj-code"><div><span>{lang||'code'}</span><CopyText text={text}/></div>
    <pre>{highlighted ? <code dangerouslySetInnerHTML={{__html:highlighted}}/> : <code>{text}</code>}</pre></div>;
}
function formula(t:Tokens.Generic) {
  if (!t.text || t.text.length>3000) return t.raw;
  try {
    const html=katex.renderToString(t.text,{trust:false,throwOnError:true,strict:'error',maxSize:12,maxExpand:300,
      displayMode:t.type==='formulaBlock'||!!t.display,output:'htmlAndMathml'});
    return <span className="tj-equation" dangerouslySetInnerHTML={{__html:html}}/>;
  } catch { return <code title="公式暂时无法排版">{t.raw}</code>; }
}
function renderTokens(tokens:Token[], depth=0, top=false): ReactNode {
  if (depth>32) throw new Error('文档嵌套过深');
  let offset=0;
  const children=(list:Token[])=>renderTokens(list,depth+1);
  return tokens.map((token:Tokens.Generic,index)=>{
    const start=offset; offset+=token.raw.length;
    const content=()=>token.tokens?children(token.tokens):token.text;
    function render(): ReactNode {
      switch(token.type) {
        case 'space':return null;
        case 'heading':return <strong className="tj-heading" data-level={token.depth}>{content()}</strong>;
        case 'paragraph':return <p>{content()}</p>;
        case 'text':return content();
        case 'escape':return token.text;
        case 'br':return <br/>;
        case 'hr':return <hr/>;
        case 'strong':return <strong>{content()}</strong>;
        case 'em':return <em>{content()}</em>;
        case 'del':return <del>{content()}</del>;
        case 'blockquote':return <blockquote>{content()}</blockquote>;
        case 'codespan':return <code>{token.text}</code>;
        case 'code':return code(token.text??'',token.lang?.split(/\s+/)[0]?.toLowerCase()??'');
        case 'formula':case 'formulaBlock':return formula(token);
        case 'list': {
          const List=token.ordered?'ol':'ul';
          return <List start={token.ordered?Number(token.start):undefined}>{token.items.map((i:Tokens.ListItem,j:number)=>
            <li key={j}>{i.task?(i.checked?'☑ ':'☐ '):null}{children(i.tokens)}</li>)}</List>;
        }
        case 'table': {
          const cells=(row:Tokens.TableCell[])=>row.map((cell,j)=>{
            const Tag=cell.header?'th':'td';
            return <Tag key={j} style={{textAlign:cell.align||undefined}}>{children(cell.tokens)}</Tag>;
          });
          return <div className="tj-table"><table><thead><tr>{cells(token.header)}</tr></thead>
            <tbody>{token.rows.map((r:Tokens.TableCell[],i:number)=><tr key={i}>{cells(r)}</tr>)}</tbody></table></div>;
        }
        // Never load author-provided URLs or render raw HTML as application DOM.
        default:return token.raw;
      }
    }
    const body=render();
    return top ? body && <div key={index} data-source-start={start}>{body}</div> : <Fragment key={index}>{body}</Fragment>;
  });
}
function markdown(text:string) {
  if(!text.trim())return null;
  if(text.length>64000) return <div className="tj-plain">{text}</div>;
  try {return renderTokens(md.lexer(text),0,true);} catch {return <div className="tj-plain">{text}</div>;}
}

export const RichText=memo(function RichText({text,streaming=false,chat=false,canvasId}:{
  text:string;streaming?:boolean;chat?:boolean;canvasId?:string;
}) {
  const body=useMemo(()=>{
    if (!chat) return markdown(text);
    let start=0, bytes=0;
    const nodes:ReactNode[]=[];
    for(const [i,span] of figureSpans(text).entries()) {
      nodes.push(<Fragment key={'text'+i}>{markdown(text.slice(start,span.start))}</Fragment>);
      const description=span.description||'示意图 '+(i+1);
      bytes+=new TextEncoder().encode(span.source).length;
      const input={kind:span.kind,source:span.source,description};
      if(!span.closed && streaming) nodes.push(<div className="tj-pending" key={i}>正在绘制 · {description.slice(0,240)}</div>);
      else if(!span.closed || i>=MAX_MESSAGE_FIGURES || bytes>MAX_MESSAGE_BYTES || description.length>240)
        nodes.push(<details className="tj-error" key={i}><summary>{!span.closed?'图源未闭合':description.length>240?'图注超过 240 字':'超出本条消息的绘图上限'} · 查看原文</summary><pre>{text.slice(span.start,span.end)}</pre></details>);
      else nodes.push(<Figure key={i} input={input} actions={canvasId && <SaveToNode canvasId={canvasId} input={input}/>}/>);
      start=span.end;
    }
    nodes.push(<Fragment key="tail">{markdown(text.slice(start))}</Fragment>);
    return nodes;
  },[text,chat,streaming,canvasId]);
  return <div className="tj-rich">{body}</div>;
});
