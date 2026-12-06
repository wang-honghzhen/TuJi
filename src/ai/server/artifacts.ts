import { DEFAULT_ATTACHMENT_LIMITS, type AttachmentLimits } from '../attachments';
import { imageHeader, validateImageDimensions } from './artifactImages';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { Artifact, ArtifactChunk } from '../domain';
import {
  makeVersionKey,
  type SourceCapability,
  type SourceFormat,
  type SourceOutline,
  type SourceOutlineNode,
} from '../sources';
import { estimateTokens } from '../tokens';
import { ColdSourceStore, type StoredTableData } from './coldStore';
import {
  buildOutlineTree,
  buildPlainTextOutline,
  decodeTextBytes,
  isCodeExtension,
  isZipSignature,
  parseCodeStructure,
  parseCsvTable,
  parseDocx,
  parseEpub,
  parseJsonStructure,
  parseMarkdownStructure,
  parsePptx,
  parseXlsx,
  type ParsedStructuredContent,
} from './formatParsers';
import { sharedOcrPool } from './ocrPool';

type Format = SourceFormat;
export interface ParseProgress {
  completedPages: number;
  totalPages: number;
  page?: number;
  resumed: boolean;
  status: 'parsing' | 'partial' | 'ready';
}
export interface ParseArtifactOptions {
  directory: string;
  signal?: AbortSignal;
  onProgress?: (progress: ParseProgress) => void | Promise<void>;
  maxBytes?: number;
  imagesOnly?: boolean;
  limits?: AttachmentLimits;
  /** OCR is local and opt-in. Trained data must already exist; no model download is performed. */
  ocr?: { dataPath: string; language?: string; pageTimeoutMs?: number };
  /** Reuse pre-assigned IDs when running as a background parse job for an existing stored source. */
  sourceId?: string;
  canvasId?: string;
  version?: number;
  parseGeneration?: number;
  folderPath?: string;
  temporary?: boolean;
}
export interface RichParseResult {
  artifact: Artifact;
  format: SourceFormat;
  encoding?: string;
  outline: SourceOutline;
  tables: StoredTableData[];
  brief: string;
  capabilities: SourceCapability[];
}
interface ParsedPage {
  ocr?: boolean;
  mixed?: boolean;
  page: number;
  text: string;
  status: 'ready' | 'blank' | 'failed';
  error?: string;
  textHash?: string;
  sectionId?: string;
  sectionPath?: string[];
}
interface ParseCheckpoint {
  version: 2;
  sourceHash: string;
  parser: string;
  format: Format;
  totalPages: number;
  pages: ParsedPage[];
  complete: boolean;
  error?: string;
  encoding?: string;
  outline?: Omit<SourceOutline, 'versionKey'>;
  tables?: StoredTableData[];
  updatedAt: string;
}
export interface ArtifactReadOptions {
  startOrdinal?: number;
  startOffset?: number;
  count?: number;
  budget?: number;
  taskId?: string;
  expectedVersion?: number;
  sectionId?: string;
  includeSubsections?: boolean;
  outline?: SourceOutline;
  includeOcr?: boolean;
}
export interface ArtifactReadResult {
  artifactId: string;
  version: number;
  versionKey?: string;
  chunks: ArtifactChunk[];
  /** Repeated table headers have their own exact source ranges, not invented row offsets. */
  headers: ArtifactChunk[];
  nextCursor: { startOrdinal: number; startOffset: number } | null;
  totalChunks: number;
  truncated?: boolean;
  estimatedTokens: number;
  failedPages: number[];
  visualVerified?: boolean;
  coverage: { taskId?: string; complete: boolean; readOrdinals: number[]; partiallyReadOrdinals: number[] };
}
export interface ArtifactSearchHit {
  searchOnly?: boolean;
  extraction?: 'native' | 'ocr';
  sectionId?: string;
  sectionPath?: string[];
  artifactId: string;
  version: number;
  versionKey?: string;
  chunkId: string;
  ordinal: number;
  page?: number;
  start: number;
  end: number;
  text: string;
  hash: string;
  score: number;
}

const MAX_BYTES = DEFAULT_ATTACHMENT_LIMITS.fileBytes;
const PARSER_VERSION = 'local-extraction-v4';
const sha = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const exists = async (file: string) => { try { await fs.access(file); return true; } catch { return false; } };

async function atomicWrite(file: string, contents: string | Uint8Array) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx');
  try { await handle.writeFile(contents); await handle.sync(); } finally { await handle.close(); }
  try { await fs.rename(temporary, file); } catch (error) { await fs.unlink(temporary).catch(() => undefined); throw error; }
}

export async function storeOriginalBytes(directory: string, sourceHash: string, bytes: Uint8Array) {
  const file = path.join(directory, 'objects', sourceHash);
  if (await exists(file)) {
    if (sha(await fs.readFile(file)) !== sourceHash) throw new Error('已有原始资料对象校验失败，未覆盖损坏对象。');
    return;
  }
  await atomicWrite(file, bytes);
  if (sha(await fs.readFile(file)) !== sourceHash) throw new Error('原始资料落盘校验失败。');
}

export interface DetectedFormat {
  format: Format;
  mimeType: string;
  text?: string;
  encoding?: string;
}

const ZIP_OFFICE_EXTENSIONS: Record<string, { format: Format; mimeType: string; allowedMimes: string[] }> = {
  '.docx': {
    format: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    allowedMimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip', 'application/octet-stream'],
  },
  '.xlsx': {
    format: 'xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    allowedMimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip', 'application/octet-stream'],
  },
  '.pptx': {
    format: 'pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    allowedMimes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/zip', 'application/octet-stream'],
  },
  '.epub': {
    format: 'epub',
    mimeType: 'application/epub+zip',
    allowedMimes: ['application/epub+zip', 'application/zip', 'application/octet-stream'],
  },
};

