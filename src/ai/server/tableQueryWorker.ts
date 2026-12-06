import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { normalizeTableColumnNames, type OpaqueTableResult, type StructuredTableQuery } from '../sources';
import type { StoredTableData } from './coldStore';

export interface TableQueryWorkerInput {
  mode?: 'table';
  versionKey?: string;
  table: StoredTableData;
  query: StructuredTableQuery;
  maxRowsOut?: number;
}

export interface RegexSearchWorkerInput {
  mode: 'regex_search';
  pattern: string;
  chunks: Array<{ artifactId: string; version: number; versionKey?: string; chunkId: string; ordinal: number; text: string }>;
  limit: number;
}

export interface CanvasRegexInput {
  mode:'canvas_regex'; pattern:string; flags:string; exact?:boolean; all:boolean;
  fields:string[]; maxMatches:number;
}
export interface CanvasRegexMatch { index:number; start:number; end:number; groups:(string|null)[] }
export function matchCanvasFields(input:CanvasRegexInput):CanvasRegexMatch[] {
  let expression:RegExp;
  try { expression=new RegExp(input.exact?'^(?:'+input.pattern+')$':input.pattern,input.flags+'gu'); }
  catch { throw Object.assign(new Error('正则表达式无效'),{code:'INVALID_REGEX'}); }
  const matches:CanvasRegexMatch[]=[];
  for(const [index,value] of input.fields.entries()) {
    for(const hit of value.matchAll(expression)) {
      matches.push({index,start:hit.index!,end:hit.index!+hit[0].length,groups:input.all?hit.slice(1,100).map(x=>x??null):[]});
      if(matches.length>=input.maxMatches)return matches;
      if(!input.all)break;
    }
  }
  return matches;
}

export interface RegexSearchWorkerMatch {
  artifactId: string;
  version: number;
  versionKey?: string;
  chunkId: string;
  ordinal: number;
  firstMatch: number;
}

export interface TableQueryWorkerResponse {
  ok: true;
  result: OpaqueTableResult;
}

export interface RegexSearchWorkerResponse {
  ok: true;
  matches: RegexSearchWorkerMatch[];
}

export interface TableQueryWorkerError {
  ok: false;
  code: string;
  message: string;
}

const ALLOWED_FUNCTIONS = new Set(['count', 'sum', 'avg', 'min', 'max', 'lower', 'upper', 'length', 'coalesce', 'typeof', 'like']);
const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Compile and execute a structured query inside a completely isolated `:memory:` SQLite DB
 * with `PRAGMA query_only = ON`, `allowExtension: false`, and mandatory `setAuthorizer` whitelist.
 */
