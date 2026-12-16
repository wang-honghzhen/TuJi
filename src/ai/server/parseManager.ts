import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { attachmentLimits } from '../attachments';
import type { Artifact } from '../domain';
import { makeVersionKey, type SourceMetrics } from '../sources';
import { estimateTokens } from '../tokens';
import { parseArtifactRich, type ParseArtifactOptions, type ParseProgress, type RichParseResult } from './artifacts';
import type { ParseJobRecord } from './coldStore';
import { DomainError } from './errors';
import type { ParseWorkerMessage, ParseWorkerRequest } from './parseWorker';
import { now, type Repository } from './repository';

interface ActiveJob {
  job: ParseJobRecord;
  controller: AbortController;
  worker?: Worker;
  promise: Promise<void>;
}

/**
 * Main-thread single-writer coordinator for background source parsing.
 * - Spawns bounded worker_threads (`parse-worker.cjs`) when bundled, or falls back cleanly
 *   to in-process async parsing during unbundled tests/dev.
 * - Workers NEVER open SQLite; all cold-store writes and state projections commit atomically
 *   through `repo.transaction` on the main thread.
 */
export class ParseManager {
  private readonly active = new Map<string, ActiveJob>();
  private readonly queue: ParseJobRecord[] = [];
  private readonly maxConcurrent: number;
  private disposed = false;
  private pumping = false;

  constructor(
    private readonly repo: Repository,
    private readonly artifactDirectory: string,
    private readonly ocr?: ParseArtifactOptions['ocr'],
    maxConcurrent = 2,
  ) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  private resolveWorkerEntry(): string | undefined {
    const candidates = [
      path.join(__dirname, 'parse-worker.cjs'),
      path.resolve(process.cwd(), 'dist-ai', 'parse-worker.cjs'),
    ];
    return candidates.find(candidate => existsSync(candidate));
  }