export function detectSourceFormat(name: string, declared: string, bytes: Uint8Array): DetectedFormat {
  const mime = declared.split(';')[0].trim().toLowerCase();
  const extension = path.extname(name).toLowerCase();
  const image = imageHeader(bytes);
  if (image) {
    if (mime && mime !== 'application/octet-stream' && mime !== image.mimeType) throw new Error('图片实际格式与声明 MIME 不符');
    const extensions: Record<string, string[]> = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'], 'image/gif': ['.gif'] };
    if (extension && !extensions[image.mimeType].includes(extension)) throw new Error('图片实际格式与扩展名不符');
    return { format: 'image', mimeType: image.mimeType };
  }
  if (mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extension)) {
    throw new Error('图片签名或尺寸信息无效');
  }
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  if (head.includes('%PDF-')) {
    if (mime && !['application/pdf', 'application/octet-stream'].includes(mime)) throw new Error('实际内容是 PDF，与声明 MIME 不符。');
    if (extension && extension !== '.pdf') throw new Error('实际内容是 PDF，与文件扩展名不符。');
    return { format: 'pdf', mimeType: 'application/pdf' };
  }
  if (mime === 'application/pdf' || extension === '.pdf') throw new Error('文件声称是 PDF，但缺少有效 PDF 文件签名。');

  // ZIP-based document formats (.docx / .xlsx / .pptx / .epub).
  const zipMeta = ZIP_OFFICE_EXTENSIONS[extension];
  if (isZipSignature(bytes)) {
    if (zipMeta) {
      if (mime && !zipMeta.allowedMimes.includes(mime)) throw new Error(`实际内容是 ${zipMeta.format.toUpperCase()}，与声明 MIME 不符。`);
      return { format: zipMeta.format, mimeType: zipMeta.mimeType };
    }
    const byMime = Object.values(ZIP_OFFICE_EXTENSIONS).find(entry => entry.mimeType === mime);
    if (byMime && !extension) return { format: byMime.format, mimeType: byMime.mimeType };
    throw new Error('不支持的 ZIP 容器或未识别的文档扩展名（支持 .docx / .xlsx / .pptx / .epub）。');
  }
  if (zipMeta) throw new Error(`文件声称是 ${zipMeta.format.toUpperCase()}，但缺少有效 ZIP 容器签名。`);

  // Text / code formats with BOM-first UTF-8 / UTF-16LE / UTF-16BE / GB18030 detection.
  const decoded = decodeTextBytes(bytes);
  const textFormats: Record<string, Format> = {
    '.txt': 'text',
    '.md': 'markdown',
    '.markdown': 'markdown',
    '.json': 'json',
    '.csv': 'csv',
    '.html': 'html',
    '.htm': 'html',
  };
  const mimeFormats: Record<string, Format> = {
    'text/plain': 'text',
    'text/markdown': 'markdown',
    'text/x-markdown': 'markdown',
    'application/json': 'json',
    'text/json': 'json',
    'text/csv': 'csv',
    'application/csv': 'csv',
    'application/vnd.ms-excel': 'csv',
    'text/html': 'html',
    'text/javascript': 'code',
    'application/javascript': 'code',
    'text/typescript': 'code',
    'application/typescript': 'code',
    'text/x-python': 'code',
    'text/css': 'code',
    'application/xml': 'code',
    'text/xml': 'code',
    'application/x-yaml': 'code',
    'text/yaml': 'code',
    'text/tab-separated-values': 'code',
  };

  const fromExtension: Format | undefined = textFormats[extension] ?? (isCodeExtension(extension) ? 'code' : undefined);
  const fromMime: Format | undefined = mimeFormats[mime];
  if (mime && !fromMime && mime !== 'application/octet-stream' && !mime.startsWith('text/')) {
    if (!fromExtension) throw new Error(`不支持的资料 MIME：${mime}`);
  }
  if (extension && !fromExtension) throw new Error(`不支持的资料扩展名：${extension}`);
  if (fromExtension && fromMime && fromExtension !== fromMime && fromMime !== 'text' && fromExtension !== 'code') {
    throw new Error('文件扩展名与声明 MIME 不一致，未按伪装的格式解析。');
  }
  const format: Format = fromExtension ?? fromMime ?? 'text';
  const actualMimes: Record<Format, string> = {
    text: 'text/plain',
    markdown: 'text/markdown',
    json: 'application/json',
    csv: 'text/csv',
    html: 'text/html',
    code: 'text/plain',
    pdf: 'application/pdf',
    image: 'image/png',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    epub: 'application/epub+zip',
  };
  return { format, mimeType: actualMimes[format], text: decoded.text, encoding: decoded.encoding };
}

function htmlText(input: string): string {
  return input.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/(?:p|div|section|article|h[1-6]|tr|table|ul|ol|li)\s*>/gi, '\n\n')
    .replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/(?:td|th)\s*>/gi, '\t')
    .replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|apos|nbsp);/gi, (entity) => ({
      '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ',
    }[entity.toLowerCase()] ?? entity))
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_entity, value: string) => {
      const code = value.startsWith('x') ? Number.parseInt(value.slice(1), 16) : Number(value);
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
    }).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function csvRows(text: string): string[] {
  const rows: string[] = [];
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '"') {
      if (quoted && text[index + 1] === '"') index += 1;
      else quoted = !quoted;
    } else if (text[index] === '\n' && !quoted) { rows.push(text.slice(start, index)); start = index + 1; }
  }
  if (quoted) throw new Error('CSV 引号未闭合，无法可靠确定行边界。');
  if (start < text.length) rows.push(text.slice(start));
  return rows;
}

function tableBlocks(rows: string[], headers: string[], target: number): string[] {
  const blocks: string[] = [];
  let current = [...headers];
  for (const row of rows) {
    if (current.length > headers.length && current.join('\n').length + row.length + 1 > target) {
      blocks.push(current.join('\n')); current = [...headers];
    }
    current.push(row);
  }
  if (current.length > headers.length || !blocks.length) blocks.push(current.join('\n'));
  return blocks;
}

function textBlocks(text: string, format: Format, target: number): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (format === 'csv') {
    const rows = csvRows(normalized);
    return rows.length ? tableBlocks(rows.slice(1), [rows[0]], target) : [];
  }
  const paragraphs = normalized.split(/\n[ \t]*\n+/);
  const blocks: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) continue;
    const lines = paragraph.split('\n');
    const isMarkdownTable = (format === 'markdown' || format === 'docx' || format === 'xlsx') && lines.length >= 2 && lines[0].includes('|')
      && /^\s*\|?\s*:?-{3,}/.test(lines[1]);
    if (isMarkdownTable) {
      if (current) { blocks.push(current); current = ''; }
      blocks.push(...tableBlocks(lines.slice(2), lines.slice(0, 2), target));
    } else if (current && current.length + paragraph.length + 2 > target) {
      blocks.push(current); current = paragraph;
    } else current += `${current ? '\n\n' : ''}${paragraph}`;
  }
  if (current) blocks.push(current);
  return blocks;
}

