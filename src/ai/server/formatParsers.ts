import { inflateRawSync } from 'node:zlib';
import type {
  SourceFormat,
  SourceOutline,
  SourceOutlineNode,
  SourceTableSchema,
  TableColumnSchema,
} from '../sources';
import { estimateTokens } from '../tokens';
import type { StoredTableData } from './coldStore';

export interface DecodedTextResult {
  text: string;
  encoding: 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'gb18030';
}

export interface ParsedStructuredContent {
  text: string;
  encoding?: DecodedTextResult['encoding'];
  sections?: Array<{ sectionId: string; title: string; level: number; path: string[]; text: string; startLine?: number; endLine?: number; page?: number }>;
  outline?: Omit<SourceOutline, 'versionKey'>;
  tables?: StoredTableData[];
  slides?: number;
}

const ZIP_LIMITS = Object.freeze({
  maxEntries: 512,
  maxEntryBytes: 16 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxRatio: 100,
  maxXmlDepth: 128,
  maxOutlineNodes: 500,
  maxTableRows: 50_000,
  maxTableCells: 500_000,
  maxTableCols: 200,
});

const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.scala',
  '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.cs', '.rb', '.php', '.swift', '.m', '.mm',
  '.sql', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.yaml', '.yml', '.toml', '.ini',
  '.cfg', '.conf', '.xml', '.svg', '.css', '.scss', '.less', '.vue', '.svelte', '.lua', '.r',
  '.dart', '.ex', '.exs', '.hs', '.clj', '.erl', '.pl', '.graphql', '.gql', '.proto', '.dockerfile',
  '.makefile', '.gradle', '.cmake', '.tf', '.hcl', '.nix', '.env', '.gitignore', '.editorconfig',
  '.log', '.tsv', '.rst', '.tex', '.org', '.adoc', '.bib', '.properties', '.diff', '.patch',
]);

export function isCodeExtension(ext: string): boolean {
  return CODE_EXTENSIONS.has(ext.toLowerCase());
}

export function isZipSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05) && (bytes[3] === 0x04 || bytes[3] === 0x06);
}

/**
 * Decode text bytes with BOM detection before binary NUL checks so UTF-16 files are accepted,
 * while true binary files are reliably rejected.
 */
export function decodeTextBytes(bytes: Uint8Array): DecodedTextResult {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3));
    if (text.includes('\0')) throw new Error('不支持含空字节的二进制文件。');
    return { text, encoding: 'utf-8-bom' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
    if (text.includes('\0')) throw new Error('不支持含空字节的二进制文件。');
    return { text, encoding: 'utf-16le' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2));
    if (text.includes('\0')) throw new Error('不支持含空字节的二进制文件。');
    return { text, encoding: 'utf-16be' };
  }
  const sampleLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) throw new Error('不支持的二进制资料，不能伪装为纯文本解析。');
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'utf-8' };
  } catch {
    // Fallback to GB18030 for legacy Chinese plain text files with sanity control-char check.
    try {
      const text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
      let badControl = 0;
      const checkLen = Math.min(text.length, 8192);
      for (let i = 0; i < checkLen; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) badControl++;
      }
      if (checkLen > 0 && badControl / checkLen > 0.02) {
        throw new Error('控制字符比例过高，疑似二进制文件。');
      }
      return { text, encoding: 'gb18030' };
    } catch {
      throw new Error('文本不是有效 UTF-8 / UTF-16 / GB18030 编码，请先转换编码。');
    }
  }
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** Zero-dependency hardened ZIP reader with strict entry, size, ratio, and path-traversal limits. */
export function readZipEntries(bytes: Uint8Array, maxTotalBytes = ZIP_LIMITS.maxTotalBytes): Map<string, Uint8Array> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) throw new Error('ZIP 容器过小或已损坏。');
  const minOffset = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('无效的 ZIP 容器（缺少中央目录结尾）。');
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries > ZIP_LIMITS.maxEntries) throw new Error(`容器包含超过 ${ZIP_LIMITS.maxEntries} 个条目，已拒绝解包。`);
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP 中央目录越界。');

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP 中央目录记录损坏。');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;
    if (rawName.includes('\0') || rawName.includes('\\') || rawName.startsWith('/') || rawName.split('/').includes('..')) {
      throw new Error('ZIP 容器包含非法路径，已拒绝解包。');
    }
    if (rawName.endsWith('/')) continue;
    if (uncompressedSize > ZIP_LIMITS.maxEntryBytes) {
      throw new Error(`容器内单文件 ${rawName} 超过解压上限。`);
    }
    if (uncompressedSize > 262_144 && uncompressedSize / Math.max(1, compressedSize) > ZIP_LIMITS.maxRatio) {
      throw new Error('检测到异常高压缩比（疑似压缩炸弹），已拒绝解包。');
    }
    entries.push({ name: rawName, method, compressedSize, uncompressedSize, localHeaderOffset });
  }

  const files = new Map<string, Uint8Array>();
  let totalDecompressed = 0;
  for (const entry of entries) {
    if (entry.localHeaderOffset + 30 > buf.length || buf.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头损坏。');
    }
    const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) throw new Error('ZIP 条目数据越界。');
    const compressed = buf.subarray(dataStart, dataEnd);
    const remainingBudget = Math.min(ZIP_LIMITS.maxEntryBytes, maxTotalBytes - totalDecompressed);
    if (remainingBudget < 0) throw new Error('容器解压总字节超过安全上限。');

    let output: Buffer;
    if (entry.method === 0) {
      if (compressed.length > remainingBudget) throw new Error('容器解压总字节超过安全上限。');
      output = Buffer.from(compressed);
    } else if (entry.method === 8) {
      try {
        output = inflateRawSync(compressed, { maxOutputLength: remainingBudget });
      } catch {
        throw new Error('容器解压超过安全字节上限或压缩流损坏。');
      }
      if (output.length > 262_144 && output.length / Math.max(1, compressed.length) > ZIP_LIMITS.maxRatio) {
        throw new Error('实际解压压缩比异常（疑似压缩炸弹），已拒绝解包。');
      }
    } else {
      continue;
    }
    totalDecompressed += output.length;
    if (totalDecompressed > maxTotalBytes) throw new Error('容器解压总字节超过安全上限。');
    files.set(entry.name, output);
  }
  return files;
}

