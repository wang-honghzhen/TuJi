import type {GranularityIndex,GranularityProjection} from '../canvasGranularity';
import type {SpatialLine,SpatialWorld} from '../granularSpatialGeometry';
import type {WorldPoint} from './layout.mjs';

interface RouteDirectory {
  relations:ReadonlyMap<string,{sourceSubgraphId:string;targetSubgraphId:string}>;
}
interface OccupiedTrunk {
  id:string;sourceSubgraphId:string;targetSubgraphId:string;points:Readonly<SpatialLine['points']>;
}
export interface OrthogonalTrunkOptions {
  visibleGroupIds?: ReadonlySet<string>;
  memberCentroids?: ReadonlyMap<string, { source?: WorldPoint; target?: WorldPoint }>;
  memberWeight?: number;
}
export function routeOrthogonalTrunks(world:SpatialWorld,index:RouteDirectory,lines:SpatialLine[],role?:'aggregate'|'original',occupiedSummary?:readonly OccupiedTrunk[],options?:OrthogonalTrunkOptions):SpatialLine[];
export function planLayeredLines(world:SpatialWorld,index:GranularityIndex,scene:GranularityProjection,lines:SpatialLine[],options?:OrthogonalTrunkOptions):SpatialLine[];