  /** Clean abandoned upload intents + upload holds and re-enqueue incomplete parse jobs after a crash/restart. */
  async recoverPendingJobs(): Promise<void> {
    if (this.disposed) return;
    const intents = this.repo.cold.listUploadIntents();
    for (const intent of intents) {
      let removed = true;
      try { await fs.rm(intent.tempPath, { force: true }); } catch { removed = false; }
      this.repo.transaction(() => {
        this.repo.cold.removeHolds('upload_intent', intent.intentId);
        if (removed) this.repo.cold.clearUploadIntent(intent.intentId);
        if (intent.sourceHash) {
          const prev = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
          const list = [...new Set([...(prev ? JSON.parse(String(prev.body)) as string[] : []), intent.sourceHash])];
          this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(list));
        }
      });
    }
    const pending = this.repo.cold.listPendingParseJobs();
    for (const job of pending) {
      const source = this.repo.cold.listCanvasSources(job.canvasId, true).find(s => s.id === job.sourceId);
      if (!source || source.lifecycle === 'deleted' || source.currentParseGeneration !== job.parseGeneration) {
        this.repo.transaction(() => {
          this.repo.cold.updateParseJobStatus(job.jobId, 'cancelled', '资料已删除或已被新解析替代');
        });
        continue;
      }
      this.enqueue(job);
    }
  }

  enqueue(job: ParseJobRecord): void {
    this.repo.afterCommit(() => {
      if (this.disposed || this.active.has(job.jobId) || this.queue.some(q => q.jobId === job.jobId)) return;
      this.queue.push(job);
      this.pump();
    });
  }

  hasActiveJobForHash(sourceHash: string): boolean {
    for (const entry of this.active.values()) if (entry.job.sourceHash === sourceHash) return true;
    return this.queue.some(q => q.sourceHash === sourceHash);
  }

  hasActiveJobForWorkspace(workspaceId: string): boolean {
    for (const entry of this.active.values()) if (entry.job.workspaceId === workspaceId) return true;
    return this.queue.some(q => q.workspaceId === workspaceId);
  }

  migrateInMemoryJobWorkspace(sourceId: string, workspaceId: string): void {
    for (const queued of this.queue) {
      if (queued.sourceId === sourceId) queued.workspaceId = workspaceId;
    }
    for (const entry of this.active.values()) {
      if (entry.job.sourceId === sourceId) entry.job.workspaceId = workspaceId;
    }
  }

  migrateJobWorkspace(sourceId: string, workspaceId: string): void {
    this.repo.transaction(() => this.repo.cold.migrateParseJobWorkspace(sourceId, workspaceId));
    this.repo.afterCommit(() => this.migrateInMemoryJobWorkspace(sourceId, workspaceId));
  }

  cancelJob(jobId: string, ownerWorkspaceId?: string): boolean {
    const qIdx = this.queue.findIndex(q => q.jobId === jobId);
    if (qIdx >= 0) {
      const queued = this.queue[qIdx];
      if (ownerWorkspaceId !== undefined && queued.workspaceId !== ownerWorkspaceId) {
        throw new DomainError('资料任务不属于当前工作区', 'OUT_OF_SCOPE', 403);
      }
      // Commit durable cancellation BEFORE removing from the in-memory queue so DB failure cannot orphan the row.
      this.publishFailure(queued, '用户已取消解析，可重试', true);
      this.repo.afterCommit(() => {
        const liveIdx = this.queue.findIndex(q => q.jobId === jobId);
        if (liveIdx >= 0) this.queue.splice(liveIdx, 1);
      });
      return true;
    }
    const running = this.active.get(jobId);
    if (!running) return false;
    if (ownerWorkspaceId !== undefined && running.job.workspaceId !== ownerWorkspaceId) {
      throw new DomainError('资料任务不属于当前工作区', 'OUT_OF_SCOPE', 403);
    }
    this.repo.afterCommit(() => {
      running.controller.abort();
      running.worker?.postMessage({ type: 'cancel', jobId });
    });
    return true;
  }

  cancelWorkspaceJobs(workspaceId: string) {
    const queued = new Set(this.queue.filter(job => job.workspaceId === workspaceId));
    const matching = [...this.active.values()].filter(entry => entry.job.workspaceId === workspaceId);
    const jobs = [...queued, ...matching.map(entry => entry.job)];
    this.repo.transaction(() => {
      for (const job of jobs) this.repo.cold.updateParseJobStatus(job.jobId, 'cancelled', '会话已关闭');
    });
    this.repo.afterCommit(() => {
      for (let i = this.queue.length - 1; i >= 0; i--) if (queued.has(this.queue[i])) this.queue.splice(i, 1);
      for (const entry of matching) {
        entry.job.status = 'cancelled';
        entry.controller.abort();
        entry.worker?.postMessage({ type: 'cancel', jobId: entry.job.jobId });
      }
    });
    return { hashes: [...new Set(jobs.map(job => job.sourceHash))], settled: Promise.allSettled(matching.map(entry => entry.promise)) };
  }

  /** Wait until all currently queued & active parse jobs settle (helpful for tests & graceful drain). */
  async waitIdle(): Promise<void> {
    while (this.active.size > 0 || this.queue.length > 0) {
      const promises = [...this.active.values()].map(a => a.promise);
      if (promises.length) await Promise.allSettled(promises);
      else break;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.queue.length = 0;
    const entries = [...this.active.values()];
    for (const entry of entries) {
      entry.controller.abort();
      entry.worker?.postMessage({ type: 'shutdown' });
    }
    // Bound graceful worker drain to 2s, then forcefully terminate any stuck worker thread.
    const drain = Promise.allSettled(entries.map(e => e.promise));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      drain,
      new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); timer.unref(); }),
    ]);
    if (timer) clearTimeout(timer);
    await Promise.allSettled(entries.map(entry => entry.worker?.terminate().catch(() => undefined)));
    await Promise.race([
      drain,
      new Promise<void>(resolve => { const t = setTimeout(resolve, 500); t.unref(); }),
    ]);
    this.active.clear();
  }

  private pump(): void {
    if (this.disposed || this.pumping) return;
    this.pumping = true;
    try {
      while (!this.disposed && this.active.size < this.maxConcurrent && this.queue.length > 0) {
        const job = this.queue[0];
        try { this.markRunning(job); }
        catch (error) {
          if (process.env.QIXUE_TRACE) console.error('[trace] parse job could not start', error);
          return;
        }
        const index = this.queue.indexOf(job);
        if (index >= 0) {
          this.queue.splice(index, 1);
          this.startJob(job);
        }
      }
    } finally { this.pumping = false; }
  }

  private startJob(job: ParseJobRecord): void {
    const controller = new AbortController();
    const entry: ActiveJob = {
      job,
      controller,
      promise: Promise.resolve(),
    };
    const promise = this.runJob(job, entry)
      .catch(() => undefined)
      .finally(() => {
        this.active.delete(job.jobId);
        if (!this.disposed) this.pump();
      });
    entry.promise = promise;
    this.active.set(job.jobId, entry);
  }

  private markRunning(job: ParseJobRecord) {
    this.repo.transaction((state, tx) => {
      this.repo.cold.updateParseJobStatus(job.jobId, 'running');
      const art = state.artifacts.find(a => a.id === job.sourceId && a.version === job.version);
      if (art && art.status === 'stored') {
        tx.touch('artifacts', art);
        art.status = 'parsing';
        art.ingestPhase = 'parsing';
      }
      const existingVersion = this.repo.cold.getSourceVersion(makeVersionKey(job.sourceId, job.version, job.parseGeneration));
      if (existingVersion && existingVersion.ingestPhase === 'stored') {
        this.repo.cold.upsertSourceVersion({ ...existingVersion, ingestPhase: 'parsing', status: 'parsing' });
      }
      this.repo.markColdMutation();
      this.repo.event(job.workspaceId, 'artifact.progress', {
        jobId: job.jobId, sourceId: job.sourceId, status: 'parsing', completedPages: 0, totalPages: 1,
      });
    });
  }

  private async runJob(job: ParseJobRecord, entry: ActiveJob): Promise<void> {
    if (this.disposed || entry.controller.signal.aborted) return;
    const limits = attachmentLimits(this.repo.state);
    const ocrConfig = this.ocr ?? {
      dataPath: process.env.QIXUE_OCR_DATA_DIR ?? path.join(this.artifactDirectory, '..', 'ocr'),
      language: process.env.QIXUE_OCR_LANGUAGE ?? 'chi_sim+eng',
    };
    const onProgress = (progress: ParseProgress) => {
      if (this.disposed || entry.controller.signal.aborted) return;
      try {
        this.repo.transaction(() => {
          this.repo.event(job.workspaceId, 'artifact.progress', { jobId: job.jobId, sourceId: job.sourceId, ...progress });
        });
      } catch { /* Non-fatal progress delivery failure. */ }
    };

    try {
      const workerEntry = this.resolveWorkerEntry();
      const result = workerEntry
        ? await this.runInWorker(workerEntry, job, entry, limits, ocrConfig, onProgress)
        : await this.runInProcess(job, entry, limits, ocrConfig, onProgress);

      if (this.disposed || entry.controller.signal.aborted) {
        if (!this.disposed && job.status !== 'cancelled') {
          this.publishFailure(job, '用户已取消解析，可重试', true);
        }
        return;
      }
      this.publishSuccess(job, result);
    } catch (error) {
      if (this.disposed || job.status === 'cancelled') return;
      const message = error instanceof Error ? error.message : '资料解析失败。';
      this.publishFailure(job, message, entry.controller.signal.aborted);
    }
  }

  private async runInProcess(
    job: ParseJobRecord,
    entry: ActiveJob,
    limits: ReturnType<typeof attachmentLimits>,
    ocr: NonNullable<ParseArtifactOptions['ocr']>,
    onProgress: (progress: ParseProgress) => void,
  ): Promise<RichParseResult> {
    const filePath = path.join(this.artifactDirectory, 'objects', job.sourceHash);
    const bytes = await fs.readFile(filePath);
    return parseArtifactRich(job.workspaceId, job.name, job.mimeType, bytes, {
      directory: this.artifactDirectory,
      signal: entry.controller.signal,
      limits,
      maxBytes: limits.fileBytes,
      imagesOnly: job.imagesOnly,
      ocr,
      sourceId: job.sourceId,
      canvasId: job.canvasId,
      version: job.version,
      parseGeneration: job.parseGeneration,
      onProgress,
    });
  }

  private runInWorker(
    workerEntry: string,
    job: ParseJobRecord,
    entry: ActiveJob,
    limits: ReturnType<typeof attachmentLimits>,
    ocr: NonNullable<ParseArtifactOptions['ocr']>,
    onProgress: (progress: ParseProgress) => void,
  ): Promise<RichParseResult> {
    return new Promise<RichParseResult>((resolve, reject) => {
      const worker = new Worker(workerEntry);
      entry.worker = worker;
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        entry.worker = undefined;
        void worker.terminate().catch(() => undefined);
        fn();
      };
      worker.on('message', (msg: ParseWorkerMessage) => {
        if (msg.jobId !== job.jobId) return;
        if (msg.type === 'progress') onProgress(msg.progress);
        else if (msg.type === 'done') finish(() => resolve(msg.result));
        else if (msg.type === 'error') finish(() => reject(new Error(msg.error)));
      });
      worker.on('error', err => finish(() => reject(err)));
      worker.on('exit', code => {
        if (!settled) finish(() => reject(new Error(entry.controller.signal.aborted ? '解析已取消' : `解析工作线程异常退出 (${code})`)));
      });
      const req: ParseWorkerRequest = {
        type: 'parse',
        jobId: job.jobId,
        sourceId: job.sourceId,
        canvasId: job.canvasId,
        workspaceId: job.workspaceId,
        version: job.version,
        parseGeneration: job.parseGeneration,
        name: job.name,
        mimeType: job.mimeType,
        sourceHash: job.sourceHash,
        directory: this.artifactDirectory,
        imagesOnly: job.imagesOnly,
        limits,
        ocr,
      };
      worker.postMessage(req);
    });
  }

  private publishSuccess(job: ParseJobRecord, parsed: RichParseResult): void {
    this.repo.transaction((state, tx) => {
      const source = this.repo.cold.listCanvasSources(job.canvasId, true).find(s => s.id === job.sourceId);
      if (!source || source.lifecycle === 'deleted' || source.currentParseGeneration !== job.parseGeneration) {
        this.repo.cold.updateParseJobStatus(job.jobId, 'cancelled', '资料已被删除或更新');
        return;
      }
      const versionKey = makeVersionKey(job.sourceId, job.version, job.parseGeneration);
      const existingVer = this.repo.cold.getSourceVersion(versionKey);
      if (existingVer && existingVer.ingestPhase !== 'stored' && existingVer.ingestPhase !== 'parsing') {
        this.repo.cold.updateParseJobStatus(job.jobId, 'cancelled', '目标解析代已落盘且不可覆盖');
        return;
      }
      const art = parsed.artifact;
      const metrics: SourceMetrics = {
        tokens: art.chunks.reduce((sum, c) => sum + estimateTokens(c.text), 0),
        chunks: art.chunks.length,
        pages: art.pages,
        tables: parsed.tables.length || undefined,
        rows: parsed.tables.reduce((sum, t) => sum + t.schema.rowCount, 0) || undefined,
        extraction: art.failedPages?.length ? 'failed' : art.ocrPages?.length ? 'mixed' : 'native',
      };
      this.repo.cold.upsertSourceVersion({
        versionKey,
        sourceId: job.sourceId,
        canvasId: job.canvasId,
        version: job.version,
        parseGeneration: job.parseGeneration,
        sourceHash: job.sourceHash,
        name: source.name,
        mimeType: art.mimeType,
        format: parsed.format,
        size: art.size,
        ingestPhase: art.ingestPhase ?? (art.status === 'ready' ? 'ready' : art.status === 'partial' ? 'partial' : 'failed'),
        status: art.status,
        capabilities: parsed.capabilities,
        metrics,
        brief: parsed.brief,
        visualState: art.visualState,
        width: art.width,
        height: art.height,
        firstFrameOnly: art.firstFrameOnly,
        pages: art.pages,
        ocrPages: art.ocrPages,
        failedPages: art.failedPages,
        error: art.error,
        encoding: parsed.encoding,
        createdAt: source.createdAt,
      });
      this.repo.cold.saveOutline(versionKey, { ...parsed.outline, versionKey });
      this.repo.cold.saveChunks(versionKey, job.sourceId, job.canvasId, art.chunks);
      this.repo.cold.saveTables(versionKey, parsed.tables);
      this.repo.cold.upsertCanvasSource({
        id: source.id,
        canvasId: source.canvasId,
        folderPath: source.folderPath,
        name: source.name,
        currentVersion: job.version,
        currentParseGeneration: job.parseGeneration,
        currentVersionKey: versionKey,
        lifecycle: 'active',
        temporary: source.temporary,
        workspaceId: source.workspaceId,
        createdAt: source.createdAt,
        updatedAt: now(),
      });
      this.repo.cold.updateParseJobStatus(job.jobId, art.status === 'failed' ? 'failed' : 'completed', art.error);

      // Keep the lightweight hot Artifact projection in sync (chunks live exclusively in cold SQLite).
      const existing: Artifact | undefined = state.artifacts.find(a => a.id === job.sourceId && a.version === job.version);
      if (existing && existing.status !== 'deleted') {
        tx.touch('artifacts', existing);
        existing.mimeType = art.mimeType;
        existing.status = art.status;
        existing.ingestPhase = art.ingestPhase;
        existing.parseGeneration = job.parseGeneration;
        existing.versionKey = versionKey;
        existing.format = parsed.format;
        existing.capabilities = parsed.capabilities;
        existing.brief = parsed.brief;
        existing.encoding = parsed.encoding;
        existing.chunks = [];
        existing.chunkCount = art.chunks.length;
        existing.pages = art.pages;
        existing.visualState = art.visualState;
        existing.width = art.width;
        existing.height = art.height;
        existing.firstFrameOnly = art.firstFrameOnly;
        existing.ocrPages = art.ocrPages;
        existing.failedPages = art.failedPages;
        existing.error = art.error;
      }
      this.repo.markColdMutation();
      this.repo.event(job.workspaceId, art.status === 'failed' ? 'artifact.failed' : 'artifact.completed', {
        jobId: job.jobId,
        artifactId: job.sourceId,
        sourceId: job.sourceId,
        versionKey,
        status: art.status,
        ...(art.error ? { error: art.error.slice(0, 2000) } : {}),
      });
    });
  }

  private publishFailure(job: ParseJobRecord, message: string, cancelled: boolean): void {
    this.repo.transaction((state, tx) => {
      this.repo.cold.updateParseJobStatus(job.jobId, cancelled ? 'cancelled' : 'failed', message);
      const versionKey = makeVersionKey(job.sourceId, job.version, job.parseGeneration);
      const existingVersion = this.repo.cold.getSourceVersion(versionKey);
      if (existingVersion && ['stored', 'parsing'].includes(existingVersion.status)) {
        this.repo.cold.upsertSourceVersion({
          ...existingVersion,
          ingestPhase: 'failed',
          status: 'failed',
          error: message,
        });
      }
      const art = state.artifacts.find(a => a.id === job.sourceId && a.version === job.version);
      if (art && art.status !== 'deleted' && (!art.parseGeneration || art.parseGeneration === job.parseGeneration)) {
        tx.touch('artifacts', art);
        art.status = 'failed';
        art.ingestPhase = 'failed';
        art.error = message;
      }
      this.repo.markColdMutation();
      this.repo.event(job.workspaceId, cancelled ? 'artifact.cancelled' : 'artifact.failed', {
        jobId: job.jobId,
        artifactId: job.sourceId,
        sourceId: job.sourceId,
        error: message.slice(0, 2000),
      });
    });
  }
}
