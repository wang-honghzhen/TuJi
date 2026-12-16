import { randomUUID } from 'node:crypto';
import type { AppSnapshot, Artifact, Task, ToolCallRecord, SourceRef } from '../domain';
import type { FrozenRead } from '../contextState';
import { attachmentLimits, type AttachmentCatalogEntry, type ImageAssetRef } from '../attachments';
import type { OpaqueTableResult, SourceOutlineNode } from '../sources';
import {
  activeSessionSources,
  anchorActiveSource,
  assertProtectionCapacity,
  attachmentKey,
  authorizedAttachments,
  protectedAttachmentEntries,
  residentAttachmentTasks,
  resolveAttachment,
} from './attachmentCatalog';
import { requireValue } from './errors';
import { readArtifact, searchArtifacts } from './artifacts';
import { directReadBudgets, readCapacityReceipt, frozenPageCapacityReceipt } from './directReadBudget';
import { estimateTokens } from '../tokens';
import { digest } from './directGraph';
import { readCoverage, pageCoverage, READ_FORMAT_VERSION } from './readCoverage';
import { resultPages } from './resultPaging';
import { rememberReadPage } from './readVisibility';
import { rememberPageOrigin } from './readPageEvidence';
import { checkFrozenStorage, GRAPH_READ_LIMITS } from './graphReadLimits';
import { imageTokens } from './providers';
import type { ColdSourceStore } from './coldStore';

type Row = Record<string, unknown>;
export const ATTACHMENT_TOOLS = new Set([
  'workspace_list_sources',
  'workspace_inspect_source',
  'workspace_search_sources',
  'workspace_read_source',
  'workspace_view_source',
  'workspace_query_table',
  // Legacy names preserved for archived/in-flight calls.
  'context_read_task_attachments',
  'workspace_search_artifacts',
  'workspace_read_artifact',
  'workspace_view_artifact',
]);

const int = (value: unknown, fallback: number, minimum = 1) => {
  const n = value === undefined ? fallback : Number(value);
  requireValue(Number.isSafeInteger(n) && n >= minimum, '资料读取范围或数量无效', 'INVALID_ARGUMENT');
  return n;
};

function hydrateArtifactChunks(artifact: Artifact, cold?: ColdSourceStore): Artifact {
  if (artifact.chunks?.length || !cold) return artifact;
  const loaded = cold.getChunksByArtifact(artifact);
  return loaded.length ? { ...artifact, chunks: loaded } : artifact;
}

export function attachmentTaskCatalog(state: AppSnapshot, task: Task, taskId: string, budget = 1024) {
  const rows = authorizedAttachments(state, task, [taskId]).map(f => f.entry);
  const items: AttachmentCatalogEntry[] = [];
  for (const row of rows) {
    if (estimateTokens(JSON.stringify([...items, row])) > budget) break;
    items.push(row);
  }
  return {
    items,
    total: rows.length,
    listed: items.length,
    complete: items.length === rows.length,
    readWith: { tool: 'workspace_list_sources', arguments: { scope: 'task', taskId } },
  };
}

/** Catalog entries are indivisible; protection never promises an unread fragment. */
function catalogPages(items: AttachmentCatalogEntry[], budget: number): Row[] {
  const pages: Row[] = [];
  const header = { kind: 'attachment_catalog', total: items.length, representation: 'index' };
  let current: AttachmentCatalogEntry[] = [];
  for (const row of items) {
    requireValue(estimateTokens(JSON.stringify({ ...header, items: [row] })) <= budget,
      '清单单项超过读取预算，请提高 budget', 'READ_PAGE_CAPACITY');
    if (current.length && estimateTokens(JSON.stringify({ ...header, items: [...current, row] })) > budget) {
      pages.push({ ...header, items: current });
      current = [];
    }
    current.push(row);
  }
  if (current.length || !pages.length) pages.push({ ...header, items: current });
  return pages;
}

function pruneOutlineNodes(
  nodes: SourceOutlineNode[] | undefined,
  maxDepth: number,
  targetSectionId?: string,
): SourceOutlineNode[] | undefined {
  if (!nodes?.length) return undefined;
  let roots = nodes;
  if (targetSectionId) {
    const find = (list: SourceOutlineNode[]): SourceOutlineNode | undefined => {
      for (const n of list) {
        if (n.sectionId === targetSectionId) return n;
        const found = n.children ? find(n.children) : undefined;
        if (found) return found;
      }
      return undefined;
    };
    const hit = find(nodes);
    requireValue(hit, `未找到指定章节 ${targetSectionId}`, 'NOT_FOUND');
    roots = [hit];
  }
  const clip = (list: SourceOutlineNode[], depth: number): SourceOutlineNode[] =>
    list.slice(0, 128).map(n => {
      const { children, ...rest } = n;
      if (depth < maxDepth && children?.length) return { ...rest, children: clip(children, depth + 1) };
      return { ...rest, ...(children?.length ? { hasChildren: true } : {}) };
    });
  return clip(roots, 1);
}