function materializeChunks(pages: ParsedPage[], format: Format, target: number): ArtifactChunk[] {
  const chunks: ArtifactChunk[] = [];
  let offset = 0;
  for (const page of [...pages].sort((first, second) => first.page - second.page)) {
    if (page.status === 'failed') continue;
    for (const block of textBlocks(page.text, format, target)) {
      const table = format === 'csv' || (format === 'markdown' || format === 'docx' || format === 'xlsx') && block.includes('|') && /\n\s*\|?\s*:?-{3,}/.test(block);
      for (let start = 0; start < block.length;) {
        let end = table ? block.length : Math.min(block.length, start + target);
        if (end < block.length && /[\uD800-\uDBFF]/.test(block[end - 1])) end--;
        if (end === start) end = Math.min(block.length, start + 2);
        const text = block.slice(start, end);
        const ordinal = chunks.length;
        const contentHash = sha(text);
        const extraction: 'native' | 'ocr' = page.ocr ? 'ocr' : 'native';
        chunks.push({
          id: `chunk:${page.page}:${ordinal}:${contentHash.slice(0, 16)}`,
          ordinal,
          ...(format === 'pdf' || format === 'pptx' ? { page: page.page } : {}),
          ...(page.sectionId ? { sectionId: page.sectionId } : {}),
          ...(page.sectionPath?.length ? { sectionPath: page.sectionPath } : {}),
          extraction,
          start: offset + start,
          end: offset + end,
          text,
          hash: contentHash,
        });
        start = end;
      }
      offset += block.length + 2;
    }
  }
  return chunks;
}

function pdfText(items: Array<{ str?: string; hasEOL?: boolean; transform?: number[]; width?: number; height?: number }>): string {
  const lines: string[] = [];
  let current = '';
  let previousY: number | undefined;
  let previousEnd: number | undefined;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const x = item.transform?.[4]; const y = item.transform?.[5];
    if (previousY !== undefined && y !== undefined && Math.abs(y - previousY) > Math.max(2, (item.height ?? 10) * 0.3)) {
      if (current) lines.push(current); current = ''; previousEnd = undefined;
    }
    if (current && x !== undefined && previousEnd !== undefined && x - previousEnd > 2) current += ' ';
    current += item.str;
    previousY = y; previousEnd = x !== undefined ? x + (item.width ?? 0) : undefined;
    if (item.hasEOL) { lines.push(current); current = ''; previousEnd = undefined; previousY = undefined; }
  }
  if (current) lines.push(current);
  return lines.join('\n').trim();
}

async function resolveOcrGzip(dataPath: string, language: string): Promise<boolean> {
  if (!/^[a-z0-9_]+(?:\+[a-z0-9_]+)*$/i.test(language)) throw new Error('OCR 语言配置无效。');
  const languageFormats = await Promise.all(language.split('+').map(async item => {
    if (await exists(path.join(dataPath, `${item}.traineddata`))) return false;
    if (await exists(path.join(dataPath, `${item}.traineddata.gz`))) return true;
    throw new Error(`本地 OCR 语言模型 ${item} 不存在；未进行网络下载。`);
  }));
  if (languageFormats.some(gzip => gzip !== languageFormats[0])) {
    throw new Error('本地 OCR 语言模型须统一使用 traineddata 或 traineddata.gz 格式。');
  }
  return languageFormats[0];
}

async function ocrPdfPage(page: PDFPageProxy, options: ParseArtifactOptions): Promise<string> {
  const ocr = options.ocr!;
  const language = ocr.language ?? 'chi_sim+eng';
  const gzip = await resolveOcrGzip(ocr.dataPath, language);
  const canvasModule = '@napi-rs/canvas';
  const { createCanvas } = await import(canvasModule);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(2, Math.sqrt((options.limits ?? DEFAULT_ATTACHMENT_LIMITS).imagePixels / Math.max(1, baseViewport.width * baseViewport.height)));
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ viewport, canvasContext: canvas.getContext('2d'), canvas } as Parameters<PDFPageProxy['render']>[0]).promise;
  if (options.signal?.aborted) throw new Error('资料解析已中断。');
  const recognized = await sharedOcrPool.recognize({
    pngBuffer: canvas.toBuffer('image/png'),
    language,
    dataPath: path.resolve(ocr.dataPath),
    cachePath: path.join(options.directory, 'ocr-cache'),
    gzip,
    timeoutMs: ocr.pageTimeoutMs ?? 120_000,
    signal: options.signal,
  });
  return recognized.text;
}

async function extractPdfOutline(document: PDFDocumentProxy, pageTexts: Map<number, string>): Promise<Omit<SourceOutline, 'versionKey'>> {
  const flat: SourceOutlineNode[] = [];
  let seq = 0;
  try {
    const rawOutline = await document.getOutline();
    if (Array.isArray(rawOutline) && rawOutline.length) {
      const walk = async (items: NonNullable<typeof rawOutline>, level: number) => {
        for (const item of items) {
          if (flat.length >= 500) return;
          let pageNum: number | undefined;
          try {
            const dest = typeof item.dest === 'string' ? await document.getDestination(item.dest) : item.dest;
            if (Array.isArray(dest) && dest[0]) {
              const idx = await document.getPageIndex(dest[0] as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
              if (Number.isSafeInteger(idx) && idx >= 0) pageNum = idx + 1;
            }
          } catch { /* Ignore broken bookmark targets. */ }
          const title = String(item.title ?? '').trim().slice(0, 200) || `节 ${seq + 1}`;
          flat.push({ sectionId: `pdf:${++seq}`, title, level, tokens: 0, ...(pageNum ? { startPage: pageNum } : {}) });
          if (Array.isArray(item.items) && item.items.length) await walk(item.items, level + 1);
        }
      };
      await walk(rawOutline, 1);
      // Fill endPage and token estimates from page boundaries.
      for (let i = 0; i < flat.length; i++) {
        const start = flat[i].startPage;
        if (!start) continue;
        let end = document.numPages;
        for (let j = i + 1; j < flat.length; j++) {
          if (flat[j].level <= flat[i].level && flat[j].startPage && flat[j].startPage! >= start) {
            end = Math.max(start, flat[j].startPage! - 1);
            break;
          }
        }
        flat[i].endPage = end;
        let tokens = 0;
        for (let p = start; p <= end; p++) tokens += estimateTokens(pageTexts.get(p) ?? '');
        flat[i].tokens = tokens;
      }
    }
  } catch { /* Fallback to page-level outline below. */ }

  if (!flat.length) {
    for (let p = 1; p <= Math.min(document.numPages, 500); p++) {
      const text = pageTexts.get(p) ?? '';
      const firstLine = text.split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 80) ?? '';
      flat.push({
        sectionId: `page:${p}`,
        title: firstLine ? `第 ${p} 页：${firstLine}` : `第 ${p} 页`,
        level: 1,
        tokens: estimateTokens(text),
        startPage: p,
        endPage: p,
      });
    }
  }
  const totalTokens = [...pageTexts.values()].reduce((sum, t) => sum + estimateTokens(t), 0);
  return {
    format: 'pdf',
    kind: 'pdf_pages',
    totalTokens,
    totalPages: document.numPages,
    sections: buildOutlineTree(flat),
    summary: `PDF 文档 · 共 ${document.numPages} 页，约 ${totalTokens} tokens`,
  };
}

