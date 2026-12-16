import type { Rect } from '../v3/types';

export interface ViewFocus {
  id: string;
  label?: string;
  neighbors: string[];
  color: string;
  light: boolean;
  area: Rect;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (n: number) => {
  const t = Math.min(1, Math.max(0, n));
  return t * t * (3 - 2 * t);
};
type Mark = { x: number; y: number; width: number; height: number };
const svgNamespace = 'http://www.w3.org/2000/svg';

/** A tiny, non-interactive overlay survives the renderer swap. Never clone
 * cards (they can contain editors), or animate the full set of vertices. */
export function createViewHandoff(root: HTMLElement, focus: ViewFocus) {
  const { area, color, light } = focus;
  const origin = root.getBoundingClientRect();
  const inside = (p: Mark) => p.x >= area.x && p.x <= area.x + area.width
    && p.y >= area.y && p.y <= area.y + area.height;
  function locate(id: string, diameter: number) {
    const key = CSS.escape(id);
    const el = root.querySelector<HTMLElement | SVGElement>('.canvas-node[data-node-id="' + key + '"],[data-granular-node="' + key + '"]');
    if (!el) return;
    const opacity = el.style.opacity, transition = el.style.transition;
    // Crossfade the actual content with its outline, retaining pointer input.
    // The original node may still be mounted if a switch is interrupted.
    const mask = (alpha: number) => {
      el.style.transition = 'none';
      el.style.opacity = String(alpha);
    };
    const restore = () => {
      el.style.opacity = opacity;
      el.style.transition = transition;
    };
    if (el instanceof SVGElement) {
      // These coordinates are already viewport-relative. Reading the attributes
      // also follows the camera without a layout read on every animation frame.
      return { el, mask, restore, read: () => el.dataset.occluded ? undefined : {
        x: Number(el.dataset.anchorX), y: Number(el.dataset.anchorY), width: diameter, height: diameter,
      } };
    }
    // Newly mounted cards receive their world transform later in the commit.
    // Measure once on the first frame, after the transform has been applied.
    let mark: Mark | undefined;
    return { el, mask, restore, read: () => {
      if (mark) return mark;
      const rect = el.getBoundingClientRect();
      mark = { x: rect.left - origin.left + rect.width / 2, y: rect.top - origin.top + rect.height / 2,
        width: rect.width, height: rect.height };
      return mark;
    } };
  }
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('data-view-handoff', focus.id);
  svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:10;overflow:hidden';
  function shape<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string>) {
    const child = document.createElementNS(svgNamespace, tag);
    for (const [k,v] of Object.entries(attributes)) child.setAttribute(k, v);
    svg.appendChild(child);
    return child;
  }
  const tracks = [focus.id, ...focus.neighbors].flatMap((id, i) => {
    const diameter = i ? 6 : 10;
    const source = locate(id, diameter);
    const start = source?.read();
    if (!source || !start || !inside(start)) return [];
    const rect = shape('rect', { stroke: color, 'stroke-width': i ? '1.2' : '2', fill: color });
    const line = i ? shape('line', { stroke: color, 'stroke-width': '1.5', 'stroke-opacity': '.64' }) : null;
    if (line) svg.prepend(line);
    return [{ id, source, start, rect, line, diameter, target: undefined as ReturnType<typeof locate> }];
  });
  if (tracks[0]?.id !== focus.id) return;
  const ring = shape('circle', { r: '10', stroke: color, 'stroke-width': '1.6', fill: 'none' });
  const label = shape('text', { fill: light ? '#153d74' : '#f1f7ff', stroke: light ? '#fff' : '#071529',
    'stroke-width': '4', 'stroke-linejoin': 'round', 'paint-order': 'stroke', 'font-size': '12', 'font-weight': '600' });
  const chars = Array.from(focus.label?.trim() ?? '');
  label.textContent = chars.length > 16 ? chars.slice(0, 15).join('') + '…' : chars.join('');
  root.appendChild(svg);
  const textWidth = label.getComputedTextLength();
  function draw(entering: boolean, t: number) {
    const progress = entering ? smooth(t / .83) : 0;
    const opacity = entering ? 1 - smooth((t - .72) / .28) : smooth(t * 2.5);
    let center = tracks[0].start;
    for (const [index, track] of tracks.entries()) {
      const { source, rect, line, diameter } = track;
      if (!entering) {
        track.start = source.read() ?? track.start;
        source.mask(1 - opacity);
      }
      const from = track.start;
      if (entering && !track.target?.el.isConnected) track.target = locate(track.id, diameter);
      const target = track.target;
      const dest = target?.read();
      const usable = dest && inside(dest);
      const to = usable ? dest : from;
      if (usable) target?.mask(1 - opacity);
      else target?.restore();
      const alpha = entering && !usable ? 1 - smooth(t * 2.5) : opacity;
      const x = mix(from.x, to.x, progress), y = mix(from.y, to.y, progress);
      const size = (a: number, b: number) => entering
        ? mix(diameter, b, smooth((t - .32) / .55))
        : mix(a, diameter, smooth(t));
      const w = size(from.width, to.width), h = size(from.height, to.height);
      rect.setAttribute('x', String(x - w / 2)); rect.setAttribute('y', String(y - h / 2));
      rect.setAttribute('width', String(w)); rect.setAttribute('height', String(h));
      rect.setAttribute('rx', String(Math.min(12, h / 2, w / 2)));
      rect.setAttribute('fill-opacity', w > 18 ? '.12' : '.96');
      rect.setAttribute('opacity', String(alpha * (index ? .78 : 1)));
      if (line) {
        line.setAttribute('x1', String(center.x)); line.setAttribute('y1', String(center.y));
        line.setAttribute('x2', String(x)); line.setAttribute('y2', String(y));
        line.setAttribute('opacity', String(alpha * (entering ? 1 - smooth(t) : smooth(t))));
      } else {
        center = { x, y, width: w, height: h };
        const emphasis = alpha * (focus.label ? 1 : .38) * (1 - smooth((w - 12) / 30));
        ring.setAttribute('cx', String(x)); ring.setAttribute('cy', String(y));
        ring.setAttribute('opacity', String(emphasis));
        const tx = x + 15 + textWidth <= area.x + area.width ? x + 15 : x - textWidth - 15;
        label.setAttribute('x', String(Math.max(area.x, tx))); label.setAttribute('y', String(y + 4));
        label.setAttribute('opacity', String(textWidth < area.width ? emphasis : 0));
      }
    }
  }
  draw(false, 0);
  return {
    draw,
    prepareIncoming() {
      // Mask before first paint so the moving title never has a second copy.
      for (const track of tracks) {
        track.target = locate(track.id, track.diameter);
        track.target?.mask(0);
      }
    },
    dispose() {
      for (const { source, target } of tracks) { source.restore(); target?.restore(); }
      svg.remove();
    },
  };
}
