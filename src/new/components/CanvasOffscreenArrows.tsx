import type { CSSProperties } from 'react';
import { ChevronRight } from 'lucide-react';
import type { OffscreenArrowCluster } from '../canvasFraming';

interface Props {
  clusters: readonly OffscreenArrowCluster[];
  onJump: (ids: readonly string[]) => void;
}

/** Edge-docked directional buttons for jumping to out-of-viewport AI references. */
export function CanvasOffscreenArrows({ clusters, onJump }: Props) {
  if (!clusters.length) return null;
  return <div className="canvas-offscreen-arrows" aria-label="视野外的引用对象">
    {clusters.map(cluster => {
      const preview = cluster.names.slice(0, 3).join('、') + (cluster.names.length > 3 ? ` 等 ${cluster.count} 项` : '');
      const title = `跳转到视野外的引用对象：${preview}`;
      return <button
        key={cluster.key}
        type="button"
        data-canvas-interactive
        data-offscreen-arrow={cluster.key}
        data-offscreen-edge={cluster.edge}
        className="canvas-offscreen-arrow"
        style={{ left: cluster.x, top: cluster.y, '--arrow-angle': `${cluster.angleDeg}deg` } as CSSProperties}
        aria-label={title}
        title={title}
        onPointerDown={e => e.stopPropagation()}
        onClick={e => { e.stopPropagation(); onJump(cluster.ids); }}
      >
        <span className="canvas-offscreen-arrow-glyph" aria-hidden="true"><ChevronRight size={15} /></span>
        {cluster.count > 1 && <span className="canvas-offscreen-arrow-count">{cluster.count}</span>}
      </button>;
    })}
  </div>;
}