/** Reject XXE/entity-expansion declarations and enforce bounded XML tag nesting depth. */
function assertSafeXml(xml: string): void {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new Error('XML 包含禁用声明（DOCTYPE/ENTITY），已拒绝解析。');
  }
  let depth = 0;
  const tagRegex = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(xml)) !== null) {
    const closing = match[1] === '/';
    const selfClosing = match[4] === '/';
    if (!closing && !selfClosing) {
      depth++;
      if (depth > ZIP_LIMITS.maxXmlDepth) throw new Error('XML 嵌套层级超过安全上限。');
    } else if (closing) {
      depth = Math.max(0, depth - 1);
    }
  }
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);/gi, entity => ({
      '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ',
    }[entity.toLowerCase()] ?? entity))
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_m, val: string) => {
      const code = val.startsWith('x') || val.startsWith('X') ? Number.parseInt(val.slice(1), 16) : Number(val);
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
    });
}

function xmlUtf8(files: Map<string, Uint8Array>, key: string): string | undefined {
  const bytes = files.get(key);
  if (!bytes) return undefined;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  assertSafeXml(text);
  return text;
}

function stripTagsToText(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<\/(?:p|div|section|article|h[1-6]|tr|table|ul|ol|li|blockquote)\s*>/gi, '\n\n')
      .replace(/<br\s*\/?\s*>/gi, '\n')
      .replace(/<\/(?:td|th)\s*>/gi, '\t')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Build a hierarchical outline tree from flat heading nodes with line/page ranges. */
export function buildOutlineTree(flat: SourceOutlineNode[]): SourceOutlineNode[] {
  const capped = flat.slice(0, ZIP_LIMITS.maxOutlineNodes);
  const roots: SourceOutlineNode[] = [];
  const stack: SourceOutlineNode[] = [];
  for (const raw of capped) {
    const node: SourceOutlineNode = { ...raw };
    while (stack.length && stack[stack.length - 1].level >= node.level) stack.pop();
    if (!stack.length) {
      roots.push(node);
    } else {
      const parent = stack[stack.length - 1];
      node.parentId = parent.sectionId;
      parent.hasChildren = true;
      (parent.children ??= []).push(node);
    }
    stack.push(node);
  }
  return roots;
}