function attachSectionToOutline(outline: SourceOutline, chunks: ArtifactChunk[]) {
  const bySection = new Map<string, { start: number; end: number; tokens: number }>();
  for (const chunk of chunks) {
    if (!chunk.sectionId) continue;
    const entry = bySection.get(chunk.sectionId);
    const t = estimateTokens(chunk.text);
    if (!entry) bySection.set(chunk.sectionId, { start: chunk.ordinal, end: chunk.ordinal, tokens: t });
    else { entry.start = Math.min(entry.start, chunk.ordinal); entry.end = Math.max(entry.end, chunk.ordinal); entry.tokens += t; }
  }
  const walk = (nodes?: SourceOutlineNode[]) => {
    if (!nodes) return;
    for (const node of nodes) {
      const hit = bySection.get(node.sectionId);
      if (hit) { node.startOrdinal = hit.start; node.endOrdinal = hit.end; if (!node.tokens) node.tokens = hit.tokens; }
      walk(node.children);
    }
  };
  walk(outline.sections);
}

const parseQueues = new Map<string, Promise<void>>();

export async function parseArtifact(workspaceId: string, name: string, mimeType: string, bytes: Uint8Array,
  options: ParseArtifactOptions): Promise<Artifact> {
  return (await parseArtifactRich(workspaceId, name, mimeType, bytes, options)).artifact;
}

export async function parseArtifactRich(workspaceId: string, name: string, mimeType: string, bytes: Uint8Array,
  options: ParseArtifactOptions): Promise<RichParseResult> {
  const sourceHash = sha(bytes);
  const directory = path.resolve(options.directory || '.');
  const key = JSON.stringify([process.platform === 'win32' ? directory.toLowerCase() : directory, sourceHash]);
  const previous = parseQueues.get(key);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  parseQueues.set(key, current);
  try {
    await previous;
    return await parseArtifactExclusive(workspaceId, name, mimeType, bytes, sourceHash, options);
  } finally {
    release();
    if (parseQueues.get(key) === current) parseQueues.delete(key);
  }
}

