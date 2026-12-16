import type { AppSnapshot, Artifact, Session } from './domain';

export type SourceFormat =
  | 'text'
  | 'markdown'
  | 'code'
  | 'json'
  | 'csv'
  | 'html'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'epub'
  | 'image';

export type IngestPhase = 'stored' | 'parsing' | 'indexed' | 'ready' | 'partial' | 'failed';
export type SourceCapability = 'outline' | 'text' | 'vision' | 'table_query';
export type ExtractionKind = 'native' | 'ocr' | 'mixed' | 'blank' | 'failed' | 'unprocessed';

/** Single immutable identity unifying logical source, original file version, and parse generation. */
export function makeVersionKey(sourceId: string, version: number, parseGeneration = 0): string {
  return `${sourceId}@v${version}#g${parseGeneration}`;
}

export function parseVersionKey(key: string): { sourceId: string; version: number; parseGeneration: number } | undefined {
  const match = /^(.+)@v([1-9]\d*)#g(\d+)$/.exec(key);
  if (!match) return undefined;
  const version = Number(match[2]), parseGeneration = Number(match[3]);
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(parseGeneration)) return undefined;
  return { sourceId: match[1], version, parseGeneration };
}

export interface SourceMetrics {
  pages?: number;
  rows?: number;
  sheets?: number;
  tables?: number;
  slides?: number;
  chunks?: number;
  tokens?: number;
  lines?: number;
  extraction?: ExtractionKind;
}

export interface CanvasSource {
  id: string;
  canvasId: string;
  folderPath: string;
  name: string;
  currentVersion: number;
  currentParseGeneration: number;
  currentVersionKey: string;
  lifecycle: 'active' | 'deleted';
  temporary?: boolean;
  workspaceId?: string;
  mimeType: string;
  format: SourceFormat;
  size: number;
  sourceHash: string;
  ingestPhase: IngestPhase;
  status: 'stored' | 'parsing' | 'ready' | 'partial' | 'failed' | 'deleted';
  capabilities: SourceCapability[];
  metrics: SourceMetrics;
  brief?: string;
  visualState?: 'available' | 'unavailable';
  width?: number;
  height?: number;
  firstFrameOnly?: boolean;
  pages?: number;
  ocrPages?: number[];
  failedPages?: number[];
  error?: string;
  encoding?: string;
  createdAt: string;
  updatedAt: string;
}

export function isActiveCanvasSource(source: CanvasSource, canvasId: string): boolean {
  return source.lifecycle !== 'deleted' && source.status !== 'deleted' && source.canvasId === canvasId;
}

export function sharedLibrarySources(sources: readonly CanvasSource[] | undefined, canvasId: string): CanvasSource[] {
  return (sources ?? []).filter(source => isActiveCanvasSource(source, canvasId) && !source.temporary);
}

type LibrarySession = Pick<Session, 'mode' | 'canvasId' | 'workspaceId'>;

export function workspaceTemporarySources(sources: readonly CanvasSource[] | undefined, session: LibrarySession | undefined): CanvasSource[] {
  if (!session || session.mode === 'temporary') return [];
  return (sources ?? []).filter(source => isActiveCanvasSource(source, session.canvasId)
    && Boolean(source.temporary) && source.workspaceId === session.workspaceId);
}

export function mentionableCanvasSources(sources: readonly CanvasSource[] | undefined, session: LibrarySession | undefined): CanvasSource[] {
  return session ? sharedLibrarySources(sources, session.canvasId) : [];
}

export function canPromoteTemporaryArtifact(snapshot: Pick<AppSnapshot, 'graph'> | null | undefined, session: LibrarySession | undefined,
  artifact: (Pick<Artifact, 'temporary' | 'status' | 'lifecycle'> & { workspaceId?: string }) | null | undefined): boolean {
  return Boolean(artifact?.temporary && artifact.status !== 'deleted' && artifact.lifecycle !== 'deleted'
    && session && artifact.workspaceId === session.workspaceId
    && snapshot?.graph?.canvases.some(canvas => canvas.canvasId === session.canvasId && !canvas.isDraft));
}