/** Parse Markdown headings (#..######) into structured sections and outline tree. */
export function parseMarkdownStructure(text: string): ParsedStructuredContent {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const headings: Array<{ line: number; level: number; title: string }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (/^(?:```|~~~)/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (match) headings.push({ line: i + 1, level: match[1].length, title: match[2].trim().slice(0, 200) });
  }
  if (!headings.length) {
    return {
      text: normalized,
      outline: {
        format: 'markdown', kind: 'sections', totalTokens: estimateTokens(normalized),
        totalLines: lines.length, sections: [], summary: `Markdown（${lines.length} 行，无标题层级）`,
      },
    };
  }
  const sections: NonNullable<ParsedStructuredContent['sections']> = [];
  const flatNodes: SourceOutlineNode[] = [];
  const pathStack: Array<{ level: number; title: string }> = [];

  if (headings[0].line > 1) {
    const preamble = lines.slice(0, headings[0].line - 1).join('\n').trim();
    if (preamble) {
      sections.push({ sectionId: 'sec:0', title: '引言/头部', level: 1, path: ['引言/头部'], text: preamble, startLine: 1, endLine: headings[0].line - 1 });
      flatNodes.push({ sectionId: 'sec:0', title: '引言/头部', level: 1, tokens: estimateTokens(preamble), startLine: 1, endLine: headings[0].line - 1 });
    }
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    const endLine = i + 1 < headings.length ? headings[i + 1].line - 1 : lines.length;
    const body = lines.slice(h.line - 1, endLine).join('\n').trim();
    while (pathStack.length && pathStack[pathStack.length - 1].level >= h.level) pathStack.pop();
    pathStack.push({ level: h.level, title: h.title });
    const sectionId = `sec:${i + 1}`;
    const sectionPath = pathStack.map(p => p.title);
    const tokens = estimateTokens(body);
    sections.push({ sectionId, title: h.title, level: h.level, path: sectionPath, text: body, startLine: h.line, endLine });
    flatNodes.push({ sectionId, title: h.title, level: h.level, tokens, startLine: h.line, endLine });
  }
  const tree = buildOutlineTree(flatNodes);
  return {
    text: normalized,
    sections,
    outline: {
      format: 'markdown', kind: 'sections', totalTokens: estimateTokens(normalized), totalLines: lines.length,
      sections: tree, summary: `Markdown · ${headings.length} 个章节标题，共 ${lines.length} 行`,
    },
  };
}

/** Extract top-level symbol outline for source code files. */
export function parseCodeStructure(text: string): ParsedStructuredContent {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const symbols: Array<{ line: number; title: string }> = [];
  const pattern = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|def|struct|impl|fn|pub\s+(?:fn|struct|enum|trait))\s+([A-Za-z_$][\w$]*)/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s/.test(line)) continue; // top-level only
    const match = pattern.exec(line.trim());
    if (match) symbols.push({ line: i + 1, title: line.trim().slice(0, 120) });
    if (symbols.length >= ZIP_LIMITS.maxOutlineNodes) break;
  }
  const sections: NonNullable<ParsedStructuredContent['sections']> = [];
  const flatNodes: SourceOutlineNode[] = [];
  if (symbols.length > 0 && symbols[0].line > 1) {
    const preamble = lines.slice(0, symbols[0].line - 1).join('\n');
    if (preamble.trim()) {
      sections.push({ sectionId: 'sym:0', title: '头部/导入', level: 1, path: ['头部/导入'], text: preamble, startLine: 1, endLine: symbols[0].line - 1 });
      flatNodes.push({ sectionId: 'sym:0', title: '头部/导入', level: 1, tokens: estimateTokens(preamble), startLine: 1, endLine: symbols[0].line - 1 });
    }
  }
  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    const endLine = i + 1 < symbols.length ? symbols[i + 1].line - 1 : lines.length;
    const body = lines.slice(sym.line - 1, endLine).join('\n');
    const sectionId = `sym:${i + 1}`;
    sections.push({ sectionId, title: sym.title, level: 1, path: [sym.title], text: body, startLine: sym.line, endLine });
    flatNodes.push({ sectionId, title: sym.title, level: 1, tokens: estimateTokens(body), startLine: sym.line, endLine });
  }
  return {
    text: normalized,
    ...(sections.length ? { sections } : {}),
    outline: {
      format: 'code', kind: 'symbols', totalTokens: estimateTokens(normalized), totalLines: lines.length,
      sections: flatNodes, summary: `代码文件 · ${symbols.length} 个顶层符号，共 ${lines.length} 行`,
    },
  };
}

/** Infer cell value while preserving leading zeros and integers beyond JS safe range as exact strings. */
function inferTypedCell(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^(?:true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === 'true';
  // Preserve leading-zero numeric codes (e.g., "00123", postal codes, IDs) as exact strings!
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    if (!trimmed.includes('.')) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && String(n) === trimmed) return n;
      return trimmed; // Preserve exact precision for huge integers.
    }
    const f = Number(trimmed);
    if (Number.isFinite(f)) return f;
  }
  return raw;
}

function buildTableSchema(sheet: string, rawHeaders: string[], rows: Array<Array<string | number | boolean | null>>, truncated = false, formulaNote?: string, totalRowCount?: number): SourceTableSchema {
  const usedLower = new Set<string>();
  const headers = rawHeaders.slice(0, ZIP_LIMITS.maxTableCols).map((h, i) => {
    const base = (h || `col_${i + 1}`).trim() || `col_${i + 1}`;
    let candidate = base;
    let suffix = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix++}`;
    }
    usedLower.add(candidate.toLowerCase());
    return candidate;
  });
  const columns: TableColumnSchema[] = headers.map((name, colIdx) => {
    let nonNull = 0;
    const types = new Set<string>();
    const samples: string[] = [];
    for (let r = 0; r < rows.length; r++) {
      const val = rows[r][colIdx];
      if (val === null || val === undefined || val === '') continue;
      nonNull++;
      if (typeof val === 'number') types.add(Number.isInteger(val) ? 'integer' : 'number');
      else if (typeof val === 'boolean') types.add('boolean');
      else if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?/.test(String(val))) types.add('date');
      else types.add('string');
      if (samples.length < 3) {
        const s = String(val).slice(0, 60);
        if (!samples.includes(s)) samples.push(s);
      }
    }
    let type: TableColumnSchema['type'] = 'null';
    if (types.size === 1) type = [...types][0] as TableColumnSchema['type'];
    else if (types.size === 2 && types.has('integer') && types.has('number')) type = 'number';
    else if (types.size > 1) type = 'mixed';
    return {
      name,
      type,
      nonNullRate: rows.length ? Math.round((nonNull / rows.length) * 1000) / 1000 : 0,
      sampleValues: samples,
    };
  });
  const sampleRows = rows.slice(0, 5).map(row => headers.map((_, idx) => row[idx] === null || row[idx] === undefined ? '' : String(row[idx]).slice(0, 80)));
  const rowCount = totalRowCount !== undefined ? Math.max(rows.length, totalRowCount) : rows.length;
  return { sheet, rowCount, columns, sampleRows, ...(truncated ? { truncated: true } : {}), ...(formulaNote ? { formulaNote } : {}) };
}