async function parseArtifactExclusive(workspaceId: string, name: string, mimeType: string, bytes: Uint8Array,
  sourceHash: string, options: ParseArtifactOptions): Promise<RichParseResult> {
  const sourceId = options.sourceId ?? `artifact:${randomUUID()}`;
  const version = options.version ?? 1;
  const parseGeneration = options.parseGeneration ?? 1;
  const versionKey = makeVersionKey(sourceId, version, parseGeneration);
  const artifact: Artifact = {
    id: sourceId,
    sourceId,
    ...(options.canvasId ? { canvasId: options.canvasId } : {}),
    workspaceId,
    name: path.basename(name).slice(0, 255),
    mimeType,
    version,
    parseGeneration,
    versionKey,
    ...(options.folderPath ? { folderPath: options.folderPath } : {}),
    ...(options.temporary ? { temporary: true } : {}),
    createdAt: new Date().toISOString(),
    status: 'failed',
    ingestPhase: 'failed',
    size: bytes.byteLength,
    hash: sourceHash,
    chunks: [],
  };
  let detected: DetectedFormat | undefined;
  let checkpoint: ParseCheckpoint | undefined;
  let checkpointFile = '';
  let tables: StoredTableData[] = [];
  let outlineBase: Omit<SourceOutline, 'versionKey'> | undefined;

  const persist = async () => {
    if (!checkpoint) return;
    checkpoint.updatedAt = new Date().toISOString();
    const storedPages: ParsedPage[] = [];
    for (const page of checkpoint.pages) {
      const textHash = sha(page.text);
      const object = path.join(options.directory, 'parse', 'pages', sourceHash, `${page.page}.${textHash}.txt`);
      if (!await exists(object)) await atomicWrite(object, page.text);
      storedPages.push({ ...page, text: '', textHash });
    }
    await atomicWrite(checkpointFile, JSON.stringify({ ...checkpoint, pages: storedPages, tables: undefined }));
  };

  try {
    if (!workspaceId || !artifact.name) throw new Error('资料缺少工作区或文件名称。');
    if (!bytes.byteLength) throw new Error('上传资料为空，未创建空引用。');
    if (bytes.byteLength > (options.maxBytes ?? MAX_BYTES)) throw new Error('上传资料超过本地解析大小上限，请拆分文档。');
    if (!options.directory) throw new Error('资料对象存储目录未配置。');
    detected = detectSourceFormat(artifact.name, mimeType, bytes);
    artifact.mimeType = detected.mimeType;
    artifact.format = detected.format;
    if (detected.encoding) artifact.encoding = detected.encoding;
    if (options.imagesOnly && detected.format !== 'image') {
      throw new Error('极简模式仅支持上传图片（PNG、JPEG、WebP、GIF）');
    }
    await storeOriginalBytes(options.directory, sourceHash, bytes);
    const limits = options.limits ?? DEFAULT_ATTACHMENT_LIMITS;

    if (detected.format === 'image') {
      const dimensions = validateImageDimensions(imageHeader(bytes), limits);
      const canvasModule = '@napi-rs/canvas';
      const { loadImage } = await import(canvasModule);
      if (options.signal?.aborted) throw new Error('资料解析已中断');
      const decoded = await loadImage(bytes);
      if (decoded.width * decoded.height > limits.imagePixels) throw new Error('图片解码像素超过上限');
      const capabilities = ColdSourceStore.capabilitiesForFormat('image', 'available');
      const brief = `图片 ${decoded.width}×${decoded.height}`;
      Object.assign(artifact, {
        status: 'ready',
        ingestPhase: 'ready',
        visualState: 'available',
        width: decoded.width,
        height: decoded.height,
        firstFrameOnly: dimensions.firstFrameOnly,
        capabilities,
        brief,
      });
      await options.onProgress?.({ completedPages: 1, totalPages: 1, resumed: false, status: 'ready' });
      const outline: SourceOutline = {
        versionKey,
        format: 'image',
        kind: 'image',
        totalTokens: 0,
        summary: brief,
      };
      return { artifact, format: 'image', outline, tables: [], brief, capabilities };
    }

    const parser = `${PARSER_VERSION}:${detected.format}:${sha(JSON.stringify(limits))}:${options.ocr ? sha(JSON.stringify(options.ocr)) : 'text-only'}`;
    checkpointFile = path.join(options.directory, 'parse', `${sourceHash}.v2.json`);
    if (detected.format === 'pdf' && await exists(checkpointFile)) {
      const existing = JSON.parse(await fs.readFile(checkpointFile, 'utf8')) as ParseCheckpoint;
      if (existing.version === 2 && existing.sourceHash === sourceHash && existing.parser === parser
        && Array.isArray(existing.pages) && Number.isSafeInteger(existing.totalPages)) {
        const pages: ParsedPage[] = [];
        for (const page of existing.pages) {
          if (!Number.isSafeInteger(page.page) || page.page < 1 || !['ready', 'blank', 'failed'].includes(page.status)) continue;
          if (page.textHash) {
            if (!/^[a-f0-9]{64}$/.test(page.textHash)) continue;
            try {
              const text = await fs.readFile(path.join(options.directory, 'parse', 'pages', sourceHash, `${page.page}.${page.textHash}.txt`), 'utf8');
              if (sha(text) !== page.textHash) continue;
              pages.push({ ...page, text });
            } catch { /* Re-extract corrupted/missing pages. */ }
          } else if (typeof page.text === 'string') pages.push(page);
        }
        checkpoint = {
          ...existing,
          pages,
          complete: existing.complete && pages.length === existing.totalPages && pages.every(p => p.status !== 'failed'),
        };
      }
    }

    const resumed = Boolean(checkpoint?.pages.length);
    checkpoint ??= {
      version: 2,
      sourceHash,
      parser,
      format: detected.format,
      totalPages: detected.format === 'pdf' ? 0 : 1,
      pages: [],
      complete: false,
      encoding: detected.encoding,
      updatedAt: new Date().toISOString(),
    };

    if (detected.format !== 'pdf') {
      if (options.signal?.aborted) {
        checkpoint.error = '资料解析已中断，可从本地原件继续。';
      } else {
        let structured: ParsedStructuredContent;
        switch (detected.format) {
          case 'docx': structured = parseDocx(bytes); break;
          case 'xlsx': structured = parseXlsx(bytes); break;
          case 'pptx': structured = parsePptx(bytes); break;
          case 'epub': structured = parseEpub(bytes); break;
          case 'csv': structured = parseCsvTable(detected.text!); break;
          case 'json': structured = parseJsonStructure(detected.text!); break;
          case 'markdown': structured = parseMarkdownStructure(detected.text!); break;
          case 'code': structured = parseCodeStructure(detected.text!); break;
          case 'html': {
            const plain = htmlText(detected.text!);
            structured = { text: plain, outline: buildPlainTextOutline(plain, 'html') };
            break;
          }
          default: {
            const plain = detected.text!;
            structured = { text: plain, outline: buildPlainTextOutline(plain, 'text') };
            break;
          }
        }
        if (Buffer.byteLength(structured.text) > limits.extractedBytes) {
          throw new Error('提取文本超过本地规模上限');
        }
        tables = structured.tables ?? [];
        outlineBase = structured.outline ?? buildPlainTextOutline(structured.text, detected.format);
        if (structured.sections?.length) {
          checkpoint.pages = structured.sections.map((sec, idx) => ({
            page: sec.page ?? (idx + 1),
            text: sec.text,
            status: 'ready' as const,
            sectionId: sec.sectionId,
            sectionPath: sec.path,
          }));
          checkpoint.totalPages = structured.slides ?? structured.sections.length;
        } else {
          checkpoint.pages = [{ page: 1, text: structured.text, status: 'ready' }];
          checkpoint.totalPages = 1;
        }
        if (detected.format === 'pptx' && structured.slides) artifact.pages = structured.slides;
        checkpoint.complete = true;
        delete checkpoint.error;
        await options.onProgress?.({ completedPages: 1, totalPages: 1, page: 1, resumed, status: 'ready' });
      }
    } else if (!checkpoint.complete && !options.signal?.aborted) {
      const pdfModule = 'pdfjs-dist/legacy/build/pdf.mjs';
      const pdfjs = await import(pdfModule) as typeof import('pdfjs-dist');
      const ops = (pdfjs as unknown as { OPS?: Record<string, number> }).OPS ?? {};
      const imageOps = new Set(
        [ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject, ops.paintJpegXObject]
          .filter((v): v is number => typeof v === 'number'),
      );
      const loading = pdfjs.getDocument({
        data: new Uint8Array(bytes),
        useSystemFonts: false,
        disableFontFace: true,
        stopAtErrors: true,
        verbosity: 0,
        maxImageSize: limits.imagePixels,
      });
      let document: PDFDocumentProxy | undefined;
      try {
        document = await loading.promise;
        if (document.numPages > limits.pdfPages) {
          artifact.visualState = 'unavailable';
          throw new Error(`PDF超过 ${limits.pdfPages} 页上限`);
        }
        artifact.visualState = 'available';
        checkpoint.totalPages = document.numPages;
        artifact.pages = document.numPages;
        await persist();

        const pageTexts = new Map<number, string>();
        for (const existingPage of checkpoint.pages) {
          if (existingPage.status !== 'failed') pageTexts.set(existingPage.page, existingPage.text);
        }

        for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
          if (options.signal?.aborted) { checkpoint.error = '资料解析已中断，可从已完成页面继续。'; break; }
          const prior = checkpoint.pages.find(page => page.page === pageNumber);
          if (prior && prior.status !== 'failed') continue;
          checkpoint.pages = checkpoint.pages.filter(page => page.page !== pageNumber);
          let parsed: ParsedPage;
          let page: PDFPageProxy | undefined;
          try {
            page = await document.getPage(pageNumber);
            const content = await page.getTextContent();
            const nativeText = pdfText(content.items as Parameters<typeof pdfText>[0]);
            const operators = await page.getOperatorList();
            const hasImageOps = operators.fnArray.some(fn => imageOps.has(fn));
            if (!nativeText) {
              if (!operators.fnArray.length) {
                parsed = { page: pageNumber, text: '', status: 'blank', sectionId: `page:${pageNumber}`, sectionPath: [`第 ${pageNumber} 页`] };
              } else if (options.ocr) {
                const ocrText = await ocrPdfPage(page, options);
                parsed = ocrText
                  ? { page: pageNumber, text: ocrText, status: 'ready', ocr: true, sectionId: `page:${pageNumber}`, sectionPath: [`第 ${pageNumber} 页`] }
                  : { page: pageNumber, text: '', status: 'failed', error: '本地 OCR 未识别出可靠文字，此页未被当作空白或已覆盖。' };
              } else {
                parsed = { page: pageNumber, text: '', status: 'failed', error: '此页含绘制内容但没有可提取文本，需要启用本地 OCR；未被当作空白或已覆盖。' };
              }
            } else if (nativeText.trim().length < 40 && hasImageOps && options.ocr) {
              // Mixed page: sparse native text plus embedded scanned figure/slide.
              let combined = nativeText;
              let usedOcr = false;
              try {
                const ocrText = await ocrPdfPage(page, options);
                if (ocrText && ocrText.length > nativeText.length) {
                  combined = `${nativeText}\n\n[OCR 补充识别]\n${ocrText}`;
                  usedOcr = true;
                }
              } catch { /* Keep native text even if optional mixed-page OCR fails. */ }
              parsed = {
                page: pageNumber,
                text: combined,
                status: 'ready',
                ...(usedOcr ? { ocr: true, mixed: true } : {}),
                sectionId: `page:${pageNumber}`,
                sectionPath: [`第 ${pageNumber} 页`],
              };
            } else {
              parsed = { page: pageNumber, text: nativeText, status: 'ready', sectionId: `page:${pageNumber}`, sectionPath: [`第 ${pageNumber} 页`] };
            }
          } catch (error) {
            parsed = { page: pageNumber, text: '', status: 'failed', error: error instanceof Error ? error.message : '页解析失败。' };
          } finally { page?.cleanup(); }
          if (checkpoint.pages.reduce((n, p) => n + Buffer.byteLength(p.text), 0) + Buffer.byteLength(parsed.text) > limits.extractedBytes) {
            throw new Error('提取文本超过本地规模上限；未读取剩余页面');
          }
          checkpoint.pages.push(parsed);
          if (parsed.status !== 'failed') pageTexts.set(pageNumber, parsed.text);
          await persist();
          await options.onProgress?.({
            completedPages: checkpoint.pages.length,
            totalPages: document.numPages,
            page: pageNumber,
            resumed,
            status: 'parsing',
          });
        }

        outlineBase = await extractPdfOutline(document, pageTexts);
        checkpoint.outline = outlineBase;
        checkpoint.complete = checkpoint.pages.length === document.numPages;
        if (checkpoint.complete) delete checkpoint.error;
        await persist();
      } finally { await loading.destroy(); }
    } else if (detected.format === 'pdf' && checkpoint.outline) {
      outlineBase = checkpoint.outline;
    }

    if (detected.format === 'pdf') {
      artifact.pages = checkpoint.totalPages > 0 ? checkpoint.totalPages : undefined;
      if (artifact.pages) artifact.visualState = 'available';
    }
    artifact.chunks = materializeChunks(checkpoint.pages, detected.format, limits.chunkCharacters);
    // In v4, successful OCR pages are readable with `extraction: 'ocr'` & `visualVerified: false`,
    // NOT treated as failed pages. Only truly failed/unread pages appear in `failedPages`.
    artifact.failedPages = checkpoint.pages.filter(page => page.status === 'failed').map(page => page.page);
    artifact.ocrPages = checkpoint.pages.filter(page => page.ocr).map(page => page.page);
    const parseErrors = checkpoint.pages.filter(page => page.error).map(page => `第 ${page.page} 页：${page.error}`);
    if (!checkpoint.complete) {
      const completed = new Set(checkpoint.pages.map(page => page.page));
      const unread = Array.from({ length: checkpoint.totalPages }, (_, index) => index + 1).filter(page => !completed.has(page));
      artifact.failedPages = [...new Set([...artifact.failedPages, ...unread])];
      parseErrors.push(checkpoint.error ?? '解析未完成；未读取页面保留为未覆盖。');
    }
    artifact.status = checkpoint.complete && !artifact.failedPages.length
      ? 'ready'
      : artifact.chunks.length || artifact.visualState === 'available' ? 'partial' : 'failed';
    artifact.ingestPhase = artifact.status === 'ready' ? 'ready' : artifact.status === 'partial' ? 'partial' : 'failed';
    if (parseErrors.length) artifact.error = parseErrors.join('\n');

    const capabilities = ColdSourceStore.capabilitiesForFormat(detected.format, artifact.visualState);
    if (tables.length && !capabilities.includes('table_query')) capabilities.push('table_query');
    artifact.capabilities = capabilities;
    const extractionSummary = artifact.failedPages.length ? 'failed' : artifact.ocrPages.length ? 'mixed' : 'native';
    artifact.brief = outlineBase?.summary || ColdSourceStore.buildBrief(artifact, detected.format, extractionSummary);

    const outline: SourceOutline = {
      versionKey,
      ...(outlineBase ?? buildPlainTextOutline(artifact.chunks.map(c => c.text).join('\n\n'), detected.format)),
    };
    attachSectionToOutline(outline, artifact.chunks);

    await atomicWrite(
      path.join(options.directory, 'extracted', `${sourceHash}.${sha(parser).slice(0, 16)}.json`),
      JSON.stringify({
        sourceHash, parser, offsetSpace: 'normalized_extracted_text', chunks: artifact.chunks,
        pages: checkpoint.pages.map(({ page, status, error, ocr }) => ({ page, status, error, ocr })),
        complete: checkpoint.complete,
      }),
    );
    await options.onProgress?.({
      completedPages: checkpoint.pages.length,
      totalPages: checkpoint.totalPages,
      resumed,
      status: artifact.status === 'ready' ? 'ready' : 'partial',
    });
    return { artifact, format: detected.format, encoding: detected.encoding, outline, tables, brief: artifact.brief, capabilities };
  } catch (error) {
    artifact.error = error instanceof Error ? error.message : '资料解析失败。';
    const format: Format = detected?.format ?? ColdSourceStore.inferFormatFromMime(mimeType, name);
    artifact.format = format;
    if (checkpoint) {
      checkpoint.error = artifact.error;
      if (format === 'pdf') await persist().catch(() => undefined);
      artifact.chunks = materializeChunks(checkpoint.pages, checkpoint.format, (options.limits ?? DEFAULT_ATTACHMENT_LIMITS).chunkCharacters);
      artifact.pages = checkpoint.format === 'pdf' && checkpoint.totalPages > 0 ? checkpoint.totalPages : undefined;
      artifact.ocrPages = checkpoint.pages.filter(page => page.ocr).map(page => page.page);
      const completed = new Set(checkpoint.pages.filter(page => page.status !== 'failed').map(page => page.page));
      artifact.failedPages = Array.from({ length: checkpoint.totalPages }, (_, index) => index + 1).filter(page => !completed.has(page));
      artifact.status = artifact.chunks.length || artifact.visualState === 'available' ? 'partial' : 'failed';
      artifact.ingestPhase = artifact.status === 'partial' ? 'partial' : 'failed';
    }
    const capabilities = ColdSourceStore.capabilitiesForFormat(format, artifact.visualState);
    artifact.capabilities = capabilities;
    artifact.brief = artifact.error.slice(0, 120);
    const outline: SourceOutline = {
      versionKey,
      format,
      kind: format === 'pdf' ? 'pdf_pages' : 'sections',
      totalTokens: artifact.chunks.reduce((sum, c) => sum + estimateTokens(c.text), 0),
      summary: artifact.brief,
    };
    return { artifact, format, encoding: detected?.encoding, outline, tables, brief: artifact.brief, capabilities };
  }
}