type Selection = { artifact: Artifact; range: Row; next?: Row; whole: boolean; sectionId?: string };

function selectArtifact(state: AppSnapshot, task: Task, args: Row, forSearch = false, cold?: ColdSourceStore): Selection {
  const sourceId = args.sourceId ?? args.artifactId;
  const rawArtifact = resolveAttachment(state, task, sourceId, args.version, args.versionKey, cold);
  const artifact = hydrateArtifactChunks(rawArtifact, cold);
  const limits = attachmentLimits(state);
  const sectionRange = typeof args.sectionId === 'string' && args.sectionId.length > 0;
  const pageRange = args.startPage !== undefined || args.endPage !== undefined;
  const lineRange = args.startLine !== undefined || args.endLine !== undefined;
  const chunkRange = args.chunkIds !== undefined;
  const ordinalRange = args.startOrdinal !== undefined || args.count !== undefined;
  requireValue([sectionRange, pageRange, lineRange, chunkRange, ordinalRange].filter(Boolean).length <= 1,
    '章节、页码、分片、行范围不能混合使用', 'INVALID_ARGUMENT');

  const includeOcr = args.includeOcr !== false;
  const readableChunks = artifact.chunks.filter(c => {
    if (forSearch) return true;
    const isOcr = c.extraction === 'ocr' || c.searchOnly === true;
    return includeOcr || !isOcr;
  });
  let chunks = readableChunks;
  let range: Row;
  let next: Row | undefined;
  let whole = false;

  if (sectionRange) {
    const versionKey = artifact.versionKey ?? `${artifact.id}@v${artifact.version}#g${artifact.parseGeneration ?? 0}`;
    const outline = cold?.getOutline(versionKey);
    const readCheck = readArtifact({ ...artifact, chunks: readableChunks }, {
      sectionId: String(args.sectionId),
      includeSubsections: args.includeSubsections !== false,
      outline,
      includeOcr,
      count: Math.max(1, readableChunks.length),
      budget: 1_000_000,
    });
    const matchedIds = new Set(readCheck.chunks.map(c => c.id));
    chunks = readableChunks.filter(c => matchedIds.has(c.id));
    range = { kind: 'section', sectionId: String(args.sectionId), includeSubsections: args.includeSubsections !== false, matchedChunks: chunks.length };
    whole = chunks.length === artifact.chunks.length;
    return { artifact: { ...artifact, chunks }, range, next, whole, sectionId: String(args.sectionId) };
  }

  if (pageRange || (artifact.mimeType === 'application/pdf' && !lineRange && !chunkRange && !ordinalRange)) {
    requireValue(artifact.mimeType === 'application/pdf' || artifact.format === 'pptx', '页码读取只适用于 PDF 或 PPTX', 'INVALID_ARGUMENT');
    const totalPages = artifact.pages ?? 0;
    const start = int(args.startPage, 1);
    const end = int(args.endPage, Math.min(totalPages || start, start + limits.textPages - 1));
    requireValue(end >= start && end <= totalPages && end - start + 1 <= limits.textPages,
      `一次最多读取 ${limits.textPages} 个物理页`, 'INVALID_ARGUMENT');
    chunks = chunks.filter(c => c.page !== undefined && c.page >= start && c.page <= end);
    range = { kind: 'physical_pages', startPage: start, endPage: end, totalPages };
    next = end < totalPages ? { startPage: end + 1 } : undefined;
    whole = start === 1 && end === totalPages;
    return { artifact: { ...artifact, chunks, failedPages: artifact.failedPages?.filter(p => p >= start && p <= end) }, range, next, whole };
  }

  if (chunkRange) {
    requireValue(Array.isArray(args.chunkIds) && args.chunkIds.length > 0 && args.chunkIds.length <= 100
      && args.chunkIds.every(id => chunks.some(c => c.id === id)), '资料分片不存在或超过100个', 'OUT_OF_SCOPE');
    chunks = chunks.filter(c => (args.chunkIds as string[]).includes(c.id));
    range = { kind: 'chunks', chunkIds: chunks.map(c => c.id), totalChunks: artifact.chunks.length };
    whole = chunks.length === artifact.chunks.length;
  } else if (lineRange) {
    let line = 1;
    let previous: Artifact['chunks'][number] | undefined;
    const positions = readableChunks.map(c => {
      if (previous && c.start > previous.end) line += Math.min(2, c.start - previous.end);
      const first = line;
      line += c.text.split('\n').length - 1;
      previous = c;
      return first;
    });
    const totalLines = readableChunks.length ? line : 0;
    const start = int(args.startLine, 1);
    const requestedEnd = int(args.endLine, start + 199);
    const end = Math.min(totalLines, requestedEnd);
    requireValue(end >= start, '行范围超出提取文本', 'INVALID_ARGUMENT');
    chunks = chunks.flatMap((c, index) => {
      const lines = c.text.split('\n'), first = positions[index];
      const from = Math.max(0, start - first), to = Math.min(lines.length, end - first + 1);
      if (from >= to) return [];
      const offset = lines.slice(0, from).reduce((n, s) => n + s.length + 1, 0), text = lines.slice(from, to).join('\n');
      return [{ ...c, start: c.start + offset, end: c.start + offset + text.length, text }];
    });
    range = { kind: 'extracted_lines', startLine: start, endLine: end, totalLines };
    next = end < totalLines ? { startLine: end + 1 } : undefined;
    whole = start === 1 && end === totalLines;
  } else {
    const start = int(args.startOrdinal, 0, 0), count = int(args.count, 4);
    requireValue(count <= 100 && (start === 0 || chunks.some(c => c.ordinal >= start)), '分片范围无效，一次最多100个分片', 'INVALID_ARGUMENT');
    chunks = chunks.filter(c => c.ordinal >= start).slice(0, count);
    const end = chunks.at(-1)?.ordinal;
    range = { kind: 'ordinals', startOrdinal: start, endOrdinal: end, totalChunks: artifact.chunks.length };
    next = end !== undefined && artifact.chunks.some(c => c.ordinal > end) ? { startOrdinal: end + 1 } : undefined;
    whole = chunks.length === artifact.chunks.length;
  }
  if (artifact.mimeType === 'application/pdf') {
    requireValue(new Set(chunks.map(c => c.page)).size <= limits.textPages, `一次最多读取 ${limits.textPages} 个 PDF 物理页`, 'INVALID_ARGUMENT');
  }
  return { artifact: { ...artifact, chunks }, range, next, whole };
}