/** Parse RFC-4180 CSV into cells, schema, and bounded table rows. */
export function parseCsvTable(text: string): ParsedStructuredContent {
  const normalized = text.replace(/\r\n?/g, '\n');
  const parsedRows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (quoted) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') parsedRows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error('CSV 引号未闭合，无法可靠确定行边界。');
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') parsedRows.push(row);
  }
  if (!parsedRows.length) {
    return { text: normalized, outline: { format: 'csv', kind: 'tables', totalTokens: 0, tables: [], summary: '空 CSV 表格' }, tables: [] };
  }
  const headers = parsedRows[0].slice(0, ZIP_LIMITS.maxTableCols);
  const maxRows = Math.min(ZIP_LIMITS.maxTableRows, Math.floor(ZIP_LIMITS.maxTableCells / Math.max(1, headers.length)));
  const totalDataRows = parsedRows.length - 1;
  const truncated = totalDataRows > maxRows;
  const dataRows = parsedRows.slice(1, 1 + maxRows).map(r => headers.map((_, idx) => inferTypedCell(r[idx] ?? '')));
  const schema = buildTableSchema('data', headers, dataRows, truncated, undefined, totalDataRows);
  return {
    text: normalized,
    tables: [{ schema, rows: dataRows }],
    outline: {
      format: 'csv', kind: 'tables', totalTokens: estimateTokens(normalized),
      tables: [schema],
      summary: `CSV 表格 · ${schema.columns.length} 列 × ${schema.rowCount} 行${truncated ? '（表格查询已截断至安全上限）' : ''}`,
    },
  };
}

/** Parse JSON text; extract table data if array-of-objects, plus top-level outline. */
export function parseJsonStructure(text: string): ParsedStructuredContent {
  const normalized = text.replace(/\r\n?/g, '\n');
  const parsed: unknown = JSON.parse(normalized);
  const tables: StoredTableData[] = [];
  const extractArrayTable = (sheet: string, arr: unknown[]) => {
    const objects = arr.filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v)));
    if (!objects.length) return;
    const keys = new Set<string>();
    for (const obj of objects.slice(0, 200)) for (const k of Object.keys(obj)) { keys.add(k); if (keys.size >= ZIP_LIMITS.maxTableCols) break; }
    const headers = [...keys];
    if (!headers.length) return;
    const maxRows = Math.min(ZIP_LIMITS.maxTableRows, Math.floor(ZIP_LIMITS.maxTableCells / headers.length));
    const truncated = objects.length > maxRows;
    const rows = objects.slice(0, maxRows).map(obj => headers.map(k => {
      const val = obj[k];
      if (val === undefined || val === null) return null;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
      return JSON.stringify(val).slice(0, 500);
    }));
    tables.push({ schema: buildTableSchema(sheet, headers, rows, truncated, undefined, objects.length), rows });
  };
  if (Array.isArray(parsed)) {
    extractArrayTable('data', parsed);
  } else if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length && typeof v[0] === 'object' && v[0] !== null && !Array.isArray(v[0])) {
        extractArrayTable(k, v);
        if (tables.length >= 8) break;
      }
    }
  }
  const outlineNodes: SourceOutlineNode[] = [];
  const jsonSections: NonNullable<ParsedStructuredContent['sections']> = [];
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    const capped = entries.slice(0, 100);
    for (let idx = 0; idx < capped.length; idx++) {
      const [k, v] = capped[idx];
      const sectionId = `key:${idx + 1}`;
      const title = `${k}: ${Array.isArray(v) ? `Array(${v.length})` : v === null ? 'null' : typeof v}`;
      const snippet = JSON.stringify({ [k]: v }, null, 2);
      const tokens = estimateTokens(snippet);
      outlineNodes.push({ sectionId, title, level: 1, tokens });
      jsonSections.push({ sectionId, title, level: 1, path: [k], text: snippet });
    }
    if (entries.length > 100) {
      const restObj = Object.fromEntries(entries.slice(100));
      const restSnippet = JSON.stringify(restObj, null, 2);
      const sectionId = 'key:101';
      const title = `其余 ${entries.length - 100} 个顶层键`;
      outlineNodes.push({ sectionId, title, level: 1, tokens: estimateTokens(restSnippet) });
      jsonSections.push({ sectionId, title, level: 1, path: ['...rest'], text: restSnippet });
    }
  }
  return {
    text: jsonSections.length && !tables.length ? jsonSections.map(s => s.text).join('\n\n') : normalized,
    ...(jsonSections.length && !tables.length ? { sections: jsonSections } : {}),
    ...(tables.length ? { tables } : {}),
    outline: {
      format: 'json',
      kind: tables.length ? 'tables' : 'sections',
      totalTokens: estimateTokens(normalized),
      ...(tables.length ? { tables: tables.map(t => t.schema) } : { sections: outlineNodes }),
      summary: tables.length
        ? `JSON 结构化数据 · ${tables.map(t => `${t.schema.sheet}(${t.schema.rowCount}行×${t.schema.columns.length}列)`).join('、')}`
        : `JSON 文档 · ${outlineNodes.length} 个顶层键`,
    },
  };
}

