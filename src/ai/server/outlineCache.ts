import type { AppSnapshot, Task } from '../domain';
import { AUTO_CONTEXT, type PromptEntry } from '../contextState';
import type { SourceOutline, SourceOutlineNode, SourceTableSchema } from '../sources';
import { inputCapacity } from '../memory';
import { estimateTokens } from '../tokens';
import { digest } from './directGraph';
import type { ColdSourceStore } from './coldStore';
import { activeSessionSources } from './attachmentCatalog';

export interface OutlineCacheEntry {
  cacheKey: string;
  sourceId: string;
  version: number;
  versionKey: string;
  view: 'overview' | 'outline' | 'tables' | 'pages';
  sectionId?: string;
  depth?: number;
  name: string;
  summary: string;
  nodes?: Array<{ sectionId: string; title: string; level: number; tokens: number; startPage?: number; endPage?: number; hasChildren?: boolean }>;
  tables?: Array<{ sheet: string; rowCount: number; columns: string[] }>;
  tokens: number;
}

function flattenOutlineNodes(
  nodes: SourceOutlineNode[] | undefined,
  maxDepth: number,
  targetSectionId?: string,
): OutlineCacheEntry['nodes'] {
  if (!nodes?.length) return undefined;
  let roots = nodes;
  if (targetSectionId) {
    const find = (list: SourceOutlineNode[]): SourceOutlineNode | undefined => {
      for (const n of list) {
        if (n.sectionId === targetSectionId) return n;
        const child = n.children ? find(n.children) : undefined;
        if (child) return child;
      }
      return undefined;
    };
    const found = find(nodes);
    roots = found ? (found.children?.length ? [found, ...found.children] : [found]) : [];
  }
  const out: NonNullable<OutlineCacheEntry['nodes']> = [];
  const walk = (list: SourceOutlineNode[], depth: number) => {
    for (const node of list) {
      if (out.length >= 64) return;
      out.push({
        sectionId: node.sectionId,
        title: node.title,
        level: node.level,
        tokens: node.tokens,
        ...(node.startPage !== undefined ? { startPage: node.startPage } : {}),
        ...(node.endPage !== undefined ? { endPage: node.endPage } : {}),
        ...(node.hasChildren ? { hasChildren: true } : {}),
      });
      if (depth < maxDepth && node.children?.length) walk(node.children, depth + 1);
    }
  };
  walk(roots, 1);
  return out.length ? out : undefined;
}

/**
 * Build bounded L2 outline cache prompt entries for active working-desk sources.
 * Strictly index-only (`grantsBodyCitation: false`) and budgeted separately from
 * summaryRegions via `AUTO_CONTEXT.outlineCacheShare` (2%).
 */
export function buildOutlineCacheEntries(
  state: AppSnapshot,
  task: Task,
  cold: ColdSourceStore | undefined,
  retainedTaskIds?: Iterable<string>,
): { entries: PromptEntry[]; tokens: number; budget: number } {
  if (!cold) return { entries: [], tokens: 0, budget: 0 };
  const budget = Math.min(8192, Math.floor(inputCapacity(state) * AUTO_CONTEXT.outlineCacheShare));
  if (budget < 200) return { entries: [], tokens: 0, budget };

  const active = activeSessionSources(state, task, retainedTaskIds);
  const items: OutlineCacheEntry[] = [];
  let usedTokens = 0;
  let usedBytes = 0;

  for (const { artifact } of active) {
    if (!artifact || !['ready', 'partial'].includes(artifact.status) || artifact.mimeType.startsWith('image/')) continue;
    const versionKey = artifact.versionKey ?? `${artifact.id}@v${artifact.version}#g${artifact.parseGeneration ?? 0}`;
    const outline: SourceOutline | undefined = cold.getOutline(versionKey);
    const tables: SourceTableSchema[] = cold.listTableSchemas(versionKey);
    if (!outline && !tables.length) continue;

    // Only emit L2 outline cache for structured documents/tables that exceed small L1 inline size.
    const hasStructure = Boolean((outline?.sections?.length ?? 0) >= 2 || tables.length > 0 || (artifact.pages ?? 0) >= 5);
    if (!hasStructure) continue;

    const entryItem: OutlineCacheEntry = {
      cacheKey: `${versionKey}:overview:root:2`,
      sourceId: artifact.id,
      version: artifact.version,
      versionKey,
      view: 'overview',
      depth: 2,
      name: artifact.name,
      summary: outline?.summary ?? artifact.brief ?? artifact.name,
      nodes: flattenOutlineNodes(outline?.sections, 2),
      ...(tables.length ? { tables: tables.map(t => ({ sheet: t.sheet, rowCount: t.rowCount, columns: t.columns.map(c => c.name).slice(0, 20) })) } : {}),
      tokens: 0,
    };
    const serialized = JSON.stringify(entryItem);
    const tok = estimateTokens(serialized);
    const bytes = Buffer.byteLength(serialized);
    if (items.length >= AUTO_CONTEXT.outlineCacheEntries) break;
    if (usedTokens + tok > budget || usedBytes + bytes > AUTO_CONTEXT.outlineCacheMetadataBytes) break;
    entryItem.tokens = tok;
    items.push(entryItem);
    usedTokens += tok;
    usedBytes += bytes;
  }

  if (!items.length) return { entries: [], tokens: 0, budget };
  const payload = {
    sourceOutlineCache: {
      representation: 'index_only',
      grantsBodyCitation: false,
      items,
      instruction: '以上为活跃资料的结构大纲缓存（仅作定位索引，不授予正文引文权）；需阅读具体章节正文请用 workspace_read_source(sourceId, sectionId)，需精确聚合筛选表格请用 workspace_query_table。',
    },
  };
  const promptEntry: PromptEntry = {
    id: `outline-cache:${digest(payload)}`,
    category: 'references',
    coverage: [],
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  };
  return { entries: [promptEntry], tokens: usedTokens, budget };
}
