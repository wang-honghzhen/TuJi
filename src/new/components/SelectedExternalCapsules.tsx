import { useEffect, useState, type CSSProperties } from 'react';
import { Plus } from 'lucide-react';
import type { Point, Rect } from '../../v3/types';
import type { ExternalExpansionItem } from '../selectedExternalLinks';

export interface PositionedExternalCapsule {
  anchorId: string;
  at: Point;
  items: readonly ExternalExpansionItem[];
}

interface Props {
  capsules: readonly PositionedExternalCapsule[];
  safeArea: Rect;
  onAdd: (targetIds: readonly string[]) => void;
}

export function SelectedExternalCapsules({ capsules, safeArea, onAdd }: Props) {
  const [openAnchor, setOpenAnchor] = useState<string | null>(null);

  useEffect(() => {
    if (!openAnchor) return;
    const dismiss = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.selected-ext-capsule-wrap')) {
        setOpenAnchor(null);
      }
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [openAnchor]);

  useEffect(() => {
    if (openAnchor && !capsules.some(c => c.anchorId === openAnchor)) setOpenAnchor(null);
  }, [openAnchor, capsules]);

  if (!capsules.length) return null;

  return (
    <div className="selected-ext-capsules" aria-label="外延关系拓展">
      {capsules.map(cap => {
        const count = cap.items.length;
        const single = count === 1 ? cap.items[0] : undefined;
        const expanded = count > 1 && openAnchor === cap.anchorId;
        const openLeft = cap.at.x + 240 > safeArea.x + safeArea.width;
        const openUp = cap.at.y + Math.min(260, count * 36 + 52) > safeArea.y + safeArea.height;
        const previewLines = cap.items.slice(0, 4).map(it =>
          `${it.targetName}${it.edgeLabel ? ` · ${it.edgeLabel}` : ''}`).join('、');

        return (
          <div
            key={cap.anchorId}
            className="selected-ext-capsule-wrap"
            data-open={expanded || undefined}
            data-open-left={openLeft || undefined}
            data-open-up={openUp || undefined}
            style={{
              left: cap.at.x,
              top: cap.at.y,
              '--ext-accent': cap.items[0].accentColor,
            } as CSSProperties}
          >
            <button
              type="button"
              className="selected-ext-capsule"
              data-canvas-interactive
              data-selected-ext-capsule={cap.anchorId}
              data-ext-count={count}
              aria-label={single ? `加入外延对象 ${single.targetName}` : `展开 ${count} 个外延关联对象`}
              aria-expanded={count > 1 ? expanded : undefined}
              onPointerDown={e => e.stopPropagation()}
              onKeyDown={e => {
                if (e.key === 'Escape' && expanded) { e.stopPropagation(); setOpenAnchor(null); }
              }}
              onClick={e => {
                e.stopPropagation();
                if (single) {
                  onAdd([single.targetId]);
                } else {
                  setOpenAnchor(expanded ? null : cap.anchorId);
                }
              }}
            >
              <Plus size={11} strokeWidth={2.6} aria-hidden="true" />
              <span>{count}</span>
              <span className="selected-ext-hover-hint" aria-hidden="true">
                {single
                  ? `${single.targetName}${single.edgeLabel ? ` · ${single.edgeLabel}` : ''}`
                  : `${previewLines}${count > 4 ? ` 等 ${count} 项` : ''}`}
              </span>
            </button>
            {expanded && (
              <div
                className="selected-ext-menu"
                data-canvas-interactive
                onPointerDown={e => e.stopPropagation()}
                onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setOpenAnchor(null); } }}
              >
                <div className="selected-ext-menu-head">
                  <span>{count} 个外延关联</span>
                  <button
                    type="button"
                    className="selected-ext-add-all"
                    onClick={e => {
                      e.stopPropagation();
                      setOpenAnchor(null);
                      onAdd(cap.items.map(i => i.targetId));
                    }}
                  >
                    全部加入
                  </button>
                </div>
                <ul>
                  {cap.items.map(item => (
                    <li key={item.targetId}>
                      <button
                        type="button"
                        data-selected-ext-item={item.targetId}
                        style={{ '--ext-accent': item.accentColor } as CSSProperties}
                        onClick={e => {
                          e.stopPropagation();
                          setOpenAnchor(null);
                          onAdd([item.targetId]);
                        }}
                      >
                        <span className="selected-ext-item-name">
                          <span className="selected-ext-dot" aria-hidden="true" />
                          {item.targetName}
                        </span>
                        {(item.edgeLabel || item.targetSubgraphPath) && (
                          <small className="selected-ext-item-meta">
                            {[item.edgeLabel, item.targetSubgraphPath].filter(Boolean).join(' · ')}
                          </small>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