function boundedEnd(text: string, start: number, budget: number): number {
  let low = start;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(start, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  if (low < text.length && low > start) {
    const piece = text.slice(start, low);
    const boundary = Math.max(piece.lastIndexOf('\n'), piece.lastIndexOf('。'), piece.lastIndexOf('；'), piece.lastIndexOf('. '));
    if (boundary >= piece.length / 2) low = start + boundary + 1;
    if (low > start && /[\uD800-\uDBFF]/.test(text[low - 1])) low -= 1;
  }
  return low;
}

function collectSectionIds(nodes: SourceOutlineNode[] | undefined, targetId: string, includeSubsections: boolean): Set<string> | undefined {
  if (!nodes) return undefined;
  const gather = (node: SourceOutlineNode, into: Set<string>) => {
    into.add(node.sectionId);
    if (includeSubsections && node.children) for (const child of node.children) gather(child, into);
  };
  for (const node of nodes) {
    if (node.sectionId === targetId) {
      const set = new Set<string>();
      gather(node, set);
      return set;
    }
    const found = collectSectionIds(node.children, targetId, includeSubsections);
    if (found) return found;
  }
  return undefined;
}

function findOutlineNode(nodes: SourceOutlineNode[] | undefined, targetId: string): SourceOutlineNode | undefined {
  if (!nodes) return undefined;
  for (const node of nodes) {
    if (node.sectionId === targetId) return node;
    const nested = findOutlineNode(node.children, targetId);
    if (nested) return nested;
  }
  return undefined;
}

export function readArtifact(artifact: Artifact, options: ArtifactReadOptions = {}): ArtifactReadResult {
  if (artifact.status === 'deleted') throw new Error('资料已删除，不能读取旧内容。');
  if (artifact.status === 'stored' || artifact.status === 'parsing') {
    throw new Error('资料正在后台解析中，请稍后再读取正文或先查看资料元信息。');
  }
  if (artifact.status === 'failed') throw new Error(artifact.error ?? '资料解析失败，不能把空结果当作已覆盖全文。');
  if (options.expectedVersion !== undefined && options.expectedVersion !== artifact.version) {
    throw new Error('资料版本已变化，不能把新版本冒充发送时绑定的原件。');
  }
  const ordinal = options.startOrdinal ?? 0;
  const offset = options.startOffset ?? 0;
  const count = options.count ?? 4;
  const budget = options.budget ?? 4000;
  const includeOcr = options.includeOcr !== false;
  if (![ordinal, offset, count, budget].every(Number.isSafeInteger) || ordinal < 0 || offset < 0 || count <= 0 || budget <= 0) {
    throw new Error('资料读取游标、数量或预算无效。');
  }

  let eligible = artifact.chunks.filter(c => {
    const isOcr = c.extraction === 'ocr' || c.searchOnly === true;
    return includeOcr || !isOcr;
  });

  if (options.sectionId) {
    const includeSub = options.includeSubsections !== false;
    const node = findOutlineNode(options.outline?.sections, options.sectionId);
    const matchingSectionIds = collectSectionIds(options.outline?.sections, options.sectionId, includeSub) ?? new Set([options.sectionId]);
    const bySection = eligible.filter(c => c.sectionId && matchingSectionIds.has(c.sectionId));
    if (bySection.length) {
      eligible = bySection;
    } else if (node?.startPage !== undefined) {
      const endPage = node.endPage ?? node.startPage;
      eligible = eligible.filter(c => c.page !== undefined && c.page >= node.startPage! && c.page <= endPage);
    } else if (node?.startOrdinal !== undefined) {
      const endOrd = node.endOrdinal ?? node.startOrdinal;
      eligible = eligible.filter(c => c.ordinal >= node.startOrdinal! && c.ordinal <= endOrd);
    } else {
      throw new Error(`未找到指定章节 ${options.sectionId} 的正文片段。`);
    }
  }

  const sorted = [...eligible].sort((first, second) => first.ordinal - second.ordinal);
  let firstIndex = sorted.findIndex(chunk => chunk.ordinal >= ordinal);
  if (offset && (firstIndex < 0 || sorted[firstIndex].ordinal !== ordinal || offset > sorted[firstIndex].text.length)) {
    throw new Error('资料片段游标超出原文范围。');
  }
  let firstOffset = offset;
  if (firstIndex >= 0 && offset === sorted[firstIndex].text.length) { firstIndex += 1; firstOffset = 0; }
  const result: ArtifactReadResult = {
    artifactId: artifact.id,
    version: artifact.version,
    ...(artifact.versionKey ? { versionKey: artifact.versionKey } : {}),
    chunks: [],
    headers: [],
    nextCursor: null,
    totalChunks: sorted.length,
    estimatedTokens: 0,
    failedPages: [...(artifact.failedPages ?? [])],
    coverage: { taskId: options.taskId, complete: false, readOrdinals: [], partiallyReadOrdinals: [] },
  };
  if (firstIndex < 0 || firstIndex >= sorted.length) {
    result.coverage.complete = !artifact.failedPages?.length && !sorted.length;
    return result;
  }
  let hasOcrChunk = false;
  for (let index = firstIndex; index < sorted.length; index += 1) {
    const chunk = sorted[index];
    const start = index === firstIndex ? firstOffset : 0;
    if (result.chunks.length >= count) { result.nextCursor = { startOrdinal: chunk.ordinal, startOffset: 0 }; break; }
    const metadataCost = estimateTokens(JSON.stringify({ id: chunk.id, page: chunk.page, start: chunk.start + start, end: chunk.end, hash: chunk.hash })) + 16;
    let headerText = '';
    if (start && artifact.mimeType === 'text/csv') headerText = csvRows(chunk.text)[0] ?? '';
    else if (start && (artifact.mimeType === 'text/markdown' || artifact.format === 'docx' || artifact.format === 'xlsx')) {
      const lines = chunk.text.split('\n');
      if (lines.length > 1 && lines[0].includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[1])) headerText = lines.slice(0, 2).join('\n');
    }
    const headerCost = headerText ? estimateTokens(headerText) + metadataCost : 0;
    const remaining = budget - result.estimatedTokens - metadataCost - headerCost;
    if (remaining <= 0) { result.nextCursor = { startOrdinal: chunk.ordinal, startOffset: start }; break; }
    const end = boundedEnd(chunk.text, start, remaining);
    if (end <= start) { result.nextCursor = { startOrdinal: chunk.ordinal, startOffset: start }; break; }
    const selected = chunk.text.slice(start, end);
    if (headerText) result.headers.push({ ...chunk, end: chunk.start + headerText.length, text: headerText, hash: sha(headerText) });
    const extraction: 'native' | 'ocr' = chunk.extraction ?? (chunk.searchOnly ? 'ocr' : 'native');
    if (extraction === 'ocr') hasOcrChunk = true;
    result.chunks.push({ ...chunk, extraction, start: chunk.start + start, end: chunk.start + end, text: selected, hash: sha(selected) });
    result.estimatedTokens += estimateTokens(selected) + metadataCost + headerCost;
    if (!start && end === chunk.text.length) result.coverage.readOrdinals.push(chunk.ordinal);
    else result.coverage.partiallyReadOrdinals.push(chunk.ordinal);
    if (end < chunk.text.length) { result.nextCursor = { startOrdinal: chunk.ordinal, startOffset: end }; break; }
  }
  if (hasOcrChunk) result.visualVerified = false;
  if (result.nextCursor) result.truncated = true;
  result.coverage.complete = !result.nextCursor && !artifact.failedPages?.length && firstIndex === 0 && !offset
    && result.coverage.readOrdinals.length === sorted.length;
  return result;
}