/** Parse DOCX (Word) preserving heading hierarchy and tables. */
export function parseDocx(bytes: Uint8Array, maxBytes = ZIP_LIMITS.maxTotalBytes): ParsedStructuredContent {
  const files = readZipEntries(bytes, maxBytes);
  const docXml = xmlUtf8(files, 'word/document.xml');
  if (!docXml) throw new Error('无效的 DOCX 文件（缺少 word/document.xml）。');
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  const lines: string[] = [];
  const blockRegex = /<w:(p|tbl)\b[^>]*>([\s\S]*?)<\/w:\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(bodyXml)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = match[2];
    if (tag === 'p') {
      const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(inner);
      const outlineMatch = /<w:outlineLvl\b[^>]*w:val="(\d+)"/i.exec(inner);
      let headingLevel = 0;
      if (styleMatch) {
        const s = styleMatch[1];
        const hm = /^(?:Heading|标题|Title)\s*([1-6])?$/i.exec(s) ?? /^([1-6])$/.exec(s);
        if (hm) headingLevel = hm[1] ? Number(hm[1]) : 1;
      }
      if (!headingLevel && outlineMatch) {
        const lvl = Number(outlineMatch[1]) + 1;
        if (lvl >= 1 && lvl <= 6) headingLevel = lvl;
      }
      const runs: string[] = [];
      const textRegex = /<w:(t|tab|br)\b[^>]*>(?:([\s\S]*?)<\/w:t>)?/gi;
      let tm: RegExpExecArray | null;
      while ((tm = textRegex.exec(inner)) !== null) {
        if (tm[1].toLowerCase() === 'tab') runs.push('\t');
        else if (tm[1].toLowerCase() === 'br') runs.push('\n');
        else if (tm[2] !== undefined) runs.push(decodeXmlEntities(tm[2]));
      }
      const paragraph = runs.join('').trim();
      if (!paragraph) continue;
      lines.push(headingLevel ? `${'#'.repeat(headingLevel)} ${paragraph}` : paragraph);
    } else if (tag === 'tbl') {
      const rows: string[][] = [];
      const trRegex = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi;
      let tr: RegExpExecArray | null;
      while ((tr = trRegex.exec(inner)) !== null) {
        const cells: string[] = [];
        const tcRegex = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi;
        let tc: RegExpExecArray | null;
        while ((tc = tcRegex.exec(tr[1])) !== null) {
          const texts: string[] = [];
          const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi;
          let t: RegExpExecArray | null;
          while ((t = tRegex.exec(tc[1])) !== null) texts.push(decodeXmlEntities(t[1]));
          cells.push(texts.join('').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) {
        const width = Math.max(...rows.map(r => r.length));
        const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? '');
        const header = pad(rows[0]);
        lines.push(`| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n${rows.slice(1).map(r => `| ${pad(r).join(' | ')} |`).join('\n')}`);
      }
    }
  }
  const mdText = lines.join('\n\n').trim();
  const structured = parseMarkdownStructure(mdText);
  return {
    ...structured,
    outline: structured.outline ? { ...structured.outline, format: 'docx', summary: `DOCX 文档 · ${(structured.sections?.length ?? 0)} 个章节` } : undefined,
  };
}

function colRefToIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase() ?? '';
  let idx = 0;
  for (let i = 0; i < letters.length; i++) idx = idx * 26 + (letters.charCodeAt(i) - 64);
  return Math.max(0, idx - 1);
}

