/** Node metadata is small and safe to include in canvas snapshots. Source stays in SQLite. */
export const figureKinds = ['svg', 'html', 'mermaid'] as const;
export type FigureKind = typeof figureKinds[number];
export interface NodeFigure { kind: FigureKind; description: string; key: string }
export interface FigureInput { kind: FigureKind; description: string; source: string }
export const FIGURE_BYTES = 16 * 1024;
export const MAX_MESSAGE_FIGURES = 3;
export const MAX_MESSAGE_BYTES = 32 * 1024;
export const figureLanguage = (kind: FigureKind) => 'tuji-' + kind;
export function figureKind(language: string): FigureKind | undefined {
  return figureKinds.find(kind => figureLanguage(kind) === language.toLowerCase());
}
export function figureProblem(input: FigureInput, origin: 'input' | 'stored' = 'input'): string | undefined {
  if (!figureKinds.includes(input.kind)) return '仅支持 SVG、HTML 和 Mermaid';
  if (!input.description.trim() || input.description.length > 240 || /[\r\n]/.test(input.description)) return '请用一行 1–240 字的图注说明图意';
  if (!input.source.trim()) return '图源为空';
  if (input.source.length > FIGURE_BYTES || new TextEncoder().encode(input.source).length > FIGURE_BYTES) return '单张图源超过 16 KiB，请精简';
  // Older documents may contain incomplete markup. Keep it recoverable as source
  // without bypassing the original size, format or static-content restrictions.
  if (input.kind === 'svg' && (!/^\s*<svg[\s>]/i.test(input.source) || (origin === 'input' && !/<\/svg>\s*$/.test(input.source))))
    return 'SVG 配图需要完整的 <svg>…</svg> 源码，请将图形说明放在图注中';
  if (origin === 'input' && input.kind === 'html' && !/^\s*<[a-z][\w-]*(?:\s|\/?>)/i.test(input.source.replace(/<!--[\s\S]*?-->/g, '')))
    return 'HTML 配图需要以标签开头的源码，例如 <div>…</div>，请将图形说明放在图注中';
  if (input.kind === 'mermaid' && !/^\s*(graph|flowchart|sequenceDiagram|stateDiagram(?:-v2)?)\b/i.test(input.source))
    return '仅支持流程图、时序图和状态图';
  if (/<\s*(script|iframe|object|embed|style|foreignObject|image|img|video|audio|link|meta|base|use|animate|set)\b|<!DOCTYPE|<!ENTITY|\son\w+\s*=|@import|javascript\s*:|url\s*\(\s*[^#\s]/i.test(input.source))
    return '图中有不支持的脚本、资源或标签，请使用离线静态内容';
}

/** Ignore examples inside ordinary code fences. Track unclosed blocks during streaming. */
export function figureSpans(text: string) {
  const figures: { start: number; end: number; kind: FigureKind; description: string; source: string; closed: boolean }[] = [];
  if (!/tuji-(?:html|svg|mermaid)/i.test(text)) return figures;
  const lines = /^ {0,3}(\x60{3,}|~{3,})([^\n]*)/gm;
  let open: { start: number; sourceAt: number; fence: string; kind?: FigureKind; description: string } | undefined;
  for (const match of text.matchAll(lines)) {
    const [line, fence, info] = match;
    if (open) {
      if (fence[0] !== open.fence[0] || fence.length < open.fence.length || info.trim()) continue;
      if (open.kind) figures.push({ start: open.start, end: match.index! + line.length, kind: open.kind, description: open.description,
        source: text.slice(open.sourceAt, match.index!).replace(/\r?\n$/, ''), closed: true });
      open = undefined;
    } else {
      const [language, ...caption] = info.trim().split(/\s+/);
      open = { start: match.index!, sourceAt: match.index! + line.length + 1, fence, kind: figureKind(language), description: caption.join(' ') };
    }
  }
  if (open?.kind) figures.push({start: open.start, end: text.length, kind: open.kind, description: open.description, source: text.slice(open.sourceAt), closed: false});
  return figures;
}

/** Only for derived displays or settled assistant history. Never mutate an active protocol. */
export function compactFigures(text: string) {
  let out = '', at = 0;
  for (const [i, span] of figureSpans(text).entries()) {
    out += text.slice(at, span.start) + '[图' + (i+1) + ' · ' + span.kind + ' · ' + (span.description.slice(0,240) || '示意图') + ' · 源码未展开]';
    at = span.end;
  }
  return at ? out + text.slice(at) : text;
}

export const FIGURE_INSTRUCTIONS = '支持 Markdown 表格、$公式$、$$独立公式$$、代码块。按需配图解释话题，聊天用独立围栏 ```tuji-svg 图注（或 tuji-html、tuji-mermaid），换行写源码，同段另起行闭合。每条≤3图共32KiB，每图≤16KiB。仅静态 SVG(viewBox)、HTML(行内样式)、Mermaid(flowchart/sequenceDiagram/stateDiagram-v2)，禁脚本与外链。配色用 var(--fg)、var(--bg)、var(--accent)。';
