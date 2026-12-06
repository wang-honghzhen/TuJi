import path from 'node:path';

export interface OcrJobRequest {
  pngBuffer: Buffer;
  language: string;
  dataPath: string;
  cachePath: string;
  gzip: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

interface TesseractWorkerLike {
  recognize(image: Buffer): Promise<{ data: { text?: string; confidence?: number } }>;
  terminate(): Promise<unknown>;
}

interface PooledSlot {
  key: string;
  worker: TesseractWorkerLike;
  busy: boolean;
  lastUsed: number;
}

interface Waiter {
  key: string;
  resolve: (slot: PooledSlot) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

/**
 * Bounded reusable Tesseract worker pool.
 * - Reuses initialized workers across PDF pages (eliminating per-page worker startup cost).
 * - Enforces full-lifecycle timeout covering worker acquisition, initialization, and OCR recognition.
 * - Terminates stuck/aborted workers immediately so a bad page never wedges the pool.
 */
export class OcrWorkerPool {
  private readonly slots: PooledSlot[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly maxWorkers: number;
  private readonly maxQueue: number;
  private disposed = false;

  constructor(maxWorkers = 2, maxQueue = 32) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.maxQueue = Math.max(4, maxQueue);
  }

  async recognize(request: OcrJobRequest): Promise<{ text: string; confidence?: number }> {
    if (this.disposed) throw new Error('OCR 池已关闭。');
    if (request.signal?.aborted) throw new Error('资料解析已中断。');
    const deadline = Date.now() + Math.max(5_000, request.timeoutMs);
    const key = `${path.resolve(request.dataPath)}|${request.language}|${request.gzip ? 'gz' : 'raw'}|${path.resolve(request.cachePath)}`;

    const slot = await this.acquire(key, request, deadline);
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const killSlot = () => {
      const idx = this.slots.indexOf(slot);
      if (idx >= 0) this.slots.splice(idx, 1);
      void slot.worker.terminate().catch(() => undefined);
    };

    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        killSlot();
        throw new Error('本地 OCR 页处理超时。');
      }
      const result = await new Promise<{ data: { text?: string; confidence?: number } }>((resolve, reject) => {
        const onAbort = () => {
          aborted = true;
          killSlot();
          reject(new Error('资料解析已中断。'));
        };
        if (request.signal?.aborted) { onAbort(); return; }
        request.signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          timedOut = true;
          request.signal?.removeEventListener('abort', onAbort);
          killSlot();
          reject(new Error('本地 OCR 页处理超时。'));
        }, remaining);
        slot.worker.recognize(request.pngBuffer).then(
          value => {
            if (timer) clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            resolve(value);
          },
          err => {
            if (timer) clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      });
      return {
        text: String(result.data.text ?? '').trim(),
        confidence: typeof result.data.confidence === 'number' ? result.data.confidence : undefined,
      };
    } catch (error) {
      if (!timedOut && !aborted) {
        // Evict broken worker on unexpected failure so subsequent pages get a healthy instance.
        killSlot();
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (!timedOut && !aborted && this.slots.includes(slot)) {
        slot.busy = false;
        slot.lastUsed = Date.now();
        this.pumpWaiters();
      } else {
        this.pumpWaiters();
      }
    }
  }

  private async acquire(key: string, request: OcrJobRequest, deadline: number): Promise<PooledSlot> {
    const idleSame = this.slots.find(s => !s.busy && s.key === key);
    if (idleSame) { idleSame.busy = true; return idleSame; }

    if (this.slots.length < this.maxWorkers) {
      return this.spawnSlot(key, request, deadline);
    }

    // Evict an idle worker for a different language config if available.
    const idleOther = this.slots.filter(s => !s.busy).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (idleOther) {
      this.slots.splice(this.slots.indexOf(idleOther), 1);
      void idleOther.worker.terminate().catch(() => undefined);
      return this.spawnSlot(key, request, deadline);
    }

    if (this.waiters.length >= this.maxQueue) {
      throw new Error('本地 OCR 队列已满，请稍后重试。');
    }

    return new Promise<PooledSlot>((resolve, reject) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { reject(new Error('本地 OCR 等待超时。')); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        remove();
        reject(new Error('资料解析已中断。'));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = { key, resolve, reject, cleanup };
      const remove = () => {
        cleanup();
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
      };
      timer = setTimeout(() => {
        remove();
        reject(new Error('本地 OCR 等待超时。'));
      }, remaining);
      request.signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private async spawnSlot(key: string, request: OcrJobRequest, deadline: number): Promise<PooledSlot> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('本地 OCR 初始化超时。');
    const tesseractModule = 'tesseract.js';
    const { createWorker } = await import(tesseractModule);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let workerRef: TesseractWorkerLike | undefined;
    try {
      const worker = await new Promise<TesseractWorkerLike>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (workerRef) void workerRef.terminate().catch(() => undefined);
          reject(new Error('资料解析已中断。'));
        };
        if (request.signal?.aborted) { onAbort(); return; }
        request.signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          request.signal?.removeEventListener('abort', onAbort);
          if (workerRef) void workerRef.terminate().catch(() => undefined);
          reject(new Error('本地 OCR 初始化超时。'));
        }, remaining);
        (createWorker(request.language, 1, {
          langPath: path.resolve(request.dataPath),
          cachePath: request.cachePath,
          gzip: request.gzip,
          errorHandler: () => undefined,
        }) as Promise<TesseractWorkerLike>).then(
          w => {
            workerRef = w;
            if (timer) clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            if (settled || request.signal?.aborted || this.disposed) {
              // Late-arriving worker after timeout/abort/dispose MUST be terminated immediately!
              void w.terminate().catch(() => undefined);
              if (!settled) { settled = true; reject(new Error('资料解析已中断。')); }
              return;
            }
            settled = true;
            resolve(w);
          },
          err => {
            if (timer) clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            if (!settled) {
              settled = true;
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          },
        );
      });
      const slot: PooledSlot = { key, worker, busy: true, lastUsed: Date.now() };
      this.slots.push(slot);
      return slot;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private pumpWaiters(): void {
    while (this.waiters.length) {
      const idle = this.slots.find(s => !s.busy);
      if (!idle) break;
      const idx = this.waiters.findIndex(w => w.key === idle.key);
      if (idx < 0) break;
      const [waiter] = this.waiters.splice(idx, 1);
      waiter.cleanup();
      idle.busy = true;
      waiter.resolve(idle);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      waiter.cleanup();
      waiter.reject(new Error('本地 OCR 服务正在关闭。'));
    }
    const existing = this.slots.splice(0, this.slots.length);
    await Promise.allSettled(existing.map(slot => slot.worker.terminate().catch(() => undefined)));
  }
}

export const sharedOcrPool = new OcrWorkerPool();