/** Parse XLSX (Excel) preserving sheet names, shared strings, formula cache notice, and exact types. */
export function parseXlsx(bytes: Uint8Array, maxBytes = ZIP_LIMITS.maxTotalBytes): ParsedStructuredContent {
  const files = readZipEntries(bytes, maxBytes);
  const wbXml = xmlUtf8(files, 'xl/workbook.xml');
  if (!wbXml) throw new Error('无效的 XLSX 文件（缺少 xl/workbook.xml）。');

  const relsXml = xmlUtf8(files, 'xl/_rels/workbook.xml.rels') ?? '';
  const relTargets = new Map<string, string>();
  const relRegex = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/gi;
  let rm: RegExpExecArray | null;
  while ((rm = relRegex.exec(relsXml)) !== null) {
    const target = rm[2].replace(/^\/+/, '');
    relTargets.set(rm[1], target.startsWith('xl/') ? target : `xl/${target}`);
  }

  const sharedStrings: string[] = [];
  const ssXml = xmlUtf8(files, 'xl/sharedStrings.xml');
  if (ssXml) {
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
    let si: RegExpExecArray | null;
    while ((si = siRegex.exec(ssXml)) !== null) {
      const parts: string[] = [];
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tRegex.exec(si[1])) !== null) parts.push(decodeXmlEntities(tm[1]));
      sharedStrings.push(parts.join(''));
    }
  }

  const sheets: Array<{ name: string; target: string }> = [];
  const sheetRegex = /<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/gi;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRegex.exec(wbXml)) !== null) {
    const target = relTargets.get(sm[2]);
    if (target) sheets.push({ name: decodeXmlEntities(sm[1]), target });
  }
  if (!sheets.length) {
    for (const key of [...files.keys()].sort()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(key)) sheets.push({ name: key.split('/').pop()!.replace(/\.xml$/i, ''), target: key });
    }
  }

  const tables: StoredTableData[] = [];
  const textParts: string[] = [];
  const sections: NonNullable<ParsedStructuredContent['sections']> = [];
  let totalCellsBudget = ZIP_LIMITS.maxTableCells;

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx];
    const xml = xmlUtf8(files, sheet.target);
    if (!xml) continue;
    let hasFormulas = false;
    let hasUncachedFormula = false;
    const rawGrid: string[][] = [];
    let totalSheetDataRows = 0;
    let hasOverflowCols = false;
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRegex.exec(xml)) !== null) {
      const rowCells: string[] = [];
      let rowHasOverflowValue = false;
      // Handle self-closing empty cells `<c r="A2" s="3"/>` separately so they NEVER swallow the next `<c>`!
      const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
        const attrs = cellMatch[1];
        const inner = cellMatch[2];
        const refMatch = /\br="([A-Z]+\d+)"/i.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/i.exec(attrs);
        const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowCells.length;
        if (colIdx >= ZIP_LIMITS.maxTableCols) {
          if (inner !== undefined && /<(?:v|t|f)\b/i.test(inner)) {
            rowHasOverflowValue = true;
            hasOverflowCols = true;
          }
          continue;
        }
        if (inner === undefined) {
          rowCells[colIdx] = '';
          continue;
        }
        const type = typeMatch?.[1] ?? 'n';
        if (/<f\b/i.test(inner)) hasFormulas = true;
        let val = '';
        if (type === 's') {
          const v = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner)?.[1];
          val = v !== undefined ? sharedStrings[Number(v)] ?? '' : '';
        } else if (type === 'inlineStr') {
          const parts: string[] = [];
          const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
          let tm: RegExpExecArray | null;
          while ((tm = tRegex.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]));
          val = parts.join('');
        } else if (type === 'b') {
          const v = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner)?.[1];
          val = v === '1' ? 'true' : 'false';
        } else {
          const v = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner)?.[1];
          if (v === undefined && /<f\b/i.test(inner)) hasUncachedFormula = true;
          val = v !== undefined ? decodeXmlEntities(v) : '';
        }
        rowCells[colIdx] = val;
      }
      if (rowCells.some(c => c !== undefined && c !== '') || rowHasOverflowValue) {
        if (rawGrid.length === 0) rawGrid.push(Array.from(rowCells, c => c ?? ''));
        else {
          totalSheetDataRows++;
          if (rawGrid.length <= ZIP_LIMITS.maxTableRows) rawGrid.push(Array.from(rowCells, c => c ?? ''));
        }
      }
    }
    if (!rawGrid.length) continue;
    const width = Math.min(ZIP_LIMITS.maxTableCols, Math.max(1, ...rawGrid.map(r => r.length)));
    const headers = Array.from({ length: width }, (_, i) => rawGrid[0][i] || `col_${i + 1}`);
    const maxRowsForSheet = Math.max(0, Math.min(ZIP_LIMITS.maxTableRows, Math.floor(totalCellsBudget / Math.max(1, width))));
    const truncated = totalSheetDataRows > maxRowsForSheet || hasOverflowCols;
    const dataRows = rawGrid.slice(1, 1 + maxRowsForSheet).map(r => headers.map((_, i) => inferTypedCell(r[i] ?? '')));
    totalCellsBudget -= dataRows.length * width;
    const formulaNote = hasUncachedFormula
      ? '部分公式单元格缺少缓存值（已按空值处理）'
      : hasFormulas ? '公式单元格读取自文件内保存的缓存计算值' : undefined;
    const schema = buildTableSchema(sheet.name, headers, dataRows, truncated, formulaNote, totalSheetDataRows);
    tables.push({ schema, rows: dataRows });

    const previewLines = [
      `## Sheet: ${sheet.name} (${schema.rowCount} 行 × ${schema.columns.length} 列)`,
      `| ${schema.columns.map(c => c.name.replace(/\|/g, '\\|')).join(' | ')} |`,
      `| ${schema.columns.map(() => '---').join(' | ')} |`,
      ...dataRows.slice(0, 50).map(r => `| ${r.map(v => (v === null ? '' : String(v)).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ')} |`),
      ...(dataRows.length > 50 ? [`…（共 ${schema.rowCount} 行，完整分析请使用 workspace_query_table）`] : []),
    ];
    const sheetText = previewLines.join('\n');
    textParts.push(sheetText);
    sections.push({ sectionId: `sheet:${sIdx + 1}`, title: sheet.name, level: 1, path: [sheet.name], text: sheetText });
  }

  const fullText = textParts.join('\n\n').trim();
  return {
    text: fullText,
    sections,
    tables,
    outline: {
      format: 'xlsx', kind: 'tables', totalTokens: estimateTokens(fullText),
      tables: tables.map(t => t.schema),
      sections: sections.map(s => ({ sectionId: s.sectionId, title: s.title, level: 1, tokens: estimateTokens(s.text) })),
      summary: `XLSX 工作簿 · ${tables.length} 个工作表：${tables.map(t => `${t.schema.sheet}(${t.schema.rowCount}行)`).join('、')}`,
    },
  };
}

