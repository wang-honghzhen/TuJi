import { Component, lazy, Suspense, type ReactNode } from 'react';

const Reader=lazy(()=>import('./RichText').then(module=>({default:module.RichText})));
export const hasMarkup=(text:string)=>/[\x60$]|\\[([]|\*\*|__|~~|^\s*(?:#{1,6} |[-*>+] |\d+[.)] |[~\x60]{3}|[-*_]{3,}\s*$|\|)|\| *:?-{3}/m.test(text);

class ReadingBoundary extends Component<{text:string;children:ReactNode},{failed:boolean}> {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){return this.state.failed ? <span className="tj-plain">{this.props.text}</span> : this.props.children;}
}

export function ReadingContent(props:{text:string;chat?:boolean;streaming?:boolean;canvasId?:string}) {
  if (!hasMarkup(props.text)) return <>{props.text}</>;
  return <ReadingBoundary text={props.text}><Suspense fallback={<span className="tj-pending">排版中…</span>}><Reader {...props}/></Suspense></ReadingBoundary>;
}

/** Plain, bounded card excerpt. No formula parser, lexer or figure renderer runs on the stage. */
export function cardExcerpt(text:string) {
  const head=text.slice(0,4096);
  if(!hasMarkup(head)) return text;
  let fence='',math='',table=false;
  const output:string[]=[];
  const lines=head.split('\n');
  for(const [index,line] of lines.entries()) {
    const trim=line.trim(), mark=/^(\x60{3,}|~{3,})/.exec(trim)?.[1];
    if(fence){if(trim[0]===fence[0] && trim.length>=fence.length && !trim.split(fence[0]).join(''))fence='';continue;}
    if(math){if(trim.endsWith(math))math='';continue;}
    if(mark){fence=mark;output.push('[代码]');continue;}
    if(trim.startsWith('$$') || trim.startsWith('\\[')){
      const close=trim.startsWith('$$')?'$$':'\\]';
      if(trim.length<=2 || !trim.endsWith(close))math=close;
      output.push('[公式]');continue;
    }
    if(table && !trim.includes('|'))table=false;
    if(trim.startsWith('|') || (trim.includes('|') && /^[ :|\-]+$/.test(lines[index+1]??'') && lines[index+1].includes('|')))table=true;
    if(table){if(output.at(-1)!=='[表格]')output.push('[表格]');continue;}
    output.push(line.replace(/^#{1,6} /,'').replace(/(\$[^\n$]+\$|\\\(.*?\\\))/g,'[公式]').replace(/\*\*|__|\x60/g,''));
    if(output.length>=14)break;
  }
  return output.join('\n');
}
