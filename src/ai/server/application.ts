import { authorizedAttachments } from './attachmentCatalog';
import { renderArtifactImages, imageAssetData } from './artifactImages';
import { DEFAULT_PERSONALIZATION,isCanvasBackgroundId,normalizePersonalizationSettings,type PersonalizationSettings } from '@/shared/canvasBackgrounds';
import { DEFAULT_SOUND_SETTINGS } from '@/shared/soundSettings';
import { migrateProposalEvaluations, modeOf } from '@/v3/design';
import { flattenNestedDocuments, needsDocumentMigration } from '@/v3/documentTrees';
import { DRAFT_ID, emptyCanvas } from '@/v3/storage';
import type { GraphState } from '@/v3/types';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { DEFAULT_PROVIDER, type AppSnapshot, type Artifact, type ConnectionTestResult, type ContextManifest, type ProtocolMessage, type ProviderConfig, type SendInput, type Session, type Task } from '../domain';
import { makeVersionKey, type SourceMetrics } from '../sources';
import { estimateTokens } from '../tokens';
import { effectiveArtifacts } from '../memory';
import { normalizeInputTargets } from './inputTargetGroups';
import { selectedProgressPayload, normalizeProgressSelection,registerSessionTask } from '../sessionContext';
import { defaultTaskBudget } from '../taskBudget';
import { isMinimalSession, touchTemporary } from '../temporaryModes';
import { notebookWorkspace } from '../notebook';
import { ApiConfiguration, assertCredentialOrigin, EMPTY_CREDENTIALS, executionCredential, isLegacyCredential, packCredentials, parseModelSelection, sameConnectionEndpoint, updateExecutionProvider } from './apiConfiguration';
import { detectSourceFormat, parseArtifactRich, readArtifact, storeOriginalBytes, type ParseArtifactOptions } from './artifacts';
import { imageHeader, validateImageDimensions } from './artifactImages';
import { ColdSourceStore } from './coldStore';
import { ParseManager } from './parseManager';
import { sharedOcrPool } from './ocrPool';
import type { StreamUploadMeta } from './http';
import { attachmentLimits, attachmentBatchError } from '../attachments';
import { BackgroundAssets, MAX_BACKGROUND_BYTES } from './backgroundAssets';
import { exportDocumentPackage, importDocumentPackage } from './documentPackages';
import { claimPresentationAutoFocus } from './presentationAutoFocus';
import { DomainError,requireValue,strings,text } from './errors';
import { compactEdges,compactCanvasPresentation,memberIds,normalizedGraph } from './graph';
import { callModel, ProviderError, type ProviderConfig as TransportProviderConfig } from './providers';
import { promptRouteSignature } from './promptPrefix';
import { connectionOrigin, DEFAULT_WEB_BASE_URL, resolveWebSearchAllowed, usableCredential, webCapabilityAvailable, webConnectionHasCredential } from '../webAccess';
import type { WebConnection } from './webTools';
import { hash,id,now,Repository } from './repository';
import { Runtime } from './runtime';
import { reconcileSessionRoots,SessionService } from './sessions';
import { claimTaskNotices } from './taskNotices';
import { userNotebookCommand } from './userNotebook';
import { loadFigure, storeFigure } from './figureStore';
import { canvasObjects } from './canvasFreshness';
import { UserNoteImages } from './userNoteImages';

export interface CredentialStorage {
  /** null means the file does not exist. I/O and decryption failures must reject. */
  get(): string | null | Promise<string | null>;
  set(value: string): void | Promise<void>;
  clear(): void | Promise<void>;
}
export interface ApplicationOptions { artifactDirectory: string; credentialStorage?: CredentialStorage;
  apiConfiguration?: ApiConfiguration;
  ocr?: ParseArtifactOptions['ocr']; }
interface UploadJob { id: string; workspaceId: string; sourceHash: string; controller: AbortController; promise: Promise<Artifact> }
const shaPattern = /^[a-f0-9]{64}$/;
const maximumFileBytes = 50 * 1024 * 1024;
const active = (task: Task) => task.status!=='completed';
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const payloadObject = (value: unknown): Record<string, unknown> => { requireValue(object(value), '操作参数必须是对象'); return value; };
const providerFingerprint = (provider: ProviderConfig) => hash(Object.entries(provider).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)));
const continuationRoute = (provider: TransportProviderConfig) => promptRouteSignature({ ...provider,
  thinkingEffort: provider.apiFamily === 'deepseek' ? provider.thinkingEffort ?? 'high' : undefined,
  includeEncryptedReasoning: provider.protocol === 'responses' ? provider.includeEncryptedReasoning !== false : undefined });
function continuationRouteChanged(previous: TransportProviderConfig, next: TransportProviderConfig): boolean {
  return continuationRoute(previous) !== continuationRoute(next) || previous.supportsTools !== next.supportsTools
    || (previous.toolCallProtocol ?? previous.protocol) !== (next.toolCallProtocol ?? next.protocol);
}
function decodeBase64(value: unknown, maximum = maximumFileBytes): Uint8Array {
  requireValue(typeof value === 'string' && value.length <= Math.ceil(maximum / 3) * 4
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value), '附件编码无效或文件过大', 'INVALID_BASE64');
  const bytes = Buffer.from(value, 'base64');
  requireValue(bytes.byteLength <= maximum && bytes.toString('base64') === value, '附件编码无效或文件过大', 'INVALID_BASE64');
  return bytes;
}