/** Parse PPTX (PowerPoint) in true presentation order with relationship-linked speaker notes. */
export function parsePptx(bytes: Uint8Array, maxBytes = ZIP_LIMITS.maxTotalBytes): ParsedStructuredContent {
  const files = readZipEntries(bytes, maxBytes);
  const resolveRelPath = (baseDir: string, target: string): string => {
    const clean = target.replace(/\\/g, '/');
    if (clean.startsWith('/')) return clean.slice(1);
    const parts = `${baseDir}/${clean}`.split('/').filter(Boolean);
    const out: string[] = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return out.join('/');
  };

  // Resolve true slide ordering from `ppt/presentation.xml` + `ppt/_rels/presentation.xml.rels`.
  let slideKeys: string[] = [];
  const presXml = xmlUtf8(files, 'ppt/presentation.xml');
  const presRelsXml = xmlUtf8(files, 'ppt/_rels/presentation.xml.rels');
  if (presXml && presRelsXml) {
    const relMap = new Map<string, string>();
    const relRegex = /<Relationship\b[^>]*>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = relRegex.exec(presRelsXml)) !== null) {
      const idMatch = /\bId="([^"]+)"/i.exec(rm[0]);
      const targetMatch = /\bTarget="([^"]+)"/i.exec(rm[0]);
      if (idMatch && targetMatch) relMap.set(idMatch[1], resolveRelPath('ppt', targetMatch[1]));
    }
    const sldIdRegex = /<p:sldId\b[^>]*r:id="([^"]+)"/gi;
    let sm: RegExpExecArray | null;
    while ((sm = sldIdRegex.exec(presXml)) !== null) {
      const target = relMap.get(sm[1]);
      if (target && files.has(target)) slideKeys.push(target);
    }
  }
  if (!slideKeys.length) {
    slideKeys = [...files.keys()]
      .filter(k => /^ppt\/slides\/slide(\d+)\.xml$/i.test(k))
      .sort((a, b) => Number(/slide(\d+)\.xml$/i.exec(a)![1]) - Number(/slide(\d+)\.xml$/i.exec(b)![1]));
  }
  if (!slideKeys.length) throw new Error('无效的 PPTX 文件（未找到幻灯片内容）。');

  const sections: NonNullable<ParsedStructuredContent['sections']> = [];
  const flatNodes: SourceOutlineNode[] = [];
  const parts: string[] = [];

  for (let i = 0; i < slideKeys.length; i++) {
    const slideKey = slideKeys[i];
    const slideNum = i + 1;
    const xml = xmlUtf8(files, slideKey) ?? '';
    const texts: string[] = [];
    const pRegex = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
    let pm: RegExpExecArray | null;
    while ((pm = pRegex.exec(xml)) !== null) {
      const runs: string[] = [];
      const tRegex = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tRegex.exec(pm[1])) !== null) runs.push(decodeXmlEntities(tm[1]));
      const line = runs.join('').trim();
      if (line) texts.push(line);
    }
    if (!texts.length) {
      const tRegex = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tRegex.exec(xml)) !== null) {
        const line = decodeXmlEntities(tm[1]).trim();
        if (line) texts.push(line);
      }
    }
    // Locate speaker notes via `ppt/slides/_rels/<slide>.rels` (falling back to slide filename number only when rels absent).
    let notesKey: string | undefined;
    const slash = slideKey.lastIndexOf('/');
    const slideDir = slash >= 0 ? slideKey.slice(0, slash) : 'ppt/slides';
    const slideFile = slash >= 0 ? slideKey.slice(slash + 1) : slideKey;
    const slideRelsXml = xmlUtf8(files, `${slideDir}/_rels/${slideFile}.rels`);
    if (slideRelsXml) {
      const relRegex = /<Relationship\b[^>]*>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = relRegex.exec(slideRelsXml)) !== null) {
        if (!/notesSlide/i.test(rm[0])) continue;
        const targetMatch = /\bTarget="([^"]+)"/i.exec(rm[0]);
        if (targetMatch) { notesKey = resolveRelPath(slideDir, targetMatch[1]); break; }
      }
    } else {
      const fileNum = /slide(\d+)\.xml$/i.exec(slideFile)?.[1];
      notesKey = fileNum ? `ppt/notesSlides/notesSlide${fileNum}.xml` : `ppt/notesSlides/notesSlide${slideNum}.xml`;
    }
    const notesXml = notesKey ? xmlUtf8(files, notesKey) : undefined;
    const notes: string[] = [];
    if (notesXml) {
      const tRegex = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tRegex.exec(notesXml)) !== null) {
        const s = decodeXmlEntities(tm[1]).trim();
        if (s && s !== String(slideNum)) notes.push(s);
      }
    }
    const title = texts[0]?.slice(0, 120) || `第 ${slideNum} 页`;
    const body = [`## 幻灯片 ${slideNum}：${title}`, ...texts.slice(1), ...(notes.length ? [`[演讲备注] ${notes.join(' ')}`] : [])].join('\n');
    const sectionId = `slide:${slideNum}`;
    parts.push(body);
    sections.push({ sectionId, title: `P${slideNum} ${title}`, level: 1, path: [`P${slideNum} ${title}`], text: body, page: slideNum });
    flatNodes.push({ sectionId, title: `P${slideNum} ${title}`, level: 1, tokens: estimateTokens(body), startPage: slideNum, endPage: slideNum });
  }
  const fullText = parts.join('\n\n').trim();
  return {
    text: fullText,
    slides: slideKeys.length,
    sections,
    outline: {
      format: 'pptx', kind: 'sections', totalTokens: estimateTokens(fullText), totalPages: slideKeys.length,
      sections: flatNodes, summary: `PPTX 演示文稿 · 共 ${slideKeys.length} 页幻灯片`,
    },
  };
}