export function selectedArtifact(state: AppSnapshot, task: Task, args: Row, cold?: ColdSourceStore): Artifact {
  return selectArtifact(state, task, args, true, cold).artifact;
}

export function attachmentRead(
  state: AppSnapshot,
  task: Task,
  call: ToolCallRecord,
  args: Row,
  images?: ImageAssetRef[],
  cold?: ColdSourceStore,
  preparedTableResult?: OpaqueTableResult,
  preparedRegexMatches?: { matches: import('./tableQueryWorker').RegexSearchWorkerMatch[]; queriedVersionKeys: string[] },
): Row {
  const workspace = state.workspaces.find(w => w.id === task.workspaceId)!;
  const policy = attachmentLimits(state);
  let read: FrozenRead;
  let page = 1;
  let created = false;

  if (call.name === 'context_read_pages') {
    const found = workspace.frozenReads?.find(r => r.id === args.pointerId && r.attachmentRead);
    requireValue(found && found.expiresAt > Date.now(), '资料分页已过期，请从资料清单或原文入口重新读取', 'CURSOR_EXPIRED');
    read = found;
    if (read.attachmentRead!.protect) requireValue(read.taskId === task.id, '清单保护不跨任务继承，请重新读取清单', 'OUT_OF_SCOPE');
    const available = authorizedAttachments(state, task, read.attachmentRead!.taskIds);
    const savedKeys = read.attachmentRead!.versionKeys;
    requireValue(Object.entries(read.attachmentRead!.versions).every(([id, version]) => {
      const expectedVk = savedKeys?.[id];
      if (available.some(f => f.ref.id === id && f.ref.version === version && f.artifact
        && (!expectedVk || !f.artifact.versionKey || f.artifact.versionKey === expectedVk))) {
        return true;
      }
      // Also allow continuing pagination on an authorized historical cold generation (e.g. held g1 after g2).
      if (expectedVk && cold) {
        try {
          resolveAttachment(state, task, id, version, expectedVk, cold);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }),
    '资料来源已撤销或原版本不可用', 'OUT_OF_SCOPE');
    page = int(args.page, 1);
    requireValue(page <= read.pages.length, '分页页码无效', 'INVALID_ARGUMENT');
  } else {
    const requested = Math.min(int(args.budget, policy.readTokens), policy.maxReadTokens);
    const limits = directReadBudgets(state, task, call, requested);
    const budget = Math.min(limits.pageBudget, limits.availableTokens) - 400;
    const isListTool = call.name === 'workspace_list_sources' || call.name === 'context_read_task_attachments';
    if (budget < 256) {
      return {
        ...readCapacityReceipt(call, args, limits.availableTokens, 656, { limits, minimumOnly: true }),
        ...(isListTool && args.protect === true ? { protection: { accepted: false, reason: 'READ_CAPACITY' } } : {}),
      };
    }

    let pages: Row[];
    let files: Artifact[] = [];
    let searchHits: Array<{ artifactId: string; version: number | string }> | undefined;
    let taskIds: string[] | undefined;
    let representation: 'index' | 'text' | 'image' = 'text';
    let coverage = readCoverage('artifact');
    const pulledArtifacts: Artifact[] = [];

    if (isListTool) {
      const scope = call.name === 'workspace_list_sources'
        ? (args.scope === 'canvas' || args.scope === 'task' ? args.scope : 'active')
        : (args.taskId !== undefined ? 'task' : 'active');
      let catalog: ReturnType<typeof authorizedAttachments>;
      if (scope === 'task') {
        taskIds = args.taskId === undefined ? residentAttachmentTasks(state, task) : [String(args.taskId)];
        catalog = authorizedAttachments(state, task, taskIds);
      } else if (scope === 'canvas') {
        catalog = authorizedAttachments(state, task);
      } else {
        catalog = activeSessionSources(state, task);
      }
      if (typeof args.folderPath === 'string' && args.folderPath.trim()) {
        const prefix = args.folderPath.trim();
        catalog = catalog.filter(f => (f.entry.folderPath ?? '/').startsWith(prefix));
      }
      const idFilter = Array.isArray(args.sourceIds) ? args.sourceIds as string[]
        : Array.isArray(args.artifactIds) ? args.artifactIds as string[] : undefined;
      if (idFilter) catalog = catalog.filter(f => idFilter.includes(f.ref.id));

      const sortBy = args.sortBy;
      if (sortBy === 'name') catalog = [...catalog].sort((a, b) => (a.entry.name ?? '').localeCompare(b.entry.name ?? ''));
      else if (sortBy === 'size') catalog = [...catalog].sort((a, b) => (b.entry.size ?? 0) - (a.entry.size ?? 0));
      else catalog = [...catalog].sort((a, b) => (b.artifact?.createdAt ?? '').localeCompare(a.artifact?.createdAt ?? ''));

      files = catalog.flatMap(f => f.artifact ?? []);
      if (args.protect === true) pulledArtifacts.push(...files);
      representation = 'index';
      let pageBudget = budget;
      do {
        pages = catalogPages(catalog.map(f => f.entry), pageBudget);
        const largest = Math.max(...pages.map(data => estimateTokens(JSON.stringify({
          status: 'ok', pointerId: 'read:00000000-0000-4000-8000-000000000000', page: 9999, totalPages: 9999, data,
          sources: (data.items as AttachmentCatalogEntry[]).filter(i => i.status !== 'unavailable').map(i => ({ kind: 'artifact', id: i.artifactId, version: i.version, tracking: 'historical' })),
          protection: { accepted: true, untilTaskEnd: task.id }, coverage: pageCoverage(coverage, 2),
          nextCursor: { pointerId: 'read:00000000-0000-4000-8000-000000000000', page: 9999 },
        })) + 160));
        if (largest <= limits.availableTokens) break;
        pageBudget = Math.floor(pageBudget * 0.75);
        requireValue(pageBudget >= 256, '清单读取预算不足，请提高 budget', 'READ_PAGE_CAPACITY');
      } while (true);
    } else if (call.name === 'workspace_inspect_source') {
      const artifact = resolveAttachment(state, task, args.sourceId ?? args.artifactId, args.version, args.versionKey, cold);
      files = [artifact];
      representation = 'index';
      if (args.pull === true) pulledArtifacts.push(artifact);
      const versionKey = artifact.versionKey ?? `${artifact.id}@v${artifact.version}#g${artifact.parseGeneration ?? 0}`;
      const view = typeof args.view === 'string' ? args.view : 'overview';
      const depth = args.depth !== undefined ? int(args.depth, 2) : 2;
      const sectionId = typeof args.sectionId === 'string' ? args.sectionId : undefined;
      const outline = cold?.getOutline(versionKey);
      const tables = cold?.listTableSchemas(versionKey) ?? [];
      const data: Row = {
        kind: 'source_inspection',
        representation: 'index_only',
        grantsBodyCitation: false,
        sourceId: artifact.id,
        version: artifact.version,
        versionKey,
        name: artifact.name,
        format: artifact.format ?? outline?.format ?? 'text',
        folderPath: artifact.folderPath ?? '/',
        size: artifact.size,
        status: artifact.status,
        pages: artifact.pages,
        chunks: artifact.chunks.length || artifact.chunkCount || 0,
        capabilities: artifact.capabilities ?? ['outline', 'text'],
        brief: artifact.brief ?? outline?.summary,
        ...(artifact.encoding ? { encoding: artifact.encoding } : {}),
        ...(artifact.ocrPages?.length ? { ocrPages: artifact.ocrPages } : {}),
        ...(artifact.failedPages?.length ? { failedPages: artifact.failedPages } : {}),
        ...(args.pull === true ? { pulledToActiveDesk: true } : {}),
        ...(view === 'overview' || view === 'outline' ? {
          outline: outline ? {
            kind: outline.kind,
            totalTokens: outline.totalTokens,
            totalPages: outline.totalPages,
            totalLines: outline.totalLines,
            summary: outline.summary,
            sections: pruneOutlineNodes(outline.sections, depth, sectionId),
          } : null,
        } : {}),
        ...(view === 'overview' || view === 'tables' ? { tables } : {}),
        ...(view === 'pages' && outline?.pageRanges ? { pageRanges: outline.pageRanges } : {}),
        readWith: { tool: 'workspace_read_source', arguments: { sourceId: artifact.id, versionKey } },
      };
      pages = resultPages(data, Math.max(256, budget));
      coverage = readCoverage('artifact');
    } else if (call.name === 'workspace_query_table') {
      const artifact = resolveAttachment(state, task, args.sourceId ?? args.artifactId, args.version, args.versionKey, cold);
      requireValue(preparedTableResult, '表格查询结果尚未就绪或该资料不包含结构化表格', 'TABLE_QUERY_UNAVAILABLE');
      const versionKey = artifact.versionKey ?? `${artifact.id}@v${artifact.version}#g${artifact.parseGeneration ?? 0}`;
      requireValue(Boolean(preparedTableResult.queriedVersionKey && preparedTableResult.queriedVersionKey === versionKey),
        '表格查询期间资料已重新解析或缺少版本绑定，请基于最新版本重新查询', 'VERSION_CONFLICT');
      files = [artifact];
      representation = 'text';
      const payload: Row = {
        ...preparedTableResult,
        sourceId: artifact.id,
        version: artifact.version,
        versionKey,
        instruction: '表格查询结果为只读聚合/筛选数据；opaqueRows 为严格二维值数组，按 columns 顺序对应。',
      };
      pages = resultPages(payload, Math.max(256, budget));
      coverage = readCoverage('artifact', preparedTableResult.truncated ? ['search_limit'] : []);
    } else if (call.name === 'workspace_view_source' || call.name === 'workspace_view_artifact') {
      const artifact = resolveAttachment(state, task, args.sourceId ?? args.artifactId, args.version, args.versionKey, cold);
      files = [artifact];
      representation = 'image';
      requireValue(images?.length && images.every(i => i.artifactId === artifact.id && i.version === artifact.version
        && (!i.versionKey || !artifact.versionKey || i.versionKey === artifact.versionKey)),
        '页面图像尚未准备或来源已变化', 'IMAGE_UNAVAILABLE');
      pages = images.map(image => ({
        kind: 'attachment_images', representation, items: [image], firstFrameOnly: artifact.firstFrameOnly ?? false,
        ...(artifact.mimeType === 'application/pdf' ? { rendering: { maxEmbeddedImagePixels: policy.imagePixels, oversizedEmbeddedImages: 'omitted' } } : {}),
      }));
    } else if (call.name === 'workspace_search_sources' || call.name === 'workspace_search_artifacts') {
      const scope = call.name === 'workspace_search_sources'
        ? (args.scope === 'canvas' || args.scope === 'task' ? args.scope : 'active')
        : (args.taskId !== undefined ? 'task' : 'active');
      taskIds = args.taskId === undefined ? undefined : [String(args.taskId)];
      const activeSet = new Set(activeSessionSources(state, task).map(f => attachmentKey(f.entry)));
      const sourceIdArg = args.sourceId ?? args.artifactId;

      let catalog: ReturnType<typeof authorizedAttachments>;
      if (scope === 'task' && taskIds) catalog = authorizedAttachments(state, task, taskIds);
      else if (scope === 'canvas' || sourceIdArg !== undefined) catalog = authorizedAttachments(state, task);
      else {
        const resident = new Set(residentAttachmentTasks(state, task));
        const protectedKeys = new Set(protectedAttachmentEntries(state, task, false).map(attachmentKey));
        catalog = authorizedAttachments(state, task).filter(f =>
          activeSet.has(attachmentKey(f.entry)) || f.entry.owners.some(o => resident.has(o.taskId)) || protectedKeys.has(attachmentKey(f.entry)));
      }
      if (sourceIdArg !== undefined) {
        catalog = catalog.filter(f => f.ref.id === sourceIdArg
          && (args.version === undefined || f.ref.version === args.version)
          && (args.versionKey === undefined || f.ref.versionKey === args.versionKey || f.artifact?.versionKey === args.versionKey));
        requireValue(catalog.length > 0, '资料不在授权范围', 'OUT_OF_SCOPE');
      }
      files = catalog.flatMap(f => f.artifact ? [hydrateArtifactChunks(f.artifact, cold)] : []);
      requireValue(typeof args.query === 'string' && args.query.trim(), '检索关键词不能为空', 'INVALID_ARGUMENT');
      const limit = int(args.limit, 8);
      requireValue(limit <= 100, '检索最多返回100项', 'INVALID_ARGUMENT');
      const useRegex = args.regex === true;
      const startPage = args.startPage !== undefined ? int(args.startPage, 1) : undefined;
      const endPage = args.endPage !== undefined ? int(args.endPage, startPage ?? 1) : undefined;
      const sectionIds = typeof args.sectionId === 'string' && args.sectionId ? [args.sectionId] : undefined;

      let hits: Array<Row & { artifactId: string; version: number; versionKey?: string; start?: number; end?: number; page?: number }> = [];
      if (!useRegex && cold && files.length) {
        const versionKeys = files.map(f => f.versionKey ?? `${f.id}@v${f.version}#g${f.parseGeneration ?? 0}`);
        const byVersionKey = new Map(files.map(f => [f.versionKey ?? `${f.id}@v${f.version}#g${f.parseGeneration ?? 0}`, f]));
        const ftsHits = cold.searchChunksFts({
          canvasId: task.canvasId,
          versionKeys,
          query: String(args.query),
          limit,
          sectionIds,
          startPage,
          endPage,
        });
        hits = ftsHits.map(h => {
          const art = byVersionKey.get(h.versionKey);
          const version = art?.version ?? 1;
          const deliveredText = h.text.slice(0, 600);
          return {
            artifactId: h.sourceId,
            sourceId: h.sourceId,
            version,
            ...(art?.versionKey ? { versionKey: art.versionKey } : {}),
            chunkId: h.chunkId,
            ordinal: h.ordinal,
            ...(h.sectionId ? { sectionId: h.sectionId } : {}),
            ...(h.sectionPath?.length ? { sectionPath: h.sectionPath } : {}),
            ...(h.page !== undefined ? { page: h.page } : {}),
            start: h.start,
            end: h.start + deliveredText.length,
            extraction: h.extraction,
            text: deliveredText,
            hash: h.hash,
            score: Math.round(h.score * 1000) / 1000,
            inActiveCatalog: art ? activeSet.has(attachmentKey({ artifactId: art.id, version: art.version, versionKey: art.versionKey })) : false,
          };
        });
      }
      if (!hits.length) {
        let searchFiles = files;
        if (startPage !== undefined || endPage !== undefined) {
          searchFiles = searchFiles
            .filter(f => f.mimeType === 'application/pdf')
            .map(f => selectedArtifact(state, task, { ...args, sourceId: f.id, artifactId: f.id, version: f.version, versionKey: f.versionKey }, cold));
        }
        if (sectionIds?.length) {
          searchFiles = searchFiles.map(f => ({ ...f, chunks: f.chunks.filter(c => c.sectionId && sectionIds.includes(c.sectionId)) }));
        }
        if (useRegex && preparedRegexMatches) {
          const liveSignatures = new Set(searchFiles.map(f => {
            const vk = f.versionKey ?? `${f.id}@v${f.version}#g${f.parseGeneration ?? 0}`;
            return `${vk}:${f.status}:${f.chunks.length}`;
          }));
          requireValue(preparedRegexMatches.queriedVersionKeys.length === liveSignatures.size
            && preparedRegexMatches.queriedVersionKeys.every(sig => liveSignatures.has(sig)),
            '正则检索期间资料已更新、解析状态改变或被删除，请重新检索', 'VERSION_CONFLICT');
        }
        hits = searchArtifacts(searchFiles, String(args.query), {
          limit,
          budget: policy.maxReadTokens,
          regex: useRegex,
          ...(useRegex && preparedRegexMatches ? { precomputedMatches: preparedRegexMatches.matches } : {}),
        }).map(h => ({
          ...h,
          sourceId: h.artifactId,
          inActiveCatalog: activeSet.has(attachmentKey({ artifactId: h.artifactId, version: h.version, versionKey: h.versionKey })),
        }));
      }
      searchHits = hits;
      files = files.filter(file => hits.some(hit => hit.artifactId === file.id && hit.version === file.version));
      pages = resultPages({
        kind: 'attachment_search',
        representation,
        scope,
        query: args.query,
        items: hits,
        searchIsNotFullRead: true,
        ocrPolicy: 'extraction:"ocr" 条目来自本地 OCR 识别，未经过视觉确认；关键细节可用 workspace_view_source 查看原页。',
      }, budget);
      coverage = readCoverage('artifact', ['search_limit']);
    } else {
      // workspace_read_source / workspace_read_artifact
      const sourceIdArg = args.sourceId ?? args.artifactId;
      const original = hydrateArtifactChunks(resolveAttachment(state, task, sourceIdArg, args.version, args.versionKey, cold), cold);
      const selection = selectArtifact(state, task, args, false, cold);
      const selected = selection.artifact;
      files = [original];
      if (args.pull === true) pulledArtifacts.push(original);
      requireValue(!original.mimeType.startsWith('image/'), '图片没有文本正文，请使用 workspace_view_source', 'IMAGE_REQUIRES_VIEW');
      requireValue(original.status !== 'stored' && original.status !== 'parsing', '资料正在后台解析中，请稍后再读或先查看元信息', 'SOURCE_PARSING');
      requireValue(selected.status !== 'failed' || selected.chunks.length > 0, '没有可靠的可提取文本，请查看页面图像', 'TEXT_UNAVAILABLE');
      const includeOcr = args.includeOcr !== false;
      let startOrdinal = selected.chunks[0]?.ordinal ?? 0;
      let startOffset = 0;
      pages = [];
      do {
        const portion = readArtifact(
          { ...selected, status: selected.status === 'failed' ? 'partial' : selected.status },
          { startOrdinal, startOffset, count: Math.max(1, selected.chunks.length), budget: Math.max(128, budget - 250), includeOcr },
        );
        const data: Row = {
          kind: 'attachment_text',
          representation,
          artifactId: original.id,
          sourceId: original.id,
          version: original.version,
          ...(original.versionKey ? { versionKey: original.versionKey } : {}),
          chunks: portion.chunks,
          headers: portion.headers,
          failedPages: selected.failedPages ?? [],
          selectedWholeFile: selection.whole,
          visualContentIncluded: false,
          ...(portion.visualVerified === false ? { visualVerified: false, ocrNotice: '本段含本地 OCR 识别文本，关键细节建议用 workspace_view_source 核对原页。' } : {}),
          ...(args.pull === true ? { pulledToActiveDesk: true } : {}),
          ...(selected.failedPages?.length ? {
            viewWith: { tool: 'workspace_view_source', arguments: { sourceId: original.id, versionKey: original.versionKey, pages: selected.failedPages.slice(0, policy.imagePages) } },
          } : {}),
          range: {
            selection: selection.range,
            chunks: portion.chunks.map(({ id, ordinal, page, sectionId, start, end, extraction }) => ({ id, ordinal, page, sectionId, start, end, extraction })),
          },
          nextRead: selection.next && !portion.nextCursor ? {
            tool: 'workspace_read_source',
            arguments: { sourceId: original.id, versionKey: original.versionKey, ...selection.next },
          } : undefined,
        };
        requireValue(portion.chunks.length || !selected.chunks.length, '预算不足以读取资料片段，请提高 budget', 'READ_PAGE_CAPACITY');
        pages.push(...resultPages(data, budget));
        if (!portion.nextCursor) break;
        ({ startOrdinal, startOffset } = portion.nextCursor);
      } while (true);
      coverage = readCoverage('artifact', selected.failedPages?.length ? ['source_partial'] : [], !selected.chunks.length && !!selected.failedPages?.length);
    }

    // Index-only tools (`workspace_list_sources`, `workspace_inspect_source`) NEVER grant body citations.
    // Body/search/image tools grant citations strictly bounded to the actually delivered spans/pages!
    const buildPageSources = (data: Row): SourceRef[] => {
      if (representation === 'index' || data.resultFragment) return [];
      if (representation === 'image' && Array.isArray(data.items)) {
        return (data.items as ImageAssetRef[]).map(img => ({
          kind: 'artifact' as const,
          id: img.artifactId,
          version: img.version,
          ...(img.versionKey ? { versionKey: img.versionKey } : {}),
          ...(files[0]?.parseGeneration !== undefined ? { parseGeneration: files[0].parseGeneration } : {}),
          ...(img.page !== undefined ? { page: img.page } : {}),
          tracking: 'historical' as const,
        }));
      }
      if (data.kind === 'attachment_text' && Array.isArray(data.chunks)) {
        const file = files[0];
        if (!file) return [];
        return (data.chunks as Array<{ start?: number; end?: number; page?: number }>)
          .filter(c => typeof c.start === 'number' && typeof c.end === 'number' && c.end > c.start)
          .map(c => ({
            kind: 'artifact' as const,
            id: file.id,
            version: file.version,
            ...(file.versionKey ? { versionKey: file.versionKey } : {}),
            ...(file.parseGeneration !== undefined ? { parseGeneration: file.parseGeneration } : {}),
            start: c.start,
            end: c.end,
            ...(c.page !== undefined ? { page: c.page } : {}),
            tracking: 'historical' as const,
          }));
      }
      if (searchHits) {
        if (!Array.isArray(data.items)) return [];
        // Only complete, unfragmented search hits grant body citation ranges; partial JSON fragments never prematurely grant `[start, end)`.
        return (data.items as Row[]).flatMap(hit => {
          if (hit?.resultFragment || typeof hit?.artifactId !== 'string' || hit.version === undefined) return [];
          if (typeof hit.start !== 'number' || typeof hit.end !== 'number' || hit.end <= hit.start) return [];
          const file = files.find(f => f.id === hit.artifactId && f.version === hit.version && f.versionKey === hit.versionKey);
          return [{
            kind: 'artifact' as const,
            id: hit.artifactId,
            version: hit.version as number | string,
            ...(typeof hit.versionKey === 'string' ? { versionKey: hit.versionKey } : {}),
            ...(file?.parseGeneration !== undefined ? { parseGeneration: file.parseGeneration } : {}),
            start: hit.start,
            end: hit.end,
            ...(typeof hit.page === 'number' ? { page: hit.page } : {}),
            tracking: 'historical' as const,
          }];
        });
      }
      return files.map(f => ({
        kind: 'artifact' as const,
        id: f.id,
        version: f.version,
        ...(f.versionKey ? { versionKey: f.versionKey } : {}),
        ...(f.parseGeneration !== undefined ? { parseGeneration: f.parseGeneration } : {}),
        tracking: 'historical' as const,
      }));
    };

    const pageSources = pages.map(buildPageSources);
    const sources: SourceRef[] = [...new Map(pageSources.flat().map(s => [JSON.stringify(s), s])).values()];

    read = {
      id: `read:${randomUUID()}`,
      taskId: task.id,
      callId: call.id,
      canvasId: task.canvasId,
      kind: 'attachment_local',
      pages,
      sources,
      pageSources,
      pageBudget: representation === 'image' ? policy.maxReadTokens : requested,
      readFormatVersion: READ_FORMAT_VERSION,
      coverage,
      attachmentRead: {
        taskIds,
        protect: isListTool && args.protect === true,
        representation,
        versions: Object.fromEntries(files.map(f => [f.id, f.version])),
        versionKeys: Object.fromEntries(files.map(f => [f.id, f.versionKey ?? `${f.id}@v${f.version}#g${f.parseGeneration ?? 0}`])),
      },
      observation: { id: `observation:${randomUUID()}`, taskId: task.id, canvasId: task.canvasId, refs: [], sources: [], directories: {}, paths: {}, completeDirectories: [] },
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + GRAPH_READ_LIMITS.ttlMs,
    };
    created = true;
  }

  const data = structuredClone(read.pages[page - 1]);
  const protectedRead = read.attachmentRead!.protect;
  const deliveredSources = read.pageSources?.[page - 1] ?? [];
  const result: Row = {
    status: read.coverage?.reasons.includes('source_partial') ? 'partial' : 'ok',
    pointerId: read.id,
    page,
    totalPages: read.pages.length,
    hasMorePages: page < read.pages.length,
    isLastPage: page === read.pages.length,
    data,
    ...(deliveredSources.length ? { sources: deliveredSources } : {}),
    coverage: pageCoverage(read.coverage!, read.pages.length, read.coverage?.extent === 'none'),
    ...(page < read.pages.length ? { nextCursor: { pointerId: read.id, page: page + 1 } } : {}),
    ...(protectedRead ? { protection: { accepted: true, untilTaskEnd: task.id } } : {}),
  };
  const limits = directReadBudgets(state, task, call, Math.min(int(args.budget, read.pageBudget ?? policy.readTokens), policy.maxReadTokens));
  const needed = estimateTokens(JSON.stringify(result)) + 100
    + (read.attachmentRead!.representation === 'image' ? imageTokens(data.items as ImageAssetRef[]) : 0);
  const refusedProtection = protectedRead ? { protection: { accepted: false, reason: 'READ_CAPACITY' } } : {};
  if (needed > limits.maximumTokens) return { ...frozenPageCapacityReceipt(call, args, limits.availableTokens, needed, limits.maximumTokens), ...refusedProtection };
  if (needed > limits.availableTokens) return { ...readCapacityReceipt(call, args, limits.availableTokens, needed, { limits }), ...refusedProtection };
  const protection = protectedRead && Array.isArray(data.items)
    ? { ownerTaskId: task.id, entries: data.items as AttachmentCatalogEntry[], pointerId: read.id, page, payloadHash: digest(data) }
    : undefined;
  if (protection) assertProtectionCapacity(state, task, protection);
  if (created) { checkFrozenStorage(workspace.frozenReads ?? [], [read]); (workspace.frozenReads ??= []).push(read); }
  if (protection) call.attachmentProtection = protection;
  // Anchor working-desk sources ONLY AFTER capacity & frozen-storage admission succeed,
  // and for protect:true anchor strictly the entries actually delivered on this page!
  if (protection) {
    for (const entry of protection.entries) {
      try {
        const art = resolveAttachment(state, task, entry.artifactId, entry.version, entry.versionKey, cold);
        anchorActiveSource(state, task, art, 'ai_pulled');
      } catch { /* Unavailable catalog item cannot be anchored. */ }
    }
  } else if (created && args.pull === true && ['workspace_inspect_source', 'workspace_read_source'].includes(call.name)) {
    try {
      const art = resolveAttachment(state, task, args.sourceId ?? args.artifactId, args.version, args.versionKey, cold);
      anchorActiveSource(state, task, art, 'ai_pulled');
    } catch { /* ignore */ }
  }
  const deliveredVersions = deliveredSources.length
    ? Object.fromEntries(deliveredSources.map(source => [source.id, source.version]))
    : read.attachmentRead!.versions;
  call.attachmentRead = {
    artifactIds: Object.keys(deliveredVersions),
    versions: deliveredVersions,
    representation: read.attachmentRead!.representation,
    ranges: data.range,
  };
  if (read.attachmentRead!.representation === 'image') call.resultImages = data.items as ImageAssetRef[];
  call.resultSources = deliveredSources;
  rememberReadPage(call, read.id, page);
  rememberPageOrigin(call, read, page);
  return result;
}
