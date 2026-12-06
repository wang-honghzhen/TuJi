import { parentPort } from 'node:worker_threads';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AttachmentLimits } from '../attachments';
import { parseArtifactRich, type ParseArtifactOptions, type ParseProgress, type RichParseResult } from './artifacts';
import { sharedOcrPool } from './ocrPool';

export interface ParseWorkerRequest {
  type: 'parse';
  jobId: string;
  sourceId: string;
  canvasId: string;
  workspaceId: string;
  version: number;
  parseGeneration: number;
  name: string;
  mimeType: string;
  sourceHash: string;
  directory: string;
  imagesOnly?: boolean;
  folderPath?: string;
  temporary?: boolean;
  limits?: AttachmentLimits;
  ocr?: ParseArtifactOptions['ocr'];
}

export interface ParseWorkerCancel {
  type: 'cancel';
  jobId: string;
}

export interface ParseWorkerShutdown {
  type: 'shutdown';
}

export type ParseWorkerMessage =
  | { type: 'progress'; jobId: string; progress: ParseProgress }
  | { type: 'done'; jobId: string; result: RichParseResult }
  | { type: 'error'; jobId: string; error: string };

const controllers = new Map<string, AbortController>();

/**
 * Pure-compute background parser worker.
 * NEVER opens SQLite (strict single-writer main-process architecture to avoid SQLite WAL corruption).
 */
if (parentPort) {
  const port = parentPort;
  port.on('message', (msg: ParseWorkerRequest | ParseWorkerCancel | ParseWorkerShutdown) => {
    if (msg.type === 'cancel') {
      controllers.get(msg.jobId)?.abort();
      return;
    }
    if (msg.type === 'shutdown') {
      for (const controller of controllers.values()) controller.abort();
      void sharedOcrPool.dispose().finally(() => process.exit(0));
      return;
    }
    if (msg.type === 'parse') {
      const controller = new AbortController();
      controllers.set(msg.jobId, controller);
      void (async () => {
        try {
          const filePath = path.join(msg.directory, 'objects', msg.sourceHash);
          const bytes = await fs.readFile(filePath);
          const result = await parseArtifactRich(msg.workspaceId, msg.name, msg.mimeType, bytes, {
            directory: msg.directory,
            signal: controller.signal,
            limits: msg.limits,
            maxBytes: msg.limits?.fileBytes,
            imagesOnly: msg.imagesOnly,
            ocr: msg.ocr,
            sourceId: msg.sourceId,
            canvasId: msg.canvasId,
            version: msg.version,
            parseGeneration: msg.parseGeneration,
            folderPath: msg.folderPath,
            temporary: msg.temporary,
            onProgress: progress => {
              port.postMessage({ type: 'progress', jobId: msg.jobId, progress } satisfies ParseWorkerMessage);
            },
          });
          port.postMessage({ type: 'done', jobId: msg.jobId, result } satisfies ParseWorkerMessage);
        } catch (err) {
          port.postMessage({
            type: 'error',
            jobId: msg.jobId,
            error: err instanceof Error ? err.message : String(err),
          } satisfies ParseWorkerMessage);
        } finally {
          controllers.delete(msg.jobId);
        }
      })();
    }
  });
}