export function executeStructuredTableQuery(input: TableQueryWorkerInput): OpaqueTableResult {
  const { table, query } = input;
  const maxRowsOut = Math.max(1, Math.min(200, input.maxRowsOut ?? 100));
  const columns = normalizeTableColumnNames(table.schema.columns);
  const sourceRowCount = table.schema.rowCount ?? table.rows.length;
  const sourceTruncated = Boolean(table.schema.truncated || sourceRowCount > table.rows.length);
  if (!columns.length) {
    return {
      kind: 'table_query_result',
      sheet: table.schema.sheet,
      ...(input.versionKey ? { queriedVersionKey: input.versionKey } : {}),
      totalRowsScanned: 0,
      sourceRowCount,
      matchedRows: 0,
      truncated: false,
      sourceTruncated,
      columns: [],
      opaqueRows: [],
    };
  }
  const colSpecs = columns.map((col, idx) => ({ col, sqlName: `_c${idx}` }));
  const colMap = new Map<string, { col: typeof columns[number]; sqlName: string }>();
  for (const spec of colSpecs) {
    if (!colMap.has(spec.col.name)) colMap.set(spec.col.name, spec);
  }
  const requireColumn = (name: string) => {
    const found = colMap.get(name);
    if (!found) throw Object.assign(new Error(`列名不存在：${name}。可用列：${columns.map(c => c.name).slice(0, 20).join('、')}`), { code: 'INVALID_ARGUMENT' });
    return found;
  };

  const db = new DatabaseSync(':memory:', { allowExtension: false, defensive: true });
  try {
    // Use guaranteed-unique positional SQLite column identifiers (`_c0`, `_c1`, ...) so case-insensitive
    // or pre-existing duplicate display headers (e.g. `ID,id` or `A,A_2,A_2`) never fail CREATE TABLE.
    const colDefs = colSpecs.map(({ col, sqlName }) =>
      `${quoteIdent(sqlName)} ${col.type === 'integer' || col.type === 'boolean' ? 'INTEGER' : col.type === 'number' ? 'REAL' : 'TEXT'}`,
    ).join(', ');
    db.exec(`CREATE TABLE t (${colDefs});`);
    const placeholders = columns.map(() => '?').join(',');
    const insert = db.prepare(`INSERT INTO t VALUES (${placeholders})`);
    db.exec('BEGIN');
    for (const row of table.rows) {
      const bound = columns.map((col, idx) => {
        const val = row[idx];
        if (val === undefined || val === null) return null;
        if (col.type === 'boolean' || typeof val === 'boolean') {
          if (typeof val === 'boolean') return val ? 1 : 0;
          if (val === 'true' || val === 1) return 1;
          if (val === 'false' || val === 0) return 0;
          return null;
        }
        return val;
      });
      insert.run(...bound);
    }
    db.exec('COMMIT');

    // Lock down the isolated database strictly to read-only SELECT queries. Mandatory authorizer!
    db.exec('PRAGMA query_only = ON;');
    const auth = sqliteConstants;
    if (typeof db.setAuthorizer !== 'function' || !auth) {
      throw Object.assign(new Error('SQLite 授权沙箱不可用，已拒绝执行表格查询'), { code: 'TABLE_SANDBOX_UNAVAILABLE' });
    }
    db.setAuthorizer((action, arg1, arg2) => {
      if (action === auth.SQLITE_SELECT) return auth.SQLITE_OK;
      if (action === auth.SQLITE_READ && arg1 === 't') return auth.SQLITE_OK;
      if (action === auth.SQLITE_FUNCTION && arg2 && ALLOWED_FUNCTIONS.has(arg2.toLowerCase())) return auth.SQLITE_OK;
      return auth.SQLITE_DENY;
    });

    // Build WHERE clause strictly from whitelisted columns & bound parameters.
    const whereClauses: string[] = [];
    const params: Array<string | number | null> = [];
    for (const pred of query.where ?? []) {
      const spec = requireColumn(pred.column);
      const colSql = quoteIdent(spec.sqlName);
      const val = typeof pred.value === 'boolean' ? (pred.value ? 1 : 0) : (pred.value ?? null);
      switch (pred.op) {
        case 'eq':
          if (val === null) whereClauses.push(`${colSql} IS NULL`);
          else { whereClauses.push(`${colSql} = ?`); params.push(val); }
          break;
        case 'neq':
          if (val === null) whereClauses.push(`${colSql} IS NOT NULL`);
          else { whereClauses.push(`${colSql} != ?`); params.push(val); }
          break;
        case 'gt': whereClauses.push(`${colSql} > ?`); params.push(val); break;
        case 'gte': whereClauses.push(`${colSql} >= ?`); params.push(val); break;
        case 'lt': whereClauses.push(`${colSql} < ?`); params.push(val); break;
        case 'lte': whereClauses.push(`${colSql} <= ?`); params.push(val); break;
        case 'contains':
          whereClauses.push(`LOWER(CAST(${colSql} AS TEXT)) LIKE ? ESCAPE '\\'`);
          params.push(`%${String(val ?? '').toLowerCase().replace(/[\\%_]/g, m => '\\' + m)}%`);
          break;
        case 'starts_with':
          whereClauses.push(`LOWER(CAST(${colSql} AS TEXT)) LIKE ? ESCAPE '\\'`);
          params.push(`${String(val ?? '').toLowerCase().replace(/[\\%_]/g, m => '\\' + m)}%`);
          break;
        case 'is_null': whereClauses.push(`${colSql} IS NULL`); break;
        case 'not_null': whereClauses.push(`${colSql} IS NOT NULL`); break;
        default: throw Object.assign(new Error(`不支持的筛选运算符：${String(pred.op)}`), { code: 'INVALID_ARGUMENT' });
      }
    }
    const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(' AND ')}` : '';

    // Build SELECT / GROUP BY / AGGREGATES using unique positional internal aliases (`__c0`, `__c1`, ...)
    // so identical group/aggregate display names never collide or overwrite each other!
    const groupCols = (query.groupBy ?? []).map(name => requireColumn(name));
    const aggregates = query.aggregates ?? [];
    const outColumns: Array<{ name: string; type: string }> = [];
    const selectExprs: string[] = [];
    const orderTargetByName = new Map<string, string>();

    const pushProjection = (sqlExpr: string, displayName: string, type: string) => {
      const internalAlias = `__c${selectExprs.length}`;
      selectExprs.push(`${sqlExpr} AS ${internalAlias}`);
      outColumns.push({ name: displayName, type });
      orderTargetByName.set(displayName, internalAlias);
    };

    if (groupCols.length || aggregates.length) {
      for (const spec of groupCols) {
        pushProjection(quoteIdent(spec.sqlName), spec.col.name, spec.col.type);
      }
      for (const agg of aggregates) {
        const alias = String(agg.alias || `${agg.fn}_${agg.column ?? 'all'}`).slice(0, 80);
        if (agg.fn === 'count') {
          const expr = agg.column ? `COUNT(${quoteIdent(requireColumn(agg.column).sqlName)})` : 'COUNT(*)';
          pushProjection(expr, alias, 'integer');
        } else {
          if (!agg.column) throw Object.assign(new Error(`聚合函数 ${agg.fn} 需要指定 column`), { code: 'INVALID_ARGUMENT' });
          const spec = requireColumn(agg.column);
          const fnUpper = agg.fn.toUpperCase();
          if (!['SUM', 'AVG', 'MIN', 'MAX'].includes(fnUpper)) throw Object.assign(new Error(`不支持的聚合函数：${agg.fn}`), { code: 'INVALID_ARGUMENT' });
          pushProjection(`${fnUpper}(${quoteIdent(spec.sqlName)})`, alias, fnUpper === 'AVG' || fnUpper === 'SUM' ? 'number' : spec.col.type);
        }
      }
    } else {
      const selected = query.select?.length ? query.select.map(requireColumn) : colSpecs;
      for (const spec of selected) {
        pushProjection(quoteIdent(spec.sqlName), spec.col.name, spec.col.type);
      }
    }

    const groupSql = groupCols.length ? ` GROUP BY ${groupCols.map(c => quoteIdent(c.sqlName)).join(', ')}` : '';
    const orderClauses: string[] = [];
    for (const ord of query.orderBy ?? []) {
      const matchedSpec = colMap.get(ord.column);
      const target = orderTargetByName.get(ord.column) ?? (matchedSpec ? quoteIdent(matchedSpec.sqlName) : undefined);
      if (!target) {
        throw Object.assign(new Error(`排序列不存在：${ord.column}`), { code: 'INVALID_ARGUMENT' });
      }
      const dir = ord.direction?.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
      orderClauses.push(`${target} ${dir}`);
    }
    const orderSql = orderClauses.length ? ` ORDER BY ${orderClauses.join(', ')}` : '';

    const limit = Math.max(1, Math.min(maxRowsOut, Number.isSafeInteger(query.limit) && (query.limit as number) > 0 ? (query.limit as number) : 50));
    const offset = Number.isSafeInteger(query.offset) && (query.offset as number) >= 0 ? (query.offset as number) : 0;

    // Count total matched rows (or groups); ungrouped aggregates always produce 1 row and take no WHERE params.
    const countSql = groupCols.length
      ? `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM t${whereSql}${groupSql})`
      : `SELECT COUNT(*) AS cnt FROM t${whereSql}`;
    const countRow = !groupCols.length && aggregates.length
      ? { cnt: 1 }
      : db.prepare(countSql).get(...params);
    const matchedRows = Number(countRow?.cnt ?? 0);

    const dataSql = `SELECT ${selectExprs.join(', ')} FROM t${whereSql}${groupSql}${orderSql} LIMIT ? OFFSET ?`;
    const rows = db.prepare(dataSql).all(...params, limit, offset);
    const opaqueRows: Array<Array<string | number | boolean | null>> = rows.map(row =>
      outColumns.map((col, idx) => {
        const val = row[`__c${idx}`];
        if (val === undefined || val === null) return null;
        if (col.type === 'boolean') {
          if (val === 0 || val === '0' || val === '0.0') return false;
          if (val === 1 || val === '1' || val === '1.0') return true;
        }
        if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') return val;
        return String(val);
      }),
    );

    const outputTruncated = offset + opaqueRows.length < matchedRows;
    const isAggregate = groupCols.length > 0 || aggregates.length > 0;
    return {
      kind: 'table_query_result',
      sheet: table.schema.sheet,
      ...(input.versionKey ? { queriedVersionKey: input.versionKey } : {}),
      totalRowsScanned: table.rows.length,
      sourceRowCount,
      matchedRows,
      truncated: outputTruncated || sourceTruncated,
      sourceTruncated,
      ...(sourceTruncated && isAggregate ? { partialTableAggregate: true } : {}),
      ...(sourceTruncated ? {
        truncationNotice: `原始工作表共 ${sourceRowCount} 行，当前沙箱仅加载前 ${table.rows.length} 行，本次查询/聚合仅覆盖已加载子集，不代表全表统计。`,
      } : {}),
      columns: outColumns,
      opaqueRows,
    };
  } finally {
    db.close();
  }
}

export function executeRegexSearch(input: RegexSearchWorkerInput): RegexSearchWorkerMatch[] {
  if (input.pattern.length > 200) throw Object.assign(new Error('正则表达式长度超出安全上限。'), { code: 'INVALID_ARGUMENT' });
  let compiled: RegExp;
  try { compiled = new RegExp(input.pattern, 'iu'); }
  catch { throw Object.assign(new Error('正则表达式语法无效。'), { code: 'INVALID_ARGUMENT' }); }
  const matches: RegexSearchWorkerMatch[] = [];
  for (const chunk of input.chunks) {
    const m = compiled.exec(chunk.text);
    if (m) {
      matches.push({
        artifactId: chunk.artifactId,
        version: chunk.version,
        versionKey: chunk.versionKey,
        chunkId: chunk.chunkId,
        ordinal: chunk.ordinal,
        firstMatch: m.index,
      });
      if (matches.length >= input.limit) break;
    }
  }
  return matches;
}

// Subprocess IPC entry point when forked as `table-query-worker.cjs`.
if (typeof process.send === 'function' && process.env.QIXUE_TABLE_QUERY_CHILD === '1') {
  process.on('message', (msg: TableQueryWorkerInput | RegexSearchWorkerInput | CanvasRegexInput) => {
    try {
      if(msg.mode==='canvas_regex'){
        process.send!({ok:true,matches:matchCanvasFields(msg)},()=>process.exit(0));
      }else if (msg.mode === 'regex_search') {
        const matches = executeRegexSearch(msg);
        process.send!({ ok: true, matches } satisfies RegexSearchWorkerResponse, () => process.exit(0));
      } else {
        const result = executeStructuredTableQuery(msg);
        process.send!({ ok: true, result } satisfies TableQueryWorkerResponse, () => process.exit(0));
      }
    } catch (err) {
      const code = (err as { code?: string })?.code ?? 'TABLE_QUERY_ERROR';
      const message = err instanceof Error ? err.message : String(err);
      process.send!({ ok: false, code, message } satisfies TableQueryWorkerError, () => process.exit(0));
    }
  });
}