function searchTerms(query: string): string[] {
  const normalized = query.toLocaleLowerCase().normalize('NFKC');
  const terms: string[] = normalized.match(/[a-z0-9_]+/g) ?? [];
  for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    const characters = [...run];
    if (characters.length === 1) terms.push(characters[0]);
    else for (let index = 0; index < characters.length - 1; index += 1) terms.push(characters.slice(index, index + 2).join(''));
  }
  return [...new Set(terms)];
}

function normalizeWithOffsets(text: string): { text: string; offsets: number[] } {
  let normalized = '';
  const offsets: number[] = [];
  let original = 0;
  for (const character of text) {
    const replacement = character.toLocaleLowerCase().normalize('NFKC');
    normalized += replacement;
    for (let index = 0; index < replacement.length; index += 1) offsets.push(original);
    original += character.length;
  }
  return { text: normalized, offsets };
}

/** Defense-in-depth static check rejecting nested quantifiers that cause catastrophic backtracking. */
export function hasUnsafeRegexQuantifiers(pattern: string): boolean {
  // Detect nested quantifiers like `(a+)+`, `(a*)*`, `(\w+)+`, `(a|aa)+`, `(.+){2,}`
  return /\([^)]*[+*?]\s*\)[+*{]|\([^)]*\|[^)]*\)[+*{]/.test(pattern);
}

