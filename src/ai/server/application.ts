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
import type { AppSnapshot,Artifact,ContextManifest,ProtocolMessage,ProviderConfig,SendInput,Task } from '../domain';
import { makeVersionKey, type SourceMetrics } from '../sources';
import { estimateTokens } from '../tokens';
import { effectiveArtifacts } from '../memory';
import { normalizeInputTargets } from './inputTargetGroups';
import { selectedProgressPayload, normalizeProgressSelection,registerSessionTask } from '../sessionContext';
import { defaultTaskBudget } from '../taskBudget';
import { isMinimalSession, touchTemporary } from '../temporaryModes';
import { notebookWorkspace } from '../notebook';
import { ApiConfiguration } from './apiConfiguration';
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
import { validateProviderConfig,type ProviderConfig as TransportProviderConfig } from './providers';
import { hash,id,now,Repository } from './repository';
import { Runtime } from './runtime';
import { reconcileSessionRoots,SessionService } from './sessions';
import { claimTaskNotices } from './taskNotices';
import { userNotebookCommand } from './userNotebook';
import { UserNoteImages } from './userNoteImages';

export interface CredentialStorage {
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
  private async initialize() {
    const raw = this.repo.state.graph;
    const flatten = !!raw && needsDocumentMigration(raw);
    if (flatten) await this.backupGraph(raw!, 'flatten-docs-');
    const compactedGraph = flatten ? normalizedGraph(flattenNestedDocuments(raw!)) : this.planCompactStoredGraph();
    if (this.needsSessionRootRepair() || compactedGraph) this.repo.transaction(state => {
      if (compactedGraph) {
        state.graph = compactedGraph; state.graphRevision++;
        this.repo.event('system', flatten ? 'graph.documents_flattened' : 'graph.compacted', { graphRevision: state.graphRevision });
      }
      reconcileSessionRoots(this.repo);
    });
    this.runtime.recover();
    const [, , saved] = await Promise.all([
      fs.mkdir(this.artifactDirectory, { recursive: true }),
      this.backgroundAssets.cleanup(normalizePersonalizationSettings(this.repo.state.personalizationSettings).customBackgroundAssetId),
      this.options.credentialStorage ? this.options.credentialStorage.get() : Promise.resolve(null),
    ]);
    if (saved !== null) {
      requireValue(typeof saved === 'string' && saved.length < 20000 && !/[\r\n]/.test(saved), '系统凭据存储返回无效凭据');
      this.repo.credential = saved;
    }
    if (this.options.apiConfiguration) {
      const configured = this.options.apiConfiguration.load(this.repo.state.provider, this.repo.credential);
      this.repo.summaryConnection = configured.summaryConnection;
      this.repo.webConnection = configured.webConnection;
      // Preserve application-policy fields (contextPresetTokens / workNotesPercent) that api-config.json intentionally omits.
      const effectiveProvider: ProviderConfig = {
        ...configured.provider,
        ...(this.repo.state.provider.contextPresetTokens !== undefined ? { contextPresetTokens: this.repo.state.provider.contextPresetTokens } : {}),
        ...(this.repo.state.provider.workNotesPercent !== undefined ? { workNotesPercent: this.repo.state.provider.workNotesPercent } : {}),
      };
      const sortedHash = (value: ProviderConfig) => hash(Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)));
      const providerUnchanged = sortedHash(effectiveProvider) === sortedHash(this.repo.state.provider);
      const attachmentsUnchanged = JSON.stringify(configured.attachments ?? null) === JSON.stringify(this.repo.state.attachmentLimits ?? null);
      const credentialMatchesStored = configured.credential ? configured.credential === saved : saved === null && !this.repo.credential;
      const setupReady = this.repo.state.setupCompleted || !configured.credential;
      if (!(providerUnchanged && attachmentsUnchanged && credentialMatchesStored && setupReady)) {
        await this.saveSettings(
          { provider: effectiveProvider, ...(configured.credential ? { credential: configured.credential } : { forgetCredential: true }) },
          { attachmentLimits: configured.attachments, knownStoredCredential: saved, skipCredentialWrite: credentialMatchesStored },
        );
      }
    }
    // Recover abandoned upload intents & holds BEFORE running GC cleanup so stale holds are released cleanly.
    await this.parseManager.recoverPendingJobs();
    await this.cleanupExpiredTemporary();
    await this.cleanupTemporaryArtifacts();
    if (!this.closed) {this.runtime.kick();this.temporaryTimer=setInterval(()=>{void this.cleanupExpiredTemporary().catch(()=>{});},60000);this.temporaryTimer.unref();}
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
    requireValue(!this.maintenance || ['snapshot', 'context.preview', 'inheritance.preview'].includes(action), '本地资料正在维护，请稍后重试', 'MAINTENANCE');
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
        this.repo.transaction(state=>{touchTemporary(session);state.lastSeq++;});return {ok:true};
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
        this.runtime.stopTemporary(sessionId);
        const jobs = [...this.jobs.values()].filter(job => job.workspaceId === workspaceId);
        for (const job of jobs) job.controller.abort();
        const parseCancelledHashes = await this.parseManager.cancelWorkspaceJobs(workspaceId);
        const result = this.sessions.closeTemporary(sessionId);
        await Promise.allSettled(jobs.map(job => job.promise));
        // Release temporary holds and enqueue object hashes for GC verification.
        this.repo.transaction(() => {
          this.repo.cold.removeHolds('workspace', workspaceId);
          this.repo.cold.deleteHistoryFtsBySession(sessionId);
          for (const source of this.repo.cold.listCanvasSources(undefined, true).filter(s => s.temporary && s.workspaceId === workspaceId)) {
            this.repo.cold.removeHolds('canvas_source', source.id);
            this.repo.cold.upsertCanvasSource({ ...source, lifecycle: 'deleted', updatedAt: now() });
          }
          this.repo.markColdMutation();
        });
        const pending = this.repo.db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
        const hashes = [...new Set([...(pending ? JSON.parse(String(pending.body)) as string[] : []), ...jobs.map(job => job.sourceHash), ...parseCancelledHashes])];
        this.repo.db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(JSON.stringify(hashes));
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
      case 'context.preview': return this.preview(payload);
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
        return this.repo.transaction(state => {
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
      case 'settings.save': {
        const result = this.settingsChain.then(() => this.saveSettings(payload)); this.settingsChain = result.catch(() => undefined); return result;
      }
      case 'document.export': {
        requireValue(this.repo.state.graph, '尚无图文档可导出', 'NOT_READY');
        return exportDocumentPackage(this.repo.state.graph, text(payload.documentId, '图文档 ID', 1000));
      }
      case 'document.import': return this.repo.transaction(state => {
        requireValue(state.graph, '图文档库尚未就绪', 'NOT_READY');
        const { graph, ...result } = importDocumentPackage(state.graph, payload.package);
        state.graph = graph; state.graphRevision++;
        this.repo.event('system', 'document.imported', { ...result, graphRevision: state.graphRevision });
        return { ok: true, ...result };
      });
      case 'presentation.claimAutoFocus': return claimPresentationAutoFocus(this.repo, payload);
      case 'graph.migrate': return this.migrate(payload);
      case 'graph.mutate': return this.runtime.mutateGraph(payload as unknown as Parameters<Runtime['mutateGraph']>[0]);
      case 'graph.layout.preview': return this.runtime.previewLayout(text(payload.canvasId, '画布'), text(payload.regionId, '目录'));
      case 'graph.layout.apply': return this.runtime.applyLayout(text(payload.proposalId, '布局预览'), text(payload.operationId, '操作 ID'));
      case 'graph.layout.cancel': return this.runtime.cancelLayout(text(payload.proposalId, '布局预览'));
      case 'graph.positioning': return this.runtime.positioning(text(payload.refId, '对象'), payload.active === true);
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
    return this.repo.transaction(state => {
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

  private async saveSettings(
    payload: Record<string, unknown>,
    bootOptions?: { attachmentLimits?: AppSnapshot['attachmentLimits']; knownStoredCredential?: string | null; skipCredentialWrite?: boolean },
  ) {
    requireValue(object(payload.provider), '缺少提供方配置');
    const allowed = ['protocol', 'baseUrl', 'model', 'contextWindow', 'contextPresetTokens', 'maxInputTokens', 'workNotesPercent', 'maxOutputTokens', 'supportsTools', 'supportsVision', 'visionModels', 'webSearchEnabled', 'webSearchProvider', 'timeoutMs', 'idleTimeoutMs', 'chatTokenLimit', 'includeUsage', 'includeEncryptedReasoning', 'toolCallProtocol', 'stream', 'maxResponseBytes', 'apiFamily', 'thinkingEffort'];
    requireValue(Object.keys(payload.provider).every(key => allowed.includes(key)), '提供方配置含有未知字段；凭据只能放入独立凭据参数');
    const provider = (this.options.apiConfiguration ? this.options.apiConfiguration.executionSettings(payload.provider)
      : { ...this.repo.state.provider, ...structuredClone(payload.provider) }) as TransportProviderConfig;
    // Preserve application-policy settings that api-config.json intentionally omits so restarting
    // never drops contextPresetTokens or triggers a boot-time migration ping-pong.
    if (provider.contextPresetTokens === undefined) provider.contextPresetTokens = (payload.provider as Partial<ProviderConfig>).contextPresetTokens ?? this.repo.state.provider.contextPresetTokens ?? 500000;
    if (provider.workNotesPercent === undefined && this.repo.state.provider.workNotesPercent !== undefined) provider.workNotesPercent = (payload.provider as Partial<ProviderConfig>).workNotesPercent ?? this.repo.state.provider.workNotesPercent;
    validateProviderConfig(provider);
    const providerChanged = hash(Object.entries(provider).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)))
      !== hash(Object.entries(this.repo.state.provider).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)));
    requireValue(!providerChanged || !this.runtime.hasActiveRuns(), '模型调用或工具执行尚未停止，请先停止当前任务再更换提供方配置', 'PROVIDER_BUSY');
    requireValue(payload.credential === undefined || (typeof payload.credential === 'string' && payload.credential.length > 0 && payload.credential.length < 20000 && !/[\r\n]/.test(payload.credential)), '调用凭据格式无效');
    requireValue(payload.forgetCredential === undefined || typeof payload.forgetCredential === 'boolean', '忘记凭据开关无效');
    requireValue(!(payload.forgetCredential && payload.credential !== undefined), '不能同时保存和删除凭据');
    const endpointChanged = provider.baseUrl.replace(/\/+$/, '') !== this.repo.state.provider.baseUrl.replace(/\/+$/, '');
    const identityChanged = endpointChanged || provider.protocol !== this.repo.state.provider.protocol || provider.model !== this.repo.state.provider.model;
    const continuationChanged = identityChanged || provider.apiFamily !== this.repo.state.provider.apiFamily || provider.thinkingEffort !== this.repo.state.provider.thinkingEffort || provider.supportsTools !== this.repo.state.provider.supportsTools
      || provider.toolCallProtocol !== (this.repo.state.provider as TransportProviderConfig).toolCallProtocol
      || Boolean(provider.webSearchEnabled) !== Boolean(this.repo.state.provider.webSearchEnabled);
    const forgetCredential = payload.forgetCredential === true || (endpointChanged && payload.credential === undefined);
    const credentialChanged = Boolean(!bootOptions?.skipCredentialWrite && (forgetCredential || payload.credential !== undefined));
    const previousStored = credentialChanged
      ? (bootOptions && 'knownStoredCredential' in bootOptions ? bootOptions.knownStoredCredential : await this.options.credentialStorage?.get())
      : undefined;
    let restoreConfiguration: (() => void) | undefined;
    try {
      if (credentialChanged) {
        if (forgetCredential) await this.options.credentialStorage?.clear();
        else if (typeof payload.credential === 'string') await this.options.credentialStorage?.set(payload.credential);
      }
      restoreConfiguration = this.options.apiConfiguration?.saveExecution(provider as ProviderConfig, payload.credential as string | undefined, forgetCredential);
      this.repo.transaction(state => {
        requireValue(!providerChanged || !this.runtime.hasActiveRuns(), '等待凭据存储期间任务已开始，请先停止再更换提供方配置', 'PROVIDER_BUSY');
        state.provider = provider as ProviderConfig;
        if (bootOptions && 'attachmentLimits' in bootOptions) state.attachmentLimits = bootOptions.attachmentLimits;
        if (payload.credential !== undefined || (!forgetCredential && this.repo.credential)) state.setupCompleted = true;
        if (continuationChanged) {
          const replanning = new Set<string>();
          for (const call of state.toolCalls) if (['prepared', 'waiting'].includes(call.status)) { call.status = 'rejected'; call.result = undefined; replanning.add(call.taskId); }
          for (const change of state.changes) if (change.status === 'proposed') { change.status = 'superseded'; replanning.add(change.taskId); }
          for (const task of state.tasks) {
            if (task.checkpoint) for (const message of task.checkpoint.protocol) { delete message.responseItems; delete message.reasoningContent; }
            if (replanning.has(task.id) && task.status!=='completed') {
              task.checkpoint = undefined; task.interaction = undefined; task.fencingToken++;
              if (task.status !== 'queued') task.status = 'paused';
              task.error = '模型提供方或工具能力已改变，旧工具提案与私有续接已清除；续接时将按公开上下文重新规划。';
            }
          }
          state.contextManifests.forEach(sanitizeManifest);
        }
        this.repo.event('system', 'settings.updated', { provider: { protocol: provider.protocol, model: provider.model }, credentialChanged });
      });
    } catch (cause) {
      let configurationRestoreFailed = false;
      try { restoreConfiguration?.(); } catch { configurationRestoreFailed = true; }
      if (credentialChanged && this.options.credentialStorage) {
        try { if (previousStored) await this.options.credentialStorage.set(previousStored); else await this.options.credentialStorage.clear(); }
        catch {
          this.repo.credential = '';
          try { await this.options.credentialStorage.clear(); } catch { /* Recovery remains explicitly unsuccessful. */ }
          throw new DomainError('系统凭据存储恢复失败，已停止使用内存凭据；请重新配置。', 'CREDENTIAL_STORAGE_FAILED', 500);
        }
      }
      if (configurationRestoreFailed) throw new DomainError('API 配置文件恢复失败，请检查文件并重启应用。', 'API_CONFIG_RESTORE_FAILED', 500);
      throw cause;
    }
    if (forgetCredential) this.repo.credential = ''; else if (typeof payload.credential === 'string') this.repo.credential = payload.credential;
    this.runtime.clearSummaryCache(); this.runtime.kick(); return { provider: structuredClone(this.repo.state.provider), credentialConfigured: Boolean(this.repo.credential) };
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
        const committed = this.repo.transaction(state => {
          const owner = state.sessions.find(s => s.id === session.id);
          requireValue(owner?.lifecycle === 'active', '上传期间会话已归档或删除', 'SOURCE_CHANGED');
          touchTemporary(owner);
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
          state.artifacts.push(artifact);
          const ws = state.workspaces.find(w => w.id === session.workspaceId)!;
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
      this.repo.transaction(state => {
        const owner = state.sessions.find(s => s.id === session.id);
        requireValue(owner?.lifecycle === 'active', '上传期间会话已归档或删除', 'SOURCE_CHANGED');
        touchTemporary(owner);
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
        state.artifacts.push(artifact);
        const ws = state.workspaces.find(w => w.id === session.workspaceId)!;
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

  private async deleteCanvasSource(payload: Record<string, unknown>, options: { requireOwnerWorkspace?: boolean } = {}) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    let sourceHashToGc: string | undefined;
    this.repo.transaction(state => {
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
      if (isTemporary) requireValue(ownerWorkspaceId === session.workspaceId, '临时资料仅归属当前临时会话', 'OUT_OF_SCOPE');
      const bound = state.tasks.filter(task => (task.canvasId === session.canvasId || task.workspaceId === session.workspaceId)
        && (task.inputBindings.artifactIds.includes(sourceId) || effectiveArtifacts(state, task).some(value => value.ref.id === sourceId)));
      requireValue(!bound.some(active), '请先停止引用该资料的活动任务', 'SOURCE_BUSY');
      if (artifact) {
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
        if (ws.activeSources?.length) ws.activeSources = ws.activeSources.filter(a => a.sourceId !== sourceId);
      }
      for (const task of bound) task.checkpoint = undefined;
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
    this.repo.transaction(state => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId);
      requireValue(source, '资料不存在或已删除', 'NOT_FOUND');
      if (source.temporary) requireValue(source.workspaceId === session.workspaceId, '临时资料仅归属当前临时会话', 'OUT_OF_SCOPE');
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
    return this.repo.transaction(state => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId);
      requireValue(source, '资料不存在或已删除', 'NOT_FOUND');
      if (source.temporary) requireValue(source.workspaceId === session.workspaceId, '临时资料仅归属当前临时会话', 'OUT_OF_SCOPE');
      this.repo.cold.upsertCanvasSource({ ...source, name, updatedAt: now() });
      const art = state.artifacts.find(a => a.id === sourceId);
      if (art) art.name = name;
      this.repo.markColdMutation();
      this.repo.event(session.workspaceId, 'source.renamed', { sourceId, name });
      return { ok: true, sourceId, name };
    });
  }

  private moveCanvasSourceFolder(payload: Record<string, unknown>) {
    const session = this.userSession(payload.sessionId);
    const sourceId = text(payload.sourceId ?? payload.artifactId, '资料 ID', 1000);
    const folderPath = normalizeFolderPath(payload.folderPath === undefined ? '/' : text(payload.folderPath, '目录路径', 500));
    return this.repo.transaction(state => {
      const source = this.repo.cold.listCanvasSources(session.canvasId, false).find(s => s.id === sourceId);
      requireValue(source, '资料不存在或已删除', 'NOT_FOUND');
      if (source.temporary) requireValue(source.workspaceId === session.workspaceId, '临时资料仅归属当前临时会话', 'OUT_OF_SCOPE');
      this.repo.cold.upsertCanvasSource({ ...source, folderPath, updatedAt: now() });
      const art = state.artifacts.find(a => a.id === sourceId);
      if (art) art.folderPath = folderPath;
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
    const promoted = this.repo.transaction(state => {
      requireValue(state.graph?.canvases.some(c => c.canvasId === session.canvasId), '独立临时会话没有所属画布，无法提升至画布资料库', 'OUT_OF_SCOPE');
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
    if (committedWorkspaceId) this.parseManager.migrateInMemoryJobWorkspace(sourceId, committedWorkspaceId);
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
    this.repo.transaction(() => {touchTemporary(session);this.repo.event(session.workspaceId, 'artifact.started', { jobId, name });});
    const promise = parseArtifactRich(session.workspaceId, name, mime, bytes, { directory: this.artifactDirectory, signal: controller.signal, limits: attachmentLimits(this.repo.state), maxBytes: attachmentLimits(this.repo.state).fileBytes,
      imagesOnly:isMinimalSession(session), canvasId: session.canvasId, folderPath, temporary,
      ocr: this.options.ocr ?? { dataPath: process.env.QIXUE_OCR_DATA_DIR ?? path.join(this.artifactDirectory, '..', 'ocr'), language: process.env.QIXUE_OCR_LANGUAGE ?? 'chi_sim+eng' },
      onProgress: progress => { if (this.repo.state.sessions.some(s => s.id === session.id)) this.repo.transaction(() => this.repo.event(session.workspaceId, 'artifact.progress', { jobId, ...progress })); } })
      .then(parsed => {
        const artifact = parsed.artifact;
        requireValue(!controller.signal.aborted, '已取消附件解析，未加入消息；可重新上传继续解析', 'UPLOAD_CANCELLED');
        this.repo.transaction(state => {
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
          state.artifacts.push(hotArtifact);
          const ws = state.workspaces.find(value => value.id === session.workspaceId)!;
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
      }).finally(() => {this.jobs.delete(jobId);const owner=this.repo.state.sessions.find(s=>s.id===session.id);if(owner&&!this.closed)this.repo.transaction(()=>touchTemporary(owner));});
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
    this.repo.transaction(state => { requireValue(!state.graph, '图数据已经迁移', 'ALREADY_MIGRATED'); state.graph = graph; state.graphRevision++;
      reconcileSessionRoots(this.repo);
      if (migrated !== raw) this.repo.event('system', 'graph.documents_flattened', { graphRevision: state.graphRevision });
      this.repo.event('system', 'graph.migrated', { checksum: backup.checksum, graphRevision: state.graphRevision }); });
    return { ok: true, graphRevision: this.repo.state.graphRevision, backup };
  }

  async cleanupExpiredTemporary(at=Date.now()):Promise<void> {
    if(this.expiryRunning||this.closed)return;this.expiryRunning=true;
    try {
      for(const session of [...this.repo.state.sessions])if(session.mode==='temporary'&&session.temporaryContext?.expiresAt&&Date.parse(session.temporaryContext.expiresAt)<=at){
        if(this.runtime.isSessionBusy(session.id)||[...this.jobs.values()].some(job=>job.workspaceId===session.workspaceId)||this.parseManager.hasActiveJobForWorkspace(session.workspaceId))continue;
        this.runtime.stopTemporary(session.id);this.sessions.closeTemporary(session.id);
        this.repo.transaction(() => {
          this.repo.cold.removeHolds('workspace', session.workspaceId);
          this.repo.cold.deleteHistoryFtsBySession(session.id);
          for (const source of this.repo.cold.listCanvasSources(undefined, true).filter(s => s.temporary && s.workspaceId === session.workspaceId)) {
            this.repo.cold.removeHolds('canvas_source', source.id);
            this.repo.cold.upsertCanvasSource({ ...source, lifecycle: 'deleted', updatedAt: now() });
          }
          this.repo.markColdMutation();
        });
      }
      await this.cleanupTemporaryArtifacts();
    } finally {this.expiryRunning=false;}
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
