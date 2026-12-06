import type { CanvasRegexInput, CanvasRegexMatch } from './tableQueryWorker';
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { OpaqueTableResult, StructuredTableQuery } from '../sources';
import type { StoredTableData } from './coldStore';
import { DomainError } from './errors';
import type {
  RegexSearchWorkerInput,
  RegexSearchWorkerMatch,
  RegexSearchWorkerResponse,
  TableQueryWorkerError,
  TableQueryWorkerInput,
  TableQueryWorkerResponse,
} from './tableQueryWorker';

export interface TableQueryRunOptions {
  timeoutMs?: number;
  maxRowsOut?: number;
  versionKey?: string;
  signal?: AbortSignal;
}

function resolveTableQueryWorker(): string | undefined {
  const candidates = [
    path.join(__dirname, 'table-query-worker.cjs'),
    path.resolve(process.cwd(), 'dist-ai', 'table-query-worker.cjs'),
  ];
  return candidates.find(candidate => existsSync(candidate));
}

function runInSandboxChild<T>(
  payload: TableQueryWorkerInput | RegexSearchWorkerInput | CanvasRegexInput,
  timeoutMs: number,
  timeoutMessage: string,
  timeoutCode: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new DomainError('隔离计算已中断', 'SANDBOX_ABORTED', 499);
  const workerEntry = resolveTableQueryWorker();
  if (!workerEntry) {
    throw new DomainError('隔离沙箱子进程入口（table-query-worker.cjs）缺失，拒绝回退至主进程执行', 'TABLE_SANDBOX_UNAVAILABLE', 500);
  }
  return new Promise<T>((resolve, reject) => {
    const child = fork(workerEntry, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      execArgv: ['--max-old-space-size=128'],
      env: { ...process.env, QIXUE_TABLE_QUERY_CHILD: '1' },
    });
    let settled = false;
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk).slice(0, 500); });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const killAndReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
      reject(err);
    };
    const onAbort = () => killAndReject(new DomainError('隔离计算已中断', 'SANDBOX_ABORTED', 499));
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killAndReject(new DomainError(timeoutMessage, timeoutCode, 408));
    }, timeoutMs);
    timer.unref();

    child.on('message', (msg: TableQueryWorkerResponse | RegexSearchWorkerResponse | TableQueryWorkerError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (msg.ok) resolve(msg as unknown as T);
      else reject(new DomainError(msg.message, msg.code, 400));
    });
    child.on('error', err => killAndReject(new DomainError(`隔离沙箱子进程启动失败：${err.message}`, 'TABLE_QUERY_ERROR', 500)));
    child.on('exit', (code, sig) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new DomainError(
          sig ? `隔离沙箱子进程被终止 (${sig})` : `隔离沙箱子进程异常退出 (${code})${stderr ? `: ${stderr}` : ''}`,
          'TABLE_QUERY_ERROR',
          500,
        ));
      }
    });

    child.send(payload);
  });
}

/**
 * Execute a structured table query inside a short-lived killable child process (`SIGKILL` on timeout),
 * completely isolated from the main-process SQLite WAL connection. Never falls back to in-process execution.
 */
export async function runIsolatedTableQuery(
  table: StoredTableData,
  query: StructuredTableQuery,
  options: TableQueryRunOptions = {},
): Promise<OpaqueTableResult> {
  const timeoutMs = Math.max(200, Math.min(10_000, options.timeoutMs ?? 2000));
  const maxRowsOut = options.maxRowsOut ?? 100;
  const resp = await runInSandboxChild<TableQueryWorkerResponse>(
    { mode: 'table', versionKey: options.versionKey, table, query, maxRowsOut },
    timeoutMs,
    `表格查询超过 ${timeoutMs}ms 安全时限并已强行终止，请缩小筛选范围`,
    'TABLE_QUERY_TIMEOUT',
    options.signal,
  );
  return resp.result;
}

/**
 * Execute a user/model-supplied regex search inside a killable isolated child process (`SIGKILL` on timeout),
 * preventing catastrophic ReDoS backtracking from ever blocking the main event loop or SQLite writer.
 */
export async function runIsolatedRegexSearch(
  pattern: string,
  chunks: RegexSearchWorkerInput['chunks'],
  limit: number,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RegexSearchWorkerMatch[]> {
  const timeoutMs = Math.max(200, Math.min(5_000, options.timeoutMs ?? 1500));
  const resp = await runInSandboxChild<RegexSearchWorkerResponse>(
    { mode: 'regex_search', pattern, chunks, limit },
    timeoutMs,
    `正则检索超过 ${timeoutMs}ms 安全时限并已强行终止（可能存在回溯爆炸），请简化表达式或改用普通关键词检索`,
    'REGEX_TIMEOUT',
    options.signal,
  );
  return resp.matches;
}

export async function canvasRegex(input:Omit<CanvasRegexInput,'mode'>,signal?:AbortSignal) {
  const result=await runInSandboxChild<{ok:true;matches:CanvasRegexMatch[]}>(
    {mode:'canvas_regex',...input},1800,'正则检索超时，请缩小范围或简化表达式','REGEX_TIMEOUT',signal);
  return result.matches;
}