/** Parse EPUB following container.xml -> OPF spine order into chapter sections. */
export function parseEpub(bytes: Uint8Array, maxBytes = ZIP_LIMITS.maxTotalBytes): ParsedStructuredContent {
  const files = readZipEntries(bytes, maxBytes);
  const container = xmlUtf8(files, 'META-INF/container.xml');
  if (!container) throw new Error('无效的 EPUB 文件（缺少 META-INF/container.xml）。');
  const opfPath = /full-path="([^"]+)"/i.exec(container)?.[1];
  if (!opfPath) throw new Error('EPUB 缺少 OPF 入口路径。');
  const opfXml = xmlUtf8(files, opfPath);
  if (!opfXml) throw new Error('EPUB 缺少 OPF 清单文件。');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  const manifest = new Map<string, string>();
  const itemRegex = /<item\b[^>]*id="([^"]+)"[^>]*href="([^"]+)"/gi;
  let im: RegExpExecArray | null;
  while ((im = itemRegex.exec(opfXml)) !== null) {
    manifest.set(im[1], decodeURIComponent(im[2]));
  }
  const spineIds: string[] = [];
  const itemrefRegex = /<itemref\b[^>]*idref="([^"]+)"/gi;
  let ir: RegExpExecArray | null;
  while ((ir = itemrefRegex.exec(opfXml)) !== null) spineIds.push(ir[1]);

  const sections: NonNullable<ParsedStructuredContent['sections']> = [];
  const flatNodes: SourceOutlineNode[] = [];
  const parts: string[] = [];

  for (let i = 0; i < spineIds.length && sections.length < ZIP_LIMITS.maxOutlineNodes; i++) {
    const href = manifest.get(spineIds[i]);
    if (!href) continue;
    const fullKey = `${opfDir}${href}`.replace(/^\//, '');
    const rawBytes = files.get(fullKey) ?? files.get(href);
    if (!rawBytes) continue;
    const html = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
    const titleMatch = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(html) ?? /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = (titleMatch ? stripTagsToText(titleMatch[1]) : `章节 ${sections.length + 1}`).slice(0, 120) || `章节 ${sections.length + 1}`;
    const text = stripTagsToText(html);
    if (!text) continue;
    const sectionId = `ch:${sections.length + 1}`;
    parts.push(`## ${title}\n\n${text}`);
    sections.push({ sectionId, title, level: 1, path: [title], text });
    flatNodes.push({ sectionId, title, level: 1, tokens: estimateTokens(text) });
  }
  const fullText = parts.join('\n\n').trim();
  return {
    text: fullText,
    sections,
    outline: {
      format: 'epub', kind: 'sections', totalTokens: estimateTokens(fullText),
      sections: flatNodes, summary: `EPUB 电子书 · 共 ${sections.length} 章`,
    },
  };
}

export function buildPlainTextOutline(text: string, format: SourceFormat): Omit<SourceOutline, 'versionKey'> {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return {
    format,
    kind: 'sections',
    totalTokens: estimateTokens(text),
    totalLines: lines.length,
    sections: [],
    summary: `${format.toUpperCase()} 文本 · 共 ${lines.length} 行，约 ${estimateTokens(text)} tokens`,
  };
}
