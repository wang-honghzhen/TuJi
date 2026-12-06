import { useEffect, useState, type CSSProperties } from 'react';
import { ChevronRight, Undo2 } from 'lucide-react';
import type { EdgeJumpArrow, EdgeJumpCard } from '../edgeJumpArrows';
import type { Point } from '../../v3/types';

type Props = {
  onJump: (targetId: string) => void;
  onHoverEdges?: (edgeIds: readonly string[] | null) => void;
} & (
  { arrows: readonly EdgeJumpArrow[]; cards?: never } |
  { cards: readonly EdgeJumpCard[]; arrows?: never; returnAt?: Point; onReturn?: () => void }
);

const jumpLabel = (item: EdgeJumpArrow) => item.willAddToSelection
  ? `前往「${item.targetName}」并加入多选` : `前往「${item.targetName}」`;
const itemLabel = (item: EdgeJumpArrow) => [item.targetName, item.targetSubgraphPath, item.edgeLabel].filter(Boolean).join(' · ');

function EdgeSummaryCards({ cards, onJump, onHoverEdges, returnAt, onReturn }: Extract<Props, { cards: readonly EdgeJumpCard[] }>) {
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.canvas-edge-jump-card, .canvas-edge-jump-menu')) setOpen(null);
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [open]);
  useEffect(() => {
    if (open && !cards.some(card => card.key === open)) setOpen(null);
  }, [open, cards]);
  return <div className="canvas-edge-jump-arrows" aria-label="远端邻域">
    {cards.map(card => {
      const first = card.items[0];
      const grouped = card.items.length > 1;
      const expanded = grouped && open === card.key;
      const summary = grouped ? `${first.targetName} 等 ${card.items.length} 项`
        : [first.targetName, first.targetSubgraphPath].filter(Boolean).join(' · ');
        const cardEdgeIds = [...new Set(card.items.flatMap(it => it.edgeIds))];
        return <div key={card.key} className="canvas-edge-jump-card-wrap" data-side={card.side}
        data-open={expanded||undefined}
        style={{ left: card.x, top: card.y, width: card.width, '--jump-accent': first.accentColor } as CSSProperties}>
        <button type="button" className="canvas-edge-jump-card" data-canvas-interactive data-edge-jump-card={first.targetId}
          data-edge-jump-count={card.items.length} data-target-kind={first.targetKind}
          data-will-select={!grouped && first.willAddToSelection || undefined}
          aria-label={grouped ? summary : jumpLabel(first)} aria-expanded={grouped ? expanded : undefined}
          onPointerEnter={() => onHoverEdges?.(cardEdgeIds)}
          onPointerLeave={() => onHoverEdges?.(null)}
          onPointerDown={e => e.stopPropagation()}
          onKeyDown={e => { if (e.key === 'Escape' && expanded) { e.stopPropagation(); setOpen(null); } }}
          onClick={e => {
            e.stopPropagation();
            if (grouped) setOpen(expanded ? null : card.key); else { onHoverEdges?.(null); onJump(first.targetId); }
          }}>
          <span className="canvas-edge-jump-card-copy">
            <span className="canvas-edge-jump-card-label">{grouped ? summary : first.targetName}</span>
            {!grouped && first.targetSubgraphPath && <small className="canvas-edge-jump-card-sub">{first.targetSubgraphPath}</small>}
          </span>
          <span className="canvas-edge-jump-glyph" style={{ '--arrow-angle': `${first.angleDeg}deg` } as CSSProperties} aria-hidden="true">
            <ChevronRight size={14} strokeWidth={2} />
          </span>
        </button>
        {expanded && <ul className="canvas-edge-jump-menu" aria-label={summary} data-canvas-interactive
          onPointerDown={e => e.stopPropagation()}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(null); } }}>
          {card.items.map(item => <li key={item.targetId}>
            <button type="button" aria-label={itemLabel(item)} data-edge-jump-item={item.targetId}
              data-will-select={item.willAddToSelection||undefined}
              style={{ '--jump-accent': item.accentColor } as CSSProperties}
              onPointerEnter={() => onHoverEdges?.(item.edgeIds)}
              onPointerLeave={() => onHoverEdges?.(null)}
              onClick={e => { e.stopPropagation(); setOpen(null); onHoverEdges?.(null); onJump(item.targetId); }}>
              <span>{item.targetName}</span>
              {item.targetSubgraphPath && <small>{item.targetSubgraphPath}</small>}
            </button>
          </li>)}
        </ul>}
      </div>;
    })}
    {onReturn && returnAt && <button type="button" className="canvas-edge-jump-card canvas-edge-jump-return"
      data-canvas-interactive style={{ left: returnAt.x, top: returnAt.y }}
      onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onReturn(); }}>
      <Undo2 size={13} aria-hidden="true" />返回跳转前
    </button>}
  </div>;
}

export function CanvasEdgeJumpArrows(props: Props) {
  if (props.cards) return <EdgeSummaryCards {...props} />;
  const { arrows, onJump, onHoverEdges } = props;
  if (!arrows.length) return null;
  return (
    <div className="canvas-edge-jump-arrows" aria-label="长边快捷视野跳转">
      {arrows.map(arrow => {
        const label = jumpLabel(arrow);
        const tipBelow = arrow.y < 110;
        return (
          <button
            key={arrow.key}
            type="button"
            data-canvas-interactive
            data-edge-jump-arrow={arrow.targetId}
            data-will-select={arrow.willAddToSelection || undefined}
            data-tip-below={tipBelow || undefined}
            className="canvas-edge-jump-arrow"
            style={{
              left: arrow.x,
              top: arrow.y,
              '--arrow-angle': `${arrow.angleDeg}deg`,
            } as CSSProperties}
            aria-label={label}
            onPointerEnter={() => onHoverEdges?.(arrow.edgeIds)}
            onPointerLeave={() => onHoverEdges?.(null)}
            onPointerDown={e => e.stopPropagation()}
            onClick={e => {
              e.stopPropagation();
              onHoverEdges?.(null);
              onJump(arrow.targetId);
            }}
          >
            <span className="canvas-edge-jump-glyph" aria-hidden="true">
              <ChevronRight size={13} strokeWidth={2.5} />
            </span>
            <span className="canvas-edge-jump-tip" aria-hidden="true">
              {arrow.willAddToSelection ? `+ ${arrow.targetName}` : arrow.targetName}
            </span>
          </button>
        );
      })}
    </div>
  );
}
