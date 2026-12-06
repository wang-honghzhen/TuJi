import { memo, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { RenderBlock } from '@/v3/layout';
import { regionHeaderRect } from '../regionControls';

interface Props {
  block: RenderBlock;
  document: boolean;
  accent: string;
  active: boolean;
  selected: boolean;
  focused: boolean;
  zoom: number;
  onBorderDown: (event: ReactPointerEvent<HTMLDivElement>, block: RenderBlock) => void;
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>, block: RenderBlock) => void;
  onToggle: (id: string) => void;
}

export const CanvasRegion = memo(function CanvasRegion({ block, document, accent, active, selected, focused, zoom, onBorderDown, onSelect, onToggle }: Props) {
  const { x, y, width, height } = block.rect;
  const style = {
    left: x, top: y, width, height,
    '--region-accent': accent,
    '--region-border-hit': `${Math.min(16, 8 / zoom)}px`,
    '--region-title-size': `${Math.min(block.collapsed ? 32 : 26, Math.max(15, 12 / zoom))}px`,
    '--region-header-height': `${regionHeaderRect(block).height}px`,
  } as CSSProperties;
  const toggleLabel = (block.collapsed ? '展开 ' : '折叠 ') + block.name;
  return <div data-region-id={block.id} data-region-collapsed={block.collapsed} data-region-kind={document ? 'document' : 'subgraph'}
    data-hover-id={block.id} data-hover-kind="record" data-region-selected={selected} data-neighbor-focus={focused || undefined}
    className={`canvas-region ${block.collapsed ? 'is-folded' : ''} ${active ? 'is-active' : ''}`} style={style}>
    <div data-record-header={block.id} className="canvas-region-controls">
      <button type="button" data-canvas-interactive className="canvas-region-toggle" aria-expanded={!block.collapsed}
        aria-label={toggleLabel} title={toggleLabel} onClick={e => { if (!e.ctrlKey && !e.metaKey) onToggle(block.id); }}>
        {block.collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
      </button>
      <button type="button" data-canvas-interactive data-region-title className="canvas-region-name"
        title={block.name} onClick={e => onSelect(e, block)} onDoubleClick={e => { if (!e.ctrlKey && !e.metaKey) onToggle(block.id); }}>{block.name}</button>
    </div>
    {(['top', 'right', 'bottom', 'left'] as const).map(side =>
      <div key={side} data-canvas-interactive data-region-border={side} aria-hidden="true" onPointerDown={e => onBorderDown(e, block)} />)}
  </div>;
});