export interface SourceVersionRecord {
  versionKey: string;
  sourceId: string;
  canvasId: string;
  version: number;
  parseGeneration: number;
  sourceHash: string;
  name: string;
  mimeType: string;
  format: SourceFormat;
  size: number;
  ingestPhase: IngestPhase;
  status: 'stored' | 'parsing' | 'ready' | 'partial' | 'failed' | 'deleted';
  capabilities: SourceCapability[];
  metrics: SourceMetrics;
  brief?: string;
  visualState?: 'available' | 'unavailable';
  width?: number;
  height?: number;
  firstFrameOnly?: boolean;
  pages?: number;
  ocrPages?: number[];
  failedPages?: number[];
  error?: string;
  encoding?: string;
  createdAt: string;
}

export interface SourceOutlineNode {
  sectionId: string;
  title: string;
  level: number;
  parentId?: string;
  tokens: number;
  startPage?: number;
  endPage?: number;
  startLine?: number;
  endLine?: number;
  startOrdinal?: number;
  endOrdinal?: number;
  hasChildren?: boolean;
  children?: SourceOutlineNode[];
}

export interface PageRangeSummary {
  startPage: number;
  endPage: number;
  kind: ExtractionKind;
  sampleHeading?: string;
}

export interface TableColumnSchema {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'mixed' | 'null';
  nonNullRate: number;
  sampleValues: string[];
}

export interface SourceTableSchema {
  sheet: string;
  rowCount: number;
  columns: TableColumnSchema[];
  sampleRows: string[][];
  truncated?: boolean;
  formulaNote?: string;
}

export interface SourceOutline {
  versionKey: string;
  format: SourceFormat;
  kind: 'sections' | 'pdf_pages' | 'tables' | 'symbols' | 'image';
  totalTokens: number;
  totalLines?: number;
  totalPages?: number;
  sections?: SourceOutlineNode[];
  pageRanges?: PageRangeSummary[];
  tables?: SourceTableSchema[];
  summary: string;
}

export interface ActiveSourceAnchor {
  sourceId: string;
  version: number;
  parseGeneration?: number;
  versionKey?: string;
  anchorTaskId?: string;
  via: 'uploaded' | 'user_mentioned' | 'ai_pulled';
  protectedInTaskId?: string;
  addedAt: string;
  lastUsedAt?: string;
}

export interface TableFilterPredicate {
  column: string;
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'starts_with' | 'is_null' | 'not_null';
  value?: string | number | boolean | null;
}

export interface TableAggregateSpec {
  fn: 'count' | 'sum' | 'avg' | 'min' | 'max';
  column?: string;
  alias: string;
}

export interface StructuredTableQuery {
  sheet?: string;
  select?: string[];
  where?: TableFilterPredicate[];
  groupBy?: string[];
  aggregates?: TableAggregateSpec[];
  orderBy?: Array<{ column: string; direction?: 'asc' | 'desc' }>;
  limit?: number;
  offset?: number;
}

export interface OpaqueTableResult {
  kind: 'table_query_result';
  sheet: string;
  queriedVersionKey?: string;
  totalRowsScanned: number;
  sourceRowCount?: number;
  matchedRows: number;
  truncated: boolean;
  sourceTruncated?: boolean;
  partialTableAggregate?: boolean;
  truncationNotice?: string;
  columns: Array<{ name: string; type: string }>;
  /** Strictly opaque 2D value array — skipped by reference & version scanners. */
  opaqueRows: Array<Array<string | number | boolean | null>>;
}

export interface SourceStateDelta {
  becameReady?: Array<{ sourceId: string; version: number; parseGeneration: number; versionKey: string; status: string }>;
  upgraded?: Array<{ sourceId: string; oldVersion: number; newVersion: number; newVersionKey: string }>;
  removed?: Array<{ sourceId: string; version: number }>;
}

/**
 * Deterministically deduplicate table column display names case-insensitively so both newly parsed
 * tables and legacy v4 persisted schemas (e.g. `A,A_2,A_2` or `ID,id`) expose identical unique,
 * queryable column names across outlines, schema listings, and the SQLite query sandbox.
 */
export function normalizeTableColumnNames(columns: TableColumnSchema[]): TableColumnSchema[] {
  const usedLower = new Set<string>();
  let changed = false;
  const normalized = columns.map((col, idx) => {
    const base = (col.name || `col_${idx + 1}`).trim() || `col_${idx + 1}`;
    let candidate = base;
    let suffix = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix++}`;
    }
    usedLower.add(candidate.toLowerCase());
    if (candidate !== col.name) {
      changed = true;
      return { ...col, name: candidate };
    }
    return col;
  });
  return changed ? normalized : columns;
}