/** Host-independent local application. SQLite is the only mutable canonical store. */
export class Application {
  readonly runtime: Runtime;
  readonly sessions: SessionService;
  readonly parseManager: ParseManager;
  private readonly artifactDirectory: string;
  private readonly backgroundAssets: BackgroundAssets;
  private readonly userNoteImages: UserNoteImages;
  private readonly jobs = new Map<string, UploadJob>();
  private readonly operations = new Set<Promise<unknown>>();
  private initialized: Promise<void>;
  private closed = false;
  private closing?: Promise<void>;
  private maintenance = false;
  private settingsChain: Promise<unknown> = Promise.resolve();
  private credentialStorageUnavailable = false;
  private credentialFilePresent = false;
  private temporaryCleanupChain: Promise<unknown> = Promise.resolve();
  private temporaryTimer?: ReturnType<typeof setInterval>;
  private expiryRunning = false;
  constructor(readonly repo: Repository, private readonly options: ApplicationOptions) {
    this.artifactDirectory = path.resolve(text(options.artifactDirectory, '资料目录', 4000));
    repo.artifactDirectory = this.artifactDirectory;
    this.backgroundAssets = new BackgroundAssets(this.artifactDirectory);
    this.userNoteImages = new UserNoteImages(this.artifactDirectory);
    this.parseManager = new ParseManager(repo, this.artifactDirectory, options.ocr);
    this.runtime = new Runtime(repo, undefined, undefined, undefined, false);
    this.sessions = new SessionService(repo, (state, session) => this.runtime.assembleCreatedSession(state, session));
    this.initialized = this.initialize();
  }
  private needsSessionRootRepair(): boolean {
    for (const canvas of this.repo.state.graph?.canvases ?? []) {
      const sessions = this.repo.state.sessions.filter(session => session.mode !== 'temporary'
        && session.canvasId === canvas.canvasId && session.lifecycle !== 'deleted');
      if (!sessions.length) continue;
      const ids = new Set(sessions.map(session => session.id));
      const children = new Set(this.repo.state.inheritanceEdges
        .filter(edge => ids.has(edge.parentSessionId) && ids.has(edge.childSessionId))
        .map(edge => edge.childSessionId));
      const roots = sessions.filter(session => !children.has(session.id));
      if (roots.length > 1 || !roots.some(session => session.mode === modeOf(canvas))) return true;
    }
    return false;
  }
  /** One pass at boot drops fields a previous build wrote and this one retired. */
  private planCompactStoredGraph(): GraphState | null {
    const graph = this.repo.state.graph; if (!graph) return null;
    const base = compactCanvasPresentation(compactEdges(graph));
    const migrated = migrateProposalEvaluations(base);
    const compacted = migrated === base ? base : normalizedGraph(migrated);
    return compacted === graph ? null : compacted;
  }
  private async backupGraph(graph: GraphState, prefix: string) {
    const backup = { format: 'qixue-graph-migration-v2', createdAt: now(), graph, checksum: hash({ graph }) };
    const dir = path.join(this.artifactDirectory, 'migration');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, prefix + backup.checksum + '.json');
    let saved: string;
    try {
      saved = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const pending = path.join(dir, randomUUID() + '.tmp');
      try {
        await fs.writeFile(pending, JSON.stringify(backup), { flag: 'wx' });
        // Publish the complete backup on the same volume. Concurrent writers use the same content hash.
        try { await fs.rename(pending, file); }
        catch (cause) {
          if (!['EEXIST', 'EPERM'].includes((cause as NodeJS.ErrnoException).code ?? '')) throw cause;
        }
        saved = await fs.readFile(file, 'utf8');
      } finally { await fs.rm(pending, { force: true }); }
    }
    const stored = JSON.parse(saved);
    requireValue(stored.checksum === backup.checksum && hash({ graph: stored.graph }) === backup.checksum, '迁移备份校验失败');
    return { ...backup, createdAt: stored.createdAt };
  }
  private async readCredentials() {
    const storage = this.options.credentialStorage;
    if (!storage) return null;
    try {
      const saved = await storage.get();
      if (saved === null && !this.credentialFilePresent) return null;
      if (typeof saved === 'string' && saved.length) return saved;
    } catch { /* Never forward storage or decryption details to the client. */ }
    throw new DomainError('无法读取本地加密凭据。请检查系统加密服务和数据目录权限后重试。', 'CREDENTIAL_STORAGE_FAILED', 500);
  }
  /** Only discard the inactive generation once the config has selected the other one. */
  private async compactCredentials(storage: CredentialStorage, selected: { committed: string; empty: boolean }) {
    if (selected.empty) {
      try {
        await storage.clear();
        this.credentialFilePresent = false;
        return true;
      } catch { /* An encrypted empty generation is also a durable revocation. */ }
    }
    try {
      await storage.set(selected.committed);
      this.credentialFilePresent = true;
      return true;
    } catch { return false; } // Startup retries cleanup using the same revision.
  }
  private async initialize() {
    const raw = this.repo.state.graph;
    const flatten = !!raw && needsDocumentMigration(raw);
    if (flatten) await this.backupGraph(raw!, 'flatten-docs-');
    const compactedGraph = flatten ? normalizedGraph(flattenNestedDocuments(raw!)) : this.planCompactStoredGraph();
    if (this.needsSessionRootRepair() || compactedGraph) this.repo.transaction((state, tx) => {
      if (compactedGraph) {
        state.graph = compactedGraph; state.graphRevision++;
        this.repo.event('system', flatten ? 'graph.documents_flattened' : 'graph.compacted', { graphRevision: state.graphRevision });
        tx.afterCommit(() => this.runtime.sealUserUndo(undefined, 'graph.migrate'));
      }
      reconcileSessionRoots(this.repo);
    });
    this.runtime.recover();
    await Promise.all([
      fs.mkdir(this.artifactDirectory, { recursive: true }),
      this.backgroundAssets.cleanup(normalizePersonalizationSettings(this.repo.state.personalizationSettings).customBackgroundAssetId),
    ]);
    await this.initializeConnection();
    // Recover abandoned upload intents & holds BEFORE running GC cleanup so stale holds are released cleanly.
    await this.parseManager.recoverPendingJobs();
    await this.cleanupExpiredTemporary();
    await this.cleanupTemporaryArtifacts();
    if (!this.closed) {this.runtime.kick();this.temporaryTimer=setInterval(()=>{void this.cleanupExpiredTemporary().catch(()=>{});},60000);this.temporaryTimer.unref();}
  }
  private async initializeConnection() {
    try {
      await this.loadConnection();
    } catch (error) {
      if (!(error instanceof DomainError) || !['CREDENTIAL_STORAGE_FAILED', 'API_CONFIG_RESTORE_FAILED'].includes(error.code)) throw error;
      // Keep local canvases available. Do not advance the legacy endpoint baseline while a key is unreadable.
      this.credentialStorageUnavailable = true;
      this.repo.credential = '';
      this.repo.webConnection = undefined;
    }
  }
  private async loadConnection() {
    const saved = await this.readCredentials();
    this.credentialFilePresent = saved !== null;
    const previous = this.repo.state.provider;
    if (this.options.apiConfiguration) {
      const selected = this.repo.db.prepare("SELECT body FROM metadata WHERE key='credential_revision'").get();
      const configured = this.options.apiConfiguration.load(previous, saved ?? this.repo.credential,
        selected ? JSON.parse(String(selected.body)) : null);
      // Retire an unbound key before accepting a new endpoint as the legacy baseline.
      if (saved && isLegacyCredential(saved) && !sameConnectionEndpoint(previous.baseUrl, configured.provider.baseUrl)) {
        const retired = await this.compactCredentials(this.options.credentialStorage!, { empty: true, committed: EMPTY_CREDENTIALS });
        requireValue(retired, '无法停用旧端点的凭据，已停止切换。', 'CREDENTIAL_STORAGE_FAILED');
      }
      if (configured.credentialCleanup && this.options.credentialStorage) {
        await this.compactCredentials(this.options.credentialStorage, configured.credentialCleanup);
      }
      this.repo.summaryConnection = configured.summaryConnection;
      const providerUnchanged = providerFingerprint(configured.provider) === providerFingerprint(previous);
      const attachmentsUnchanged = JSON.stringify(configured.attachments ?? null) === JSON.stringify(this.repo.state.attachmentLimits ?? null);
      const setupReady = this.repo.state.setupCompleted || !configured.credential;
      if (providerUnchanged && attachmentsUnchanged && setupReady) {
        this.repo.credential = configured.credential;
        this.repo.webConnection = configured.webConnection;
      } else {
        this.commitExecutionSettings(configured.provider, configured.credential, configured.webConnection, {
          credentialChanged: false, continuationChanged: continuationRouteChanged(previous, configured.provider),
          boot: { attachments: configured.attachments },
        });
      }
    } else if (saved !== null) {
      this.repo.credential = executionCredential(saved, previous.baseUrl);
    }
  }
  ready(): Promise<void> { return this.initialized; }
  snapshot(): AppSnapshot { return this.repo.publicSnapshot(); }
  publicRevision(): number { return this.repo.publicRevision; }
  async readUserNoteImage(filename: string) { await this.ready(); return this.userNoteImages.read(filename); }
  private userSession(sessionId: unknown) { return this.runtime.getSession(text(sessionId, '会话 ID', 1000)); }

  dispatch(action: string, raw: unknown = {}): Promise<unknown> {
    const operation = this.performDispatch(action, raw);
    this.operations.add(operation);
    void operation.then(() => this.operations.delete(operation), () => this.operations.delete(operation));
    return operation;
  }
  private async performDispatch(action: string, raw: unknown): Promise<unknown> {
    await this.ready(); requireValue(!this.closed, '本地服务已关闭', 'SERVICE_CLOSED');
    const payload = payloadObject(raw);
    requireValue(!this.maintenance || ['snapshot', 'input.preview', 'context.preview', 'inheritance.preview'].includes(action), '本地资料正在维护，请稍后重试', 'MAINTENANCE');
    switch (action) {
      case 'snapshot': return this.snapshot();
      case 'session.create': { await this.cleanupExpiredTemporary(); const session=this.sessions.create(payload as unknown as Parameters<SessionService['create']>[0]);this.runtime.freezeForkContinuation(session.id);return session; }
      case 'temporary.configure': {
        const session = this.sessions.configureTemporary(payload as unknown as Parameters<SessionService['configureTemporary']>[0]);
        this.runtime.freezeForkContinuation(session.id);
        await this.cleanupTemporaryArtifacts().catch(() => undefined);
        return session;
      }
      case 'temporary.touch': {
        const session=this.userSession(payload.sessionId);requireValue(session.mode==='temporary','仅临时会话可更新活动时间');
        this.repo.transaction((state, tx)=>{touchTemporary(tx.touch('sessions', session));state.lastSeq++;});return {ok:true};
      }
      case 'session.ensure': return this.sessions.ensure(text(payload.canvasId, '画布 ID', 1000));
      case 'temporary.createDesktop': {
        await this.cleanupExpiredTemporary();
        return this.sessions.createDesktopTemporary();
      }
      case 'temporary.createGlobal': {
        await this.cleanupExpiredTemporary();
        return this.sessions.createGlobalTemporary();
      }
      case 'session.update': return this.sessions.update(payload as unknown as Parameters<SessionService['update']>[0]);
      case 'chat.bookmark': return this.sessions.bookmarkTurn(payload as unknown as Parameters<SessionService['bookmarkTurn']>[0]);
      case 'temporary.close': {
        const sessionId = text(payload.sessionId, '临时会话 ID'), workspaceId = this.runtime.getSession(sessionId).workspaceId;
        const jobs = [...this.jobs.values()].filter(job => job.workspaceId === workspaceId);
        const { result, settled } = this.repo.transaction(() => {
          const result = this.closeTemporaryState(sessionId, workspaceId);
          const parses = this.parseManager.cancelWorkspaceJobs(workspaceId);
          const pending = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
          const hashes = [...new Set([...(pending ? JSON.parse(String(pending.body)) as string[] : []), ...jobs.map(job => job.sourceHash), ...parses.hashes])];
          this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(hashes));
          return { result, settled: parses.settled };
        });
        for (const job of jobs) job.controller.abort();
        await Promise.allSettled([settled, ...jobs.map(job => job.promise)]);
        await this.cleanupTemporaryArtifacts();
        return result;
      }
      case 'inheritance.preview': return this.sessions.inheritancePreview(payload as unknown as Parameters<SessionService['inheritancePreview']>[0]);
      case 'note.save': return this.sessions.noteSave(payload as unknown as Parameters<SessionService['noteSave']>[0]);
      case 'note.requirements': return this.sessions.replaceRequirements(payload as unknown as Parameters<SessionService['replaceRequirements']>[0]);
      case 'userNote.image.upload': return this.userNoteImages.upload(payload.dataUrl);
      case 'userNote.ensure': case 'userNote.create': case 'userNote.save': case 'userNote.delete':
      case 'userNote.assign': case 'userNote.transfer': case 'userNote.reorder': case 'userNote.directory.create': case 'userNote.directory.delete':
        return userNotebookCommand(this.repo, action, payload);
      case 'note.edit': return this.sessions.noteEdit(payload as unknown as Parameters<SessionService['noteEdit']>[0]);
      case 'note.delete': this.sessions.noteDelete(payload as unknown as Parameters<SessionService['noteDelete']>[0]); return { ok: true };
      case 'note.archive': return this.sessions.noteArchive(payload as unknown as Parameters<SessionService['noteArchive']>[0]);
      case 'note.restore': return this.sessions.noteRestore(payload as unknown as Parameters<SessionService['noteRestore']>[0]);
      case 'input.send': return structuredClone(this.runtime.send(payload as unknown as SendInput));
      case 'task.pause': return structuredClone(this.runtime.pause(text(payload.taskId, '任务 ID')));
      case 'presentation.control': return structuredClone(this.runtime.presentationControl(payload as unknown as Parameters<Runtime['presentationControl']>[0]));
      case 'task.resume': return structuredClone(this.runtime.resume(text(payload.taskId, '任务 ID')));
      case 'task.redo': {
        const taskId = text(payload.taskId, '任务 ID'), prior = this.runtime.getTask(taskId);
        requireValue(this.repo.state.messages.some(message => message.id === prior.rootUserMessageId), '任务原请求已被彻底删除，请发送新任务', 'SOURCE_DELETED');
        return structuredClone(this.runtime.redoTask(taskId));
      }
      case 'interaction.reply': return structuredClone(this.runtime.reply(payload as unknown as Parameters<Runtime['reply']>[0]));
      case 'input.preview': case 'context.preview': return this.preview(payload);
      case 'artifact.preview': {
        const session=this.userSession(payload.sessionId);
        const task={id:'attachment-preview',sessionId:session.id,workspaceId:session.workspaceId,canvasId:session.canvasId} as Task;
        const own=this.repo.state.artifacts.filter(a=>a.workspaceId===session.workspaceId || (!a.temporary && a.canvasId===session.canvasId));
        const files=[...own,...authorizedAttachments(this.repo.state,task).flatMap(f=>f.artifact??[])];
        let artifact=files.find(a=>a.id===payload.artifactId
          &&(payload.version===undefined||a.version===payload.version)
          &&(typeof payload.versionKey!=='string'||!a.versionKey||a.versionKey===payload.versionKey)
          &&a.status!=='deleted');
        if (!artifact && typeof payload.versionKey === 'string') {
          const ver = this.repo.cold.getSourceVersion(payload.versionKey);
          const workspace = this.repo.state.workspaces.find(w => w.id === session.workspaceId);
          const notebook = notebookWorkspace(this.repo.state, session);
          const memories = workspace ? this.repo.state.snapshots.filter(s => workspace.snapshotIds.includes(s.id) && !s.revoked) : [];
          const ownTaskIds = new Set<string>(this.repo.state.tasks.filter(t => t.workspaceId === session.workspaceId).map(t => t.id));
          const coldSource = this.repo.cold.listCanvasSources(session.canvasId, true).find(s => s.id === payload.artifactId);
          // Private temporary sources never inherit authorization via a parent task's `task_binding`.
          const allowedTaskIds = coldSource?.temporary
            ? ownTaskIds
            : new Set<string>([...ownTaskIds, ...memories.flatMap(m => m.sourceTaskIds)]);
          const allowedWorkspaceIds = [session.workspaceId, ...(notebook ? [notebook.id] : [])];
          if (ver && ver.sourceId === payload.artifactId && ver.canvasId === session.canvasId && ver.status !== 'deleted'
            && (payload.version === undefined || ver.version === payload.version)
            && this.repo.cold.hasAuthorizedVersionHold(ver.versionKey, allowedTaskIds, allowedWorkspaceIds, memories.map(m => m.id))) {
            artifact = {
              id: ver.sourceId, workspaceId: session.workspaceId, canvasId: ver.canvasId,
              version: ver.version, parseGeneration: ver.parseGeneration, versionKey: ver.versionKey,
              name: ver.name, mimeType: ver.mimeType, size: ver.size, hash: ver.sourceHash,
              status: ver.status, visualState: ver.visualState, width: ver.width, height: ver.height,
              firstFrameOnly: ver.firstFrameOnly, pages: ver.pages, chunks: [], createdAt: ver.createdAt,
            };
          }
        }
        requireValue(artifact,'附件不存在或不属于当前会话','OUT_OF_SCOPE');
        const createdVisuals: Array<{ assetId: string; sourceHash: string }> = [];
        const images=await renderArtifactImages(artifact,this.artifactDirectory,attachmentLimits(this.repo.state),{
          pages:[payload.page??1],
          onVisualAsset: asset => { createdVisuals.push({ assetId: asset.assetId, sourceHash: asset.sourceHash }); },
        });
        if (createdVisuals.length) {
          this.repo.transaction(() => {
            for (const v of createdVisuals) this.repo.cold.recordVisualAsset(v.assetId, v.sourceHash, artifact.versionKey);
          });
        }
        return {image:images[0],dataUrl:await imageAssetData(this.artifactDirectory,images[0])};
      }
      case 'source.list': return this.listCanvasSources(payload);
      case 'source.delete': return this.deleteCanvasSource(payload);
      case 'source.retry': return this.retryCanvasSource(payload);
      case 'source.rename': return this.renameCanvasSource(payload);
      case 'source.moveFolder': return this.moveCanvasSourceFolder(payload);
      case 'source.promoteTemporary': return this.promoteTemporarySource(payload);
      case 'source.preview': return this.previewCanvasSource(payload);
      case 'artifact.upload': return this.upload(payload);
      case 'artifact.cancel': {
        const session = this.userSession(payload.sessionId);
        const jobId = text(payload.jobId, '资料任务 ID');
        const job = this.jobs.get(jobId);
        if (job) {
          requireValue(session.workspaceId === job.workspaceId, '资料任务不属于当前工作区', 'OUT_OF_SCOPE');
          job.controller.abort();
          return { ok: true };
        }
        if (this.parseManager.cancelJob(jobId, session.workspaceId)) return { ok: true };
        throw new DomainError('资料任务已结束或不存在', 'NOT_FOUND');
      }
      case 'artifact.retry': {
        const session = this.userSession(payload.sessionId);
        const artifactId = text(payload.artifactId, '资料 ID', 1000);
        const artifact = this.repo.state.artifacts.find(value => value.id === artifactId && value.workspaceId === session.workspaceId);
        requireValue(artifact && artifact.status !== 'deleted' && (payload.expectedVersion === undefined || artifact.version === payload.expectedVersion),
          '资料版本已经改变或无权重试', 'VERSION_CONFLICT');
        // Delegate in-place to retryCanvasSource so sourceId, temporary isolation and workspace ownership stay intact.
        return this.retryCanvasSource({ sessionId: session.id, sourceId: artifact.id, expectedVersion: payload.expectedVersion });
      }
      case 'artifact.delete': return this.deleteArtifact(payload);
      case 'settings.sound': {
        requireValue(Object.keys(payload).length > 0 && Object.keys(payload).every(key => ['buttonSounds', 'inputSounds', 'volume'].includes(key)), '音效设置字段无效');
        for (const key of ['buttonSounds', 'inputSounds']) if (key in payload) requireValue(typeof payload[key] === 'boolean', '音效开关必须为布尔值');
        if ('volume' in payload) requireValue(typeof payload.volume === 'number' && Number.isFinite(payload.volume) && payload.volume >= 0 && payload.volume <= 1, '音量必须在 0 到 1 之间');
        return this.repo.transaction((state, tx) => {
          tx.touchMeta('soundSettings');
          state.soundSettings = { ...DEFAULT_SOUND_SETTINGS, ...state.soundSettings, ...payload };
          this.repo.event('system', 'settings.sound.updated', {});
          return structuredClone(state.soundSettings);
        });
      }
      case 'settings.personalization': {
        return this.personalize(() => this.savePersonalization(payload));
      }
      case 'settings.background.upload': return this.personalize(() => this.uploadBackground(payload));
      case 'settings.background.read': return this.personalize(() => this.readBackground(payload));
      case 'settings.background.remove': return this.personalize(() => this.removeBackground(payload));
      case 'settings.skipSetup': return this.repo.transaction((state, tx) => {
        if (!state.setupCompleted) {
          tx.touchMeta('setupCompleted');
          state.setupCompleted = true;
          this.repo.event('system', 'settings.setup_skipped');
        }
        return { ok: true };
      });
      case 'settings.testConnection': return this.testConnection(payload);
      case 'settings.save': {
        const result = this.settingsChain.then(() => this.saveSettings(payload)); this.settingsChain = result.catch(() => undefined); return result;
      }
      case 'document.export': {
        requireValue(this.repo.state.graph, '尚无图文档可导出', 'NOT_READY');
        return exportDocumentPackage(this.repo.state.graph, text(payload.documentId, '图文档 ID', 1000), f => loadFigure(this.repo.db,f));
      }
      case 'document.import': return this.repo.transaction((state, tx) => {
        requireValue(state.graph, '图文档库尚未就绪', 'NOT_READY');
        const { graph, ...result } = importDocumentPackage(state.graph, payload.package, f => storeFigure(this.repo.db,f));
        state.graph = graph; state.graphRevision++;
        this.repo.event('system', 'document.imported', { ...result, graphRevision: state.graphRevision });
        tx.afterCommit(() => this.runtime.sealUserUndo(undefined, 'document.import'));
        return { ok: true, ...result };
      });
      case 'presentation.claimAutoFocus': return claimPresentationAutoFocus(this.repo, payload);
      case 'figure.read': {
        const graph = this.repo.state.graph;
        const item = graph && canvasObjects(graph, text(payload.canvasId,'画布')).get(text(payload.nodeId,'节点'));
        requireValue(item?.kind === 'node' && item.figure && item.figure.key === payload.key, '节点配图不存在或已经变化', 'VERSION_CONFLICT');
        return { source: loadFigure(this.repo.db,item.figure) };
      }
      case 'graph.migrate': return this.migrate(payload);
      case 'graph.mutate': return this.runtime.mutateGraph(payload as unknown as Parameters<Runtime['mutateGraph']>[0]);
      case 'graph.layout.preview': return this.runtime.previewLayout(text(payload.canvasId, '画布'), text(payload.regionId, '目录'));
      case 'graph.layout.apply': return this.runtime.applyLayout(text(payload.proposalId, '布局预览'), text(payload.operationId, '操作 ID'));
      case 'graph.layout.cancel': return this.runtime.cancelLayout(text(payload.proposalId, '布局预览'));
      case 'graph.positioning': return this.runtime.positioning(text(payload.refId, '对象'), payload.active === true);
      case 'graph.userUndo.seal': return this.runtime.sealUserUndo(
        typeof payload.canvasId === 'string' ? payload.canvasId : undefined,
        typeof payload.reason === 'string' ? payload.reason : undefined,
      );
      case 'graph.userUndo': case 'graph.userRedo': return this.runtime.applyUserHistory(
        action === 'graph.userUndo' ? 'undo' : 'redo', payload as unknown as Parameters<Runtime['applyUserHistory']>[1],
      );
      case 'graph.undo': case 'changes.undo': return this.runtime.undo(text(payload.changeSetId, '修改批次 ID'));
      case 'changes.review.preview': return this.runtime.previewReview(payload as unknown as Parameters<Runtime['previewReview']>[0]);
      case 'changes.review.apply': return this.runtime.applyReview(payload as unknown as Parameters<Runtime['applyReview']>[0]);
      case 'graph.editing': return this.runtime.editing(text(payload.refId ?? payload.ref, '对象 ID'), text(payload.field, '编辑字段', 80), payload.active === true,
        payload.expectedValue === undefined ? undefined : text(payload.expectedValue, '编辑开始时的原文'));
      default: throw new DomainError('未开放的应用操作', 'UNSUPPORTED_ACTION');
    }
  }

  private personalize<T>(action: () => T | Promise<T>): Promise<T> {
    const result = this.settingsChain.then(action);
    this.settingsChain = result.catch(() => undefined);
    return result;
  }
  private commitPersonalization(settings: PersonalizationSettings): PersonalizationSettings {
    return this.repo.transaction((state, tx) => {
      tx.touchMeta('personalizationSettings');
      state.personalizationSettings = settings;
      this.repo.event('system', 'settings.personalization.updated', { canvasBackgroundId: settings.canvasBackgroundId });
      return structuredClone(settings);
    });
  }
  private async savePersonalization(payload: Record<string, unknown>): Promise<PersonalizationSettings> {
    requireValue(Object.keys(payload).length === 1 && isCanvasBackgroundId(payload.canvasBackgroundId), '请选择有效的画布背景');
    const current = normalizePersonalizationSettings(this.repo.state.personalizationSettings);
    if (payload.canvasBackgroundId === 'custom') {
      requireValue(current.customBackgroundAssetId, '请先上传自定义背景图片', 'BACKGROUND_ASSET_MISSING');
      await this.backgroundAssets.read(current.customBackgroundAssetId);
    }
    return this.commitPersonalization({ ...current, canvasBackgroundId: payload.canvasBackgroundId });
  }
  private async uploadBackground(payload: Record<string, unknown>): Promise<PersonalizationSettings> {
    requireValue(Object.keys(payload).every(key => ['name', 'mimeType', 'dataBase64'].includes(key)), '背景上传字段无效');
    text(payload.name, '图片名称', 1000);
    requireValue(typeof payload.dataBase64 === 'string' && payload.dataBase64.length <= Math.ceil(MAX_BACKGROUND_BYTES / 3) * 4,
      '背景图片不能超过 12 MiB', 'BACKGROUND_TOO_LARGE');
    const bytes = decodeBase64(payload.dataBase64, MAX_BACKGROUND_BYTES);
    const previous = normalizePersonalizationSettings(this.repo.state.personalizationSettings).customBackgroundAssetId;
    const assetId = await this.backgroundAssets.save(bytes, payload.mimeType);
    let settings: PersonalizationSettings;
    try { settings = this.commitPersonalization({ canvasBackgroundId: 'custom', customBackgroundAssetId: assetId }); }
    catch (error) { if (assetId !== previous) await this.backgroundAssets.remove(assetId).catch(() => undefined); throw error; }
    // A failed cleanup must not turn a committed selection into a reported failed upload.
    if (previous && previous !== assetId) await this.backgroundAssets.remove(previous).catch(() => undefined);
    return settings;
  }
  private async readBackground(payload: Record<string, unknown>) {
    requireValue(Object.keys(payload).length === 1, '背景读取字段无效');
    const assetId = text(payload.assetId, '背景图片编号', 64);
    requireValue(assetId === normalizePersonalizationSettings(this.repo.state.personalizationSettings).customBackgroundAssetId,
      '背景图片不属于当前个性化设置', 'BACKGROUND_ASSET_MISSING');
    return this.backgroundAssets.read(assetId);
  }
  private async removeBackground(payload: Record<string, unknown>): Promise<PersonalizationSettings> {
    requireValue(Object.keys(payload).length === 0, '移除背景无需额外参数');
    const current = normalizePersonalizationSettings(this.repo.state.personalizationSettings);
    const settings = this.commitPersonalization({ canvasBackgroundId: current.canvasBackgroundId === 'custom' ? DEFAULT_PERSONALIZATION.canvasBackgroundId : current.canvasBackgroundId });
    if (current.customBackgroundAssetId) await this.backgroundAssets.remove(current.customBackgroundAssetId).catch(() => undefined);
    return settings;
  }

  private cleanupTemporaryArtifacts() {
    const operation = this.temporaryCleanupChain.then(() => this.performTemporaryArtifactCleanup());
    this.temporaryCleanupChain = operation.catch(() => undefined);
    return operation;
  }
  private async performTemporaryArtifactCleanup() {
    const pending = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
    if (!pending) return;
    const priorMaintenance = this.maintenance; this.maintenance = true;
    try {
    const processed = new Set(JSON.parse(String(pending.body)) as string[]);
    const remaining: string[] = [];
    for (const hash of processed) {
      if (!shaPattern.test(hash)) continue;
      if (this.repo.state.artifacts.some(a => a.hash === hash && a.status !== 'deleted')
        || this.repo.state.snapshots.some(s => s.artifacts?.some(a => a.hash === hash && a.status !== 'deleted'))) continue;
      if (this.repo.cold.hasAnyHold('object', hash)) {
        // Transient upload_intent holds may still release on upload failure/recovery; keep candidate queued for retry.
        if (this.repo.cold.hasOnlyUploadIntentHold(hash)) remaining.push(hash);
        continue;
      }
      if ([...this.jobs.values()].some(job => job.sourceHash === hash) || this.parseManager.hasActiveJobForHash(hash)) {
        remaining.push(hash);
        continue;
      }
      // Transactional GC mark prevents concurrent upload/hold creation from racing with physical unlink.
      let marked = false;
      try {
        marked = this.repo.transaction(() => this.repo.cold.markObjectForGc(hash));
      } catch {
        remaining.push(hash);
        continue;
      }
      if (!marked) continue;
      try {
        const visualAssets = this.repo.cold.visualAssetsForHash(hash);
        const targets = [
          this.objectPath(hash),
          path.join(this.artifactDirectory, 'parse', hash + '.json'),
          path.join(this.artifactDirectory, 'parse', hash + '.v2.json'),
          path.join(this.artifactDirectory, 'parse', 'pages', hash),
          ...visualAssets.filter(a => shaPattern.test(a)).map(a => path.join(this.artifactDirectory, 'visual', `${a}.png`)),
        ];
        const extracted = path.join(this.artifactDirectory, 'extracted');
        for (const name of await fs.readdir(extracted).catch(() => [])) if (name.startsWith(hash + '.')) targets.push(path.join(extracted, name));
        for (const target of targets) {
          const relative = path.relative(this.artifactDirectory, path.resolve(target));
          requireValue(relative && !relative.startsWith('..') && !path.isAbsolute(relative), '临时资料清理路径越界');
          await fs.rm(target, { recursive: true, force: true });
        }
        this.repo.transaction(() => { this.repo.cold.deleteVisualAssetRecords(hash); });
      } catch {
        remaining.push(hash);
      } finally {
        try { this.repo.transaction(() => { this.repo.cold.releaseObjectGcMark(hash); }); } catch { /* Best-effort release. */ }
      }
    }
    const latest = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
    if (latest) remaining.push(...(JSON.parse(String(latest.body)) as string[]).filter(hash => !processed.has(hash)));
    if (remaining.length) this.repo.db.prepare("UPDATE metadata SET body=? WHERE key='temporary_artifact_cleanup'").run(JSON.stringify([...new Set(remaining)]));
    else this.repo.db.prepare("DELETE FROM metadata WHERE key='temporary_artifact_cleanup'").run();
    } finally { this.maintenance = priorMaintenance; }
  }

  private preview(payload: Record<string, unknown>): ContextManifest {
    if (payload.taskId !== undefined) {
      const task = this.runtime.getTask(text(payload.taskId, '任务 ID'));
      if (payload.sessionId !== undefined) requireValue(task.sessionId === payload.sessionId, '预览任务不属于该会话', 'OUT_OF_SCOPE');
      const manifest = structuredClone(this.runtime.preview(task, task.checkpoint?.protocol));
      return sanitizeManifest(manifest);
    }
    const session = this.userSession(payload.sessionId), state = structuredClone(this.repo.state);
    requireValue(state.graph || isMinimalSession(session), '画布尚未迁移', 'NOT_READY');
    const body = text(payload.text ?? '', '草稿消息', 5000000).trim();
    const intent = payload.intent ?? 'new'; requireValue(['new', 'amend'].includes(intent as string), '预览发送意图无效');
    requireValue(payload.webSearch === undefined || typeof payload.webSearch === 'boolean', '联网搜索开关无效');
    const modelSelection = parseModelSelection(payload.modelSelection, state.provider);
    const members = isMinimalSession(session) ? new Set<string>() : memberIds(state.graph!, session.canvasId);
    const { targetIds: targets, targetGroups } = normalizeInputTargets(isMinimalSession(session) ? { targetIds: [] } : payload, members);
    const artifacts = strings(payload.artifactIds ?? [], '附件');
    const versions: Record<string, number> = {};
    for (const ref of artifacts) {
      const artifact = state.artifacts.find(value =>
        value.id === ref && value.status !== 'deleted'
        && (value.workspaceId === session.workspaceId || (!value.temporary && value.canvasId === session.canvasId)));
      requireValue(artifact, '草稿附件不属于当前画布或工作区，或已经删除', 'OUT_OF_SCOPE'); versions[ref] = artifact.version;
    }
    const attachmentError=attachmentBatchError([...new Set(artifacts)].map(id=>state.artifacts.find(a=>a.id===id)!),attachmentLimits(state),session);
    requireValue(!attachmentError,attachmentError??'', 'ATTACHMENT_LIMIT');
    const current = state.tasks.find(task => task.sessionId===session.id && task.status!=='completed');
    const amended=Boolean(current);
    let task: Task;
    if (amended && current) {
      task = current; task.instructionRevision++; task.updatedAt = now();
      task.inputBindings.artifactIds = [...new Set([...task.inputBindings.artifactIds, ...artifacts])];
      Object.assign(task.inputBindings.artifactVersions, versions);
      for (const call of state.toolCalls.filter(call => call.taskId === task.id && call.status === 'prepared')) {
        call.status = 'rejected'; call.result = JSON.stringify({ status: 'rejected', reason: '用户补充已接收，旧指令下的未执行调用已作废' });
      }
      if (task.interaction?.kind === 'structure') {
        task.interaction = undefined; task.status = 'queued';
        for (const call of state.toolCalls.filter(call => call.taskId === task.id && call.status === 'waiting')) {
          call.status = 'rejected'; call.result = JSON.stringify({ status: 'rejected', reason: '用户补充改变了提案依据，请重新规划' });
        }
      }
    } else {
      const draftRequestId = payload.clientMessageId === undefined ? '00000000-0000-4000-8000-000000000000' : text(payload.clientMessageId, '草稿请求 ID', 200);
      task = { id: 'task:00000000-0000-4000-8000-000000000000', sessionId: session.id, workspaceId: session.workspaceId, canvasId: session.canvasId,
        rootUserMessageId: `user:${session.id}:${draftRequestId}`, clientRequestId: draftRequestId, instructionRevision: 1, appliedInstructionRevision: 0,
        status: 'queued', createdAt: now(), updatedAt: now(), inputBindings: { targetIds: targets, targetGroups: targetGroups ? structuredClone(targetGroups) : undefined, artifactIds: artifacts,
          artifactVersions: versions },
        readHashes: {},
        ...defaultTaskBudget(state.provider), usedTokens: 0, stepCount: 0, fencingToken: 0,
        relatedTaskId: current?.id ?? (intent === 'amend' ? payload.targetTaskId as string | undefined : undefined) };
      state.tasks.push(task);
      if (intent === 'amend' && payload.targetTaskId) state.messages.push({ id: 'preview:associated-status', workspaceId: session.workspaceId, taskId: task.id,
        role: 'system', text: '原任务已结束，本条补充已保存为关联的新任务。', version: 1, status: 'complete', phase: 'status', createdAt: now(),
        relatedOperationIds: [], targetRefs: [], sourceRefs: [], instructionRevision: task.instructionRevision });
    }
    task.webSearchAllowed = resolveWebSearchAllowed(state, payload.webSearch);
    if (modelSelection) task.modelSelection = modelSelection;
    const draftMessageId = amended ? `user:${session.id}:${payload.clientMessageId ?? '00000000-0000-4000-8000-000000000000'}` : task.rootUserMessageId;
    state.messages.push({ id: draftMessageId, workspaceId: session.workspaceId, taskId: task.id,
      role: 'user', text: body, version: 1, status: 'complete', phase: amended ? 'amendment' : 'request', createdAt: now(), relatedOperationIds: [], targetRefs: targets, targetGroups,
      sourceRefs: artifacts.map(ref => ({ kind: 'artifact' as const, id: ref, version: versions[ref] })), instructionRevision: task.instructionRevision });
    state.messages.at(-1)!.partSeq=amended?(state.presentationParts?.filter(p=>p.taskId===task.id&&p.seq>0).at(-1)?.seq??1):0;
    state.messages.at(-1)!.attachments = artifacts.map(ref => ({ kind: 'artifact' as const, id: ref, version: versions[ref] }));
    registerSessionTask(state,session.id,task.id);
    claimTaskNotices(state,session.workspaceId,task.id);
    if(payload.progressSelection!==undefined){const message=state.messages.at(-1)!;message.progressSelection=normalizeProgressSelection(state,session.id,payload.progressSelection as NonNullable<SendInput['progressSelection']>);message.selectedProgress=selectedProgressPayload(state,session.id,message.progressSelection);}
    if (['queued', 'waiting_resource'].includes(task.status)) task.status = 'running';
    const protocol: ProtocolMessage[] = structuredClone(task.checkpoint?.protocol ?? []);
    if (protocol.length) {
      const requested = new Set(protocol.flatMap(message => message.toolCalls?.map(call => call.id) ?? []));
      for (const call of state.toolCalls.filter(call => call.taskId === task.id && requested.has(call.providerCallId)
        && !protocol.some(message => message.role === 'tool' && message.toolCallId === call.providerCallId))) {
        if (call.result !== undefined) protocol.push({ role: 'tool', content: call.result, toolCallId: call.providerCallId });
      }
      if (task.instructionRevision > task.appliedInstructionRevision) for (const message of state.messages.filter(message => message.taskId === task.id
        && message.role === 'user' && (message.instructionRevision ?? 1) > task.appliedInstructionRevision)) {
        if (!protocol.some(value => value.role === 'user' && value.content === message.text)) protocol.push({ role: 'user', content: message.text });
      }
    }
    return sanitizeManifest(this.runtime.previewState(state, task, protocol.length ? protocol : undefined));
  }

  private async testConnection(payload: Record<string, unknown>): Promise<ConnectionTestResult> {
    const input = payload.provider;
    if (!object(input) || !Object.keys(input).every(field => ['protocol', 'baseUrl', 'model', 'apiFamily'].includes(field))
      || typeof input.baseUrl !== 'string' || typeof input.model !== 'string'
      || (input.protocol !== 'chat-completions' && input.protocol !== 'responses')
      || (payload.credential !== undefined && !usableCredential(payload.credential))) {
      return { ok: false, message: '请检查 API 地址、协议、模型名称与密钥。' };
    }
    const previous = this.repo.state.provider;
    const sameOrigin = !!connectionOrigin(input.baseUrl) && connectionOrigin(previous.baseUrl) === connectionOrigin(input.baseUrl);
    const credential = payload.credential ?? (sameOrigin ? this.repo.credential : '');
    if (!usableCredential(credential)) {
      return { ok: false, message: sameOrigin ? '请输入 API 密钥后再测试连接。' : '测试新端点需要填写该端点的 API 密钥。' };
    }
    const started = performance.now();
    try {
      const provider = updateExecutionProvider(sameOrigin ? previous : DEFAULT_PROVIDER, {
        ...input, contextWindow: 2048, maxInputTokens: undefined, contextPresetTokens: undefined, maxOutputTokens: 16,
        thinkingEffort: 'none', stream: false, includeEncryptedReasoning: false, timeoutMs: 15000, idleTimeoutMs: 15000,
        maxResponseBytes: 64 * 1024,
      });
      if (payload.credential === undefined) assertCredentialOrigin(provider, previous.baseUrl);
      await callModel(provider, credential, { messages: [{ role: 'user', content: 'Reply OK.' }], tools: [] });
      return { ok: true, message: '连接成功。', latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      const messages = {
        invalid_config: '请检查 API 地址、协议与模型名称。',
        authentication: '服务拒绝了请求，请检查 API 密钥或模型权限。',
        timeout: '连接测试超时，请检查 API 地址和网络。',
        rate_limit: '服务暂时限制了请求，请稍后重试。',
      } as const;
      const message = error instanceof ProviderError && Object.hasOwn(messages, error.code)
        ? messages[error.code as keyof typeof messages] : '连接测试失败，请检查 API 地址、协议与模型名称。';
      return { ok: false, message, latencyMs: Math.round(performance.now() - started) };
    }
  }

  private async saveSettings(payload: Record<string, unknown>) {
    requireValue(!this.credentialStorageUnavailable, '本地凭据暂不可用。请检查系统加密服务和数据目录权限后重启图记。', 'CREDENTIAL_STORAGE_FAILED');
    requireValue(object(payload.provider), '缺少提供方配置');
    const allowed = ['protocol', 'baseUrl', 'model', 'contextWindow', 'contextPresetTokens', 'maxInputTokens', 'workNotesPercent', 'maxOutputTokens', 'supportsTools', 'supportsVision', 'visionModels', 'webSearchEnabled', 'webSearchProvider', 'timeoutMs', 'idleTimeoutMs', 'chatTokenLimit', 'includeUsage', 'includeEncryptedReasoning', 'toolCallProtocol', 'stream', 'maxResponseBytes', 'apiFamily', 'thinkingEffort'];
    requireValue(Object.keys(payload.provider).every(key => allowed.includes(key)), '提供方配置含有未知字段；凭据只能放入独立凭据参数');
    const previous = this.repo.state.provider, config = this.options.apiConfiguration;
    const provider = config ? config.executionSettings(payload.provider, previous) : updateExecutionProvider(previous, payload.provider);
    const web = payload.webSearch === undefined ? {} : payloadObject(payload.webSearch);
    requireValue(Object.keys(web).every(key => ['baseUrl', 'credential', 'forgetCredential'].includes(key)), '独立联网配置含有未知字段');
    for (const change of [payload, web]) {
      requireValue(change.credential === undefined || usableCredential(change.credential), '调用凭据格式无效');
      requireValue(change.forgetCredential === undefined || typeof change.forgetCredential === 'boolean', '忘记凭据开关无效');
      requireValue(!(change.forgetCredential && change.credential !== undefined), '不能同时保存和删除凭据');
    }

    const previousWeb = this.repo.webConnection ?? { baseUrl: DEFAULT_WEB_BASE_URL, timeoutMs: 60000 };
    const webBaseUrl = web.baseUrl === undefined ? previousWeb.baseUrl : text(web.baseUrl, '独立联网地址', 8192).trim() || DEFAULT_WEB_BASE_URL;
    requireValue(connectionOrigin(webBaseUrl), '独立联网地址必须是 HTTP(S) 地址，且不含用户名、密码、查询参数或片段。');
    const executionOriginChanged = connectionOrigin(previous.baseUrl) !== connectionOrigin(provider.baseUrl);
    const webOriginChanged = connectionOrigin(previousWeb.baseUrl) !== connectionOrigin(webBaseUrl);
    const credential = typeof payload.credential === 'string' ? payload.credential
      : payload.forgetCredential || executionOriginChanged ? '' : this.repo.credential;
    const webConnection: WebConnection = { baseUrl: webBaseUrl, timeoutMs: previousWeb.timeoutMs,
      credential: typeof web.credential === 'string' ? web.credential
        : web.forgetCredential || webOriginChanged ? undefined : previousWeb.credential };
    const credentialChanged = payload.credential !== undefined || payload.forgetCredential === true
      || web.credential !== undefined || web.forgetCredential === true || webOriginChanged
      || !sameConnectionEndpoint(previous.baseUrl, provider.baseUrl);
    const providerChanged = providerFingerprint(provider) !== providerFingerprint(previous) || webBaseUrl !== previousWeb.baseUrl;
    const requireIdle = () => requireValue(!(providerChanged || credentialChanged) || !this.runtime.hasActiveRuns(),
      '模型调用或工具执行尚未停止，请先停止当前任务再更改连接或密钥。', 'PROVIDER_BUSY');
    requireIdle();

    const capability = webCapabilityAvailable(provider, usableCredential(credential), webConnectionHasCredential(webConnection));
    const continuationChanged = continuationRouteChanged(previous, provider) || credential !== this.repo.credential
      || capability !== (this.repo.state.webCapabilityAvailable === true);
    const storage = this.options.credentialStorage;
    const finalStored = credentialChanged ? packCredentials(provider, credential, webConnection) : null;
    requireValue(!config || !finalStored || storage, '系统加密凭据存储不可用，无法保存密钥。', 'CREDENTIAL_STORAGE_FAILED');
    let previousStored: string | null = null;
    let staged: ReturnType<ApiConfiguration['stageCredentials']> | undefined;
    let credentialReplaced = false;
    let restoreConfiguration: (() => void) | undefined;
    try {
      if (credentialChanged && storage) {
        previousStored = await this.readCredentials();
        requireIdle();
        if (previousStored || finalStored || this.repo.credential || previousWeb.credential) {
          staged = config?.stageCredentials(previousStored, previous.baseUrl, finalStored);
          const replacement = staged?.staged ?? finalStored;
          if (replacement) await storage.set(replacement);
          else await storage.clear();
          this.credentialFilePresent = !!replacement;
          credentialReplaced = true;
        }
      }
      requireIdle();
      requireValue(!this.closed, '本地服务已关闭', 'SERVICE_CLOSED');
      restoreConfiguration = config?.saveExecution(provider, webConnection, credentialChanged, staged?.revision);
      this.commitExecutionSettings(provider, credential, webConnection, { credentialChanged, continuationChanged, credentialRevision: staged?.revision });
    } catch (cause) {
      let configurationRestoreFailed = false;
      try { restoreConfiguration?.(); } catch { configurationRestoreFailed = true; }
      if (configurationRestoreFailed) {
        // Leave both encrypted generations intact. Startup can restore the
        // previous settings using the revision that actually committed.
        this.credentialStorageUnavailable = true;
        throw new DomainError('API 配置文件恢复失败。请检查数据目录权限后重启图记以恢复上次设置。', 'API_CONFIG_RESTORE_FAILED', 500);
      }
      if (credentialReplaced && storage) {
        try {
          // A staged file already contains the exact previous pair, including an empty pair on first setup.
          await storage.set(staged?.rollback ?? previousStored ?? EMPTY_CREDENTIALS);
          this.credentialFilePresent = true;
        } catch {
          if (!staged) throw new DomainError('系统凭据存储恢复失败，请重启应用核对密钥。', 'CREDENTIAL_STORAGE_FAILED', 500);
        }
      }
      throw cause;
    }
    const credentialCleanupPending = staged && storage ? !await this.compactCredentials(storage, staged) : false;
    return { provider: structuredClone(provider), credentialConfigured: usableCredential(credential), webCapabilityAvailable: capability, credentialCleanupPending,
      webCredentialConfigured: webConnectionHasCredential(webConnection) };
  }

  private commitExecutionSettings(provider: ProviderConfig, credential: string, webConnection: WebConnection,
    options: { credentialChanged: boolean; continuationChanged: boolean; credentialRevision?: string; boot?: { attachments?: AppSnapshot['attachmentLimits'] } }) {
    this.repo.transaction((state, tx) => {
      // Host-only commit marker. No keys or credential material enter SQLite or public snapshots.
      if (options.credentialRevision) {
        this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('credential_revision',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
          .run(JSON.stringify(options.credentialRevision));
      }
      tx.touchMeta('provider');
      state.provider = provider;
      if (options.boot) {
        tx.touchMeta('attachmentLimits');
        state.attachmentLimits = options.boot.attachments;
      }
      if (usableCredential(credential) && !state.setupCompleted) {
        tx.touchMeta('setupCompleted');
        state.setupCompleted = true;
      }
      if (options.continuationChanged) {
        const replanning = new Set<string>();
        for (const call of state.toolCalls) if (['prepared', 'waiting'].includes(call.status)) {
          tx.touch('toolCalls', call);
          call.status = 'rejected'; call.result = undefined; replanning.add(call.taskId);
        }
        for (const change of state.changes) if (change.status === 'proposed') { tx.touch('changes', change).status = 'superseded'; replanning.add(change.taskId); }
        for (const task of state.tasks) {
          if (task.checkpoint) for (const message of task.checkpoint.protocol) if (message.responseItems !== undefined || message.reasoningContent !== undefined) {
            tx.touch('tasks', task);
            delete message.responseItems; delete message.reasoningContent;
          }
          if (replanning.has(task.id) && task.status !== 'completed') {
            tx.touch('tasks', task);
            task.checkpoint = undefined; task.interaction = undefined; task.fencingToken++;
            if (task.status !== 'queued') task.status = 'paused';
            task.error = '模型连接或工具能力已改变，旧工具提案与私有续接已清除；续接时将按公开上下文重新规划。';
          }
        }
        for (const manifest of state.contextManifests) sanitizeManifest(tx.touch('contextManifests', manifest));
      }
      for (const workspace of state.workspaces) if (Object.hasOwn(workspace, 'memoryAttempt')) delete tx.touch('workspaces', workspace).memoryAttempt;
      this.repo.event('system', 'settings.updated', { provider: { protocol: provider.protocol, model: provider.model }, credentialChanged: options.credentialChanged });
      tx.afterCommit(() => {
        this.repo.credential = credential;
        this.repo.webConnection = webConnection;
        if (options.continuationChanged) this.runtime.clearPrivateContinuations();
      }, 'beforePublish');
      if (!options.boot) tx.afterCommit(() => this.runtime.kick());
    });
  }

  /** Streaming two-phase source ingest: stream raw bytes -> SHA-256 -> commit `stored` + parse_jobs -> async ParseManager. */
  async uploadSourceStream(request: IncomingMessage, meta: StreamUploadMeta, signal: AbortSignal): Promise<Artifact> {
    await this.ready();
    requireValue(!this.closed, '本地服务已关闭', 'SERVICE_CLOSED');
    requireValue(!this.maintenance, '本地资料正在维护，请稍后重试', 'MAINTENANCE');
    const session = this.userSession(meta.sessionId);
    const limits = attachmentLimits(this.repo.state);
    const name = path.basename(text(meta.name, '附件名称', 1000)).slice(0, 255);
    requireValue(name, '缺少附件名称');
    const mime = text(meta.mimeType || 'application/octet-stream', '附件 MIME', 256);
    const folderPath = normalizeFolderPath(meta.folderPath);
    const temporary = meta.temporary === true || session.mode === 'temporary';

    // Pre-flight checks BEFORE buffering stream bytes.
    if (meta.contentLength !== undefined) {
      if (meta.contentLength <= 0) {
        throw new DomainError('上传资料为空，未创建空引用', 'INVALID_ARGUMENT', 400);
      }
      if (meta.contentLength > limits.fileBytes) {
        throw new DomainError(`上传资料超过本地 ${limits.fileBytes / 1048576} MiB 上限`, 'ATTACHMENT_LIMIT', 413);
      }
      const problem = attachmentBatchError([{ name, mimeType: mime, size: meta.contentLength }], limits, session);
      requireValue(!problem, problem ?? '附件超过限制', 'ATTACHMENT_LIMIT');
    } else if (isMinimalSession(session)) {
      const problem = attachmentBatchError([{ name, mimeType: mime, size: 1 }], limits, session);
      requireValue(!problem, problem ?? '极简模式仅支持上传图片', 'ATTACHMENT_LIMIT');
    }

    // Early idempotency hint check (authoritative check + unique insert happens inside the commit transaction).
    if (meta.idempotencyKey) {
      const priorIdem = this.repo.cold.getUploadIdempotency(session.id, meta.idempotencyKey);
      if (priorIdem) {
        const existing = this.repo.state.artifacts.find(a => a.id === priorIdem.sourceId && a.status !== 'deleted');
        if (existing) {
          // Still consume/verify stream hash inside commit if caller retries with different payload; for identical key replay
          // we check content after streaming so conflicting body with same key gets 409 IDEMPOTENCY_CONFLICT.
        }
      }
    }

    const intentId = id('intent:');
    const stagingDir = path.join(this.artifactDirectory, 'staging');
    await fs.mkdir(stagingDir, { recursive: true });
    const tempPath = path.join(stagingDir, `${intentId}.part`);
    this.repo.transaction(() => { this.repo.cold.recordUploadIntent(intentId, tempPath); });

    const hasher = createHash('sha256');
    let totalBytes = 0;
    let holdAcquired = false;
    let objectWritten = false;
    let writtenHash: string | undefined;
    try {
      // Stream to staging file with backpressure WITHOUT destroying the HTTP request on 413 size overflow
      // so the server can reliably write and flush the structured 413 JSON response.
      const out = createWriteStream(tempPath, { flags: 'wx' });
      let writeStreamErr: Error | undefined;
      const streamError = new Promise<never>((_resolve, reject) => {
        out.once('error', err => { writeStreamErr = err; reject(err); });
      });
      // Prevent Node unhandledRejection if signal aborts before `streamError` enters a `Promise.race`.
      streamError.catch(() => undefined);
      const abortListener = () => { out.destroy(new DomainError('上传已中断，临时文件已清理', 'UPLOAD_CANCELLED', 499)); };
      signal.addEventListener('abort', abortListener, { once: true });
      try {
        for await (const rawChunk of request) {
          if (writeStreamErr) throw writeStreamErr;
          if (signal.aborted || this.closed) {
            throw new DomainError('上传已中断，临时文件已清理', 'UPLOAD_CANCELLED', 499);
          }
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          totalBytes += buf.byteLength;
          if (totalBytes > limits.fileBytes) {
            // Drain unread request body asynchronously without tearing down the TCP socket before sending 413.
            request.resume();
            throw new DomainError(`上传资料超过本地 ${limits.fileBytes / 1048576} MiB 上限`, 'ATTACHMENT_LIMIT', 413);
          }
          hasher.update(buf);
          if (!out.write(buf)) {
            await Promise.race([
              new Promise<void>(resolve => out.once('drain', resolve)),
              streamError,
            ]);
          }
        }
        await Promise.race([
          new Promise<void>(resolve => out.end(resolve)),
          streamError,
        ]);
      } catch (err) {
        if (!out.destroyed) out.destroy();
        throw err;
      } finally {
        signal.removeEventListener('abort', abortListener);
      }
      if (signal.aborted || this.closed) throw new DomainError('上传已中断，临时文件已清理', 'UPLOAD_CANCELLED', 499);
      requireValue(totalBytes > 0, '上传资料为空，未创建空引用');

      const sourceHash = hasher.digest('hex');

      // Early idempotency check BEFORE writing objects/<hash> to avoid creating orphan files on deterministic 409 conflicts.
      if (meta.idempotencyKey) {
        const earlyIdem = this.repo.cold.getUploadIdempotency(session.id, meta.idempotencyKey);
        if (earlyIdem) {
          if (earlyIdem.sourceHash !== sourceHash) {
            throw new DomainError('相同幂等键携带了不同的资料内容', 'IDEMPOTENCY_CONFLICT', 409);
          }
          const existingArt = this.repo.state.artifacts.find(a => a.id === earlyIdem.sourceId);
          if (existingArt) {
            const cleaned = await fs.rm(tempPath, { force: true }).then(() => true, () => false);
            if (cleaned) this.repo.transaction(() => { this.repo.cold.clearUploadIntent(intentId); });
            return { ...structuredClone(existingArt), chunkCount: existingArt.chunkCount ?? existingArt.chunks.length, chunks: [] };
          }
        }
      }

      // Acquire transactional `upload_intent` object hold BEFORE reading/writing objects/<hash> or decoding,
      // waiting cleanly if GC is currently unlinking this exact hash.
      for (let attempt = 0; attempt < 40; attempt++) {
        if (signal.aborted || this.closed) throw new DomainError('上传已中断，临时文件已清理', 'UPLOAD_CANCELLED', 499);
        if (this.repo.cold.isObjectMarkedForGc(sourceHash)) {
          await Promise.race([
            this.temporaryCleanupChain.catch(() => undefined),
            new Promise<void>(r => setTimeout(r, 25)),
          ]);
          continue;
        }
        try {
          this.repo.transaction(() => {
            this.repo.cold.recordUploadIntent(intentId, tempPath, sourceHash);
            this.repo.cold.addHold('upload_intent', intentId, 'object', sourceHash);
          });
          holdAcquired = true;
          break;
        } catch {
          await new Promise<void>(r => setTimeout(r, 25));
        }
      }
      requireValue(holdAcquired, '目标原件正在清理，请稍后重试上传', 'GC_BUSY');

      const bytes = await fs.readFile(tempPath);
      const detected = detectSourceFormat(name, mime, bytes);
      if (isMinimalSession(session) && detected.format !== 'image') {
        throw new DomainError('极简模式仅支持上传图片（PNG、JPEG、WebP、GIF）', 'ATTACHMENT_LIMIT', 400);
      }

      await storeOriginalBytes(this.artifactDirectory, sourceHash, bytes);
      objectWritten = true;
      writtenHash = sourceHash;
      const tempRemoved = await fs.rm(tempPath, { force: true }).then(() => true, () => false);

      // Images decode fast and need width/height immediately for prompt inclusion.
      if (detected.format === 'image') {
        const dimensions = validateImageDimensions(imageHeader(bytes), limits);
        const canvasModule = '@napi-rs/canvas';
        const { loadImage } = await import(canvasModule);
        const decoded = await loadImage(bytes);
        requireValue(decoded.width * decoded.height <= limits.imagePixels, '图片解码像素超过上限', 'IMAGE_SIZE_LIMIT');
        const sourceId = id('artifact:');
        const createdAt = now();
        const versionKey = makeVersionKey(sourceId, 1, 1);
        const capabilities = ColdSourceStore.capabilitiesForFormat('image', 'available');
        const brief = `图片 ${decoded.width}×${decoded.height}`;
        const artifact: Artifact = {
          id: sourceId, sourceId, canvasId: session.canvasId, workspaceId: session.workspaceId,
          name, mimeType: detected.mimeType, format: 'image', folderPath,
          ...(temporary ? { temporary: true } : {}),
          version: 1, parseGeneration: 1, versionKey, createdAt,
          status: 'ready', ingestPhase: 'ready', visualState: 'available',
          size: totalBytes, hash: sourceHash, chunks: [], chunkCount: 0,
          width: decoded.width, height: decoded.height, firstFrameOnly: dimensions.firstFrameOnly,
          capabilities, brief,
        };
        const committed = this.repo.transaction((state, tx) => {
          const owner = state.sessions.find(s => s.id === session.id);
          requireValue(owner?.lifecycle === 'active', '上传期间会话已归档或删除', 'SOURCE_CHANGED');
          if (owner.mode === 'temporary') touchTemporary(tx.touch('sessions', owner));
          if (meta.idempotencyKey) {
            const priorIdem = this.repo.cold.getUploadIdempotency(session.id, meta.idempotencyKey);
            if (priorIdem) {
              if (priorIdem.sourceHash !== sourceHash) {
                throw new DomainError('相同幂等键携带了不同的资料内容', 'IDEMPOTENCY_CONFLICT', 409);
              }
              this.repo.cold.removeHolds('upload_intent', intentId);
              if (tempRemoved) this.repo.cold.clearUploadIntent(intentId);
              const existingArt = state.artifacts.find(a => a.id === priorIdem.sourceId);
              if (existingArt) return { ...structuredClone(existingArt), chunkCount: existingArt.chunkCount ?? existingArt.chunks.length, chunks: [] };
            }
            this.repo.cold.recordUploadIdempotency(session.id, meta.idempotencyKey, sourceHash, sourceId);
          }
          this.repo.cold.addHold(temporary ? 'workspace' : 'canvas_source', temporary ? session.workspaceId : sourceId, 'object', sourceHash);
          this.repo.cold.addHold(temporary ? 'workspace' : 'canvas_source', temporary ? session.workspaceId : sourceId, 'version', versionKey);
          this.repo.cold.removeHolds('upload_intent', intentId);
          if (tempRemoved) this.repo.cold.clearUploadIntent(intentId);
          this.repo.cold.upsertCanvasSource({
            id: sourceId, canvasId: session.canvasId, folderPath, name,
            currentVersion: 1, currentParseGeneration: 1, currentVersionKey: versionKey,
            lifecycle: 'active', temporary, workspaceId: session.workspaceId, createdAt, updatedAt: createdAt,
          });
          this.repo.cold.upsertSourceVersion({
            versionKey, sourceId, canvasId: session.canvasId, version: 1, parseGeneration: 1,
            sourceHash, name, mimeType: detected.mimeType, format: 'image', size: totalBytes,
            ingestPhase: 'ready', status: 'ready', capabilities, metrics: {}, brief,
            visualState: 'available', width: decoded.width, height: decoded.height,
            firstFrameOnly: dimensions.firstFrameOnly, createdAt,
          });
          this.repo.cold.saveOutline(versionKey, { versionKey, format: 'image', kind: 'image', totalTokens: 0, summary: brief });
          tx.add('artifacts', artifact);
          const ws = tx.touch('workspaces', state.workspaces.find(w => w.id === session.workspaceId)!);
          if (!ws.artifactIds.includes(sourceId)) ws.artifactIds.push(sourceId);
          this.upsertActiveSourceAnchor(ws, sourceId, 1, 1, versionKey, 'uploaded');
          this.repo.markColdMutation();
          this.repo.event(session.workspaceId, 'artifact.completed', {
            artifactId: sourceId, sourceId, versionKey, status: 'ready', ...(temporary ? { temporary: true } : {}),
          });
          return { ...structuredClone(artifact), chunkCount: 0, chunks: [] };
        });
        holdAcquired = false;
        return committed;
      }

      // Document two-phase ingest: commit `stored` + `parse_jobs` atomically, then dispatch async worker.
      const sourceId = id('artifact:');
      const jobId = id('parse:');
      const createdAt = now();
      const versionKey = makeVersionKey(sourceId, 1, 1);
      const capabilities = ColdSourceStore.capabilitiesForFormat(detected.format);
      const artifact: Artifact = {
        id: sourceId, sourceId, canvasId: session.canvasId, workspaceId: session.workspaceId,
        name, mimeType: detected.mimeType, format: detected.format, folderPath,
        ...(temporary ? { temporary: true } : {}),
        ...(detected.encoding ? { encoding: detected.encoding } : {}),
        version: 1, parseGeneration: 1, versionKey, createdAt,
        status: 'stored', ingestPhase: 'stored', size: totalBytes, hash: sourceHash, chunks: [], chunkCount: 0,
        capabilities, brief: `${detected.format.toUpperCase()}（待解析）`,
      };
      const parseJob = {
        jobId, sourceId, canvasId: session.canvasId, workspaceId: session.workspaceId, sessionId: session.id,
        version: 1, parseGeneration: 1, sourceHash, name, mimeType: detected.mimeType,
        imagesOnly: isMinimalSession(session), status: 'queued' as const,
        ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}),
        createdAt, updatedAt: createdAt,
      };
      let replayedArtifact: Artifact | undefined;
      this.repo.transaction((state, tx) => {
        const owner = state.sessions.find(s => s.id === session.id);
        requireValue(owner?.lifecycle === 'active', '上传期间会话已归档或删除', 'SOURCE_CHANGED');
        if (owner.mode === 'temporary') touchTemporary(tx.touch('sessions', owner));
        if (meta.idempotencyKey) {
          const priorIdem = this.repo.cold.getUploadIdempotency(session.id, meta.idempotencyKey);
          if (priorIdem) {
            if (priorIdem.sourceHash !== sourceHash) {
              throw new DomainError('相同幂等键携带了不同的资料内容', 'IDEMPOTENCY_CONFLICT', 409);
            }
            this.repo.cold.removeHolds('upload_intent', intentId);
            if (tempRemoved) this.repo.cold.clearUploadIntent(intentId);
            const existingArt = state.artifacts.find(a => a.id === priorIdem.sourceId);
            if (existingArt) {
              replayedArtifact = { ...structuredClone(existingArt), chunkCount: existingArt.chunkCount ?? existingArt.chunks.length, chunks: [] };
              return;
            }
          }
          this.repo.cold.recordUploadIdempotency(session.id, meta.idempotencyKey, sourceHash, sourceId);
        }
        this.repo.cold.addHold(temporary ? 'workspace' : 'canvas_source', temporary ? session.workspaceId : sourceId, 'object', sourceHash);
        this.repo.cold.addHold(temporary ? 'workspace' : 'canvas_source', temporary ? session.workspaceId : sourceId, 'version', versionKey);
        this.repo.cold.removeHolds('upload_intent', intentId);
        if (tempRemoved) this.repo.cold.clearUploadIntent(intentId);
        this.repo.cold.upsertCanvasSource({
          id: sourceId, canvasId: session.canvasId, folderPath, name,
          currentVersion: 1, currentParseGeneration: 1, currentVersionKey: versionKey,
          lifecycle: 'active', temporary, workspaceId: session.workspaceId, createdAt, updatedAt: createdAt,
        });
        this.repo.cold.upsertSourceVersion({
          versionKey, sourceId, canvasId: session.canvasId, version: 1, parseGeneration: 1,
          sourceHash, name, mimeType: detected.mimeType, format: detected.format, size: totalBytes,
          ingestPhase: 'stored', status: 'stored', capabilities, metrics: {}, brief: artifact.brief,
          encoding: detected.encoding, createdAt,
        });
        this.repo.cold.createParseJob(parseJob);
        tx.add('artifacts', artifact);
        const ws = tx.touch('workspaces', state.workspaces.find(w => w.id === session.workspaceId)!);
        if (!ws.artifactIds.includes(sourceId)) ws.artifactIds.push(sourceId);
        this.upsertActiveSourceAnchor(ws, sourceId, 1, 1, versionKey, 'uploaded');
        this.repo.markColdMutation();
        this.repo.event(session.workspaceId, 'artifact.stored', {
          jobId, artifactId: sourceId, sourceId, versionKey, name, ...(temporary ? { temporary: true } : {}),
        });
      });
      holdAcquired = false;
      if (replayedArtifact) return replayedArtifact;
      const responseArtifact = { ...structuredClone(artifact), chunkCount: 0, chunks: [] };
      this.parseManager.enqueue(parseJob);
      return responseArtifact;
    } catch (error) {
      const removed = await fs.rm(tempPath, { force: true }).then(() => true, () => false);
      try {
        this.repo.transaction(() => {
          if (holdAcquired) this.repo.cold.removeHolds('upload_intent', intentId);
          if (removed) this.repo.cold.clearUploadIntent(intentId);
          if (objectWritten && writtenHash) {
            const prev = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
            const list = [...new Set([...(prev ? JSON.parse(String(prev.body)) as string[] : []), writtenHash])];
            this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(list));
          }
        });
      } catch { /* Startup recovery will clean remaining upload intent. */ }
      throw error;
    }
  }

  private upsertActiveSourceAnchor(
    workspace: AppSnapshot['workspaces'][number],
    sourceId: string,
    version: number,
    parseGeneration: number,
    versionKey: string,
    origin: 'uploaded' | 'user_mentioned' | 'ai_pulled',
    taskId?: string,
  ) {
    const anchors = workspace.activeSources ??= [];
    const existing = anchors.find(a => a.versionKey === versionKey || (a.sourceId === sourceId && a.version === version));
    const ts = now();
    if (existing) {
      existing.versionKey = versionKey;
      existing.parseGeneration = parseGeneration;
      existing.lastUsedAt = ts;
      if (taskId) existing.anchorTaskId = taskId;
    } else {
      anchors.push({ sourceId, version, parseGeneration, versionKey, via: origin, addedAt: ts, lastUsedAt: ts, ...(taskId ? { anchorTaskId: taskId } : {}) });
    }
  }

  private listCanvasSources(payload: Record<string, unknown>) {
    const sessionId = payload.sessionId !== undefined ? text(payload.sessionId, '会话 ID', 1000) : undefined;
    const session = sessionId ? this.userSession(sessionId) : undefined;
    const canvasId = payload.canvasId !== undefined ? text(payload.canvasId, '画布 ID', 1000) : session?.canvasId;
    requireValue(canvasId, '缺少画布 ID');
    const includeDeleted = payload.includeDeleted === true;
    const sources = this.repo.cold.listCanvasSources(canvasId, includeDeleted).filter(source => {
      if (!source.temporary) return true;
      return session ? source.workspaceId === session.workspaceId : false;
    });
    return { canvasId, sources };
  }

  private assertCanvasSourceWritable(session: Session, isTemporary: boolean, ownerWorkspaceId?: string) {
    if (session.mode === 'temporary' && !isTemporary) {
      throw new DomainError('临时会话仅可浏览和引用画布共享资料，不能修改或删除', 'OUT_OF_SCOPE', 403);
    }
    if (isTemporary) requireValue(ownerWorkspaceId === session.workspaceId, '临时资料仅归属当前工作区', 'OUT_OF_SCOPE');
  }

  private async deleteCanvasSource(payload: Record<string, unknown>, options: { requireOwnerWorkspace?: boolean } = {}) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    let sourceHashToGc: string | undefined;
    this.repo.transaction((state, tx) => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, true).find(s => s.id === sourceId);
      const artifact = state.artifacts.find(a => a.id === sourceId && (a.canvasId === session.canvasId || a.workspaceId === session.workspaceId));
      if (options.requireOwnerWorkspace) {
        requireValue(
          artifact && artifact.workspaceId === session.workspaceId
            && (payload.expectedVersion === undefined || payload.expectedVersion === artifact.version),
          '资料不属于工作区或版本已改变',
          'VERSION_CONFLICT',
        );
      } else {
        requireValue(source || artifact, '资料不存在或不属于当前画布', 'NOT_FOUND');
        if (payload.expectedVersion !== undefined) {
          const currentVersion = artifact?.version ?? source?.currentVersion;
          requireValue(currentVersion === payload.expectedVersion, '资料版本已改变', 'VERSION_CONFLICT');
        }
      }
      const isTemporary = Boolean(source?.temporary || artifact?.temporary);
      const ownerWorkspaceId = source?.workspaceId ?? artifact?.workspaceId;
      this.assertCanvasSourceWritable(session, isTemporary, ownerWorkspaceId);
      const bound = state.tasks.filter(task => (task.canvasId === session.canvasId || task.workspaceId === session.workspaceId)
        && (task.inputBindings.artifactIds.includes(sourceId) || effectiveArtifacts(state, task).some(value => value.ref.id === sourceId)));
      requireValue(!bound.some(active), '请先停止引用该资料的活动任务', 'SOURCE_BUSY');
      if (artifact) {
        tx.touch('artifacts', artifact);
        artifact.status = 'deleted';
        artifact.lifecycle = 'deleted';
        sourceHashToGc = artifact.hash;
      }
      if (source) {
        sourceHashToGc ??= source.sourceHash;
        this.repo.cold.upsertCanvasSource({ ...source, lifecycle: 'deleted', updatedAt: now() });
        this.repo.cold.removeHolds('canvas_source', source.id);
      }
      const versionKeys = this.repo.cold.listSourceVersionKeysForSource(sourceId);
      if (isTemporary && ownerWorkspaceId) {
        const candidateHashes = new Set<string>();
        if (sourceHashToGc) candidateHashes.add(sourceHashToGc);
        for (const vk of versionKeys) {
          const sv = this.repo.cold.getSourceVersion(vk);
          if (sv?.sourceHash) candidateHashes.add(sv.sourceHash);
          this.repo.cold.removeHold('workspace', ownerWorkspaceId, 'version', vk);
        }
        for (const objHash of candidateHashes) {
          const stillHeldByWorkspace = this.repo.cold.hasWorkspaceVersionHoldForObject(ownerWorkspaceId, objHash)
            || state.artifacts.some(a =>
              a.id !== sourceId && a.workspaceId === ownerWorkspaceId && a.temporary && a.status !== 'deleted' && a.hash === objHash);
          if (!stillHeldByWorkspace) this.repo.cold.removeHold('workspace', ownerWorkspaceId, 'object', objHash);
        }
      }
      for (const vk of versionKeys) {
        this.repo.cold.deleteSourceVersionData(vk);
      }
      for (const ws of state.workspaces) {
        if (ws.activeSources?.some(a => a.sourceId === sourceId)) tx.touch('workspaces', ws).activeSources = ws.activeSources.filter(a => a.sourceId !== sourceId);
      }
      for (const task of bound) if (task.checkpoint !== undefined) tx.touch('tasks', task).checkpoint = undefined;
      if (sourceHashToGc && shaPattern.test(sourceHashToGc)) {
        const pending = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
        const hashes = [...new Set([...(pending ? JSON.parse(String(pending.body)) as string[] : []), sourceHashToGc])];
        this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(hashes));
      }
      this.repo.markColdMutation();
      this.repo.event(session.workspaceId, 'artifact.deleted', { artifactId: sourceId, sourceId });
      this.runtime.clearSummaryCache();
    });
    await this.cleanupTemporaryArtifacts().catch(() => undefined);
    return { ok: true };
  }

  private async retryCanvasSource(payload: Record<string, unknown>) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    let parseJob!: {
      jobId: string; sourceId: string; canvasId: string; workspaceId: string; sessionId: string;
      version: number; parseGeneration: number; sourceHash: string; name: string; mimeType: string;
      imagesOnly: boolean; status: 'queued'; createdAt: string; updatedAt: string;
    };
    let versionKey!: string;
    this.repo.transaction((state, tx) => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId);
      requireValue(source, '资料不存在或已删除', 'NOT_FOUND');
      this.assertCanvasSourceWritable(session, Boolean(source.temporary), source.workspaceId);
      if (payload.expectedVersion !== undefined) {
        requireValue(source.currentVersion === payload.expectedVersion, '资料版本已经改变或无权重试', 'VERSION_CONFLICT');
      }
      const nextGen = this.repo.cold.nextParseGeneration(source.id, source.currentVersion);
      versionKey = makeVersionKey(source.id, source.currentVersion, nextGen);
      requireValue(!this.repo.cold.getSourceVersion(versionKey), '目标解析代版本键已存在，拒绝覆盖', 'VERSION_CONFLICT');
      const jobId = id('parse:');
      const ts = now();
      parseJob = {
        jobId, sourceId: source.id, canvasId: source.canvasId, workspaceId: session.workspaceId, sessionId: session.id,
        version: source.currentVersion, parseGeneration: nextGen, sourceHash: source.sourceHash,
        name: source.name, mimeType: source.mimeType, imagesOnly: isMinimalSession(session),
        status: 'queued', createdAt: ts, updatedAt: ts,
      };
      this.repo.cold.upsertCanvasSource({
        ...source, currentParseGeneration: nextGen, currentVersionKey: versionKey, updatedAt: ts,
      });
      this.repo.cold.upsertSourceVersion({
        versionKey, sourceId: source.id, canvasId: source.canvasId, version: source.currentVersion,
        parseGeneration: nextGen, sourceHash: source.sourceHash, name: source.name,
        mimeType: source.mimeType, format: source.format, size: source.size,
        ingestPhase: 'stored', status: 'stored', capabilities: source.capabilities,
        metrics: {}, brief: '重新解析中…', createdAt: source.createdAt,
      });
      this.repo.cold.createParseJob(parseJob);
      this.repo.cold.addHold(source.temporary ? 'workspace' : 'canvas_source', source.temporary ? session.workspaceId : source.id, 'version', versionKey);
      const art = state.artifacts.find(a => a.id === source.id && a.version === source.currentVersion);
      if (art && art.status !== 'deleted') {
        tx.touch('artifacts', art);
        art.parseGeneration = nextGen;
        art.versionKey = versionKey;
        art.status = 'stored';
        art.ingestPhase = 'stored';
        art.error = undefined;
      }
      this.repo.markColdMutation();
      this.repo.event(session.workspaceId, 'artifact.stored', { jobId, artifactId: source.id, sourceId: source.id, versionKey, retry: true });
    });
    this.parseManager.enqueue(parseJob);
    return { ok: true, jobId: parseJob.jobId, sourceId: parseJob.sourceId, versionKey };
  }

  private renameCanvasSource(payload: Record<string, unknown>) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    const name = path.basename(text(payload.name, '新文件名', 255)).trim();
    requireValue(name, '文件名不能为空');
    return this.repo.transaction((state, tx) => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId);
      requireValue(source, '资料不存在或已删除', 'NOT_FOUND');
      this.assertCanvasSourceWritable(session, Boolean(source.temporary), source.workspaceId);
      this.repo.cold.upsertCanvasSource({ ...source, name, updatedAt: now() });
      const art = state.artifacts.find(a => a.id === sourceId);
      if (art) tx.touch('artifacts', art).name = name;
      this.repo.markColdMutation();
      this.repo.event(session.workspaceId, 'source.renamed', { sourceId, name });
      return { ok: true, sourceId, name };
    });
  }

  private moveCanvasSourceFolder(payload: Record<string, unknown>) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    const folderPath = normalizeFolderPath(payload.folderPath === undefined ? '/' : text(payload.folderPath, '目录路径', 500));
    return this.repo.transaction((state, tx) => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId);
      requireValue(source, '资料不存在或已删除', 'NOT_FOUND');
      this.assertCanvasSourceWritable(session, Boolean(source.temporary), source.workspaceId);
      this.repo.cold.upsertCanvasSource({ ...source, folderPath, updatedAt: now() });
      const art = state.artifacts.find(a => a.id === sourceId);
      if (art) tx.touch('artifacts', art).folderPath = folderPath;
      this.repo.markColdMutation();
      this.repo.event(session.workspaceId, 'source.moved', { sourceId, folderPath });
      return { ok: true, sourceId, folderPath };
    });
  }

  private promoteTemporarySource(payload: Record<string, unknown>) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    const folderPath = payload.folderPath !== undefined ? normalizeFolderPath(text(payload.folderPath, '目录路径', 500)) : undefined;
    let committedWorkspaceId: string | undefined;
    const promoted = this.repo.transaction((state, tx) => {
      requireValue(state.graph?.canvases.some(c => c.canvasId === session.canvasId && !c.isDraft), '只有正式画布支持存入画布库', 'OUT_OF_SCOPE');
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId && s.workspaceId === session.workspaceId);
      requireValue(source, '临时资料不存在或不属于当前会话', 'NOT_FOUND');
      const nextFolder = folderPath ?? source.folderPath ?? '/';
      // Migrate ownership away from the ephemeral workspace to a durable canvas workspace so closing
      // the temporary session never removes or breaks this promoted canvas source.
      const durableOwner = state.sessions.find(s => s.canvasId === session.canvasId && s.mode !== 'temporary' && s.lifecycle !== 'deleted');
      const durableWorkspaceId = durableOwner?.workspaceId ?? `canvas:${session.canvasId}`;
      const previousWorkspaceId = source.workspaceId;
      this.repo.cold.upsertCanvasSource({ ...source, temporary: false, workspaceId: durableWorkspaceId, folderPath: nextFolder, updatedAt: now() });
      this.repo.cold.addHold('canvas_source', source.id, 'object', source.sourceHash);
      this.repo.cold.addHold('canvas_source', source.id, 'version', source.currentVersionKey);
      const art = state.artifacts.find(a => a.id === sourceId);
      if (art) {
        tx.touch('artifacts', art);
        delete art.temporary;
        art.canvasId = session.canvasId;
        art.workspaceId = durableWorkspaceId;
        art.folderPath = nextFolder;
      }
      // Complete hold handoff atomically inside the promotion transaction: release the old workspace's
      // private holds on every parse generation (preserving independent task_binding/snapshot/note_delivery holds).
      if (previousWorkspaceId) {
        const versionKeys = [...new Set([source.currentVersionKey, ...this.repo.cold.listSourceVersionKeysForSource(sourceId)])];
        const candidateHashes = new Set<string>();
        if (source.sourceHash) candidateHashes.add(source.sourceHash);
        for (const vk of versionKeys) {
          const sv = this.repo.cold.getSourceVersion(vk);
          if (sv?.sourceHash) candidateHashes.add(sv.sourceHash);
          this.repo.cold.removeHold('workspace', previousWorkspaceId, 'version', vk);
          if (vk !== source.currentVersionKey) {
            // Reclaim superseded unheld temporary parse generations (e.g. an unreferenced pre-retry g1).
            this.repo.cold.deleteSourceVersionData(vk);
          }
        }
        for (const objHash of candidateHashes) {
          const stillHeldByWorkspace = this.repo.cold.hasWorkspaceVersionHoldForObject(previousWorkspaceId, objHash)
            || state.artifacts.some(a =>
              a.id !== sourceId && a.workspaceId === previousWorkspaceId && a.temporary && a.status !== 'deleted' && a.hash === objHash);
          if (!stillHeldByWorkspace) {
            this.repo.cold.removeHold('workspace', previousWorkspaceId, 'object', objHash);
          }
        }
      }
      // Update SQLite parse_jobs inside the transaction; mirror into in-memory ParseManager queue ONLY AFTER COMMIT!
      this.repo.cold.migrateParseJobWorkspace(sourceId, durableWorkspaceId);
      committedWorkspaceId = durableWorkspaceId;
      this.repo.markColdMutation();
      // Record promotion on the durable receiving workspace so audit provenance survives `temporary.close`.
      this.repo.event(durableWorkspaceId, 'source.promoted', {
        sourceId,
        canvasId: session.canvasId,
        folderPath: nextFolder,
        fromWorkspaceId: session.workspaceId,
      });
      return { ok: true, sourceId, canvasId: session.canvasId, folderPath: nextFolder };
    });
    if (committedWorkspaceId) this.repo.afterCommit(() => this.parseManager.migrateInMemoryJobWorkspace(sourceId, committedWorkspaceId!));
    return promoted;
  }

  private async previewCanvasSource(payload: Record<string, unknown>) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    const source = this.repo.cold.listCanvasSources(session.canvasId, true).find(s => s.id === sourceId);
    const artifact = this.repo.state.artifacts.find(a =>
      a.id === sourceId
      && (payload.version === undefined || a.version === payload.version)
      && (a.canvasId === session.canvasId || a.workspaceId === session.workspaceId));
    const workspace = this.repo.state.workspaces.find(w => w.id === session.workspaceId);
    const notebook = notebookWorkspace(this.repo.state, session);
    const memories = workspace ? this.repo.state.snapshots.filter(s => workspace.snapshotIds.includes(s.id) && !s.revoked) : [];
    const snapshotKeyOf = (a: Artifact) =>
      a.versionKey ?? (a.parseGeneration !== undefined ? makeVersionKey(a.id, a.version, a.parseGeneration) : undefined);
    const snapshotArt = memories
      .flatMap(m => (m.artifacts ?? []).filter(a => !a.temporary || a.workspaceId === session.workspaceId))
      .find(a =>
        a.id === sourceId
        && (payload.version === undefined || a.version === payload.version)
        && (typeof payload.versionKey !== 'string' || snapshotKeyOf(a) === payload.versionKey)
        && a.status !== 'deleted');
    const snapshotVersionKey = snapshotArt ? snapshotKeyOf(snapshotArt) : undefined;
    requireValue(source || artifact || snapshotArt, '资料不存在或不属于当前画布', 'OUT_OF_SCOPE');
    const versionKey = typeof payload.versionKey === 'string'
      ? payload.versionKey
      : (snapshotArt && (!source || source.lifecycle === 'deleted')
        ? (snapshotVersionKey ?? makeVersionKey(sourceId, snapshotArt.version, snapshotArt.parseGeneration ?? 1))
        : (source?.currentVersionKey ?? artifact?.versionKey ?? makeVersionKey(sourceId, artifact?.version ?? 1, artifact?.parseGeneration ?? 0)));
    const versionRecord = this.repo.cold.getSourceVersion(versionKey);
    // An unpinned snapshot without a known versionKey MUST NEVER match an explicit `payload.versionKey` (e.g. `@v1#g99`).
    const snapshotMatchesVersion = typeof payload.versionKey === 'string'
      ? Boolean(snapshotArt && snapshotVersionKey === payload.versionKey)
      : Boolean(snapshotArt && (!snapshotVersionKey || snapshotVersionKey === versionKey));
    if (versionRecord) {
      requireValue(
        versionRecord.sourceId === sourceId && versionRecord.canvasId === session.canvasId
        && (payload.version === undefined || versionRecord.version === payload.version),
        '请求的资料版本与已授权资料不匹配或不在当前画布范围',
        'OUT_OF_SCOPE',
      );
    }
    if (typeof payload.versionKey === 'string') {
      requireValue(
        Boolean((versionRecord && versionRecord.status !== 'deleted') || snapshotMatchesVersion),
        '请求的资料版本与已授权资料不匹配或不在当前画布范围',
        'OUT_OF_SCOPE',
      );
    } else if (versionRecord && !snapshotMatchesVersion) {
      requireValue(versionRecord.status !== 'deleted', '资料版本记录归属异常', 'OUT_OF_SCOPE');
    }
    // Enforce exact version authorization: deleted, historical, or delivered temporary versions require
    // an active owned source, an authorized frozen snapshot copy, OR an explicit hold on THIS EXACT `versionKey`.
    const ownTaskIds = new Set<string>(this.repo.state.tasks.filter(t => t.workspaceId === session.workspaceId).map(t => t.id));
    const isTemporary = Boolean(source?.temporary || artifact?.temporary);
    // Private temporary sources MUST NEVER inherit authorization via a parent task's `task_binding`.
    const allowedTaskIds = isTemporary
      ? ownTaskIds
      : new Set<string>([...ownTaskIds, ...memories.flatMap(m => m.sourceTaskIds)]);
    const allowedWorkspaceIds = [session.workspaceId, ...(notebook ? [notebook.id] : [])];
    const allowedSnapshotIds = memories.map(m => m.id);
    const exactAuthorizedHold = this.repo.cold.hasAuthorizedVersionHold(versionKey, allowedTaskIds, allowedWorkspaceIds, allowedSnapshotIds);
    if (source?.temporary || artifact?.temporary) {
      const ownsTemporary = Boolean(
        (source && source.workspaceId === session.workspaceId)
        || (artifact && artifact.workspaceId === session.workspaceId),
      );
      requireValue(ownsTemporary || exactAuthorizedHold, '临时资料仅归属当前临时会话', 'OUT_OF_SCOPE');
    }
    const activeCanvasSource = Boolean(
      source && source.lifecycle !== 'deleted' && (!source.temporary || source.workspaceId === session.workspaceId)
      && (source.currentVersionKey === versionKey || this.repo.cold.hasAnyHold('version', versionKey)),
    );
    const liveHotMatch = Boolean(
      artifact && artifact.status !== 'deleted' && (!artifact.temporary || artifact.workspaceId === session.workspaceId)
      && (!artifact.versionKey || artifact.versionKey === versionKey),
    );
    requireValue(activeCanvasSource || exactAuthorizedHold || liveHotMatch || snapshotMatchesVersion, '请求的资料版本已删除或不在授权范围', 'OUT_OF_SCOPE');
    const outline = this.repo.cold.getOutline(versionKey);
    const tables = this.repo.cold.listTableSchemas(versionKey);
    const coldChunks = this.repo.cold.getChunks(versionKey);
    const chunks = coldChunks.length ? coldChunks : (snapshotMatchesVersion ? (snapshotArt?.chunks ?? []) : []);
    const effectiveVersion = versionRecord && versionRecord.status !== 'deleted'
      ? versionRecord
      : snapshotMatchesVersion && snapshotArt
        ? (() => {
          const fmt = snapshotArt.format ?? ColdSourceStore.inferFormatFromMime(snapshotArt.mimeType, snapshotArt.name);
          return {
            versionKey,
            sourceId: snapshotArt.id,
            canvasId: snapshotArt.canvasId ?? session.canvasId,
            version: snapshotArt.version,
            parseGeneration: snapshotArt.parseGeneration ?? 1,
            sourceHash: snapshotArt.hash,
            name: snapshotArt.name,
            mimeType: snapshotArt.mimeType,
            format: fmt,
            size: snapshotArt.size,
            ingestPhase: snapshotArt.ingestPhase ?? (snapshotArt.status === 'ready' ? 'ready' : snapshotArt.status === 'partial' ? 'partial' : 'failed'),
            status: snapshotArt.status,
            capabilities: snapshotArt.capabilities ?? ColdSourceStore.capabilitiesForFormat(fmt, snapshotArt.visualState),
            metrics: { chunks: chunks.length, ...(snapshotArt.pages ? { pages: snapshotArt.pages } : {}) },
            brief: snapshotArt.brief ?? ColdSourceStore.buildBrief(snapshotArt, fmt),
            visualState: snapshotArt.visualState,
            width: snapshotArt.width,
            height: snapshotArt.height,
            firstFrameOnly: snapshotArt.firstFrameOnly,
            pages: snapshotArt.pages,
            ocrPages: snapshotArt.ocrPages,
            failedPages: snapshotArt.failedPages,
            error: snapshotArt.error,
            encoding: snapshotArt.encoding,
            createdAt: snapshotArt.createdAt,
          };
        })()
        : undefined;

    let imageDataUrl: string | undefined;
    const isVisual = (effectiveVersion?.format === 'image' || effectiveVersion?.format === 'pdf'
      || artifact?.mimeType.startsWith('image/') || artifact?.mimeType === 'application/pdf'
      || snapshotArt?.mimeType.startsWith('image/') || snapshotArt?.mimeType === 'application/pdf');
    if (isVisual && (payload.page !== undefined || effectiveVersion?.format === 'image' || artifact?.mimeType.startsWith('image/') || snapshotArt?.mimeType.startsWith('image/'))) {
      const targetArtifact: Artifact | undefined = (effectiveVersion ? {
        id: effectiveVersion.sourceId, workspaceId: session.workspaceId, canvasId: effectiveVersion.canvasId,
        name: effectiveVersion.name, mimeType: effectiveVersion.mimeType, version: effectiveVersion.version,
        parseGeneration: effectiveVersion.parseGeneration, versionKey: effectiveVersion.versionKey,
        createdAt: effectiveVersion.createdAt, status: effectiveVersion.status, size: effectiveVersion.size,
        hash: effectiveVersion.sourceHash, pages: effectiveVersion.pages, visualState: effectiveVersion.visualState,
        width: effectiveVersion.width, height: effectiveVersion.height, chunks: [],
      } : undefined) ?? snapshotArt ?? artifact;
      if (targetArtifact && targetArtifact.visualState !== 'unavailable') {
        const createdVisuals: Array<{ assetId: string; sourceHash: string }> = [];
        const imgs = await renderArtifactImages(targetArtifact, this.artifactDirectory, attachmentLimits(this.repo.state), {
          pages: [typeof payload.page === 'number' ? payload.page : 1],
          onVisualAsset: asset => { createdVisuals.push({ assetId: asset.assetId, sourceHash: asset.sourceHash }); },
        });
        if (createdVisuals.length) {
          this.repo.transaction(() => {
            for (const v of createdVisuals) this.repo.cold.recordVisualAsset(v.assetId, v.sourceHash, versionKey);
          });
        }
        if (imgs[0]) imageDataUrl = await imageAssetData(this.artifactDirectory, imgs[0]);
      }
    }

    let excerpt: { chunks: Artifact['chunks']; start?: number; end?: number; page?: number; sectionId?: string } | undefined;
    const excerptArtifact = snapshotArt ?? artifact;
    if (chunks.length) {
      if (typeof payload.start === 'number' && typeof payload.end === 'number') {
        const matching = chunks.filter(c => c.end > (payload.start as number) && c.start < (payload.end as number));
        excerpt = { chunks: matching.slice(0, 6), start: payload.start, end: payload.end };
      } else if (typeof payload.sectionId === 'string' && excerptArtifact) {
        const read = readArtifact({ ...excerptArtifact, chunks }, { sectionId: payload.sectionId, outline, count: 6, budget: 6000 });
        excerpt = { chunks: read.chunks, sectionId: payload.sectionId };
      } else if (typeof payload.page === 'number') {
        excerpt = { chunks: chunks.filter(c => c.page === payload.page).slice(0, 6), page: payload.page };
      } else {
        excerpt = { chunks: chunks.slice(0, 4) };
      }
    }
    // Project version-scoped fields on `source` strictly from the authorized `effectiveVersion`
    // whenever previewing a historical or foreign-temporary generation so unheld `g2` metadata
    // (`brief`, `metrics`, `status`, `currentVersionKey`) NEVER leaks into a `g1` preview response!
    const needsVersionProjection = Boolean(
      source && effectiveVersion
      && (source.currentVersionKey !== versionKey || (source.temporary && source.workspaceId !== session.workspaceId)),
    );
    const safeSource = source
      ? (needsVersionProjection && effectiveVersion
        ? {
          id: source.id,
          canvasId: source.canvasId,
          folderPath: source.folderPath,
          name: effectiveVersion.name,
          currentVersion: effectiveVersion.version,
          currentParseGeneration: effectiveVersion.parseGeneration,
          currentVersionKey: effectiveVersion.versionKey,
          lifecycle: source.lifecycle,
          ...(source.temporary ? { temporary: true } : {}),
          ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
          mimeType: effectiveVersion.mimeType,
          format: effectiveVersion.format,
          size: effectiveVersion.size,
          sourceHash: effectiveVersion.sourceHash,
          ingestPhase: effectiveVersion.ingestPhase,
          status: effectiveVersion.status,
          capabilities: effectiveVersion.capabilities,
          metrics: effectiveVersion.metrics,
          ...(effectiveVersion.brief ? { brief: effectiveVersion.brief } : {}),
          ...(effectiveVersion.visualState ? { visualState: effectiveVersion.visualState } : {}),
          ...(effectiveVersion.width !== undefined ? { width: effectiveVersion.width } : {}),
          ...(effectiveVersion.height !== undefined ? { height: effectiveVersion.height } : {}),
          ...(effectiveVersion.firstFrameOnly ? { firstFrameOnly: true } : {}),
          ...(effectiveVersion.pages !== undefined ? { pages: effectiveVersion.pages } : {}),
          ...(effectiveVersion.ocrPages ? { ocrPages: effectiveVersion.ocrPages } : {}),
          ...(effectiveVersion.failedPages ? { failedPages: effectiveVersion.failedPages } : {}),
          ...(effectiveVersion.error ? { error: effectiveVersion.error } : {}),
          ...(effectiveVersion.encoding ? { encoding: effectiveVersion.encoding } : {}),
          createdAt: source.createdAt,
          updatedAt: effectiveVersion.createdAt,
        }
        : source)
      : null;
    return {
      source: safeSource,
      version: effectiveVersion ?? null,
      outline: outline ?? null,
      tables,
      totalChunks: chunks.length,
      excerpt: excerpt ?? null,
      ...(imageDataUrl ? { imageDataUrl } : {}),
    };
  }

  private upload(payload: Record<string, unknown>): Promise<Artifact> {
    const session = this.userSession(payload.sessionId), bytes = decodeBase64(payload.dataBase64, attachmentLimits(this.repo.state).fileBytes);
    requireValue(bytes.length > 0, '上传资料为空'); requireValue(payload.artifactId === undefined, '上传会创建新资料，不覆盖已绑定的资料版本');
    const name = text(payload.name, '附件名称', 1000), mime = text(payload.mimeType ?? 'application/octet-stream', '附件 MIME', 256);
    const folderPath = normalizeFolderPath(payload.folderPath === undefined ? undefined : text(payload.folderPath, '目录路径', 500));
    const temporary = payload.temporary === true || session.mode === 'temporary';
    const problem=attachmentBatchError([{name,mimeType:mime,size:bytes.length}],attachmentLimits(this.repo.state),session);
    requireValue(!problem,problem??'附件超过限制','ATTACHMENT_LIMIT');
    const jobId = id('upload:'), controller = new AbortController();
    const sourceHash = rawSha(bytes);
    this.repo.transaction((_, tx) => {
      if (session.mode === 'temporary') touchTemporary(tx.touch('sessions', session));
      this.repo.event(session.workspaceId, 'artifact.started', { jobId, name });
    });
    const promise = parseArtifactRich(session.workspaceId, name, mime, bytes, { directory: this.artifactDirectory, signal: controller.signal, limits: attachmentLimits(this.repo.state), maxBytes: attachmentLimits(this.repo.state).fileBytes,
      imagesOnly:isMinimalSession(session), canvasId: session.canvasId, folderPath, temporary,
      ocr: this.options.ocr ?? { dataPath: process.env.QIXUE_OCR_DATA_DIR ?? path.join(this.artifactDirectory, '..', 'ocr'), language: process.env.QIXUE_OCR_LANGUAGE ?? 'chi_sim+eng' },
      onProgress: progress => { if (this.repo.state.sessions.some(s => s.id === session.id)) this.repo.transaction(() => this.repo.event(session.workspaceId, 'artifact.progress', { jobId, ...progress })); } })
      .then(parsed => {
        const artifact = parsed.artifact;
        requireValue(!controller.signal.aborted, '已取消附件解析，未加入消息；可重新上传继续解析', 'UPLOAD_CANCELLED');
        this.repo.transaction((state, tx) => {
          const owner = state.sessions.find(value => value.id === session.id);
          requireValue(owner?.lifecycle === 'active' && owner.workspaceId === session.workspaceId, '解析期间会话已归档或删除，未附加资料', 'SOURCE_CHANGED');
          const problem=attachmentBatchError([artifact],attachmentLimits(state),owner);
          requireValue(!problem,problem??'附件超过限制','ATTACHMENT_LIMIT');
          const versionKey = artifact.versionKey ?? makeVersionKey(artifact.id, artifact.version, artifact.parseGeneration ?? 1);
          artifact.versionKey = versionKey;
          artifact.canvasId = session.canvasId;
          artifact.folderPath = folderPath;
          const metrics: SourceMetrics = {
            tokens: artifact.chunks.reduce((sum, c) => sum + estimateTokens(c.text), 0),
            chunks: artifact.chunks.length,
            pages: artifact.pages,
            tables: parsed.tables.length || undefined,
            rows: parsed.tables.reduce((sum, t) => sum + t.schema.rowCount, 0) || undefined,
            extraction: artifact.failedPages?.length ? 'failed' : artifact.ocrPages?.length ? 'mixed' : 'native',
          };
          this.repo.cold.upsertCanvasSource({
            id: artifact.id, canvasId: session.canvasId, folderPath, name: artifact.name,
            currentVersion: artifact.version, currentParseGeneration: artifact.parseGeneration ?? 1,
            currentVersionKey: versionKey, lifecycle: 'active', temporary,
            workspaceId: session.workspaceId, createdAt: artifact.createdAt, updatedAt: artifact.createdAt,
          });
          this.repo.cold.upsertSourceVersion({
            versionKey, sourceId: artifact.id, canvasId: session.canvasId,
            version: artifact.version, parseGeneration: artifact.parseGeneration ?? 1,
            sourceHash: artifact.hash, name: artifact.name, mimeType: artifact.mimeType,
            format: parsed.format, size: artifact.size,
            ingestPhase: artifact.ingestPhase ?? (artifact.status === 'ready' ? 'ready' : artifact.status === 'partial' ? 'partial' : 'failed'),
            status: artifact.status, capabilities: parsed.capabilities, metrics, brief: parsed.brief,
            visualState: artifact.visualState, width: artifact.width, height: artifact.height,
            firstFrameOnly: artifact.firstFrameOnly, pages: artifact.pages,
            ocrPages: artifact.ocrPages, failedPages: artifact.failedPages,
            error: artifact.error, encoding: parsed.encoding, createdAt: artifact.createdAt,
          });
          const chunkCount = artifact.chunks.length;
          this.repo.cold.saveOutline(versionKey, { ...parsed.outline, versionKey });
          this.repo.cold.saveChunks(versionKey, artifact.id, session.canvasId, artifact.chunks);
          this.repo.cold.saveTables(versionKey, parsed.tables);
          this.repo.cold.addHold(temporary ? 'workspace' : 'canvas_source', temporary ? session.workspaceId : artifact.id, 'object', artifact.hash);
          this.repo.cold.addHold(temporary ? 'workspace' : 'canvas_source', temporary ? session.workspaceId : artifact.id, 'version', versionKey);
          const hotArtifact: Artifact = { ...artifact, chunks: [], chunkCount };
          tx.add('artifacts', hotArtifact);
          const ws = tx.touch('workspaces', state.workspaces.find(value => value.id === session.workspaceId)!);
          ws.artifactIds.push(artifact.id);
          this.upsertActiveSourceAnchor(ws, artifact.id, artifact.version, artifact.parseGeneration ?? 1, versionKey, 'uploaded');
          this.repo.markColdMutation();
          this.repo.event(session.workspaceId, controller.signal.aborted ? 'artifact.cancelled' : artifact.status === 'failed' ? 'artifact.failed' : 'artifact.completed',
            { jobId, artifactId: artifact.id, sourceId: artifact.id, versionKey, status: artifact.status, ...(artifact.error ? { error: artifact.error.slice(0, 2000) } : {}) });
        });
        return {...structuredClone(artifact),chunkCount:artifact.chunks.length,chunks:[]};
      }).catch(cause => {
        if (this.repo.state.sessions.some(s => s.id === session.id)) this.repo.transaction(() => this.repo.event(session.workspaceId, controller.signal.aborted ? 'artifact.cancelled' : 'artifact.failed',
          { jobId, error: cause instanceof Error ? cause.message.slice(0, 2000) : '资料解析未能完成。' }));
        throw cause;
      }).finally(() => {
        this.jobs.delete(jobId);
        const owner = this.repo.state.sessions.find(s => s.id === session.id);
        if (owner?.mode === 'temporary' && !this.closed) this.repo.transaction((_, tx) => touchTemporary(tx.touch('sessions', owner)));
      });
    this.jobs.set(jobId, { id: jobId, workspaceId: session.workspaceId, sourceHash, controller, promise });
    return promise;
  }

  private deleteArtifact(payload: Record<string, unknown>) {
    // Share the single authoritative deletion path with source.delete so cold canvas_sources, holds,
    // activeSources and GC stay strictly consistent while preserving workspace & version preconditions.
    return this.deleteCanvasSource(payload, { requireOwnerWorkspace: true });
  }
  private objectPath(sourceHash: string) { requireValue(shaPattern.test(sourceHash), '资料对象标识无效'); return path.join(this.artifactDirectory, 'objects', sourceHash); }

  private async migrate(payload: Record<string, unknown>) {
    requireValue(!this.repo.state.graph, '现有图数据已迁移，不能用旧 localStorage 覆盖', 'ALREADY_MIGRATED');
    requireValue(object(payload.graph), '迁移图数据无效');
    const raw = structuredClone(payload.graph) as unknown as GraphState;
    requireValue(object(raw.nodes) && object(raw.documents) && Array.isArray(raw.canvases) && Array.isArray(raw.edges), '迁移图结构无效');
    const backup = await this.backupGraph(raw, '');
    const migrated = flattenNestedDocuments(raw);
    const graph = normalizedGraph(migrated.canvases.some(c => c.canvasId === DRAFT_ID) ? migrated
      : { ...migrated, canvases: [...migrated.canvases, emptyCanvas(DRAFT_ID, '临时画布', true)] });
    this.repo.transaction((state, tx) => { requireValue(!state.graph, '图数据已经迁移', 'ALREADY_MIGRATED'); state.graph = graph; state.graphRevision++;
      reconcileSessionRoots(this.repo);
      if (migrated !== raw) this.repo.event('system', 'graph.documents_flattened', { graphRevision: state.graphRevision });
      this.repo.event('system', 'graph.migrated', { checksum: backup.checksum, graphRevision: state.graphRevision });
      tx.afterCommit(() => this.runtime.sealUserUndo(undefined, 'graph.migrate'));
    });
    return { ok: true, graphRevision: this.repo.state.graphRevision, backup };
  }

  async cleanupExpiredTemporary(at=Date.now()):Promise<void> {
    if(this.expiryRunning||this.closed)return;this.expiryRunning=true;
    try {
      for(const session of [...this.repo.state.sessions])if(session.mode==='temporary'&&session.temporaryContext?.expiresAt&&Date.parse(session.temporaryContext.expiresAt)<=at){
        if(this.runtime.isSessionBusy(session.id)||[...this.jobs.values()].some(job=>job.workspaceId===session.workspaceId)||this.parseManager.hasActiveJobForWorkspace(session.workspaceId))continue;
        this.repo.transaction(() => this.closeTemporaryState(session.id, session.workspaceId));
      }
      await this.cleanupTemporaryArtifacts();
    } finally {this.expiryRunning=false;}
  }
  private closeTemporaryState(sessionId: string, workspaceId: string) {
    this.runtime.stopTemporary(sessionId);
    const result = this.sessions.closeTemporary(sessionId);
    for (const source of this.repo.cold.listCanvasSources(undefined, true).filter(s => s.temporary && s.workspaceId === workspaceId)) {
      this.repo.cold.removeHolds('canvas_source', source.id);
      this.repo.cold.upsertCanvasSource({ ...source, lifecycle: 'deleted', updatedAt: now() });
    }
    this.repo.markColdMutation();
    return result;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.temporaryTimer);
    for (const job of this.jobs.values()) job.controller.abort();
    this.closing = (async () => {
      await Promise.allSettled([
        this.ready(),
        this.parseManager.dispose(),
        this.runtime.dispose(),
        ...[...this.jobs.values()].map(job => job.promise),
        this.settingsChain,
        this.temporaryCleanupChain,
        ...this.operations,
        sharedOcrPool.dispose(),
      ]);
      this.runtime.clearSummaryCache(); this.repo.credential = '';
    })();
    return this.closing;
  }
}

function normalizeFolderPath(raw?: string): string {
  if (!raw) return '/';
  const cleaned = raw.replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  if (!cleaned || cleaned === '/') return '/';
  const segments = cleaned.split('/').filter(seg => seg && seg !== '.' && seg !== '..').slice(0, 8);
  return segments.length ? `/${segments.join('/')}` : '/';
}

function sanitizeManifest(manifest: ContextManifest): ContextManifest {
  delete manifest.stageDraft;
  for (const message of manifest.messages) { delete message.responseItems; delete message.reasoningContent; }
  for (const item of manifest.items) if (item.category === 'current_protocol') {
    try { const value: unknown = JSON.parse(item.text); if (object(value)) { delete value.responseItems; delete value.reasoningContent; item.text = JSON.stringify(value); } } catch { /* Non-protocol source remains visible. */ }
  }
  return manifest;
}

function rawSha(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }
