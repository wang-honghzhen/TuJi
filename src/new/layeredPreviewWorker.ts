import { spatialLines, type SpatialWorld } from './granularSpatialGeometry';
import type { GranularityIndex, GranularityProjection } from './canvasGranularity';

interface Input {
  world: SpatialWorld;
  index: GranularityIndex;
  scene: GranularityProjection;
}

self.onmessage = ({ data }: MessageEvent<Input>) => {
  self.postMessage(spatialLines(data.world, data.index, data.scene, 'all'));
};