export function searchArtifacts(artifacts: Artifact[], query: string,
  options: { budget?: number; limit?: number; regex?: boolean; precomputedMatches?: Array<{ artifactId: string; version: number; versionKey?: string; chunkId: string; ordinal: number; firstMatch: number }> } = {}): ArtifactSearchHit[] {
  const budget = options.budget ?? 4000;
  const limit = options.limit ?? 8;
  if (!query.trim()) return [];
  if (!Number.isSafeInteger(budget) || budget <= 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('检索预算或数量无效。');
  }
  let compiledRegex: RegExp | undefined;
  if (options.regex && !options.precomputedMatches) {
    if (query.length > 200) throw new Error('正则表达式长度超出安全上限。');
    if (hasUnsafeRegexQuantifiers(query)) throw new Error('正则表达式存在嵌套量词回溯风险，请简化后重试。');
    try { compiledRegex = new RegExp(query, 'iu'); } catch { throw new Error('正则表达式语法无效。'); }
  }
  const terms = options.regex ? [] : searchTerms(query);
  if (!options.regex && !terms.length) return [];

  const newest = new Map<string, Artifact>();
  for (const artifact of artifacts) {
    const key = artifact.versionKey ?? `${artifact.id}:${artifact.version}`;
    newest.set(key, artifact);
  }
  const candidates: Array<{ artifact: Artifact; chunk: ArtifactChunk; score: number; firstMatch: number }> = [];
  if (options.precomputedMatches) {
    for (const match of options.precomputedMatches) {
      const artifact = (match.versionKey ? newest.get(match.versionKey) : undefined)
        ?? newest.get(`${match.artifactId}:${match.version}`)
        ?? [...newest.values()].find(a => a.id === match.artifactId && a.version === match.version);
      if (!artifact || !['ready', 'partial'].includes(artifact.status)) continue;
      const chunk = artifact.chunks.find(c => c.id === match.chunkId);
      if (chunk) candidates.push({ artifact, chunk, score: 1, firstMatch: match.firstMatch });
    }
  } else {
    for (const artifact of newest.values()) {
      if (!['ready', 'partial'].includes(artifact.status)) continue;
      for (const chunk of artifact.chunks) {
        if (compiledRegex) {
          const m = compiledRegex.exec(chunk.text);
          if (m) candidates.push({ artifact, chunk, score: 1, firstMatch: m.index });
        } else {
          const normalized = normalizeWithOffsets(chunk.text);
          let score = 0; let firstMatch = -1;
          for (const term of terms) {
            const match = normalized.text.indexOf(term);
            if (match >= 0) { score += 1; if (firstMatch < 0 || match < firstMatch) firstMatch = match; }
          }
          if (score) candidates.push({ artifact, chunk, score: score / terms.length, firstMatch: normalized.offsets[firstMatch] ?? 0 });
        }
      }
    }
  }
  candidates.sort((first, second) => second.score - first.score || first.artifact.id.localeCompare(second.artifact.id) || first.chunk.ordinal - second.chunk.ordinal);
  const hits: ArtifactSearchHit[] = [];
  let used = 0;
  for (const { artifact, chunk, score, firstMatch } of candidates) {
    if (hits.length >= limit) break;
    const overhead = estimateTokens(JSON.stringify({
      artifactId: artifact.id, version: artifact.version, page: chunk.page,
      start: chunk.start, end: chunk.end, hash: chunk.hash, score,
    })) + 24;
    const remaining = budget - used - overhead;
    if (remaining <= 0) break;
    let start = Math.max(0, Math.min(chunk.text.length - 1, firstMatch - 120));
    if (start && /[\uDC00-\uDFFF]/.test(chunk.text[start])) start -= 1;
    const end = boundedEnd(chunk.text, start, Math.min(remaining, 800));
    if (end <= start) continue;
    const excerpt = chunk.text.slice(start, end);
    const extraction: 'native' | 'ocr' = chunk.extraction ?? (chunk.searchOnly ? 'ocr' : 'native');
    const hit: ArtifactSearchHit = {
      artifactId: artifact.id,
      version: artifact.version,
      ...(artifact.versionKey ? { versionKey: artifact.versionKey } : {}),
      chunkId: chunk.id,
      ordinal: chunk.ordinal,
      ...(chunk.sectionId ? { sectionId: chunk.sectionId } : {}),
      ...(chunk.sectionPath?.length ? { sectionPath: chunk.sectionPath } : {}),
      ...(chunk.page ? { page: chunk.page } : {}),
      start: chunk.start + start,
      end: chunk.start + end,
      text: excerpt,
      hash: sha(excerpt),
      score,
      extraction,
    };
    hits.push(hit);
    used += overhead + estimateTokens(excerpt);
  }
  return hits;
}
