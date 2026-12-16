import { parseDocument, DomUtils } from 'htmlparser2';
import { figureProblem, type FigureInput } from '@/shared/figures';

// ELK switches to a message listener when it sees a worker global without a document.
// beautiful-mermaid needs its synchronous, in-process adapter inside our own worker.
// Select it just for module initialization and leave the worker's message port alone.
async function renderMermaid(xml:string,options:Parameters<typeof import('beautiful-mermaid').renderMermaidSVG>[1]) {
  const worker = typeof self !== 'undefined' && typeof document === 'undefined';
  const global = globalThis;
  const descriptor = Object.getOwnPropertyDescriptor(global,'self');
  const originalTimeout = global.setTimeout;
  try {
    if (worker) {
      Object.defineProperty(global,'document',{value:null,configurable:true});
      // The library restores self by assignment. WorkerGlobalScope only has a getter.
      Object.defineProperty(global,'self',{value:global,writable:true,configurable:true});
    }
    return (await import('beautiful-mermaid')).renderMermaidSVG(xml,options);
  } finally {
    if (worker) {
      Reflect.deleteProperty(global,'document');
      if (descriptor) Object.defineProperty(global,'self',descriptor);
      else Reflect.deleteProperty(global,'self');
      global.setTimeout=originalTimeout;
    }
  }
}

