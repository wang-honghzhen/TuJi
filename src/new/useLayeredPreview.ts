import { useEffect, useMemo } from 'react';
import type { EdgeVisibilityOptions, RenderModel } from '../v3/layout';
import type { CanvasGranularity, GranularityIndex, GranularityProjection } from './canvasGranularity';
import { buildSpatialWorld, type SpatialLine } from './granularSpatialGeometry';
import { projectSpatialGranularity, visibleRelationIndex } from './planarGranularity';

interface Preview {
  scene: GranularityProjection;
  lines: SpatialLine[];
}

/** Route the deck overview off the UI thread while the reader is studying
 * another view. Switching never waits for this speculative calculation. */
export function useLayeredPreview(
  enabled: boolean, natural: RenderModel, index: GranularityIndex, name: string,
  granularity: CanvasGranularity, visibility: EdgeVisibilityOptions,
) {
  // A result belongs only to this exact model and set of display controls.
  // Don't trigger a render when it arrives, or replace live routes mid-edit.
  const cache = useMemo<{ ready?: Preview }>(() => ({}), [natural, index, name, granularity, visibility]);
  useEffect(() => {
    if (!enabled || cache.ready || index.edgesById.size < 80 || typeof Worker === 'undefined') return;
    let worker: Worker | undefined;
    const timer = window.setTimeout(() => {
      if (document.hidden) return;
      const scene = projectSpatialGranularity(index, granularity, new Set(), 'all', visibility, 'layered');
      if (scene.edges.length + scene.relations.length < 40) return;
      try {
        worker = new Worker(new URL('./layeredPreviewWorker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<SpatialLine[]>) => {
          cache.ready = { scene, lines: data };
          worker?.terminate();
        };
        worker.onerror = event => { event.preventDefault(); worker?.terminate(); };
        worker.postMessage({
          world: buildSpatialWorld(natural, index, 'layered', name),
          index: visibleRelationIndex(index, scene), scene,
        });
      } catch {
        // The normal synchronous path remains available in restricted hosts.
        worker?.terminate();
      }
    }, 500);
    return () => { window.clearTimeout(timer); worker?.terminate(); };
  }, [enabled, cache, index, granularity, visibility, natural, name]);
  return cache.ready;
}