export interface Diagram { svg: string; width: number; height: number }
const svgTags = new Set('svg g defs title desc path line rect circle ellipse polygon polyline text tspan marker linearGradient radialGradient stop clipPath'.split(' '));
const svgAttrs = new Set(('viewBox id x y x1 y1 x2 y2 dx dy cx cy r rx ry width height fx fy d points transform opacity fill fill-opacity fill-rule stroke stroke-width stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-opacity text-anchor dominant-baseline alignment-baseline font-size font-weight font-family font-style letter-spacing textLength lengthAdjust marker-start marker-mid marker-end markerWidth markerHeight markerUnits orient refX refY offset stop-color stop-opacity gradientUnits gradientTransform clip-path color preserveAspectRatio vector-effect').split(' '));
const htmlTags = new Set('div p span strong b em i small label code pre h1 h2 h3 h4 h5 h6 br hr table thead tbody tr td th ul ol li sub sup section article header footer main aside'.split(' '));
const css = new Set(('display flex flex-direction flex-wrap flex-flow flex-basis flex-grow flex-shrink align-items align-self align-content justify-content justify-items justify-self gap column-gap row-gap grid-template-columns grid-template-rows grid-column grid-row grid-area place-items box-sizing position top right bottom left inset width height max-width max-height min-width min-height background background-color color border border-width border-color border-style border-radius border-top border-right border-bottom border-left border-collapse padding padding-top padding-right padding-bottom padding-left margin margin-top margin-right margin-bottom margin-left font-family font-size font-weight font-style line-height text-align vertical-align white-space letter-spacing word-break overflow overflow-wrap transform opacity fill stroke stroke-width text-anchor dominant-baseline').split(' '));
const esc = (s: string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const check = (ok: unknown, message = '图中含不支持的内容') => { if (!ok) throw new Error(message); };
const size = (text: string | undefined, fallback: number) => {
  if (!text) return fallback;
  const n = Number(text.replace(/px$/, ''));
  check(Number.isFinite(n) && n > 0 && n <= 8192, '绘图尺寸应在 0 至 8192 之间');
  return n;
};
function safeValue(s: string) {
  check(s.length <= 12000 && !/[\\<>{}@;!"\x00-\x08]|\/\*|\*\/|(?:https?|data|file|blob|javascript)\s*:|(?:image|image-set|element|paint|expression|cross-fade|attr|src)\s*\(/i.test(s));
  const rest = s.replace(/url\(\s*#[a-zA-Z0-9_-]+\s*\)/gi, '');
  check(!/url\s*\(/i.test(rest), '禁止引用外部资源');
  for (const match of rest.matchAll(/[-a-z]+\s*\(/gi))
    check(/^(?:rgb|rgba|hsl|hsla|var|color-mix|translate[xy]?|scale[xy]?|rotate|matrix|skew[xy]?|repeat|minmax|calc|linear-gradient|radial-gradient)\s*\($/i.test(match[0]));
  for (const v of rest.replace(/#[a-f0-9]{3,8}\b/gi, '').matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/gi))
    check(Math.abs(Number(v[0])) <= 1000000, '图形坐标过大');
  return s;
}
function style(text: string) {
  check(!/repeat\(\s*\d{3,}|repeat\([^)]*repeat\(/i.test(text));
  return text.split(';').filter(s=>s.trim()).map(decl=>{
    const colon = decl.indexOf(':'), name = decl.slice(0,colon).trim().toLowerCase();
    const value = decl.slice(colon+1).trim();
    check(colon > 0 && css.has(name) && (name !== 'position' || /^(absolute|relative|static)$/.test(value)), '不支持样式 ' + name);
    return name + ':' + safeValue(value);
  }).join(';');
}

/** Never put authored DOM into the application. Rebuild only allowed tags and attributes.
 * The returned document is displayed as a static image, including HTML boards. */
export async function compileFigure(input: FigureInput, light: boolean): Promise<Diagram> {
  const error = figureProblem(input);
  if (error) throw new Error(error);
  const html = input.kind === 'html', mermaid = input.kind === 'mermaid';
  const bg = light ? '#f4f7fc' : '#101d30', fg = light ? '#152844' : '#e0edff';
  const accent = light ? '#096c8e' : '#65d9ef';
  let xml = input.source.trim();
  if (mermaid) {
    check(xml.split('\n').length <= 128 && (xml.match(/--|==|->|~~/g)?.length ?? 0) <= 240, '图表过大，请拆分');
    check(!/%%\{|^\s*(?:click|linkStyle|classDef|style|class)\s|<\/?[a-z][a-z0-9]*[\s/>]|@import|url\s*\(/im.test(xml), '请使用纯文本标签及静态 Mermaid 语法');
    xml = (await renderMermaid(xml,{bg,fg,accent,muted:light?'#405674':'#b0c9e5',transparent:true,padding:24,font:'sans-serif'}))
      .replace(/@import[^'\n]*'[^'\n]*'\);/g,'');
    check(xml.length <= 400000 && !/@import/i.test(xml));
  }
  const root = parseDocument(xml,{xmlMode:!html, decodeEntities:true, recognizeSelfClosing:true});
  const elements = DomUtils.getChildren(root).filter(DomUtils.isTag);
  const el = elements[0];
  check(el && (html || (elements.length === 1 && el.name === 'svg' && /<\/svg>\s*$/i.test(xml))), '请检查图源是否完整');
  let w = 720, h = 420, view = '';
  if (html) {
    w = size(el.attribs['data-width'], w);
    h = size(el.attribs['data-height'], h);
  } else {
    view = el.attribs.viewBox;
    if (view) {
      const bounds = view.trim().split(/[\s,]+/).map(Number);
      check(bounds.length === 4 && bounds.every(n=>Number.isFinite(n) && Math.abs(n)<=100000), 'viewBox 格式无效');
      w = size(String(bounds[2]),w); h = size(String(bounds[3]),h);
      view = bounds.join(' ');
    } else { w = size(el.attribs.width,w); h = size(el.attribs.height,h); }
  }
  let items = 0, points = 0;
  function serialize(nodes: typeof root.children, depth: number): string {
    check(depth <= 16,'层级超过 16 层');
    return nodes.map(n => {
      if (n.type === 'text') return esc(n.data);
      if (n.type === 'comment') return '';
      if (mermaid && 'name' in n && n.name === 'style') {
        const rules = DomUtils.textContent(n);
        check(!/[<@\\]|(?:url|image|src|import|expression)\s*\(/i.test(rules));
        return '<style>' + esc(rules) + '</style>';
      }
      if (!DomUtils.isTag(n)) throw new Error('仅允许静态图形');
      check(++items <= (mermaid ? 1500 : 300),'图形元素过多');
      const node = n;
      check((html ? htmlTags : svgTags).has(node.name) && (node.name !== 'svg' || !depth), '不支持标签 ' + node.name);
      let attrs = '';
      for (const [key,value] of Object.entries(node.attribs)) {
        if (['xmlns','xmlns:xlink','data-width','data-height','role','class','aria-label','aria-hidden'].includes(key) ||
          (!html && !depth && ['width','height','viewBox','preserveAspectRatio'].includes(key)) || mermaid && key.startsWith('data-')) continue;
        let v = value;
        if (key === 'style') {
          if (mermaid) {
            check(!/[\\@<>]|(?:url|image|import|src|expression)\s*\(/i.test(value));
          } else v = style(value);
        } else {
          check(html ? ['colspan','rowspan'].includes(key) && /^\d{1,2}$/.test(value) : svgAttrs.has(key), '不支持属性 ' + key);
          if (key === 'd' || key === 'points') {
            points += value.match(/[\d.]+/g)?.length ?? 0;
            check(points <= 3200,'路径过于复杂');
          }
          safeValue(value);
        }
        attrs += ' ' + key + '="' + esc(v) + '"';
      }
      const inner = serialize(node.children,depth+1);
      if (!depth && !html) return '<g' + attrs + '>' + inner + '</g>';
      return '<'+node.name+attrs+'>'+inner+'</'+node.name+'>';
    }).join('');
  }
  const body = serialize(root.children,0);
  const scale = Math.min(2,2048/w,2048/h,Math.sqrt(2000000/(w*h)));
  const width = Math.max(1,Math.floor(w*scale)),height = Math.max(1,Math.floor(h*scale));
  const vars = '--muted:'+(light?'#405674':'#b0c9e5')+';--bg:'+bg+';--fg:'+fg+';--accent:'+accent+';color:'+fg+';background:'+bg;
  const content = html
    ? '<foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:100%;height:100%;overflow:hidden;font:18px/1.55 sans-serif;'+vars+'">'+body+'</div></foreignObject>'
    : body;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'" viewBox="'+(view||'0 0 '+w+' '+h)+'" style="'+vars+'" font-family="sans-serif" fill="currentColor">'+content+'</svg>';
  return {svg,width,height};
}
