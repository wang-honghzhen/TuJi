import { prepareEdit, staleInline, StaleCanvasTarget, type CanvasEditPlan } from './canvasEdit';
import { canvasReadNames, readCanvas, type CanvasReadResult } from './canvasTools';
import { canvasObjects, countsForSharing, observe, semanticHash, trimSeen } from './canvasFreshness';
import { answerChanges } from './canvasAnswer';
import { repeatedCanvasRead } from './readRepetition';
import { renderArtifactImages, imageAssetData } from './artifactImages';
import { activeSessionSources, attachmentKey, authorizedAttachments, protectedAttachmentEntries, residentAttachmentTasks, resolveAttachment } from './attachmentCatalog';
import { ATTACHMENT_TOOLS, attachmentRead, selectedArtifact } from './attachmentReads';
import { runIsolatedRegexSearch, runIsolatedTableQuery } from './tableQueryClient';
import type { RegexSearchWorkerMatch } from './tableQueryWorker';
import type { OpaqueTableResult, StructuredTableQuery } from '../sources';
import { attachmentLimits, attachmentBatchError } from '../attachments';
import { canvasDirectory } from '@/v3/canvas';
import { graphTargetName } from '../toolDescriptions';
import { normalizeInputTargets } from './inputTargetGroups';
import type { RelationshipLayoutResult } from '@/v3/relationshipLayout';
import type { GraphState } from '@/v3/types';
import { allReviewChanges,reviewEntries,reviewUnitRefs } from '../changeReview';
import type { ContextBuildOptions } from '../contextState';
import { AUTO_CONTEXT } from '../contextState';
import type { AgentGraphReferences,AppSnapshot,ChangeSet,ChatMessage,ContextManifest,Interaction,SourceRef,ProtocolMessage,SendInput,Session,Task,ToolCallRecord } from '../domain';
import { messageSessionTitle,TERMINAL_TASK_STATUSES } from '../domain';
import { historyTurns,residentHistoryTurns } from '../history';
import { effectiveArtifacts,HANDOFF_LIMIT,inputCapacity,selectedMessages } from '../memory';
import { successfulPresentationCall } from '../modelVisibility';
import { notebookWorkspace } from '../notebook';
import type { ReviewAction,ReviewPreview,ReviewResult, } from '../reviewTypes';
import { selectedProgressPayload, normalizeProgressSelection,isFirstSessionStep,registerSessionTask,settleSessionContext } from '../sessionContext';
import { chargeModelStep,defaultTaskBudget,exhaustedTaskBudget,RUN_BUDGET_REASONS,taskBudgetPauseReason,type TaskBudgetReason } from '../taskBudget';
import { isMinimalSession,touchTemporary } from '../temporaryModes';
import { estimateTokens } from '../tokens';
import { resolveWebSearchAllowed, usableCredential } from '../webAccess';
import { assertCredentialOrigin, effectiveModelProvider, parseModelSelection, projectModelSelection } from './apiConfiguration';
import { AI_STRUCTURE_BOUNDARY_MESSAGE } from './aiStructurePolicy';
import { prepareAutomaticContext,prepareInitialContext } from './automaticCompaction';
import { buildAutomaticContext } from './automaticContext';
import { decideReview,planReview,protectReviewWrites,registerReview,reviewAffectedWorkspaces,settleReviewLayout } from './changeReview';
import { compactConversationHistory, needsConversationCompaction } from './conversationHistory';
import { directContextRead } from './directContextReads';
import { directReadBudgets,readCapacityReceipt } from './directReadBudget';
import { CanvasObjectsUnavailable,DomainError,requireValue,strings,text } from './errors';
import { unavailableReadReceipt } from './unavailableCanvasReads';
import { planFrozenReads } from './frozenReadCommit';
import { applyPatches,assertAiObjectRefs,canvasOf,entity,graphDiff,memberIds,patchCanUndo,patchValue,planMutation,readableIds,resourcesFor,semanticHashes } from './graph';
import { changedPlacementRefs } from './graphLayoutDependencies';
import { canvasGraphReferences,emptyGraphReferences,graphReferenceCodec,prepareGraphReferences,rebindCanvasReferences,seedAddressableReferences,seedPayloadReferences,sessionGraphReferences,translateGraphPayload } from './graphReferences';
import { summaryArchive } from './historyRepresentations';
import { InputTokenEstimator,inputTokenSample,observedInputUpperBound,type InputTokenSample } from './inputTokenEstimator';
import { planRelationshipLayout } from './layoutService';
import { changedInternalEdgeIds } from '@/v3/relationProjection';
import { getCanvasMembership } from '@/v3/hierarchyIndex';
import { generationLayoutIds } from './generationLayout';
import { activePlacementProtection, manualMoveBasis, visibleDragDistance } from './manualLayout';
import { minimalPreview,runMinimalChat } from './minimalChat';
import { archiveNotebookEntries,deleteNotebookEntry,mutateNotebook,writableNotebook,writeAiNote } from './notebooks';
import { findAuthorizedMessage } from './historyAuth';
import { buildPartIndex } from './partIndex';
import { isPromptForkCacheExpired,PROMPT_FORK_CACHE_EXPIRED_REASON } from './promptFork';
import { prefixMetrics,promptRouteSignature,sessionPromptCacheKey,wirePrefixSnapshot,type WirePrefixSnapshot } from './promptPrefix';
import { callModel,ProviderError,type ModelResponse } from './providers';
import { acknowledgeReadDelivery } from './readDelivery';
import { stampStoredPageOrigins } from './readPageEvidence';
import { markPresented } from './readPresentation';
import { hash,id,now,Repository,storableManifest,transactionFor } from './repository';
import { commitRetention,synchronizeRetentionStage } from './retentionCommit';
import { reconcileSessionRoots } from './sessions';

import { claimTaskNotices, commitTaskNoticeBatch, migratePendingTaskNotices, queueNotebookNotices } from './taskNotices';
import { isDataRead } from './toolContextKinds';
import { legacyContextToolDefinitions,taskFinishTool,toolDefinitions,validateToolArguments,validateToolCallArguments } from './tools';
import { withoutToolVersions } from './toolVersionProtocol';
import { bindToolVersions,captureToolVersions } from './toolVersions';
import { UserUndoStack } from './userUndoStack';
import { freezeWebRead,WEB_MIN_READ_TOKENS } from './webReads';
import { callWeb,isWebTool,requireWebSearchAllowed,webRequest } from './webTools';

type ModelCaller = typeof callModel;
type Waiting = { waiting: true };
class SharedEditBlocked extends DomainError {
  constructor(readonly targets: string[], affectedCanvasCount: number) {
    super('本次编辑会影响其他画布，整批未写入。请说明影响并用 interaction_ask 确认是否使用独立副本，勿取消 localOnly 重试。',
      'SHARED_EDIT_BLOCKED', 409, { affectedCanvasCount, rolledBack:true });
  }
}
const isTerminal = (task: Task) => TERMINAL_TASK_STATUSES.includes(task.status);
const owner = (state: AppSnapshot, task: Task) => state.workspaces.find(w => w.id === task.workspaceId)!;
const bounded = (value: unknown, fallback: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? Math.min(max, value) : fallback;
function finishText(args: Record<string,unknown>) {
  validateToolCallArguments(taskFinishTool.name,args,taskFinishTool.parameters);
  return text(args.text,'结束回复',50000);
}
const scopeConflict = (e: unknown) => e instanceof DomainError && ['RESOURCE_CHANGED','SCOPE_CHANGED'].includes(e.code);
/** Streaming text is committed in batches: one commit costs a full state clone plus an SSE push. */
const DELTA_COMMIT_MS = 60, DELTA_COMMIT_BYTES = 2048;
/** Every unfinished state keeps its task and session identity. */
const BLOCKING_TASK_STATUSES: Task['status'][] = ['queued', 'running', 'waiting_resource', 'waiting_user', 'waiting_retry', 'waiting_reconcile', 'paused'];
import { loadFigure, prepareFigure, storeFigure } from './figureStore';
const obsoleteGraphCall=(call:ToolCallRecord)=>call.name.startsWith('graph_')&&(call.argumentVersion!==3||(!canvasReadNames.has(call.name)&&call.name!=='graph_edit'));
const protocolUpgrade='画布工具协议已升级，请使用当前工具重新读取、规划。';

/** Owns generation independently of React and serializes only short local commits. */
export class Runtime {
  private active = new Map<string, { controller: AbortController; resources: string[]; fence: number; submittedGraph?: GraphState }>();
  private claims = new Map<string, string>();
  private wirePrefixes=new Map<string,WirePrefixSnapshot>();
  /** Prepared public projection only; never exported, persisted or marked as sent. */
  private inputTokenEstimators=new Map<string,InputTokenEstimator>();
  private inputTokenSamples=new WeakMap<ContextManifest,InputTokenSample>();
  /** Provider-private replay stays outside public prompt snapshots and is indexed by
   * execution identity, not response text (which can repeat across steps/tasks). */
  private privateContinuations=new Map<string,{generation:number;route:string;steps:Map<string,Pick<ModelResponse,'responseItems'|'reasoningContent'>>}>();
  private referencePlans = new WeakMap<ContextManifest, { canvas: AgentGraphReferences; session: AgentGraphReferences }>();
  private editOccupancies = new Map<string, { field: string; expiresAt: number }>();
  private placementOccupancies = new Map<string, number>();
  private pendingLayoutIntents = new Map<string, { operationId: string; requestHash: string }>();
  private editPlans = new Map<string, CanvasEditPlan>();
  private canvasReads = new Map<string, CanvasReadResult>();
  private reviewPreviews = new Map<string, { canvasId: string; selectedIds: string[]; groupIds: string[]; action: ReviewAction; signature: string; expiresAt: number }>();
  private reviewRestarts = new Set<string>();
  private layoutPreviews = new Map<string, { canvasId: string; regionId: string; graphRevision: number; epoch: number; before: GraphState; result: RelationshipLayoutResult; affectedCanvasIds: string[]; expiresAt: number }>();
  private layoutRequests = new Map<string, number>();
  private readonly userUndoStack: UserUndoStack;
  private kicking = false;
  private shuttingDown = false;
  private runs = new Set<Promise<void>>();
  private inputEstimator(sessionId:string) {
    let estimator=this.inputTokenEstimators.get(sessionId);
    if(!estimator){estimator=new InputTokenEstimator();this.inputTokenEstimators.set(sessionId,estimator);}
    return estimator;
  }
  constructor(readonly repo: Repository, readonly modelCaller: ModelCaller = callModel, readonly webCaller: typeof callWeb = callWeb,
    private readonly layoutPlanner: typeof planRelationshipLayout = planRelationshipLayout, recover = true) {
    this.userUndoStack = new UserUndoStack(repo);
    if(recover)this.recover();
  }
  recover() {
    const repo=this.repo,s=repo.state;
    const needsRecovery = s.toolCalls.some(c=>(c.status==='prepared'||c.status==='waiting')&&obsoleteGraphCall(c))||s.changes.some(c=>c.status==='proposed')||
      s.workspaces.some(w => w.taskNotices?.some(n => !n.delivered) || (w.contextStage && !w.contextStage.recoveryRequired))
      || s.toolCalls.some(call => isWebTool(call.name) && call.status === 'prepared' && Boolean(call.startedAt))
      || s.tasks.some(task => !isTerminal(task) && (task.interaction?.kind === 'structure' || !['paused', 'waiting_user'].includes(task.status)))
      || needsConversationCompaction(s);
    if (!needsRecovery) return;
    repo.transaction((state, tx) => {
      migratePendingTaskNotices(state);
      for(const c of state.toolCalls)if((c.status==='prepared'||c.status==='waiting')&&obsoleteGraphCall(c))this.rejectQueuedTool(c,'PROTOCOL_UPGRADED',protocolUpgrade);
      for(const c of state.changes)if(c.status==='proposed')tx.touch('changes', c).status='superseded';
      // A process restart cannot establish whether an in-flight paid read succeeded.
      // Preserve its identity and let the model decide whether a new request is needed.
      for (const call of state.toolCalls) if (isWebTool(call.name) && call.status === 'prepared' && call.startedAt) {
        tx.touch('toolCalls', call);
        call.status = 'rejected'; call.result = JSON.stringify({ status: 'error', code: 'WEB_INTERRUPTED', message: '服务重启中断了联网读取，未保留返回数据；如仍需要，请重新调用。' });
        repo.event(state.tasks.find(t => t.id === call.taskId)?.workspaceId ?? 'system', 'tool.failed', { toolCallId: call.id, name: call.name }, call.taskId, call.stepId);
      }
      for (const workspace of state.workspaces) if (workspace.contextStage && !workspace.contextStage.recoveryRequired) {
        tx.touch('workspaces', workspace);
        workspace.contextStage.recoveryRequired = true;
      }
      const removed = compactConversationHistory(state, tx);
      // Old pending transfer choices cannot grant the new executor management rights.
      for (const task of state.tasks) if (!isTerminal(task) && task.interaction?.kind === 'structure') {
        this.rejectLegacyStructure(task);
        task.status = 'paused'; task.pauseRequested = true; task.error = AI_STRUCTURE_BOUNDARY_MESSAGE;
        task.fencingToken++; task.updatedAt = now();
        repo.event(task.workspaceId, 'task.paused', { reason: task.error }, task.id);
      }
      if (removed) repo.event('system', 'history.compacted', { removedStreamingEvents: removed });
      for (const task of state.tasks) if (!isTerminal(task) && !['paused','waiting_user'].includes(task.status)) {
        tx.touch('tasks', task);
        task.fencingToken++;
        task.status = 'paused'; task.pauseRequested = true; task.error = '服务已重启，进度已保存，点击继续恢复。';
        task.updatedAt = now();
        for (const step of state.steps.filter(step => step.taskId === task.id && ['streaming', 'prepared'].includes(step.status))) tx.touch('steps', step).status = 'aborted';
        for (const message of state.messages.filter(message => message.taskId === task.id && message.status === 'streaming')) tx.touch('messages', message).status = 'incomplete';
        repo.event(task.workspaceId, 'task.paused', { reason: task.error }, task.id);
      }
    });
  }
  getTask(taskId: string): Task { const task = this.repo.state.tasks.find(t => t.id === taskId); requireValue(task, '任务不存在', 'NOT_FOUND'); return task; }
  getSession(sessionId: string) { const session = this.repo.state.sessions.find(s => s.id === sessionId); requireValue(session && session.lifecycle === 'active', '会话已归档、删除或不存在', 'NOT_FOUND'); return session; }
  private graph(): GraphState { requireValue(this.repo.state.graph, '画布尚未迁移', 'NOT_READY'); return this.repo.state.graph; }
  isSessionBusy(sessionId:string) {return this.repo.state.tasks.some(t=>t.sessionId===sessionId&&(this.active.has(t.id)||['queued','running','waiting_resource','waiting_retry','waiting_reconcile'].includes(t.status)));}
  private message(task: Task, role: ChatMessage['role'], value: string, phase: ChatMessage['phase'], targets: string[] = [], operations: string[] = []): ChatMessage {
    const message: ChatMessage = { id: id('msg:'), workspaceId: task.workspaceId, taskId: task.id, role, text: value, phase,
      version: 1, status: 'complete', createdAt: now(), relatedOperationIds: operations, targetRefs: targets, sourceRefs: [], instructionRevision: task.instructionRevision };
    this.repo.tx.add('messages', message); message.sequence = this.repo.event(task.workspaceId, 'message.completed', { messageId: message.id, phase }, task.id).globalSeq; return message;
  }
  private requireSessionTools(session: Session) {
    requireValue(this.repo.state.provider.supportsTools || isMinimalSession(session),
      '此会话需要支持工具调用的模型。请调整模型配置，或使用极简会话进行普通问答。', 'MODEL_TOOLS_REQUIRED');
  }
  send(input: SendInput): Task {
    requireValue(usableCredential(this.repo.credential), '请先在设置中配置 API 密钥后再发送消息。', 'CREDENTIAL_REQUIRED');
    const session = this.getSession(text(input.sessionId, '会话'));
    const body = text(input.text, '消息', 5000000).trim(); requireValue(body || input.artifactIds?.length, '消息不能为空');
    const requestId = text(input.clientMessageId, '消息请求 ID', 200); requireValue(requestId, '缺少消息请求 ID');
    requireValue(['new', 'amend'].includes(input.intent), '发送仅支持新建或补充；未完成任务会继续接收补充。');
    requireValue(input.webSearch === undefined || typeof input.webSearch === 'boolean', '联网搜索开关无效');
    if(input.viewedPart!==undefined)requireValue(input.viewedPart&&typeof input.viewedPart.taskId==='string'&&Number.isSafeInteger(input.viewedPart.part)&&input.viewedPart.part>=0,'提问时段定位无效');
    const modelSelection = parseModelSelection(input.modelSelection, this.repo.state.provider);
    const duplicate = this.repo.state.messages.find(m => m.id === `user:${session.id}:${requestId}`);
    if (duplicate) return this.getTask(duplicate.taskId);
    this.requireSessionTools(session);
    const members = isMinimalSession(session) ? new Set<string>() : memberIds(this.graph(), session.canvasId);
    const { targetIds: targets, targetGroups } = normalizeInputTargets(isMinimalSession(session) ? { targetIds: [] } : input, members);
    const attachedFromIds = strings(input.artifactIds ?? [], '附件');
    const attachedFromBindings = (input.artifactBindings ?? []).map(b => b.id);
    const attached = [...new Set([...attachedFromIds, ...attachedFromBindings])];
    const workspace = this.repo.state.workspaces.find(w => w.id === session.workspaceId)!;
    const versions: Record<string, number> = {};
    const versionKeys: Record<string, string> = {};
    const resolvedArtifacts: AppSnapshot['artifacts'][number][] = [];
    for (const ref of attached) {
      const explicitBinding = input.artifactBindings?.find(b => b.id === ref);
      const artifact = this.repo.state.artifacts.find(a =>
        a.id === ref && a.status !== 'deleted'
        && (explicitBinding?.version !== undefined ? a.version === explicitBinding.version : true)
        && (explicitBinding?.versionKey ? a.versionKey === explicitBinding.versionKey : true)
        && (session.mode === 'temporary'
          ? (a.workspaceId === workspace.id || (!a.temporary && a.canvasId === session.canvasId))
          : (!a.temporary && (a.workspaceId === workspace.id || a.canvasId === session.canvasId))));
      requireValue(artifact, '附件不在当前画布或工作区，或已经删除', 'OUT_OF_SCOPE');
      versions[ref] = artifact.version;
      versionKeys[ref] = artifact.versionKey ?? `${artifact.id}@v${artifact.version}#g${artifact.parseGeneration ?? 0}`;
      resolvedArtifacts.push(artifact);
    }
    const attachmentError=attachmentBatchError(resolvedArtifacts,attachmentLimits(this.repo.state),session);
    requireValue(!attachmentError,attachmentError??'', 'ATTACHMENT_LIMIT');
    const result = this.repo.transaction((state, tx) => {
      const webSearchAllowed = resolveWebSearchAllowed(state, input.webSearch);
      let amended = false;
      if(session.mode==='temporary'){tx.touch('sessions', session);session.temporaryContext!.lockedAt??=now();touchTemporary(session);}
      const current = state.tasks.find(t => t.sessionId === session.id && !isTerminal(t));
      let task: Task;
      if (current && !isTerminal(current)) {
        task = tx.touch('tasks', current); amended = true;
        task.instructionRevision++; task.updatedAt = now();
        delete task.blockedLocalRefs;
        task.webSearchAllowed = webSearchAllowed;
        this.endIdle(task); task.pauseRequested = false; task.error = undefined; task.retryCount = 0; task.noProgressCount=0;
        if(task.presentation)task.presentation.playbackPaused=false;
        for(const pending of state.toolCalls.filter(c=>c.taskId===task.id&&c.status==='waiting'&&c.name==='interaction_ask')){
          tx.touch('toolCalls', pending);
          pending.status='completed';pending.result=JSON.stringify({status:'answered'});
        }
        if (modelSelection && JSON.stringify(modelSelection) !== JSON.stringify(projectModelSelection(task.modelSelection))) {
          task.modelSelection = modelSelection;
          for (const message of task.checkpoint?.protocol ?? []) { delete message.responseItems; delete message.reasoningContent; }
        }
        for (const tool of state.toolCalls.filter(c => c.taskId === task.id && c.status === 'prepared')) {
          tx.touch('toolCalls', tool);
          tool.status = 'rejected'; tool.result = JSON.stringify({ status: 'rejected', reason: '用户补充已接收，旧指令下的未执行调用已作废' });
        }
        task.inputBindings.artifactIds = [...new Set([...task.inputBindings.artifactIds, ...attached])];
        Object.assign(task.inputBindings.artifactVersions, versions);
        task.inputBindings.artifactVersionKeys = { ...(task.inputBindings.artifactVersionKeys ?? {}), ...versionKeys };
        if (task.interaction) {
          // A supplement answers whatever the task was waiting for: the pending question or the
          // budget acknowledgement is superseded, and a structure plan is invalidated outright.
          const structural = task.interaction.kind === 'structure';
          this.continueBudget(task);
          task.interaction = undefined;
          if (structural) for (const tool of state.toolCalls.filter(c => c.taskId === task.id && c.status === 'waiting')) {
            tx.touch('toolCalls', tool);
            tool.status = 'rejected'; tool.result = JSON.stringify({ status: 'rejected', reason: '用户补充改变了提案依据，请重新规划' });
          }
          task.status = 'queued';
          if (task.contextCapacity) task.contextCapacity.blockedPlan = undefined;
        }
        this.repo.event(task.workspaceId, 'task.input_received', { clientMessageId: requestId, instructionRevision: task.instructionRevision }, task.id);
        task.status=this.active.has(task.id)?'running':'queued';
      } else {
        task = { id: id('task:'), sessionId: session.id, workspaceId: workspace.id, canvasId: session.canvasId,
          rootUserMessageId: `user:${session.id}:${requestId}`, clientRequestId: requestId, instructionRevision: 1, appliedInstructionRevision: 0,
          status: 'queued', createdAt: now(), updatedAt: now(), webSearchAllowed, modelSelection,
          inputBindings: { targetIds: targets, targetGroups: targetGroups ? structuredClone(targetGroups) : undefined, artifactIds: attached, artifactVersions: versions, artifactVersionKeys: versionKeys },
          readHashes: {},
          ...defaultTaskBudget(state.provider), usedTokens: 0, stepCount: 0, fencingToken: 0,
          relatedTaskId: input.intent === 'amend' ? input.targetTaskId : undefined };
        tx.add('tasks', task); this.repo.event(workspace.id, 'task.created', { taskId: task.id, intent: input.intent }, task.id);
        if (input.intent === 'amend' && input.targetTaskId) this.message(task, 'system', '原任务已结束，本条补充已保存为关联的新任务。', 'status');
      }
      const attachedRefs = resolvedArtifacts.map(art => ({
        kind: 'artifact' as const,
        id: art.id,
        version: art.version,
        ...(art.parseGeneration !== undefined ? { parseGeneration: art.parseGeneration } : {}),
        versionKey: versionKeys[art.id],
      }));
      tx.add('messages', { id: `user:${session.id}:${requestId}`, workspaceId: workspace.id, taskId: task.id, role: 'user', text: body,
        version: 1, status: 'complete', phase: amended ? 'amendment' : 'request', createdAt: now(), relatedOperationIds: [], targetRefs: targets, targetGroups,
        targetNames:Object.fromEntries(targets.map(ref=>[ref,graphTargetName(state,ref,session.canvasId)])),
        sourceRefs: attachedRefs, instructionRevision: task.instructionRevision });
      state.messages.at(-1)!.attachments = structuredClone(attachedRefs);
      // Persist working-desk anchors and transactional task_binding holds for attached sources.
      if (resolvedArtifacts.length) tx.touch('workspaces', workspace);
      for (const art of resolvedArtifacts) {
        const versionKey = art.versionKey ?? `${art.id}@v${art.version}#g${art.parseGeneration ?? 0}`;
        const anchors = workspace.activeSources ??= [];
        const existingAnchor = anchors.find(a => a.versionKey === versionKey || (a.sourceId === art.id && a.version === art.version));
        const ts = now();
        if (existingAnchor) { existingAnchor.anchorTaskId = task.id; existingAnchor.lastUsedAt = ts; }
        else anchors.push({ sourceId: art.id, version: art.version, parseGeneration: art.parseGeneration, versionKey, anchorTaskId: task.id, via: art.workspaceId === workspace.id ? 'uploaded' : 'user_mentioned', addedAt: ts, lastUsedAt: ts });
        try {
          this.repo.cold.addHold('task_binding', task.id, 'object', art.hash);
          this.repo.cold.addHold('task_binding', task.id, 'version', versionKey);
        } catch { /* Best-effort hold for legacy in-memory artifacts without cold table backing. */ }
      }
      if (session.mode !== 'temporary' && body) {
        this.repo.cold.upsertHistoryFts({
          canvasId: session.canvasId, sessionId: session.id, taskId: task.id,
          recordId: `user:${session.id}:${requestId}`, kind: 'message', text: body,
        });
      }
      tx.touch('workspaces', workspace);
      registerSessionTask(state, session.id, task.id);
      claimTaskNotices(state, workspace.id, task.id);
      if (input.progressSelection?.length) { const message=state.messages.at(-1)!;message.progressSelection = normalizeProgressSelection(state, session.id, input.progressSelection);message.selectedProgress=selectedProgressPayload(state,session.id,message.progressSelection); }
      if(input.viewedPart){
        const index=buildPartIndex(state,task),part=index.parts.find(p=>p.taskId===input.viewedPart!.taskId&&p.seq===input.viewedPart!.part&&p.sealed);
        const version=input.viewedPart.version??part?.version,view=part?.views?.filter(v=>v.version<=(version??0)).at(-1);
        const event=view?.eventId?part?.events?.find(e=>e.id===view.eventId):undefined;
        if(part&&version!==undefined&&Number.isSafeInteger(version)&&version>0&&version<=(part.version??0)&&!view?.unavailable&&(event||version===part.version)){
          const events=version===part.version?part.events??[]:(part.events??[]).slice(0,(part.events??[]).findIndex(e=>e.id===event?.id)+1);
          const recordIds=[...new Set(events.flatMap(e=>[...(e.callId?[e.callId]:[]),...(e.messageId?[e.messageId]:[])]))];
          state.messages.at(-1)!.viewedPart={taskMessageId:index.anchors.get(part.taskId)!,part:part.seq,targets:[...(event?.targets??part.targets)],graphRevision:view?.graphRevision??part.graphRevision,recordIds};
        }
        else state.messages.at(-1)!.viewedPartUnavailable=true;
      }
      if (session.titleSource === 'pending') {
        tx.touch('sessions', session);
        session.title = messageSessionTitle(body); session.titleSource = 'message';
        this.repo.event(workspace.id, 'session.auto_named', { sessionId: session.id, title: session.title }, task.id);
      }
      state.messages.find(message => message.id === `user:${session.id}:${requestId}`)!.sequence = this.repo.event(workspace.id, 'message.completed', { messageId: `user:${session.id}:${requestId}` }, task.id).globalSeq;
      if(!amended){
        const root=state.messages.find(m=>m.id===task.rootUserMessageId)!;
        const images=state.artifacts.filter(file=>file.workspaceId===workspace.id && attached.includes(file.id) && file.status==='ready' && file.mimeType.startsWith('image/'));
        const imageIds=images.map(file=>file.id);
        const imageRefs=root.attachments!.filter(ref=>imageIds.includes(ref.id));
        const isolatedTask={...task,inputBindings:{...task.inputBindings,artifactIds:imageIds,artifactVersions:Object.fromEntries(images.map(file=>[file.id,file.version]))}};
        const minimal:AppSnapshot={...state,tasks:[isolatedTask],messages:[{...root,sourceRefs:imageRefs,attachments:imageRefs}],
          toolCalls:[],steps:[],changes:[],snapshots:[],inheritanceEdges:[],artifacts:images,contextManifests:[],presentationParts:[],events:[],
          workspaces:[{id:workspace.id,sessionId:session.id,pinnedNotes:workspace.pinnedNotes,workNotes:[],snapshotIds:[],artifactIds:imageIds}]};
        const admission=this.previewState(minimal,isolatedTask);
        requireValue(admission.requestTokens<=inputCapacity(state),images.length?'本次文字和图片超过了模型的输入容量，请减少图片数量或缩短正文。':'起始输入和必需提示词无法完整装入模型，请缩短正文或转为附件。','CONTEXT_CAPACITY');
      }
      if (input.presentationOwner) {
        const previous = task.presentation;
        task.presentation = { owner: text(input.presentationOwner, '控制窗口', 200), mode: 'follow',
          epoch: (previous?.epoch ?? 0) + 1,
          cursor: state.presentationParts?.filter(part => part.taskId === task.id).at(-1)?.seq ?? 1 };
      }
      tx.afterCommit(() => {
        if (amended) this.active.get(task.id)?.controller.abort('amendment');
        this.kick();
      });
      return task;
    });
    return result;
  }
  private endIdle(task:Task){if(task.waitingSince!==undefined){
    const elapsed=Date.now()-task.waitingSince;task.idleDurationMs=(task.idleDurationMs??0)+elapsed;
    if(task.startedAt)task.startedAt=new Date(Date.parse(task.startedAt)+elapsed).toISOString();delete task.waitingSince;
  }}
  private parkPause(task:Task):boolean{
    if(!task.pauseRequested)return false;
    this.repo.transaction((_, tx)=>{tx.touch('tasks', task);task.pauseReturnStatus=task.interaction?'waiting_user':'queued';task.status='paused';task.waitingSince??=Date.now();
      this.repo.event(task.workspaceId,'task.paused',{},task.id);});return true;
  }
  pause(taskId:string){
    const task=this.getTask(taskId);requireValue(!isTerminal(task),'任务已完成。');
    this.repo.transaction((_, tx)=>{
      tx.touch('tasks', task);
      if(task.presentation)task.presentation.playbackPaused=true;
      if(!isTerminal(task)){
        task.pauseRequested=true;task.waitingSince??=Date.now();
        if(!this.active.has(task.id)){task.pauseReturnStatus=task.status;task.status='paused';}
      }
      this.repo.event(task.workspaceId,'task.pause_requested',{},task.id);
    });return task;
  }
  presentationControl(input:{taskId:string;owner:string;action:'attach'|'takeover'|'follow'|'review'|'background'|'show';epoch?:number;seq?:number}){
    const task=this.getTask(text(input.taskId,'任务')),ownerId=text(input.owner,'控制窗口',200);
    const action=input.action;requireValue(['attach','takeover','follow','review','background','show'].includes(action),'展示操作无效');
    this.repo.transaction((_, tx)=>{
      tx.touch('tasks', task);
      if(!task.presentation){task.presentation={owner:ownerId,mode:'follow',epoch:1,cursor:0};this.repo.event(task.workspaceId,'presentation.attached',{},task.id);}const p=task.presentation;
      if(action==='takeover'){
        requireValue(input.epoch===p.epoch,'展示控制已变更，请重试');
        p.owner=ownerId;p.epoch++;
        this.repo.event(task.workspaceId,'presentation.control',{action},task.id);return;
      }
      if(p.owner!==ownerId)return;
      if(action==='attach')return;
      if(['follow','review','background'].includes(action)){
        p.mode=action as typeof p.mode;p.epoch++;
        if(input.seq!==undefined)p.cursor=input.seq;
      }else if(action==='show'){
        const part=this.repo.state.presentationParts?.find(part=>part.taskId===task.id&&part.seq===input.seq);
        requireValue(part,'展示记录不存在');
        if(input.epoch!==p.epoch)return;p.cursor=part.seq;
      }
      this.repo.event(task.workspaceId,'presentation.control',{action},task.id);
    });return task.presentation;
  }
  private parkFailure(task: Task, reason: string) {
    if (isTerminal(task)) return;
    const tx = this.repo.tx;
    tx.touch('tasks', task);
    task.status='paused'; task.pauseRequested=true; task.error=reason; task.updatedAt=now(); task.waitingSince??=Date.now();
    for(const message of this.repo.state.messages.filter(m=>m.taskId===task.id&&m.status==='streaming'))tx.touch('messages', message).status='incomplete';
    this.repo.event(task.workspaceId,'task.paused',{reason},task.id);
  }
  resume(taskId: string) {
    const task=this.getTask(taskId);requireValue(!isTerminal(task),'任务已完成，请发送新消息。');
    this.requireSessionTools(this.getSession(task.sessionId));
    this.repo.transaction((state, tx)=>{
      tx.touch('tasks', task);
      this.endIdle(task);delete task.pauseRequested;delete task.pauseReturnStatus;task.error=undefined;task.retryCount=0;task.noProgressCount=0;
      if(task.presentation)task.presentation.playbackPaused=false;
      this.continueBudget(task);
      if(task.interaction?.kind==='budget'){task.interaction=undefined;if(task.contextCapacity)task.contextCapacity.blockedPlan=undefined;}
      // Re-validate prepared tool calls against current authorized artifact / note / proposal availability.
      // Independent minimal sessions use virtual canvas IDs without a graph canvas table, so guard hasCanvas!
      const notebook = notebookWorkspace(state, state.sessions.find(s => s.id === task.sessionId));
      const hasCanvas = Boolean(state.graph?.canvases.some(c => c.canvasId === task.canvasId));
      const codec = hasCanvas && state.graph ? graphReferenceCodec(state.graph, canvasGraphReferences(state, task.canvasId, true)!,
        sessionGraphReferences(state, task.sessionId, true)!, [], { state, canvasId: task.canvasId, sessionId: task.sessionId }) : undefined;
      for (const call of state.toolCalls.filter(c => c.taskId === task.id && c.status === 'prepared')) {
        try {
          if(obsoleteGraphCall(call)){this.rejectQueuedTool(call,'PROTOCOL_UPGRADED',protocolUpgrade);continue;}
          const parsed = JSON.parse(call.arguments) as Record<string, unknown>;
          const decodedRaw = codec ? translateGraphPayload(parsed, ref => codec.decode(ref, undefined, false)) as Record<string, unknown> : parsed;
          let decoded = decodedRaw;
          try {
            decoded = bindToolVersions(state, task, call, decodedRaw);
          } catch {
            this.rejectQueuedTool(call, 'STALE_PREPARED_CALL', '暂停期间目标来源或版本绑定已失效，请基于当前状态重新规划。');
            continue;
          }
          const sid = typeof decoded.sourceId === 'string' ? decoded.sourceId : typeof decoded.artifactId === 'string' ? decoded.artifactId : undefined;
          if (sid && ATTACHMENT_TOOLS.has(call.name)) {
            try {
              resolveAttachment(state, task, sid, decoded.version, decoded.versionKey, this.repo.cold);
            } catch {
              this.rejectQueuedTool(call, 'STALE_PREPARED_CALL', '暂停期间目标资料已被删除、更新或不再授权，请基于当前资料重新规划。');
              continue;
            }
          }
          if (notebook) {
            const hasLiveOrArchivedNote = (nid: string) =>
              notebook.workNotes.some(n => n.id === nid) || (notebook.archivedWorkNotes ?? []).some(n => n.id === nid);
            const hasLiveNote = (nid: string) => notebook.workNotes.some(n => n.id === nid);
            const singleNoteId = typeof decoded.noteId === 'string' ? decoded.noteId
              : (call.name === 'workspace_delete_work_notes' && typeof decoded.id === 'string' ? decoded.id : undefined);
            if (singleNoteId) {
              const ok = call.name === 'workspace_read_work_note' ? hasLiveOrArchivedNote(singleNoteId) : hasLiveNote(singleNoteId);
              if (!ok) {
                this.rejectQueuedTool(call, 'STALE_PREPARED_CALL', '暂停期间目标笔记已被归档或删除，请基于当前笔记重新规划。');
                continue;
              }
            }
            const batchNoteIds = [
              ...(Array.isArray(decoded.noteIds) ? decoded.noteIds : []),
              ...(Array.isArray(decoded.archiveNoteIds) ? decoded.archiveNoteIds : []),
            ].filter((x): x is string => typeof x === 'string');
            if (batchNoteIds.some(nid => !hasLiveNote(nid))) {
              this.rejectQueuedTool(call, 'STALE_PREPARED_CALL', '暂停期间批量操作中的目标笔记已被归档或删除，请基于当前笔记重新规划。');
              continue;
            }
          }
        } catch { /* Malformed arguments will be validated normally on execution. */ }
      }
      task.status=task.interaction?'waiting_user':'queued';
      this.repo.event(task.workspaceId,'task.resumed',{},task.id);
    });this.repo.afterCommit(() => this.kick());return task;
  }
  redoTask(taskId: string) {
    const prior = this.getTask(taskId); requireValue(isTerminal(prior), '请先结束当前任务');
    const activeTask = this.repo.state.tasks.find(t => t.sessionId === prior.sessionId && !isTerminal(t));
    requireValue(!activeTask, '当前会话已有未完成或已暂停的任务，请先完成、取消或继续该任务后再重做', 'SESSION_BUSY');
    const root = this.repo.state.messages.find(m => m.id === prior.rootUserMessageId)!;
    const result = this.send({ sessionId: prior.sessionId, text: `明确重新执行并先核对当前图与已执行差异。原请求：${root.text}`,
      clientMessageId: id(), intent: 'new', targetIds: prior.inputBindings.targetIds, targetGroups: prior.inputBindings.targetGroups ?? root.targetGroups,
      artifactIds: prior.inputBindings.artifactIds.filter(ref => this.repo.state.artifacts.some(a => a.id === ref && a.status !== 'deleted')),
      modelSelection: prior.modelSelection ? (projectModelSelection(prior.modelSelection) as typeof prior.modelSelection) : undefined,
      webSearch: prior.webSearchAllowed });
    this.repo.transaction((_, tx) => { tx.touch('tasks', result).relatedTaskId = prior.id; this.repo.event(result.workspaceId, 'task.linked', { relatedTaskId: prior.id }, result.id); });
    return result;
  }
  private canWrite(task: Task, state = this.repo.state) {
    const session = state.sessions.find(session => session.id === task.sessionId);
    const canvas = state.graph?.canvases.find(canvas => canvas.canvasId === task.canvasId);
    return Boolean(session && canvas && session.mode === (canvas.mode ?? 'explore'));
  }
  private toolMode(task: Task, state = this.repo.state) {
    const session = state.sessions.find(s => s.id === task.sessionId);
    return { attachments: true, temporary:session?.mode==='temporary', design: state.graph?.canvases.find(canvas => canvas.canvasId === task.canvasId)?.mode === 'design', notes: !!notebookWorkspace(state, session), web:state.webCapabilityAvailable === true };
  }
  stopTemporary(sessionId: string) {
    requireValue(this.getSession(sessionId).mode === 'temporary', '只能停止临时会话');
    const interrupted = this.repo.transaction((state, tx) => {
      const tasks = state.tasks.filter(t => t.sessionId === sessionId && !isTerminal(t));
      for (const task of tasks) {
        tx.touch('tasks', task);
        task.fencingToken++; task.instructionRevision++; task.status = 'paused'; task.pauseRequested = true;
        task.error = '临时会话的上下文已更换，继续后使用新的选择。';
        delete task.checkpoint; delete task.handoff; delete task.interaction; task.updatedAt = now();
        for (const step of state.steps.filter(s => s.taskId === task.id && ['streaming', 'prepared'].includes(s.status))) tx.touch('steps', step).status = 'aborted';
        for (const message of state.messages.filter(m => m.taskId === task.id && m.status === 'streaming')) tx.touch('messages', message).status = 'incomplete';
        for (const call of state.toolCalls.filter(c => c.taskId === task.id && ['prepared', 'waiting'].includes(c.status))) {
          tx.touch('toolCalls', call);
          call.status = 'rejected'; call.result = JSON.stringify({ status: 'rejected', reason: '临时会话选区已变化，旧调用失效' });
        }
      }
      return tasks.map(task => task.id);
    });
    this.repo.afterCommit(() => {
      this.privateContinuations.delete(sessionId);
      this.wirePrefixes.delete(sessionId);
      this.inputTokenEstimators.delete(sessionId);
      for (const taskId of interrupted) this.active.get(taskId)?.controller.abort('temporary-context-changed');
    });
  }
  private taskResources(task: Task) { return this.canWrite(task) ? resourcesFor(this.graph(), task.canvasId, memberIds(this.graph(), task.canvasId)) : []; }
  private canClaim(task: Task, resources: string[]) {
    if (resources.some(resource => this.claims.has(resource) && this.claims.get(resource) !== task.id)) return false;
    const earlier = this.repo.state.tasks.slice(0, this.repo.state.tasks.findIndex(t => t.id === task.id))
      .filter(t => ['queued', 'waiting_resource'].includes(t.status) && this.canWrite(t));
    return !earlier.some(other => { try { return this.taskResources(other).some(resource => resources.includes(resource)); } catch { return false; } });
  }
  kick() {
    if (this.kicking || this.shuttingDown) return; this.kicking = true;
    queueMicrotask(() => {
      this.kicking = false;
      if (this.shuttingDown) return;
      for (const task of [...this.repo.state.tasks]) {
        if (!['queued', 'waiting_resource'].includes(task.status) || this.active.has(task.id)) continue;
        const priorTasks = this.repo.state.tasks.slice(0, this.repo.state.tasks.findIndex(t => t.id === task.id));
        if (priorTasks.some(t => t.sessionId === task.sessionId && BLOCKING_TASK_STATUSES.includes(t.status))
          || this.repo.state.tasks.some(t => t.id !== task.id && t.sessionId === task.sessionId && this.active.has(t.id))) continue;
        let claimed: string[] = [];
        try {
          this.requireSessionTools(this.getSession(task.sessionId));
          if (!this.repo.state.provider.model || !this.repo.credential) {
            this.repo.transaction(() => this.waitBudget(task, 'configuration', '请先配置模型提供方、模型名称与 API 密钥，再继续任务。', ['配置完成后继续'])); continue;
          }
          const resources = this.taskResources(task); claimed = resources;
          if (!this.canClaim(task, resources)) {
            if (task.status !== 'waiting_resource') this.repo.transaction((_, tx) => { tx.touch('tasks', task); task.status = 'waiting_resource'; task.waitReason = '其他 AI 任务正在编辑同一共享范围'; this.repo.event(task.workspaceId, 'edit.queued', { resources }, task.id); });
            continue;
          }
          const controller = new AbortController();
          this.repo.transaction((_, tx) => {
            tx.touch('tasks', task);
            task.fencingToken++; task.activeRunId = id('run:'); task.status = 'running'; task.waitReason = undefined; task.interaction = undefined;
            task.startedAt ??= now(); task.updatedAt = now();
            this.repo.event(task.workspaceId, 'task.started', { runId: task.activeRunId }, task.id);
            if (resources.length) this.repo.event(task.workspaceId, 'edit.granted', { resources, generation: task.fencingToken }, task.id);
          });
          for (const resource of resources) this.claims.set(resource, task.id);
          this.active.set(task.id, { controller, resources, fence: task.fencingToken });
          const runToken = task.fencingToken;
          const run = this.run(task.id).finally(() => {
            const active = this.active.get(task.id); if (active) for (const resource of active.resources) if (this.claims.get(resource) === task.id) this.claims.delete(resource);
            this.active.delete(task.id);
            this.reviewRestarts.delete(task.id);
            if (!this.shuttingDown && this.repo.state.tasks.some(t => t.id === task.id)) this.repo.transaction((state, tx) => {
              const session = state.sessions.find(s => s.id === task.sessionId);
              if (session?.mode === 'temporary') touchTemporary(tx.touch('sessions', session));
              this.repo.event(task.workspaceId, 'edit.released', {}, task.id);
            });
            this.kick();
          });
          this.runs.add(run); void run.catch(cause => {
            // A run must never die silently: record why, so the session can continue and the user
            // sees a reason instead of a task that stays "running" forever.
            try { this.repo.transaction(() => { const failed = this.getTask(task.id);
              if (failed.fencingToken === runToken && !isTerminal(failed)) this.parkFailure(failed, cause instanceof Error ? cause.message : '执行失败');
            }); } catch (reason) {
              if (process.env.QIXUE_TRACE) console.error('[trace] run failure could not be recorded', reason);
            }
          }).finally(() => this.runs.delete(run));
        } catch (cause) {
          // Nothing owns those resources when the run never started; leaving them claimed would
          // park every later task on this canvas in `waiting_resource` until a restart.
          for (const resource of claimed) if (this.claims.get(resource) === task.id) this.claims.delete(resource);
          this.repo.transaction(() => this.parkFailure(task,cause instanceof Error?cause.message:'任务启动失败')); 
        }
      }
    });
  }
  private guardRun(task: Task, revision?: number) {
    const active = this.active.get(task.id);
    requireValue(this.repo.state.tasks.some(t => t.id === task.id && t.fencingToken === task.fencingToken)
      && this.repo.state.sessions.some(s => s.id === task.sessionId && s.lifecycle === 'active'), '会话运行已失效', 'RUN_INVALID');
    requireValue(active && active.fence === task.fencingToken && task.status === 'running', '该运行实例已停止或失效', 'RUN_INVALID');
    if (revision !== undefined) requireValue(task.instructionRevision === revision, '任务要求已更新，需要按最新要求重新规划', 'INSTRUCTION_CHANGED');
  }
  private guard(task: Task, revision?: number) {
    this.guardRun(task,revision);
    const active = this.active.get(task.id)!;
    if (this.canWrite(task)) {
      const resources = this.taskResources(task);
      requireValue(resources.every(resource => active.resources.includes(resource) && this.claims.get(resource) === task.id), '共享资源归属或编辑资格已变化', 'RESOURCE_CHANGED');
    }
  }
  private allowedRead(task: Task): Set<string> {
    return readableIds(this.graph(), task);
  }
  private previewReadScope(state: AppSnapshot, task: Task): Set<string> {
    requireValue(state.sessions.some(session => session.id === task.sessionId && session.lifecycle === 'active') && state.graph, '预览任务的会话或图不存在', 'NOT_FOUND');
    return readableIds(state.graph, task);
  }
  private canvasReadingState(task: Task, state: AppSnapshot = this.repo.state) {
    const readable=this.previewReadScope(state,task);
    const workspace = state.workspaces.find(workspace => workspace.id === task.workspaceId)!;
    const references = structuredClone(canvasGraphReferences(state, task.canvasId) ?? emptyGraphReferences());
    const sessionReferences = structuredClone(sessionGraphReferences(state, task.sessionId) ?? emptyGraphReferences());
    // Give the model a short reference for every id this request can show it, so it never
    // has to copy a long raw id back into a function. Canvas objects stay numbered per canvas;
    // attachments, notes, handles, messages, tool calls and chunks are numbered per session.
    seedAddressableReferences(sessionReferences, [
      ...summaryArchive(state,task).map(s=>({prefix:'s' as const,id:s.id})),
      ...(workspace.frozenReads??[]).map(r=>({prefix:'s' as const,id:r.id})),
      ...effectiveArtifacts(state,task).map(f=>({prefix:'s' as const,id:`attachment:${f.ref.id}:${f.ref.version}`})),
    ]);
    const visibleMessages = selectedMessages(state, task);
    const visibleTasks = new Set([...state.tasks.filter(value => value.sessionId === task.sessionId).map(value => value.id),
      ...visibleMessages.map(message => message.taskId)]);
    const inherited=state.snapshots.filter(s=>workspace.snapshotIds.includes(s.id)&&!s.revoked);
    const visibleCalls=[...state.toolCalls,...inherited.flatMap(s=>s.toolCalls??[])].filter(call=>visibleTasks.has(call.taskId));
    const visibleNotices=[...workspace.taskNotices??[],...inherited.flatMap(s=>s.taskNotices??[])]
      .filter(notice=>notice.taskId&&visibleTasks.has(notice.taskId));
    seedAddressableReferences(sessionReferences, [
      ...effectiveArtifacts(state, task).map(({ ref }) => ({ prefix: 'f' as const, id: ref.id })),
      ...[...(notebookWorkspace(state, state.sessions.find(s => s.id === task.sessionId))?.workNotes ?? []), ...workspace.pinnedNotes,
        ...residentHistoryTurns(state, task.sessionId, task.id).flatMap(turn => turn.notes)]
        .map(note => ({ prefix: 'w' as const, id: note.id })),
      ...visibleMessages.map(message => ({ prefix: 'm' as const, id: message.id })),
      ...visibleCalls.map(call => ({ prefix: 't' as const, id: call.id })),
      ...visibleCalls.map(call => ({ prefix: 'o' as const, id: call.operationId })),
      // Task scopes share the context series; execution groups share the operation series.
      // These display identities do not create a new readable entry or grant tool access.
      ...[...visibleTasks].map(id=>({prefix:'k' as const,id})),
      ...[task.sessionId,...inherited.map(s=>s.sourceSessionId)].map(id=>({prefix:'h' as const,id})),
      ...visibleCalls.map(call=>({prefix:'o' as const,id:call.stepId})),
      ...state.steps.filter(step=>visibleTasks.has(step.taskId)).map(step=>({prefix:'o' as const,id:step.id})),
      ...[...(workspace.progressEvents??[]),...inherited.flatMap(s=>s.progressEvents??[])]
        .filter(p=>visibleTasks.has(p.taskId)).map(p=>({prefix:'s' as const,id:p.id})),
      ...effectiveArtifacts(state, task).flatMap(({ artifact }) => artifact ? this.repo.cold.getChunkIdsByArtifact(artifact) : []).map(chunkId => ({ prefix: 'c' as const, id: chunkId })),
      // A mounted summary page is addressed by a composed id; give it a number of its own so
      // the raw handle identity never has to travel inside the prompt.
      ...visibleNotices.map(n=>({prefix:'s' as const,id:n.id})),
      ...(workspace.pendingTaskNotices?.changes??[]).map(n=>({prefix:'s' as const,id:n.id})),
      // Change sets and their canvas operations are handed back by graph_apply_changes and ui_present.
      ...state.changes.filter(change => visibleTasks.has(change.taskId))
        .flatMap(change => [{ prefix: 'g' as const, id: change.id }, { prefix: 'o' as const, id: change.operationId }]),
    ]);
    // Share only during this seeding pass; the codec may allocate more identities later.
    const seededReferences = new Set(Object.values(sessionReferences.aliases));
    seedPayloadReferences(sessionReferences,visibleMessages.map(m=>({sources:m.sourceRefs,attachments:m.attachments})),seededReferences);
    seedPayloadReferences(sessionReferences,visibleCalls.map(c=>({sources:c.resultSources})),seededReferences);
    for(const call of visibleCalls)for(const text of [call.arguments,call.result])if(text){
      try{seedPayloadReferences(sessionReferences,JSON.parse(text),seededReferences);}catch{/* Malformed archived payloads grant no new references. */}
    }
    // Notice payloads can refer to retired notes absent from the live notebook.
    // Reserve display identities from selected records without granting read access.
    for(const notice of visibleNotices){
      seedPayloadReferences(sessionReferences,{sources:notice.sourceRefs},seededReferences);
      try{seedPayloadReferences(sessionReferences,JSON.parse(notice.content),seededReferences);}catch{/* Preserve malformed notice text without guessing identities. */}
    }
    const codec = graphReferenceCodec(state.graph!, references, sessionReferences, [], { state, canvasId: task.canvasId, sessionId: task.sessionId });
    // Allocate stable canvas addresses for graph objects AND canvas sources (`fN`), and isolated
    // `tmp:fN` session addresses for temporary artifacts (allocation grants neither delivery nor permission).
    for (const ref of readable) codec.encode(ref);
    for (const { ref } of effectiveArtifacts(state, task)) codec.encode(ref.id, 'artifact', true);
    for (const art of state.artifacts) {
      if (art.status === 'deleted') continue;
      if (!art.temporary && art.canvasId === task.canvasId) codec.encode(art.id, 'artifact', true);
      else if (art.temporary && art.workspaceId === workspace.id) codec.encode(art.id, 'artifact', true);
    }
    return { workspace, codec, references, sessionReferences };
  }
  preview(task: Task, protocol: ProtocolMessage[] | undefined = task.checkpoint?.protocol): ContextManifest {
    return this.previewState(this.repo.state, task, protocol);
  }
  /** Draft evaluation uses a private clone and never populates durable records or
   * the live summary cache. The same projection builds actual model requests. */
  freezeForkContinuation(sessionId:string):void {
    this.privateContinuations.delete(sessionId);
    const fork=this.repo.state.workspaces.find(w=>w.sessionId===sessionId)?.promptFork;
    if(!fork)return;
    const source=this.privateContinuations.get(fork.sourceSessionId);
    if(!source||source.route!==fork.stage.routeSignature||source.generation!==fork.stage.generation)return;
    const steps=new Set(fork.stage.entries.flatMap(e=>e.wireMessages??e.messages).flatMap(m=>m.stepId?[m.stepId]:[]));
    this.privateContinuations.set(sessionId,{generation:source.generation,route:source.route,steps:new Map([...source.steps].filter(([id])=>steps.has(id)).map(([id,value])=>[id,structuredClone(value)]))});
  }
  /** Creation/preview use the identical deterministic engine; never issue a model request. */
  assembleCreatedSession(state: AppSnapshot, session: Session): void {
    const workspace=state.workspaces.find(w=>w.id===session.workspaceId)!;
    transactionFor(state)?.touch('workspaces', workspace);
    const task:Task={id:`creation:${session.id}`,sessionId:session.id,workspaceId:session.workspaceId,canvasId:session.canvasId,
      rootUserMessageId:'',clientRequestId:'creation',instructionRevision:0,appliedInstructionRevision:0,status:'completed',
      createdAt:session.createdAt,updatedAt:session.createdAt,inputBindings:{targetIds:[],artifactIds:[],artifactVersions:{}},
      ...defaultTaskBudget(state.provider),usedTokens:0,stepCount:0,fencingToken:0};
    const fork=workspace.promptFork;
    if(!fork){this.assembleInitialContext(state,task);return;}
    const reason=isPromptForkCacheExpired(fork)?PROMPT_FORK_CACHE_EXPIRED_REASON
      :this.promptForkRebuildReason(state,this.previewState(state,task,undefined,{phase:'task_end'}),true);
    if(reason)this.assembleInitialContext(state,task,reason);
    else{
      fork.reused=true;
      if(workspace.inheritanceStatus)workspace.inheritanceStatus.reused=true;
    }
  }
  private promptForkRebuildReason(state:AppSnapshot,manifest:ContextManifest,checkTrigger:boolean):string|undefined {
    if(manifest.contextMetrics?.rebuildReason)return '来源提示词需要重新装配';
    if(manifest.error)return '来源提示词与当前上下文不兼容，按参考历史重新装配';
    if(checkTrigger){
      const capacity=inputCapacity(state),reserve=Math.min(AUTO_CONTEXT.readTokens,capacity*AUTO_CONTEXT.recentShare)
        +Math.min(AUTO_CONTEXT.readTokens,capacity*AUTO_CONTEXT.directoryShare);
      if(manifest.requestTokens>=capacity*AUTO_CONTEXT.trigger-reserve)return '来源提示词超过当前容量维护触发线';
    }
  }
  private assembleInitialContext(state:AppSnapshot,task:Task,fallbackReason?:string):void {
    const workspace=owner(state,task), tx = transactionFor(state);
    tx?.touch('workspaces', workspace);
    if(fallbackReason){
      delete workspace.promptFork;
      delete workspace.contextStage;
      // Reassemble from the selected records without the parent's visibility or summary regions.
      workspace.readRetention={version:1,revision:0,receipts:{}};
      workspace.observations=[]; workspace.canvasSeen={}; workspace.lastSeenGraphRev=state.graphRevision; workspace.seenSourceVersions={};
      const calls=new Set(state.snapshots.filter(s=>workspace.snapshotIds.includes(s.id)&&!s.revoked)
        .flatMap(s=>(s.toolCalls??[]).flatMap(c=>[c.id,c.originResultId??c.id])));
      workspace.frozenReads=(workspace.frozenReads??[]).filter(r=>calls.has(r.callId));
      if(workspace.inheritanceStatus)Object.assign(workspace.inheritanceStatus,{eligible:false,reused:false,reason:fallbackReason});
    }
    const candidate=prepareInitialContext(state,task,options=>this.previewState(state,task,undefined,options));
    requireValue(!candidate.error,candidate.error??'创建会话容量不足','CONTEXT_CAPACITY');
    if(candidate.stageDraft){
      commitRetention(state,task,candidate.stageDraft);
      workspace.contextStage=candidate.stageDraft;
      const references=this.referencePlans.get(candidate);
      if(references){
        tx?.touchMeta('canvasGraphReferences');
        tx?.touchMeta('sessionReferences');
        Object.defineProperty(state.canvasGraphReferences, task.canvasId, { value: references.canvas, enumerable: true, writable: true, configurable: true });
        Object.assign(sessionGraphReferences(state,task.sessionId,true)!,references.session);
      }
    }
  }
  private fallbackFirstPromptFork(task:Task,revision:number,manifest?:ContextManifest):boolean {
    const state=this.repo.state,fork=owner(state,task).promptFork;
    if(!fork||!isFirstSessionStep(state,task))return false;
    this.guardRun(this.getTask(task.id),revision);
    const reason=isPromptForkCacheExpired(fork)?PROMPT_FORK_CACHE_EXPIRED_REASON
      :this.promptForkRebuildReason(state,manifest??this.previewState(state,task),!manifest);
    if(!reason)return false;
    this.repo.transaction(state=>this.assembleInitialContext(state,this.getTask(task.id),reason));
    this.repo.afterCommit(() => this.privateContinuations.delete(task.sessionId));
    return true;
  }
  previewState(state: AppSnapshot, task: Task, _protocol?: ProtocolMessage[], options: ContextBuildOptions|boolean = {}): ContextManifest {
    if(isMinimalSession(state.sessions.find(s=>s.id===task.sessionId)))return minimalPreview(state,task);
    const build=typeof options==='boolean'?{mode:options?'compact' as const:'append' as const}:options;
    const tools = state.provider.supportsTools ? toolDefinitions({ write: this.canWrite(task, state), graph: this.previewReadScope(state, task).size > 0, ...this.toolMode(task, state) }) : [];
    {
      const reading=this.canvasReadingState(task,state);
      const manifest=buildAutomaticContext(state,task,tools,reading.codec.encode,{...build,cold:this.repo.cold});
      let continuation=this.privateContinuations.get(task.sessionId);
      const fork=owner(state,task).promptFork;
      if(!continuation&&fork&&!manifest.contextMetrics?.rebuildReason){
        const source=this.privateContinuations.get(fork.sourceSessionId);
        if(source&&source.route===fork.stage.routeSignature&&source.generation===fork.stage.generation){
          const stepIds=new Set(fork.stage.entries.flatMap(e=>e.wireMessages??e.messages).flatMap(m=>m.stepId?[m.stepId]:[]));
          continuation={generation:source.generation,route:source.route,steps:new Map([...source.steps].filter(([id])=>stepIds.has(id)).map(([id,value])=>[id,structuredClone(value)]))};
        }
      }
      if(!manifest.contextMetrics?.rebuildReason&&continuation&&continuation.generation===manifest.stageDraft?.generation&&continuation.route===manifest.stageDraft?.routeSignature){
        for(const message of manifest.messages)if(message.role==='assistant'&&message.stepId){
          const prior=continuation.steps.get(message.stepId);
          if(prior){message.responseItems=structuredClone(prior.responseItems);message.reasoningContent=prior.reasoningContent;}
        }
      }
      const promptCacheKey=sessionPromptCacheKey(state,task.sessionId);
      const effective = effectiveModelProvider(state.provider, task.modelSelection);
      const sample=inputTokenSample(effective,{messages:manifest.messages as Parameters<ModelCaller>[2]['messages'],tools,promptCacheKey});
      const estimate=(this.inputTokenEstimators.get(task.sessionId) ?? new InputTokenEstimator()).estimate(sample);
      this.inputTokenSamples.set(manifest,sample);
      manifest.requestTokens=estimate.tokens;
      Object.assign(manifest.contextMetrics!,{rawRequestTokens:estimate.rawTokens,inputEstimateMethod:estimate.method,
        ...(estimate.matchedInputTokens===undefined?{}:{matchedInputTokens:estimate.matchedInputTokens})});
      if(manifest.stageDraft?.lastRequest){manifest.stageDraft.lastRequest.tokens=estimate.tokens;manifest.stageDraft.lastRequest.rawTokens=estimate.rawTokens;}
      if(manifest.memory)manifest.memory.occupancy=estimate.tokens/inputCapacity(state);
      const prefix=wirePrefixSnapshot(effective,{messages:manifest.messages as Parameters<ModelCaller>[2]['messages'],tools,promptCacheKey},
        manifest.contextMetrics!.stableMessageCount!,manifest.stageDraft!.generation);
      Object.assign(manifest.contextMetrics!,prefixMetrics(prefix,this.wirePrefixes.get(task.sessionId),manifest.contextMetrics?.rebuildReason));
      if(manifest.capacityEstimateError){delete manifest.error;delete manifest.capacityEstimateError;}
      if(manifest.requestTokens>inputCapacity(state)&&!manifest.error){
        manifest.error='传输请求的保守用量（含协议续传）超过可用输入容量，请整理后继续。';manifest.capacityEstimateError=true;
      }
      manifest.toolVersions=captureToolVersions(state,task,manifest,ref=>reading.codec.decode(ref,undefined,false));
      this.referencePlans.set(manifest,{canvas:reading.references,session:reading.sessionReferences});return manifest;
    }
    }
  private wait(task: Task, kind: Interaction['kind'], question: string, options: string[], payload?: Record<string, unknown>, changeSetId?: string) {
    this.repo.tx.touch('tasks', task);
    task.status = 'waiting_user'; task.waitReason = question; task.waitingSince ??= Date.now();
    task.interaction = { id: id('interaction:'), version: 1, kind, question, options, payload, changeSetId };
    task.updatedAt = now(); this.repo.event(task.workspaceId, 'task.waiting', { interaction: task.interaction }, task.id);
  }
  private continueBudget(task: Task, overrides: { increaseSteps?: number; increaseTokens?: number } = {}): boolean {
    const reason = taskBudgetPauseReason(task, Boolean(this.repo.credential && this.repo.state.provider.model)) ?? exhaustedTaskBudget(task);
    if (!reason || !(RUN_BUDGET_REASONS as readonly string[]).includes(reason)) return false;
    const grant = defaultTaskBudget(this.repo.state.provider);
    task.maxSteps += bounded(overrides.increaseSteps, grant.maxSteps, 240);
    task.maxTokens += bounded(overrides.increaseTokens, grant.maxTokens, Math.max(3000000, grant.maxTokens));
    task.startedAt = now();
    this.repo.event(task.workspaceId, 'task.budget_extended', { reason, maxSteps: task.maxSteps,
      maxTokens: task.maxTokens, usedTokens: task.usedTokens }, task.id);
    return true;
  }
  private waitBudget(task: Task, reason: TaskBudgetReason, question: string, options: string[] = ['继续'], details: Record<string, unknown> = {}) {
    this.wait(task, 'budget', question, options, { ...details, budgetReason: reason,
      ...(reason === 'context_capacity' ? { capacityError: true } : {}) });
  }
  private rejectLegacyStructure(task: Task) {
    const tx = this.repo.tx;
    tx.touch('tasks', task);
    for (const call of this.repo.state.toolCalls.filter(call => call.taskId === task.id && call.status === 'waiting')) {
      tx.touch('toolCalls', call);
      call.status = 'rejected'; call.result = JSON.stringify({ status: 'error', code: 'AI_STRUCTURE_BOUNDARY', message: AI_STRUCTURE_BOUNDARY_MESSAGE });
      this.repo.event(task.workspaceId, 'tool.failed', { toolCallId: call.id, name: call.name }, task.id, call.stepId);
    }
    task.interaction = undefined; task.waitReason = undefined;
  }
  reply(payload: { taskId: string; interactionId: string; version: number; answer: string; choices?: Record<string, string>; increaseSteps?: number; increaseTokens?: number }) {
    const task = this.getTask(payload.taskId), interaction = task.interaction;
    requireValue(task.status === 'waiting_user' && interaction && interaction.id === payload.interactionId && interaction.version === payload.version, '这条交互请求已经处理或版本已变更', 'STALE_INTERACTION');
    const answer = text(payload.answer, '回复');
    this.repo.transaction((state, tx) => {
      tx.touch('tasks', task);
      if (interaction.kind === 'structure') {
        this.rejectLegacyStructure(task);
      }
      if (interaction.kind === 'question') {
        delete task.blockedLocalRefs;
        for (const call of state.toolCalls.filter(c => c.taskId === task.id && c.status === 'waiting')) { tx.touch('toolCalls', call); call.status = 'completed'; call.result = JSON.stringify({ status: 'answered' }); }
      }
      this.endIdle(task);
      if (interaction.kind === 'budget') {
        this.continueBudget(task, payload);
        if (interaction.payload?.capacityError) {
          // Explicit acknowledgement cannot make an oversized request fit; the next preview will verify again.
          task.error = undefined;
        }
        if (task.contextCapacity) task.contextCapacity.blockedPlan = undefined;
      }
      const response=this.message(task, 'user', answer, 'amendment');
      response.partSeq=this.repo.state.toolCalls.find(c=>c.taskId===task.id&&c.name==='interaction_ask'&&c.partSeq!==undefined&&c.stepId===task.checkpoint?.stepId)?.partSeq;
      task.instructionRevision++;response.instructionRevision=task.instructionRevision;
      delete task.pauseRequested;if(task.presentation)task.presentation.playbackPaused=false;this.endIdle(task);
      task.interaction = undefined; task.status = 'queued'; task.updatedAt = now(); this.repo.event(task.workspaceId, 'interaction.answered', { interactionId: interaction.id }, task.id);
    }); this.repo.afterCommit(() => this.kick()); return task;
  }
  private async appendReadyTools(task: Task): Promise<boolean> {
    const protocol = task.checkpoint?.protocol; if (!protocol) return false;
    const requested = new Set(protocol.flatMap(message => message.toolCalls?.map(call => call.id) ?? []));
    const pending = this.repo.state.toolCalls.filter(call => call.taskId === task.id && requested.has(call.providerCallId)
      && !protocol.some(m => m.role === 'tool' && m.toolCallId === call.providerCallId));
    const closingSteps = new Set<string>();
    if (pending.length > 1) for (const call of pending) {
      if (call.name !== taskFinishTool.name || call.status !== 'prepared') continue;
      try { finishText(JSON.parse(call.arguments)); closingSteps.add(call.stepId); }
      catch { /* An invalid finish cannot supersede a question or any other action. */ }
    }
    const callIds = pending.map(c => c.id);
    const taskId = task.id;
    for (let index = 0; index < callIds.length; index++) {
      const liveTask = this.getTask(taskId);
      if(this.parkPause(liveTask))return true;
      const callId = callIds[index];
      let call = this.repo.state.toolCalls.find(c => c.id === callId);
      if (!call) continue;
      if (call.name === 'interaction_ask' && closingSteps.has(call.stepId) && call.status === 'prepared') {
        this.repo.transaction(() => {
          const target = this.repo.state.toolCalls.find(c => c.id === callId);
          if (target) this.rejectQueuedTool(target,'TASK_FINISH_PENDING','同一回复已选择结束任务，无需等待回答。');
        });
        call = this.repo.state.toolCalls.find(c => c.id === callId)!;
      }
      if (call.status === 'waiting') return true;
      if (call.status === 'prepared') {
        await new Promise<void>(resolve=>setImmediate(resolve));
        const refreshedTask = this.getTask(taskId);
        if(this.parkPause(refreshedTask))return true;
        const refreshedCall = this.repo.state.toolCalls.find(c => c.id === callId);
        if (!refreshedCall || refreshedCall.status !== 'prepared') continue;
        const result = await this.executeTool(refreshedTask, refreshedCall, closingSteps.has(refreshedCall.stepId));
        if ('waiting' in result && result.waiting) return true;
      }
      const settledCall = this.repo.state.toolCalls.find(c => c.id === callId);
      if (settledCall?.result !== undefined) this.repo.transaction((_, tx) => {
        const currentTask = this.getTask(taskId);
        tx.touch('tasks', currentTask);
        const currentCall = this.repo.state.toolCalls.find(c => c.id === callId)!;
        currentTask.checkpoint!.protocol.push({ role: 'tool', content: currentCall.result!, toolCallId: currentCall.providerCallId });
        this.repo.event(currentTask.workspaceId, 'checkpoint.saved', { toolCallId: currentCall.id }, currentTask.id);
      });
    }
    return false;
  }
  private parkNoProgress(task: Task): boolean {
    const state = this.repo.state;
    const lastStep = state.steps.filter(step => step.taskId === task.id && step.purpose === 'agent' && step.status === 'completed').at(-1);
    if (!lastStep || lastStep.id === task.noProgressEvaluatedStepId || lastStep.inputInstructionRevision !== task.instructionRevision) return false;
    const stepCalls = state.toolCalls.filter(call => call.taskId === task.id && call.stepId === lastStep.id);
    if (stepCalls.some(call => call.status === 'prepared' || call.status === 'waiting')) return false;

    let madeProgress = stepCalls.some(call => {
      if (call.status !== 'completed' || ['ui_focus', 'ui_present', 'br'].includes(call.name) || call.result === undefined) return false;
      try { return !['error', 'rejected', 'blocked'].includes(JSON.parse(call.result)?.status); }
      catch { return false; }
    });
    if (!madeProgress) {
      const presentationCalls = new Map(stepCalls.filter(successfulPresentationCall).map(call => [call.id, call.name]));
      const messages = state.messages.filter(message => message.taskId === task.id && message.presentationCallId);
      const current = messages.filter(message => message.stepId === lastStep.id);
      const focusChanged = task.stepBaseFocus !== undefined && JSON.stringify(task.stepBaseFocus) !==
        JSON.stringify([...new Set(task.presentationFocus ?? [])].sort());
      madeProgress = focusChanged && current.some(message => {
        const name = presentationCalls.get(message.presentationCallId!);
        return name === 'ui_focus' || name === 'ui_present' && message.targetRefs.length > 0;
      });
      if (!madeProgress && current.some(message => presentationCalls.get(message.presentationCallId!) === 'ui_present')) {
        const normalize = (body: string) => body.trim().replace(/\s+/g, ' ');
        const presentIds = new Set(state.toolCalls.filter(call => call.taskId === task.id && call.name === 'ui_present').map(call => call.id));
        const previousBodies = new Set(messages.filter(message => message.stepId !== lastStep.id && presentIds.has(message.presentationCallId!))
          .map(message => normalize(message.text)));
        madeProgress = current.some(message => {
          const body = normalize(message.text);
          return presentationCalls.get(message.presentationCallId!) === 'ui_present' && !!body && !previousBodies.has(body);
        });
      }
    }

    return this.repo.transaction((_, tx) => {
      const liveTask = this.getTask(task.id);
      tx.touch('tasks', liveTask);
      liveTask.noProgressEvaluatedStepId = lastStep.id;
      liveTask.noProgressCount = madeProgress ? 0 : (liveTask.noProgressCount ?? 0) + 1;
      if (liveTask.noProgressCount < 5) return false;
      this.parkFailure(liveTask, '连续回复未推进任务，已暂停。完成时请调用 task_finish。');
      return true;
    });
  }
  private async run(taskId: string) {
    const runToken = this.active.get(taskId)!.fence;
    try {
      if(isMinimalSession(this.getSession(this.getTask(taskId).sessionId))){
        const task=this.getTask(taskId),route=promptRouteSignature(effectiveModelProvider(this.repo.state.provider,task.modelSelection));
        if(this.privateContinuations.get(task.sessionId)?.route!==route)this.privateContinuations.set(task.sessionId,{route,generation:0,steps:new Map()});
        await runMinimalChat(this.repo,taskId,this.modelCaller,this.webCaller,this.active.get(taskId)!.controller.signal,revision=>this.guard(this.getTask(taskId),revision),this.privateContinuations.get(task.sessionId)!.steps);
        if(isTerminal(this.getTask(taskId)))this.repo.transaction((state, tx)=>{
          tx.touch('workspaces', owner(state, task));
          settleSessionContext(state,task.sessionId);
          this.repo.event(task.workspaceId,'context.prompt_refreshed',{
            sessionId:task.sessionId,revision:owner(state,task).sessionContext?.settled?.revision,phase:'task_end',
          },task.id);
        });
        return;
      }
      while (true) {
        let task = this.getTask(taskId); this.guardRun(task);
        if(this.parkPause(task))return;
        if (await this.appendReadyTools(task)) return;
        // Re-fetch task after tool execution because a failed tool savepoint rolls back repo.state.
        task = this.getTask(taskId);
        if(isTerminal(task)){
          this.repo.transaction((state, tx)=>{
            // Include the sealed final response without submitting a new request, confirming
            // delivery, or committing maintenance just to update the navigation snapshot.
            const completed = state.graph?.canvases.some(c=>c.canvasId===task.canvasId)?this.previewState(state,task,undefined,{phase:'task_end'}):undefined;
            tx.touch('workspaces', owner(state, task));
            settleSessionContext(state,task.sessionId,completed?.stageDraft);
            this.repo.event(task.workspaceId,'context.prompt_refreshed',{
              sessionId:task.sessionId,revision:owner(state,task).sessionContext?.settled?.revision,phase:'task_end',
            },task.id);
          });
          return;
        }
        if(this.parkPause(task))return;
        this.guard(task);
        if (this.parkNoProgress(task)) return;
        const recentSteps = this.repo.state.steps.filter(step => step.taskId === task.id && step.purpose === 'agent'
          && step.status === 'completed' && step.inputInstructionRevision === task.instructionRevision).slice(-2);
        const blockedPlan = (stepId: string) => {
          const calls = this.repo.state.toolCalls.filter(call => call.taskId === task.id && call.stepId === stepId);
          return calls.length && calls.every(call => {
            try { const result = JSON.parse(call.result ?? '{}'); return result.status === 'blocked' && ['OBJECT_TOO_LARGE', 'CONTEXT_CAPACITY'].includes(result.code); } catch { return false; }
          }) ? hash(calls.map(call => [call.name, call.arguments])) : undefined;
        };
        const plan = recentSteps.length === 2 ? blockedPlan(recentSteps[0].id) : undefined;
        const repeatedPlan = plan && plan === blockedPlan(recentSteps[1].id) ? plan : undefined;
        // Ask once per identical blocked plan. The user's "继续" then really continues: waiting
        // again on the same fingerprint would re-ask the same question forever.
        if (repeatedPlan && task.contextCapacity?.blockedPlan !== repeatedPlan) {
          this.repo.transaction((_, tx) => { tx.touch('tasks', task); task.contextCapacity ??= {}; task.contextCapacity.blockedPlan = repeatedPlan;
            this.waitBudget(task, 'context_capacity', '同一过大对象连续两次无法装入，已停止重复读取；请缩小目标或调整画布预算。', ['调整后继续']); }); return;
        }
        if (task.stepCount + (task.memoryCalls ?? 0) >= task.maxSteps || task.usedTokens >= task.maxTokens || Date.now() - Date.parse(task.startedAt!) > (task.maxDurationMs ?? 1800000)) {
          this.repo.transaction(() => { this.message(task, 'system', '任务达到运行预算，已保存进度；继续前可检查已提交修改并增加预算。', 'status'); this.waitBudget(task, exhaustedTaskBudget(task)!, '任务达到调用、用量或时间预算，是否继续？'); }); return;
        }
        const revision = task.instructionRevision;
        const protocol = structuredClone(task.checkpoint?.protocol??[]);
        if (revision > task.appliedInstructionRevision && protocol.length) {
          for (const message of this.repo.state.messages.filter(m => m.taskId === task.id && m.role === 'user' && (m.instructionRevision ?? 1) > task.appliedInstructionRevision)) {
            if (!protocol.some(m => m.role === 'user' && m.content === message.text)) protocol.push({ role: 'user', content: message.text });
          }
        }
        let manifest:ContextManifest;
        {
          this.requireSessionTools(this.getSession(task.sessionId));
          this.fallbackFirstPromptFork(task,revision);
          manifest=await prepareAutomaticContext({repo:this.repo,task,caller:this.modelCaller,signal:this.active.get(taskId)!.controller.signal,
            resolveImage:image=>imageAssetData(this.repo.artifactDirectory!,image),
            forkContext:beforeManifest=>{
              const planned=this.referencePlans.get(beforeManifest);
              if(!planned||!this.repo.state.graph)return;
              const tools=this.repo.state.provider.supportsTools?toolDefinitions({write:this.canWrite(task,this.repo.state),graph:this.previewReadScope(this.repo.state,task).size>0,...this.toolMode(task,this.repo.state)}):[];
              const codec=graphReferenceCodec(this.repo.state.graph,planned.canvas,planned.session, [], { state: this.repo.state, canvasId: task.canvasId, sessionId: task.sessionId });
              return {tools,promptCacheKey:sessionPromptCacheKey(this.repo.state,task.sessionId),encode:codec.encode};
            },
            guard:()=>this.guard(task,revision),build:(options,state)=>this.previewState(state,task,undefined,options)});
        }
        this.requireSessionTools(this.getSession(task.sessionId));
        if(this.fallbackFirstPromptFork(task,revision,manifest))continue;
        if(manifest.stageDraft&&!synchronizeRetentionStage(this.repo.state,task,manifest.stageDraft))continue;
        if (manifest.error) {
          this.repo.transaction((_, tx) => {
            const liveTask = this.getTask(taskId);
            tx.add('contextManifests', storableManifest(manifest));
            this.message(liveTask, 'system', manifest.error!, 'status');
            this.waitBudget(liveTask, 'context_capacity', manifest.error!, ['调整上下文设置后继续']);
          }); return;
        }
        if (task.stepCount + (task.memoryCalls ?? 0) >= task.maxSteps) {
          this.repo.transaction(() => this.waitBudget(this.getTask(taskId), 'calls', '记忆整理已用尽本轮调用预算，请检查上下文或增加任务预算。')); return;
        }
        if (task.usedTokens + manifest.requestTokens + this.repo.state.provider.maxOutputTokens > task.maxTokens) {
          this.repo.transaction(() => {
            const liveTask = this.getTask(taskId);
            this.waitBudget(liveTask, 'tokens', '本次请求将超过剩余任务用量预算，请检查上下文或增加任务预算。', ['继续'], { requiredTokens: manifest.requestTokens + this.repo.state.provider.maxOutputTokens, remainingTokens: liveTask.maxTokens - liveTask.usedTokens });
          }); return;
        }
        const stepId = id('step:'), messageId = id('msg:');
        const tools = toolDefinitions({ write: this.canWrite(task), graph: this.allowedRead(task).size > 0, ...this.toolMode(task) });
        const baseProtocol:ProtocolMessage[] = protocol.length ? protocol : this.repo.state.messages.filter(m => m.taskId === task.id && m.role === 'user').map(m => ({ role: 'user' as const, content: m.text }));
        if(manifest.stageDraft&&manifest.stageDraft.generation!==owner(this.repo.state,task).contextStage?.generation){for(const m of baseProtocol){delete m.responseItems;delete m.reasoningContent;}}
        const promptCacheKey = sessionPromptCacheKey(this.repo.state, task.sessionId);
        const submittedPrefix=manifest.stageDraft?wirePrefixSnapshot(effectiveModelProvider(this.repo.state.provider,task.modelSelection),
          {messages:manifest.messages as Parameters<ModelCaller>[2]['messages'],tools,promptCacheKey},manifest.contextMetrics!.stableMessageCount!,manifest.stageDraft.generation):undefined;
        if(submittedPrefix)Object.assign(manifest.contextMetrics!,prefixMetrics(submittedPrefix,this.wirePrefixes.get(task.sessionId),manifest.contextMetrics?.rebuildReason));
        const submitted=this.repo.transaction((state, tx) => {
          if(manifest.stageDraft?.canvasNoticeRevision!==undefined&&manifest.stageDraft.canvasNoticeRevision!==state.graphRevision)return false;
          const liveTask = state.tasks.find(t => t.id === taskId);
          if (!liveTask) return false;
          this.guardRun(liveTask, revision);
          if(manifest.stageDraft&&!synchronizeRetentionStage(state,liveTask,manifest.stageDraft))return false;
          const planned = this.referencePlans.get(manifest)!, existing = canvasGraphReferences(state, liveTask.canvasId);
          if(existing && (!Object.entries(existing.aliases).every(([alias, real]) => planned.canvas.aliases[alias] === real)
            || !Object.keys(existing.next).every(prefix => planned.canvas.next[prefix as keyof typeof planned.canvas.next] >= existing.next[prefix as keyof typeof existing.next])))return false;
          const session = sessionGraphReferences(state, liveTask.sessionId);
          if(session && (!Object.entries(session.aliases).every(([alias, real]) => planned.session.aliases[alias] === real)
            || !Object.keys(session.next).every(prefix => planned.session.next[prefix as keyof typeof planned.session.next] >= session.next[prefix as keyof typeof session.next])))return false;
          const workspace=owner(state,liveTask);
          const firstFork=workspace.promptFork&&isFirstSessionStep(state,liveTask)?workspace.promptFork:undefined;
          if(firstFork&&isPromptForkCacheExpired(firstFork))return false;
          tx.touch('tasks', liveTask);
          tx.touch('workspaces', workspace);
          tx.touchMeta('canvasGraphReferences');
          tx.touchMeta('sessionReferences');
          Object.defineProperty(state.canvasGraphReferences, liveTask.canvasId, { value: planned.canvas, enumerable: true, writable: true, configurable: true });
          Object.assign(session ?? sessionGraphReferences(state, liveTask.sessionId, true)!, planned.session);
          const maintenance=manifest.stageDraft?.metrics&&manifest.stageDraft.generation!==owner(state,liveTask).contextStage?.generation
            ?{generation:manifest.stageDraft.generation,...manifest.stageDraft.metrics,
              exitedTaskIds:(owner(state,liveTask).sessionContext?.residentTaskIds??[]).filter(id=>!manifest.stageDraft!.residentTaskIds?.includes(id)),
              attachments:manifest.contextMetrics?.summaryRegions,
              historicalSummaryCounts:{...owner(state,liveTask).sessionContext?.historicalSummaryCounts}}:undefined;
          manifest.stepId = stepId; tx.add('contextManifests', storableManifest(manifest)); liveTask.appliedInstructionRevision = revision; liveTask.stepCount++;
          liveTask.stepBaseFocus = [...new Set(liveTask.presentationFocus ?? [])].sort();
          if (liveTask.contextCapacity?.organizing) liveTask.contextCapacity.grantedStep = liveTask.stepCount;
          if(manifest.stageDraft)commitRetention(state,liveTask,manifest.stageDraft);
          tx.add('steps', { id: stepId, taskId: liveTask.id, runId: liveTask.activeRunId!, ordinal: liveTask.stepCount, purpose: 'agent', status: 'streaming',
            inputInstructionRevision: revision, contextManifestId: manifest.id, provider: state.provider.protocol, model: liveTask.modelSelection?.model ?? state.provider.model, createdAt: now() });
          tx.add('messages', { id: messageId, taskId: liveTask.id, workspaceId: liveTask.workspaceId, role: 'assistant', text: '', version: 1, status: 'streaming',
            phase: 'progress', createdAt: now(), targetRefs: [], relatedOperationIds: [], sourceRefs: [], instructionRevision: revision, stepId });
          
          if(manifest.stageDraft){
            if(firstFork){
              firstFork.reused=true;
              if(workspace.inheritanceStatus)workspace.inheritanceStatus.reused=true;
            }
            owner(state,liveTask).frozenReads=planFrozenReads(state,liveTask,manifest.stageDraft).reads;
            delete manifest.stageDraft.frozenReadDrafts;
            owner(state,liveTask).contextStage=manifest.stageDraft;
            commitTaskNoticeBatch(state,liveTask,manifest.stageDraft);
            const source=notebookWorkspace(state,state.sessions.find(s=>s.id===liveTask.sessionId));
            const session=state.sessions.find(s=>s.id===liveTask.sessionId)!;
            if(source)liveTask.notebookBinding={id:source.id,revision:session.temporaryContext?.revision??1};
            // Publish the chosen prompt with this submission, so task exits and range
            // changes reach the navigation immediately, even during a long-running task.
            settleSessionContext(state,liveTask.sessionId,manifest.stageDraft);
          }
          liveTask.stepBaseSeen=structuredClone(workspace.canvasSeen??{});
          if(manifest.stageDraft?.canvasNoticeRevision!==undefined)workspace.lastSeenGraphRev=manifest.stageDraft.canvasNoticeRevision;
          if(manifest.stageDraft?.sourceNoticeVersions)workspace.seenSourceVersions=manifest.stageDraft.sourceNoticeVersions;
          liveTask.checkpoint = { stepId, operationIds: liveTask.checkpoint?.operationIds ?? [], protocol: baseProtocol, instructionRevision: revision, lastSeq: state.lastSeq };
          this.repo.event(liveTask.workspaceId, 'task.input_applied', { instructionRevision: revision }, liveTask.id);
          if(maintenance)this.repo.event(liveTask.workspaceId,'context.maintenance',maintenance,liveTask.id,stepId);
          if(manifest.contextMetrics?.prefixBreakReason==='unexpected_mutation')this.repo.event(liveTask.workspaceId,'context.prefix_changed',{
            reason:'unexpected_mutation',generation:manifest.contextMetrics.generation,firstChangedMessageIndex:manifest.contextMetrics.firstChangedMessageIndex,
          },liveTask.id,stepId);
          state.messages.find(message => message.id === messageId)!.sequence = this.repo.event(liveTask.workspaceId, 'step.started', { stepId }, liveTask.id, stepId).globalSeq;
          return true;
        });
        if(!submitted)continue;
        // Only a committed submission advances the baseline. Previews and failed commits
        // must not change either the wire comparison or provider continuation generation.
        if(submittedPrefix){
          this.wirePrefixes.set(task.sessionId,submittedPrefix);
          const prior=this.privateContinuations.get(task.sessionId);
          if(manifest.contextMetrics?.rebuildReason||prior?.generation!==submittedPrefix.generation||prior.route!==submittedPrefix.route)
            this.privateContinuations.set(task.sessionId,{generation:submittedPrefix.generation,route:submittedPrefix.route,steps:new Map()});
        }
        const active = this.active.get(taskId)!;
        active.submittedGraph = this.repo.state.graph ?? undefined;
        active.controller = new AbortController();
        let result: ModelResponse;
        // Batch streaming text to bound SQLite commits and UI updates during rapid deltas.
        let buffered = '', lastFlush = Date.now(), flushTimer: ReturnType<typeof setTimeout> | undefined;
        const flushDeltas = () => { if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
          if (!buffered) return; const text = buffered; buffered = ''; lastFlush = Date.now();
          // Only onDelta accepts bytes, and fences late arrivals. Already accepted bytes survive stop.
          if (!this.repo.state.tasks.some(t => t.id === taskId && t.fencingToken === active.fence)) return;
          this.repo.transaction((state, tx) => { const message = tx.rows.get('messages', messageId); if (message) tx.touch('messages', message).text += text;
            state.lastSeq++; }); };
        try {
          const remainingTime = Math.max(1, (task.maxDurationMs ?? 1800000) - (Date.now() - Date.parse(task.startedAt!)));
          const callProvider = { ...effectiveModelProvider(this.repo.state.provider, task.modelSelection), timeoutMs: Math.min(this.repo.state.provider.timeoutMs, remainingTime) };
          assertCredentialOrigin(callProvider, this.repo.state.provider.baseUrl);
          result = await this.modelCaller(callProvider, this.repo.credential, { messages: manifest.messages as Parameters<ModelCaller>[2]['messages'], tools, promptCacheKey }, {            signal: active.controller.signal, resolveImage:image=>imageAssetData(this.repo.artifactDirectory!,image),
            onDelta: delta => {
              const current = this.repo.state.tasks.find(t => t.id === taskId); if (!current || current.instructionRevision !== revision || current.fencingToken !== active.fence) return;
              if (!delta) return;
              buffered += delta;
              if (buffered.length >= DELTA_COMMIT_BYTES || Date.now() - lastFlush >= DELTA_COMMIT_MS) flushDeltas();
              // A quiet stream must not leave text invisible: commit it on a timer as well.
              else if (!flushTimer) flushTimer = setTimeout(flushDeltas, DELTA_COMMIT_MS);
            },
          });
          this.guardRun(this.getTask(taskId), revision);
          flushDeltas();
        } catch (cause) {
          flushDeltas();
          if (!this.repo.state.tasks.some(t => t.id === taskId)) return;
          const current = this.getTask(taskId);
          const stale = current.fencingToken !== runToken || this.reviewRestarts.has(taskId)
            || this.shuttingDown || current.status === 'paused' || isTerminal(current);
          this.repo.transaction((state, tx) => {
            // The prompt was already sent, so a failed or retried attempt still spends budget;
            // otherwise `maxTokens` would not bound spending at all.
            const step = state.steps.find(s => s.id === stepId);
            if (!step) return;
            tx.touch('tasks', current);
            tx.touch('steps', step);
            chargeModelStep(current, step, manifest.requestTokens);
            if (stale) return;
            step.status = current.instructionRevision !== revision ? 'aborted' : 'failed';
            step.error = cause instanceof Error ? cause.message : '模型调用失败';
            tx.touch('messages', state.messages.find(m => m.id === messageId)!).status = 'incomplete';
            this.repo.event(task.workspaceId, `step.${step.status}`, { error: step.error,
              ...(cause instanceof ProviderError ? { providerError: cause.toJSON() } : {}) }, task.id, stepId);
          });
          if (stale) return;
          if (current.instructionRevision !== revision) continue;
          const failedSample=this.inputTokenSamples.get(manifest);
          if(cause instanceof ProviderError&&cause.code==='context_limit'&&failedSample
            &&manifest.contextMetrics?.inputEstimateMethod!=='local'){
            // A rejected calibrated request is charged above. Fall back once to
            // local counting; this route/tool set cannot learn another discount.
            this.repo.transaction(()=>this.repo.event(current.workspaceId,'context.input_calibration_rejected',
              {rawTokens:failedSample.rawTokens,estimatedTokens:manifest.requestTokens},current.id,stepId));
            this.inputEstimator(current.sessionId).reject(failedSample);
            continue;
          }
          if (cause instanceof ProviderError && cause.retryable && (current.retryCount ?? 0) < 3) {
            let nextRetryCount = (current.retryCount ?? 0) + 1;
            const retryHint = cause.code === 'tool_arguments' ? { code: 'tool_arguments' as const, instructionRevision: revision } : undefined;
            this.repo.transaction((_, tx) => {
              const live = this.getTask(taskId);
              tx.touch('tasks', live);
              live.retryCount = (live.retryCount ?? 0) + 1;
              nextRetryCount = live.retryCount;
              live.modelRetryHint = retryHint;
              live.status = 'waiting_retry';
              this.repo.event(live.workspaceId, 'task.waiting_retry', { attempt: live.retryCount }, live.id);
            });
            const delay = Math.max(250 * 2 ** nextRetryCount, cause.retryAfterMs ?? 0);
            const liveCheck = this.getTask(taskId);
            if (Date.now() + delay - Date.parse(liveCheck.startedAt!) > (liveCheck.maxDurationMs ?? 1800000)) {
              this.repo.transaction(() => this.waitBudget(this.getTask(taskId), 'time', '提供方建议的重试时间已超过本任务剩余时间预算。')); return;
            }
            // No graph lock is held during backoff; release the scheduling claim and requeue.
            for (const resource of active.resources) if (this.claims.get(resource) === taskId) this.claims.delete(resource);
            active.resources = []; this.kick();
            await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); active.controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
            const afterBackoff = this.repo.state.tasks.find(t => t.id === taskId);
            if (this.shuttingDown || afterBackoff?.fencingToken !== runToken || afterBackoff.status === 'paused') return;
            this.repo.transaction((_, tx) => {
              const live = this.getTask(taskId);
              tx.touch('tasks', live);
              live.status = live.pauseRequested ? 'paused' : 'queued';
              live.updatedAt = now();
            }); return;
          }
          throw cause;
        }
        const current = this.getTask(taskId);
        if(current.instructionRevision!==revision){
          this.repo.transaction((state, tx)=>{
            tx.touch('tasks', current);
            const step=tx.touch('steps', state.steps.find(s=>s.id===stepId)!);step.status='aborted';
            tx.touch('messages', state.messages.find(m=>m.id===messageId)!).status='incomplete';
            chargeModelStep(current,step,(result.inputTokens??manifest.requestTokens)+(result.outputTokens??estimateTokens(result.text)));
            this.repo.event(task.workspaceId,'step.aborted',{reason:'用户补充后旧响应已失效'},task.id,stepId);
          });continue;
        }
        this.guardRun(current,revision);
        const measuredSample=this.inputTokenSamples.get(manifest);
        const calibrationAccepted=!!measuredSample&&(this.inputTokenEstimators.get(current.sessionId) ?? new InputTokenEstimator()).accepts(measuredSample,result.inputTokens);
        this.repo.transaction((state, tx) => {
          tx.touch('tasks', current);
          const step = tx.touch('steps', state.steps.find(s => s.id === stepId)!); step.status = 'completed';
          {
            markPresented(state,current,manifest.messages,[],manifest.readBodyResultIds??[]);
            const stage=owner(state,current).contextStage;if(stage){
              tx.touch('workspaces', owner(state, current));
              stage.sentIds=[...stage.eventIds];
            }
            const stored=state.contextManifests.find(m=>m.id===manifest.id);
            if (stored?.contextMetrics) tx.touch('contextManifests', stored);
            if(stored?.contextMetrics&&result.cachedInputTokens!==undefined){stored.contextMetrics.cachedInputTokens=result.cachedInputTokens;stored.contextMetrics.cacheStatus='known';}
            if(stored?.contextMetrics){stored.contextMetrics.reportedInputTokens=result.inputTokens;stored.contextMetrics.inputCalibrationAccepted=calibrationAccepted;}
            if(calibrationAccepted&&stage?.lastRequest&&stage.generation===manifest.stageDraft?.generation
              &&stage.lastRequest.hash===manifest.stageDraft.lastRequest?.hash){
              stage.lastRequest.tokens=observedInputUpperBound(result.inputTokens!);
              stage.lastRequest.reportedInputTokens=result.inputTokens;
              if(stage.metrics&&manifest.contextMetrics?.rebuildReason==='compaction'){
                stage.metrics.observedAfter=result.inputTokens;
                stage.metrics.observedHeadroomTokens=Math.max(0,(stage.metrics.triggerTokens??0)-stage.lastRequest.tokens);
              }
            }
          }
          current.retryCount = 0;
          delete current.modelRetryHint;
          step.providerResponseId = result.providerResponseId;
          step.transport = result.transport;
          chargeModelStep(current, step, (result.inputTokens ?? manifest.requestTokens) + (result.outputTokens ?? estimateTokens(result.text)));
          const message = tx.touch('messages', state.messages.find(m => m.id === messageId)!); message.text = result.text; message.status = 'complete';
          if (state.sessions.find(s => s.id === current.sessionId)?.mode !== 'temporary' && result.text.trim()) {
            this.repo.cold.upsertHistoryFts({
              canvasId: current.canvasId, sessionId: current.sessionId, taskId: current.id,
              recordId: message.id, kind: 'message', text: result.text,
            });
          }
          current.checkpoint!.protocol.push({ role: 'assistant', content: result.text, toolCalls: result.toolCalls.length ? result.toolCalls : undefined, responseItems: result.responseItems, reasoningContent: result.reasoningContent, stepId });
          for (const call of result.toolCalls) tx.add('toolCalls', { id: id('tool:'), providerCallId: call.id, taskId: current.id, stepId,
            operationId: id('op:'), name: call.name, arguments: call.arguments, argumentVersion: 3, status: 'prepared', createdAt: now() });
          step.completedSequence=this.repo.event(task.workspaceId, 'step.completed', { stepId }, task.id, stepId).globalSeq;
          acknowledgeReadDelivery(state,manifest,step);
          this.repo.event(task.workspaceId, 'message.completed', { messageId }, task.id, stepId);
        });
        if(measuredSample&&calibrationAccepted)this.inputEstimator(current.sessionId).observe(measuredSample,result.inputTokens);
        if(submittedPrefix&&promptRouteSignature(effectiveModelProvider(this.repo.state.provider,current.modelSelection))===submittedPrefix.route){
          const continuation=this.privateContinuations.get(current.sessionId);
          if(continuation?.generation===submittedPrefix.generation&&continuation.route===submittedPrefix.route)
            continuation.steps.set(stepId,structuredClone({responseItems:result.responseItems,reasoningContent:result.reasoningContent}));
        }
        // A text response completes only this model step; task_finish owns task completion.
      }
    } catch (cause) {
      if (!this.repo.state.tasks.some(t => t.id === taskId)) return;
      const task = this.getTask(taskId);
      if (task.fencingToken !== runToken || this.reviewRestarts.has(taskId)) return;
      if (this.shuttingDown || task.status === 'paused' || isTerminal(task)) return;
      this.repo.transaction((_, tx) => {
        if (cause instanceof DomainError && cause.code === 'RESOURCE_CHANGED') {
          tx.touch('tasks', task);
          for (const call of this.repo.state.toolCalls.filter(call => call.taskId === task.id && call.status === 'prepared')) {
            tx.touch('toolCalls', call);
            call.status = 'rejected'; call.result = JSON.stringify({ status: 'rejected', reason: '画布共享资源已变化，请重新读取后规划' });
          }
          task.readHashes = {}; task.status = 'queued'; task.updatedAt = now();
          this.repo.event(task.workspaceId, 'task.resources_changed', {}, task.id);
        } else if (cause instanceof DomainError && cause.code === 'INSTRUCTION_CHANGED') {
          tx.touch('tasks', task);
          // A supplement arrived while this step's calls were in flight: the user's message is
          // kept and the same task re-plans against it instead of dying with it.
          for (const call of this.repo.state.toolCalls.filter(call => call.taskId === task.id && ['prepared', 'waiting'].includes(call.status))) {
            tx.touch('toolCalls', call);
            call.status = 'rejected'; call.result = JSON.stringify({ status: 'rejected', reason: '用户补充已接收，旧指令下的调用已作废，请按最新要求重新规划' });
          }
          task.interaction = undefined; task.status = 'queued'; task.updatedAt = now();
          this.repo.event(task.workspaceId, 'task.replanned', { instructionRevision: task.instructionRevision }, task.id);
        } else { this.parkFailure(task,cause instanceof Error?cause.message:'执行失败'); }
      });
    }
  }

  /** A final message closes only this run. Reading or changing workspace data is a separate operation. */
  private finishTask(task: Task, call: ToolCallRecord, args: Record<string, unknown>, canvasReadNotice?: string) {
    const body = finishText(args);
    if (args.outcome === 'success') {
      // The model hasn't seen this step's results yet. A batch can also have zero matches.
      const writes = this.repo.state.toolCalls.filter(c => c.taskId === task.id && c.stepId === call.stepId &&
        (c.name === 'graph_edit' || (c.status === 'rejected' && ['workspace_update_work_notes', 'workspace_archive_work_notes'].includes(c.name))));
      if (writes.length) {
        const receipts = writes.map(c => ({callId:c.id, status:c.status === 'completed'
          ? JSON.parse(c.result ?? '{}').status : 'not_executed'}));
        throw new DomainError('本步写入结果尚未核对，成功回复未发送。请根据各条回执确认实际改动，只处理未完成项，勿重放已提交的操作。',
          'WRITE_RESULT_REQUIRED', 409, {receipts});
      }
    }
    this.repo.tx.touch('tasks', task);
    const operations = this.repo.state.changes.filter(c => c.taskId === task.id && c.status === 'committed').map(c => c.operationId);
    // An immediately preceding copy is already visible. Keep its original
    // source, step, focus and references so navigation and native history agree.
    const previous = this.repo.state.messages.filter(m => m.taskId === task.id && m.text.trim()).at(-1);
    const repeated = previous?.role === 'assistant' && previous.phase === 'progress' && previous.status === 'complete'
      && previous.instructionRevision === task.instructionRevision && previous.text.trim() === body.trim()
      && !this.repo.state.toolCalls.some(c => c.taskId === task.id && c.id !== call.id && (c.sequence ?? 0) > (previous.sequence ?? 0));
    let message: ChatMessage;
    if (repeated) {
      message = this.repo.tx.touch('messages', previous);
      message.phase = 'final';
      message.relatedOperationIds = operations;
      call.partSeq = message.partSeq;
    } else {
      message = this.message(task, 'assistant', body, 'final', [], operations);
      message.stepId = call.stepId;
      message.presentationCallId = call.id;
    }
    if (canvasReadNotice) message.canvasReadNotice = canvasReadNotice;
    if (this.repo.state.sessions.find(s => s.id === task.sessionId)?.mode !== 'temporary' && body.trim()) {
      this.repo.cold.upsertHistoryFts({
        canvasId: task.canvasId, sessionId: task.sessionId, taskId: task.id,
        recordId: message.id, kind: 'message', text: body,
      });
      this.repo.markColdMutation();
    }
    // Complete the protocol even if the model emitted more calls after its final answer.
    // A restart must never execute tools that were queued behind a successful finish.
    for (const other of this.repo.state.toolCalls) {
      if (other.taskId !== task.id || other.id === call.id || !['prepared','waiting'].includes(other.status)) continue;
      this.rejectQueuedTool(other,'TASK_FINISHED','任务已结束，后续调用未执行。');
    }
    delete task.interaction;
    delete task.waitReason;
    task.status = 'completed';
    task.outcome = (args.outcome ?? 'success') as Task['outcome'];
    task.updatedAt = now();
    task.finishedAt = task.updatedAt;
    task.finishedSequence = this.repo.event(task.workspaceId,'task.completed',{outcome:task.outcome},task.id).globalSeq;
    return {status:'ok',messageId:message.id,outcome:task.outcome};
  }

  private rejectQueuedTool(call: ToolCallRecord, code: string, reason: string) {
    this.repo.tx.touch('toolCalls', call);
    call.status='rejected';
    call.result=JSON.stringify({status:'rejected',code,executed:false,reason});
    this.repo.event(this.repo.state.tasks.find(t=>t.id===call.taskId)?.workspaceId??'system','tool.failed',{toolCallId:call.id,name:call.name},call.taskId,call.stepId);
  }

  private readReferenceCodec(task: Task) {
    const state = this.repo.state;
    return graphReferenceCodec(this.graph(), canvasGraphReferences(state, task.canvasId) ?? emptyGraphReferences(),
      sessionGraphReferences(state, task.sessionId) ?? emptyGraphReferences(), [], { state, canvasId: task.canvasId, sessionId: task.sessionId });
  }

  private scopedToolResult(state: AppSnapshot, task: Task, call: ToolCallRecord, rawArgs: Record<string,unknown>,
    preparedImages?: import('../attachments').ImageAssetRef[], preparedTableResult?: OpaqueTableResult,
    preparedRegexMatches?: { matches: RegexSearchWorkerMatch[]; queriedVersionKeys: string[] }): Record<string,unknown> | Waiting {
    const references = canvasGraphReferences(state, task.canvasId, true)!;
    const sessionReferences = sessionGraphReferences(state, task.sessionId, true)!;
    const codec = graphReferenceCodec(this.graph(), references, sessionReferences, [], { state, canvasId: task.canvasId, sessionId: task.sessionId });
    const args = translateGraphPayload(rawArgs, ref => codec.decode(ref)) as Record<string, unknown>;
    // Storage keeps real ids, exactly like a result does: the model may have written short
    // references, and every reader of a saved call — the UI, previews, later requests — needs
    // the record identity. The prompt re-encodes them when it renders the call again.
    call.arguments = JSON.stringify(args);
    const result = this.tool(task, call, args, preparedImages, preparedTableResult, preparedRegexMatches);
    if ('waiting' in result && result.waiting) return result;
    const updated = graphReferenceCodec(this.graph(), references, sessionReferences, [], { state, canvasId: task.canvasId, sessionId: task.sessionId });
    // Restored archive payloads (`context_restore_records`) are immutable historical data:
    // NEVER feed historical aliases back into the live canvas alias allocator (`missing = false`)!
    const allowAllocateCanvasAlias = call.name !== 'context_restore_records';
    return translateGraphPayload(result, (ref, hint) => {
      // Stored results keep real ids. Attachment, note, handle, message and tool-call ids are
      // addressed by a short reference only in prompts, so they never enter saved receipts.
      if (updated.isAddressable(ref)) return ref;
      const patches = state.changes.filter(change => change.taskId === task.id).flatMap(change => change.patches);
      const patch = patches.find(patch => patch.id === ref);
      const directory = patches.some(patch => patch.collection === 'canvases' && (patch.after as { directories?: Record<string, unknown> } | null)?.directories?.[ref]);
      const derived = patch?.collection === 'nodes' ? 'node' : patch?.collection === 'edges' ? 'edge' : patch?.collection === 'documents' || directory ? 'document' : undefined;
      // Only canvas identities are aliased in stored results; other ids stay raw in
      // storage and are given short references only when the prompt is built.
      const kind = hint && ['node', 'document', 'edge'].includes(hint) ? hint : derived;
      return kind ? updated.encode(ref, kind, allowAllocateCanvasAlias) : ref;
    }) as Record<string, unknown>;
  }

  private async executeTool(task: Task, call: ToolCallRecord, closing: boolean): Promise<Record<string, unknown> | Waiting> {
    if (isWebTool(call.name)) return this.executeWebTool(task, call, closing);
    const finishing = call.name === taskFinishTool.name;
    const rawArgs = JSON.parse(call.arguments) as Record<string, unknown>;
    let result: Record<string, unknown> | Waiting = {};
    // A tool call is one savepoint. Its preconditions are checked before anything runs, so a
    // failure in a later step of the same call cannot leave a half-applied effect behind.
    let preparationError: unknown;
    let preparedImages:import('../attachments').ImageAssetRef[]|undefined;
    let preparedTableResult: OpaqueTableResult | undefined;
    let preparedRegexMatches: { matches: RegexSearchWorkerMatch[]; queriedVersionKeys: string[] } | undefined;
    let readReferences: ReturnType<typeof prepareGraphReferences> | undefined;
    if(call.name==='workspace_view_artifact' || call.name==='workspace_view_source')try{
      this.guard(task);
      const codec = this.readReferenceCodec(task);
      const raw=translateGraphPayload(rawArgs,ref=>codec.decode(ref)) as Record<string,unknown>;
      const args=bindToolVersions(this.repo.state,task,call,raw);
      const definition=[...toolDefinitions({write:false,graph:true}),...legacyContextToolDefinitions()].find(t=>t.name===call.name);
      if (definition) validateToolCallArguments(call.name,withoutToolVersions(call.name,args),definition.parameters);
      requireValue(this.repo.artifactDirectory,'附件目录未配置','IMAGE_UNAVAILABLE');
      const targetArtifact = { ...resolveAttachment(this.repo.state,task,args.sourceId ?? args.artifactId,args.version,args.versionKey,this.repo.cold) };
      const createdVisuals: Array<{ assetId: string; sourceHash: string }> = [];
      preparedImages=await renderArtifactImages(targetArtifact,this.repo.artifactDirectory,attachmentLimits(this.repo.state),{
        ...args,
        signal:this.active.get(task.id)?.controller.signal,
        onVisualAsset: asset => { createdVisuals.push({ assetId: asset.assetId, sourceHash: asset.sourceHash }); },
      });
      const resolved = resolveAttachment(this.repo.state,task,args.sourceId ?? args.artifactId,args.version,args.versionKey,this.repo.cold);
      requireValue(resolved.version === targetArtifact.version && resolved.versionKey === targetArtifact.versionKey
        && resolved.parseGeneration === targetArtifact.parseGeneration, '渲染期间资料版本已变化，请重新读取。', 'VERSION_CONFLICT');
      if (createdVisuals.length) {
        this.repo.transaction(() => {
          for (const v of createdVisuals) this.repo.cold.recordVisualAsset(v.assetId, v.sourceHash, targetArtifact.versionKey);
        });
      }
    }catch(error){preparationError=error;}

    if(call.name==='workspace_query_table')try{
      this.guard(task);
      const codec = this.readReferenceCodec(task);
      const raw=translateGraphPayload(rawArgs,ref=>codec.decode(ref)) as Record<string,unknown>;
      const args=bindToolVersions(this.repo.state,task,call,raw);
      const definition=toolDefinitions({write:false,graph:true}).find(t=>t.name===call.name);
      if (definition) validateToolCallArguments(call.name,withoutToolVersions(call.name,args),definition.parameters);
      const targetArtifact = resolveAttachment(this.repo.state,task,args.sourceId ?? args.artifactId,args.version,args.versionKey,this.repo.cold);
      const versionKey = targetArtifact.versionKey ?? `${targetArtifact.id}@v${targetArtifact.version}#g${targetArtifact.parseGeneration ?? 0}`;
      const sheet = typeof args.sheet === 'string' ? args.sheet : undefined;
      const tableData = this.repo.cold.getTable(versionKey, sheet);
      requireValue(tableData, sheet ? `未找到名为 "${sheet}" 的工作表` : '该资料不包含可查询的结构化表格数据', 'TABLE_NOT_FOUND');
      const query: StructuredTableQuery = {
        sheet,
        select: Array.isArray(args.select) ? args.select as string[] : undefined,
        where: Array.isArray(args.where) ? args.where as StructuredTableQuery['where'] : undefined,
        groupBy: Array.isArray(args.groupBy) ? args.groupBy as string[] : undefined,
        aggregates: Array.isArray(args.aggregates) ? args.aggregates as StructuredTableQuery['aggregates'] : undefined,
        orderBy: Array.isArray(args.orderBy) ? args.orderBy as StructuredTableQuery['orderBy'] : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        offset: typeof args.offset === 'number' ? args.offset : undefined,
      };
      preparedTableResult = await runIsolatedTableQuery(tableData, query, { versionKey, signal: this.active.get(task.id)?.controller.signal });
    }catch(error){preparationError=error;}

    if((call.name==='workspace_search_sources' || call.name==='workspace_search_artifacts') && rawArgs.regex === true)try{
      this.guard(task);
      const codec = this.readReferenceCodec(task);
      const raw=translateGraphPayload(rawArgs,ref=>codec.decode(ref)) as Record<string,unknown>;
      const args=bindToolVersions(this.repo.state,task,call,raw);
      const definition=[...toolDefinitions({write:false,graph:true}),...legacyContextToolDefinitions()].find(t=>t.name===call.name);
      if (definition) validateToolCallArguments(call.name,withoutToolVersions(call.name,args),definition.parameters);
      requireValue(typeof args.query === 'string' && args.query.trim(), '检索关键词不能为空', 'INVALID_ARGUMENT');
      const limit = args.limit === undefined ? 8 : Number(args.limit);
      requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, '检索最多返回100项', 'INVALID_ARGUMENT');
      const scope = call.name === 'workspace_search_sources'
        ? (args.scope === 'canvas' || args.scope === 'task' ? args.scope : 'active')
        : (args.taskId !== undefined ? 'task' : 'active');
      const taskIds = args.taskId === undefined ? undefined : [String(args.taskId)];
      const activeSet = new Set(activeSessionSources(this.repo.state, task).map(f => attachmentKey(f.entry)));
      const sourceIdArg = args.sourceId ?? args.artifactId;
      let catalog: ReturnType<typeof authorizedAttachments>;
      if (scope === 'task' && taskIds) catalog = authorizedAttachments(this.repo.state, task, taskIds);
      else if (scope === 'canvas' || sourceIdArg !== undefined) catalog = authorizedAttachments(this.repo.state, task);
      else {
        const resident = new Set(residentAttachmentTasks(this.repo.state, task));
        const protectedKeys = new Set(protectedAttachmentEntries(this.repo.state, task, false).map(attachmentKey));
        catalog = authorizedAttachments(this.repo.state, task).filter(f =>
          activeSet.has(attachmentKey(f.entry)) || f.entry.owners.some(o => resident.has(o.taskId)) || protectedKeys.has(attachmentKey(f.entry)));
      }
      if (sourceIdArg !== undefined) {
        catalog = catalog.filter(f => f.ref.id === sourceIdArg
          && (args.version === undefined || f.ref.version === args.version)
          && (args.versionKey === undefined || f.ref.versionKey === args.versionKey || f.artifact?.versionKey === args.versionKey));
        requireValue(catalog.length > 0, '资料不在授权范围', 'OUT_OF_SCOPE');
      }
      let searchFiles = catalog.flatMap(f => {
        if (!f.artifact) return [];
        const chunks = f.artifact.chunks.length ? f.artifact.chunks : this.repo.cold.getChunksByArtifact(f.artifact);
        return [{ ...f.artifact, chunks }];
      });
      const startPage = args.startPage !== undefined ? Number(args.startPage) : undefined;
      const endPage = args.endPage !== undefined ? Number(args.endPage) : undefined;
      if (startPage !== undefined || endPage !== undefined) {
        searchFiles = searchFiles
          .filter(f => f.mimeType === 'application/pdf')
          .map(f => selectedArtifact(this.repo.state, task, { ...args, sourceId: f.id, artifactId: f.id, version: f.version, versionKey: f.versionKey }, this.repo.cold));
      }
      const sectionId = typeof args.sectionId === 'string' && args.sectionId ? args.sectionId : undefined;
      if (sectionId) {
        searchFiles = searchFiles.map(f => ({ ...f, chunks: f.chunks.filter(c => c.sectionId === sectionId) }));
      }
      const queriedVersionKeys = [...new Set(searchFiles.map(f => {
        const vk = f.versionKey ?? `${f.id}@v${f.version}#g${f.parseGeneration ?? 0}`;
        return `${vk}:${f.status}:${f.chunks.length}`;
      }))];
      const chunkInputs = searchFiles.flatMap(f => {
        if (!['ready', 'partial'].includes(f.status)) return [];
        const vk = f.versionKey ?? `${f.id}@v${f.version}#g${f.parseGeneration ?? 0}`;
        return f.chunks.map(c => ({ artifactId: f.id, version: f.version, versionKey: vk, chunkId: c.id, ordinal: c.ordinal, text: c.text }));
      });
      const matches = await runIsolatedRegexSearch(String(args.query), chunkInputs, limit, { signal: this.active.get(task.id)?.controller.signal });
      preparedRegexMatches = { matches, queriedVersionKeys };
    }catch(error){preparationError=error;}

    const taskId = task.id;
    const callId = call.id;
    let canvasReadNotice: string | undefined;
    try {
      // Phase 1: record tool.started if not yet stamped (separate commit so a rollback in Phase 2
      // cleanly reverts ONLY tool side effects without losing start metadata).
      if (call.sequence === undefined) {
        this.repo.transaction((state, tx) => {
          const liveTask = this.getTask(taskId);
          const liveCall = state.toolCalls.find(c => c.id === callId)!;
          const revision = state.steps.find(step => step.id === liveCall.stepId)?.inputInstructionRevision;
          this.guardRun(liveTask, revision);
          if (liveCall.sequence === undefined) {
            tx.touch('toolCalls', liveCall);
            liveCall.startedAt = now();
            liveCall.sequence = this.repo.event(liveTask.workspaceId, 'tool.started', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId).globalSeq;
          }
        });
      }
      if(call.name.startsWith('graph_'))try {
        this.guard(task);
        requireValue(!obsoleteGraphCall(call),protocolUpgrade,'PROTOCOL_UPGRADED');
        const state = this.repo.state;
        if (call.name !== 'graph_edit') readReferences = prepareGraphReferences(state, task.canvasId, task.sessionId);
        const codec = readReferences?.codec ?? this.readReferenceCodec(task);
        const args=translateGraphPayload(rawArgs,ref=>codec.decode(ref)) as Record<string,unknown>;
        const definition=toolDefinitions({write:this.canWrite(task),graph:true,...this.toolMode(task)}).find(t=>t.name===call.name);
        requireValue(definition,'当前任务未开放该工具','TOOL_NOT_ALLOWED');
        validateToolCallArguments(call.name,args,definition.parameters);
        if(call.name==='graph_edit'){
          if(!state.changes.some(c=>c.operationId===call.operationId&&c.status==='committed'))this.editPlans.set(call.id,await this.prepareCanvasEdit(task,args));
        }else this.canvasReads.set(call.id,await readCanvas(this.graph(),task.canvasId,this.allowedRead(task),call.name,args,inputCapacity(state),!!this.toolMode(task).design,this.active.get(task.id)?.controller.signal,
          value=>translateGraphPayload(value,(id,hint)=>codec.encode(id,hint)),figure=>loadFigure(this.repo.db,figure)));
      }catch(error){preparationError=error;}
      if (finishing && rawArgs.basis !== 'historical' && this.repo.state.graph &&
          owner(this.repo.state,task).lastSeenGraphRev !== this.repo.state.graphRevision &&
          !this.repo.state.toolCalls.some(c=>c.stepId===call.stepId && c.name==='graph_edit')) try {
        const state = this.repo.state, active = this.active.get(taskId), graph = this.graph();
        const changed = await answerChanges(state,task,active?.submittedGraph,graph,active?.controller.signal,
          figure=>loadFigure(this.repo.db,figure));
        if (changed.length || graph !== this.repo.state.graph) {
          if (task.canvasRecheckRevision !== task.instructionRevision)
            throw new DomainError('生成期间画布发生相关变化，最终回复未发送。请按受影响的读取入口核对最新结果，再回答。', 'CANVAS_ANSWER_CHANGED', 409,
              {changed, nextAction:'recheck_current_canvas'});
          const asOf = state.steps.find(s=>s.id===call.stepId)?.createdAt;
          canvasReadNotice = '画布仍在更新。此答复依据' + (asOf ? new Date(asOf).toLocaleString('zh-CN',{hour12:false}) : '本次生成开始时') + '之前读取的内容。';
        }
      } catch (error) { preparationError = error; }
      // Phase 2: atomic tool execution. Any thrown error rolls back ALL in-memory & SQLite mutations!
      try {
        this.repo.transaction((state, tx) => {
          const liveTask = this.getTask(taskId);
          const liveCall = state.toolCalls.find(c => c.id === callId)!;
          const revision = state.steps.find(step => step.id === liveCall.stepId)?.inputInstructionRevision;
          this.guardRun(liveTask, revision);
          if (!finishing) {
            this.guard(liveTask, revision);
            requireValue(state.graph, '画布不可用，本次调用未执行', 'NOT_FOUND');
          }
          if (preparationError) throw preparationError;
          readReferences?.merge(state);
          tx.touch('toolCalls', liveCall);
          result = finishing ? this.finishTask(liveTask, liveCall, rawArgs, canvasReadNotice) : this.scopedToolResult(state, liveTask, liveCall, rawArgs, preparedImages, preparedTableResult, preparedRegexMatches);
          if ('waiting' in result && result.waiting) { liveCall.status = 'waiting'; return; }

          if (isDataRead(liveCall.name) && result && typeof result === 'object') Object.assign(result, { originResultId: liveCall.id });
          liveCall.originResultId ??= liveCall.id;
          liveCall.status = 'completed';
          liveCall.result = JSON.stringify({ ...result, blockId: liveCall.id });
          stampStoredPageOrigins(liveCall);
          this.repo.event(liveTask.workspaceId, 'tool.completed', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId);
        });
        if(call.name==='graph_edit'&&'status' in result&&result.status==='committed'){
          const active=this.active.get(task.id);
          if(active)for(const resource of this.taskResources(task))if(!active.resources.includes(resource)){
            this.claims.set(resource,task.id);active.resources.push(resource);
          }
        }
      } catch (cause) {
        if (cause instanceof DomainError && ['RUN_INVALID', 'INSTRUCTION_CHANGED'].includes(cause.code) || !closing && scopeConflict(cause)) throw cause;
        // Phase 3: Phase 2 has cleanly rolled back. Commit ONLY the rejection receipt on fresh state.
        this.repo.transaction((state, tx) => {
          const liveTask = this.getTask(taskId);
          const liveCall = state.toolCalls.find(c => c.id === callId);
          if (!liveCall) return;
          tx.touch('toolCalls', liveCall);
          liveCall.status = 'rejected';
          if (cause instanceof SharedEditBlocked && cause.targets.length) {
            tx.touch('tasks',liveTask).blockedLocalRefs = [...new Set([...liveTask.blockedLocalRefs ?? [],...cause.targets])];
          }
          if (finishing && cause instanceof DomainError && ['WRITE_RESULT_REQUIRED','CANVAS_ANSWER_CHANGED'].includes(cause.code)) {
            if (cause.code === 'CANVAS_ANSWER_CHANGED') tx.touch('tasks',liveTask).canvasRecheckRevision = liveTask.instructionRevision;
            // Withholding the answer must never enable actions queued behind it.
            for (const other of state.toolCalls) if (other.taskId === taskId && other.stepId === liveCall.stepId && other.status === 'prepared')
              this.rejectQueuedTool(other, 'AFTER_FINISH', '排在结束回复之后，本次未执行。');
          }
          const seen = cause instanceof StaleCanvasTarget ? tx.touch('workspaces', owner(state, liveTask)).canvasSeen ??= {} : undefined;
          liveCall.result = JSON.stringify({
            status: 'error', executed:false,
            ...(cause instanceof StaleCanvasTarget?staleInline(cause,canvasObjects(state.graph!,liveTask.canvasId),seen!,state.lastSeq):{}),
            code: cause instanceof DomainError ? cause.code : 'TOOL_ERROR',
            message: cause instanceof Error ? cause.message : '工具执行失败',
            ...(cause instanceof DomainError && cause.details !== undefined ? { details: cause.details } : {}),
          });
          if (seen) trimSeen(seen, canvasObjects(state.graph!, liveTask.canvasId));
          if (cause instanceof CanvasObjectsUnavailable) liveCall.unavailableRead = unavailableReadReceipt(liveCall, liveTask.canvasId);
          result = JSON.parse(liveCall.result);
          this.repo.event(liveTask.workspaceId, 'tool.failed', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId);
        });
      }
    } finally { this.editPlans.delete(callId); this.canvasReads.delete(callId); } return result;
  }
  /** Network I/O never holds the repository transaction. Every receipt keeps the original call id. */
  private async executeWebTool(task: Task, call: ToolCallRecord, closing: boolean): Promise<Record<string, unknown>> {
    if (call.status !== 'prepared') return JSON.parse(call.result ?? '{}');
    const taskId = task.id, callId = call.id;
    const revision = this.repo.state.steps.find(step => step.id === call.stepId)?.inputInstructionRevision ?? task.instructionRevision;
    let unsubscribe: (() => void) | undefined;
    const finish = (result: Record<string, unknown>, rejected = false) => this.repo.transaction((state, tx) => {
      const liveTask = this.getTask(taskId);
      const liveCall = state.toolCalls.find(c => c.id === callId);
      if (!liveCall) return result;
      tx.touch('toolCalls', liveCall);
      liveCall.originResultId = liveCall.id; liveCall.status = rejected ? 'rejected' : 'completed';
      liveCall.result = JSON.stringify({ ...result, originResultId: liveCall.id, blockId: liveCall.id });
      this.repo.event(liveTask.workspaceId, rejected ? 'tool.failed' : 'tool.completed', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId);
      return result;
    });
    try {
      this.guard(this.getTask(taskId), revision);
      requireWebSearchAllowed(this.repo.state, this.getTask(taskId));
      const args = JSON.parse(call.arguments) as Record<string, unknown>;
      const definition = toolDefinitions({ write: false, graph: false, ...this.toolMode(this.getTask(taskId)) }).find(t => t.name === call.name);
      requireValue(definition, '当前设置或模式没有开放联网工具', 'TOOL_NOT_ALLOWED');
      validateToolArguments(args, definition.parameters); webRequest(call.name, args);
      const limits = directReadBudgets(this.repo.state, this.getTask(taskId), call), budget = Math.min(limits.pageBudget, limits.availableTokens);
      if (budget < WEB_MIN_READ_TOKENS) return finish(readCapacityReceipt(call, args, budget, WEB_MIN_READ_TOKENS, { limits, usePageBudget: true, minimumOnly: true }));
      const liveInitial = this.getTask(taskId);
      const remainingTime = (liveInitial.maxDurationMs ?? 1800000) - (Date.now() - Date.parse(liveInitial.startedAt ?? now()));
      requireValue(remainingTime > 0, '任务已达到运行时间预算', 'WEB_TIMEOUT');
      const controller = new AbortController(), active = this.active.get(taskId)!;
      const fence = liveInitial.fencingToken;
      const invalidate = () => {
        const current = this.repo.state.tasks.find(t => t.id === taskId);
        if (this.shuttingDown || !current || current.status !== 'running' || current.pauseRequested
          || current.fencingToken !== fence || current.instructionRevision !== revision
          || !this.repo.state.sessions.some(s => s.id === current.sessionId && s.lifecycle === 'active')) controller.abort();
      };
      unsubscribe = this.repo.subscribe(invalidate);
      this.repo.transaction((state, tx) => {
        const liveTask = this.getTask(taskId);
        const liveCall = state.toolCalls.find(c => c.id === callId)!;
        this.guard(liveTask, revision);
        tx.touch('toolCalls', liveCall);
        liveCall.startedAt = now(); liveCall.sequence ??= this.repo.event(liveTask.workspaceId, 'tool.started', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId).globalSeq;
      });
      active.controller = controller;
      invalidate();
      requireValue(!controller.signal.aborted, '联网读取已中断', 'WEB_INTERRUPTED');
      requireWebSearchAllowed(this.repo.state, this.getTask(taskId));
      const data = await this.webCaller(this.repo.state.provider, this.repo.credential, call.name, args,
        { signal: controller.signal, timeoutMs: Math.min(60000, remainingTime), connection: this.repo.webConnection });
      this.guard(this.getTask(taskId), revision);
      requireValue(!controller.signal.aborted, '联网读取已中断，未保留返回数据', 'WEB_INTERRUPTED');
      return this.repo.transaction((state, tx) => {
        const liveTask = this.getTask(taskId);
        const liveCall = state.toolCalls.find(c => c.id === callId);
        this.guard(liveTask, revision);
        requireValue(liveCall && liveCall.status === 'prepared', '联网调用状态已变更', 'RUN_INVALID');
        requireWebSearchAllowed(state, liveTask);
        tx.touch('toolCalls', liveCall);
        try {
          const frozen = freezeWebRead(state, liveTask, liveCall, data);
          liveCall.originResultId = liveCall.id; liveCall.status = 'completed';
          liveCall.result = JSON.stringify({ ...frozen, originResultId: liveCall.id, blockId: liveCall.id });
          this.repo.event(liveTask.workspaceId, 'tool.completed', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId);
          return frozen;
        }
        catch (error) {
          if (!(error instanceof DomainError)) throw error;
          const errRes = { status: 'error', code: error.code, message: error.message };
          liveCall.originResultId = liveCall.id; liveCall.status = 'rejected';
          liveCall.result = JSON.stringify({ ...errRes, originResultId: liveCall.id, blockId: liveCall.id });
          this.repo.event(liveTask.workspaceId, 'tool.failed', { toolCallId: liveCall.id, name: liveCall.name }, liveTask.id, liveCall.stepId);
          return errRes;
        }
      });
    } catch (cause) {
      // Record only an interruption if the run changed. In particular, never commit late content.
      let invalid: unknown;
      try { this.guard(this.getTask(taskId), revision); } catch (error) { invalid = error; }
      const error = invalid ? new DomainError('联网读取已中断，未保留返回数据；如仍需要，请重新调用。', 'WEB_INTERRUPTED')
        : cause instanceof DomainError ? cause : new DomainError('联网工具执行失败', 'WEB_TOOL_ERROR');
      const result = { status: 'error', code: error.code, message: error.message,
        ...(error.code === 'WEB_SEARCH_DISABLED' ? { executed: false } : {}) };
      if (this.repo.state.toolCalls.some(c => c.id === callId && c.status === 'prepared')) finish(result, true);
      if (invalid && !(closing && scopeConflict(invalid))) throw invalid;
      return result;
    } finally { unsubscribe?.(); }
  }
  private tool(task: Task, call: ToolCallRecord, args: Record<string, unknown>, images?: import('../attachments').ImageAssetRef[], preparedTableResult?: OpaqueTableResult, preparedRegexMatches?: { matches: RegexSearchWorkerMatch[]; queriedVersionKeys: string[] }): Record<string, unknown> | Waiting {
    const graph = this.graph(), readScope = this.allowedRead(task), tx = this.repo.tx;
    const activeDefinitions = toolDefinitions({ write: this.canWrite(task), graph: readScope.size > 0, ...this.toolMode(task) });
    const definition = activeDefinitions.find(tool => tool.name === call.name)
      ?? legacyContextToolDefinitions().find(tool => tool.name === call.name);
    requireValue(definition, '当前模式或任务没有开放该工具', 'TOOL_NOT_ALLOWED');
    validateToolCallArguments(call.name, withoutToolVersions(call.name,args), definition.parameters);
    args=bindToolVersions(this.repo.state,task,call,args);
    if (ATTACHMENT_TOOLS.has(call.name)) {
      tx.touch('workspaces', owner(this.repo.state, task));
      return attachmentRead(this.repo.state, task, call, args, images, this.repo.cold, preparedTableResult, preparedRegexMatches);
    }
    if (call.name === 'br') {
      const state = this.repo.state;
      const calls = state.toolCalls.filter(other => other.taskId === task.id && other.stepId === call.stepId);
      const index = calls.findIndex(other => other.id === call.id);
      const hasContentBefore = index > 0 ? calls[index - 1].name !== 'br' : state.messages.some(message =>
        message.taskId === task.id && message.stepId === call.stepId && message.role === 'assistant'
        && message.phase === 'progress' && !message.presentationCallId && message.text.trim());
      const hasContentAfter = calls.slice(index + 1).some(other => other.name !== 'br');
      return hasContentBefore && hasContentAfter ? { status: 'ok' }
        : { status: 'ok', hint: '跨执行步骤会自动换段，无需单独或首尾调用 br({})。' };
    }
    {
      if(call.name==='graph_edit')return this.commitEdit(task,call,args.localOnly === true);
      if(canvasReadNames.has(call.name)){
        const read=this.canvasReads.get(call.id);requireValue(read,'读取尚未准备','RUN_INVALID');
        const live=canvasObjects(graph,task.canvasId),seen=tx.touch('workspaces', owner(this.repo.state,task)).canvasSeen??={};
        const refs=new Map<string,SourceRef>();
        for(const {item,fields} of read.deliveries){
          requireValue(live.get(item.id)?.hash===item.hash&&(!fields.edges||live.get(item.id)?.edgeHash===item.edgeHash),'读取期间画布已变化，请重新查询','CONCURRENT_MODIFICATION');
          observe(seen,item,this.repo.state.lastSeq,fields,task.id);
          if(fields.range||fields.full||fields.figureRange)refs.set(item.id,{kind:item.kind==='subgraph'?'document':item.kind,id:item.id,version:hash(entity(graph,item.id)),
            ...(fields.range?{start:fields.range[0],end:fields.range[1]}:{})});
        }
        trimSeen(seen,live);call.resultSources=[...refs.values()];
        call.canvasReadSignature = semanticHash(read.data);
        return {status:'ok',data:read.data,repeatRead:repeatedCanvasRead(this.repo.state,call)};
      }
      if (['workspace_read_work_note','context_view','context_read_children','context_read_summary_tree','context_read_pages','context_read_task','context_read_steps','context_restore_records','context_search_history'].includes(call.name)) {
        tx.touch('workspaces', owner(this.repo.state, task));
        return directContextRead(this.repo.state, task, call, args, this.repo.cold);
      }
    }
    const graphRefs = (value: unknown) => { const refs = strings(value, '对象引用', 200); assertAiObjectRefs(graph, refs); requireValue(refs.every(ref => readScope.has(ref)), '读取超出当前画布范围', 'OUT_OF_SCOPE'); return refs; };
    if (call.name === 'workspace_update_work_notes') {
      const value = text(args.text, '工作笔记', 12000);
      requireValue(['goal', 'constraint', 'finding', 'result', 'question', 'next'].includes(String(args.type)), '笔记类型无效');
      const archiveNoteIds = args.archiveNoteIds ? strings(args.archiveNoteIds, '待归档笔记', 50) : undefined;
      const expectedArchiveVersions = args.expectedArchiveVersions as Record<string, number> | undefined;
      const result = writeAiNote(this.repo.state, task, { noteId: args.noteId as string | undefined, expectedVersion: args.expectedVersion as number | undefined,
        text: value, type: args.type as 'finding', lifecycle: 'multi_task', receiptId: call.operationId,
        archiveNoteIds, expectedArchiveVersions }, this.repo.cold);
      if (archiveNoteIds?.length) this.repo.markColdMutation();
      call.noteWriteAcknowledgement = { notebookId: writableNotebook(this.repo.state, task.sessionId).id, noteId: result.noteId, version: result.version };
      this.repo.event(writableNotebook(this.repo.state, task.sessionId).id, 'notes.updated', result, task.id, call.stepId);
      return result;
    }
    if (call.name === 'workspace_archive_work_notes') {
      const workspace = writableNotebook(this.repo.state, task.sessionId);
      const session = this.getSession(task.sessionId);
      if (session.mode === 'temporary') {
        requireValue(task.notebookBinding?.id === workspace.id
          && task.notebookBinding.revision === session.temporaryContext?.revision, '来源选择已变化，本次归档未执行', 'SOURCE_CHANGED');
      }
      const noteIds = [...new Set(strings(args.noteIds, '待归档笔记', 50))];
      requireValue(noteIds.length > 0, '请指定至少一条要归档的笔记');
      const expectedVersions = (args.expectedArchiveVersions ?? {}) as Record<string, number>;
      const targets = noteIds.map(nid => ({ id: nid, expectedVersion: expectedVersions[nid] }));
      const archived = archiveNotebookEntries(this.repo.state, workspace, targets, this.repo.cold, task.sessionId);
      this.repo.markColdMutation();
      this.repo.event(workspace.id, 'notes.archived', { noteIds: archived.map(n => n.id) }, task.id, call.stepId);
      return { status: 'ok', archivedNoteIds: archived.map(n => n.id), count: archived.length };
    }
    if (call.name === 'workspace_delete_work_notes') {
      const workspace = writableNotebook(this.repo.state, task.sessionId);
      if (this.getSession(task.sessionId).mode === 'temporary') {
        const request = this.repo.state.messages.filter(m => m.taskId === task.id && m.role === 'user').at(-1)?.text ?? '';
        const explicit = request.split(/[。！？!?\n；;，,]/).some(sentence =>
          /删除|删掉|移除|delete|remove/i.test(sentence) && /笔记|摘要|交付|注意事项|这[一几]?条|这些|第.{1,8}条|notes?|summar|deliver/i.test(sentence)
          && !/不要|不许|禁止|别|不删|不能|do\s+not|don't|never|cannot/i.test(sentence));
        requireValue(explicit, '临时会话删除共享笔记须有用户的明确删除要求', 'USER_REQUEST_REQUIRED');
      }
      const beforeNotes = structuredClone(workspace.workNotes);
      mutateNotebook(this.repo.state, task.sessionId, target => deleteNotebookEntry(this.repo.state, target, text(args.id, '笔记 ID'), args.expectedVersion as number));
      queueNotebookNotices(this.repo.state,workspace,'work',beforeNotes,task.sessionId);
      this.repo.event(workspace.id, 'notes.deleted', { id: args.id }, task.id, call.stepId);
      return { status: 'ok', id: args.id };
    }
    if (call.name === 'workspace_update_handoff') {
      const body = text(args.text, '任务笔记', HANDOFF_LIMIT);
      // The submitted input owns this precondition, not the model or live state.
      if(args.expectedVersion!==undefined?args.expectedVersion!==(task.handoff?.version??0):!!task.handoff){
        const progress=owner(this.repo.state,task).progressEvents?.filter(p=>p.taskId===task.id&&p.version===(task.handoff?.version??0)).at(-1);
        throw new DomainError('本次请求后已追加新的任务笔记，或旧请求缺少系统绑定；本次未追加，请核对最新记录。',
          'VERSION_CONFLICT',400,{reason:'version_mismatch',
            currentVersion:task.handoff?.version??0,executed:false,nextAction:'review_latest_progress_before_retry',
            ...(progress?{readWith:{tool:'context_restore_records',arguments:{recordIds:[progress.id]}}}:{}),
            instruction:'已发生的读取、核验及提交不因笔记追加失败而撤销。核对最新任务笔记与后续实际结果后，重试追加仍需记录的内容，无需重写此前笔记；系统自动绑定版本，无需填写。无法重试时仍按实际证据汇报，不能照抄旧笔记。'});
      }
      const sourceRefs=args.sourceRefs?this.validateSources(task,args.sourceRefs,call.stepId):[];
      {
        const usedTokens=estimateTokens(JSON.stringify({taskId:task.id,text:body,sourceRefs,version:(task.handoff?.version??0)+1})),limitTokens=Math.floor(inputCapacity(this.repo.state)*.02);
        requireValue(usedTokens<=limitTokens,'本条任务笔记超过容量预算，请缩短正文','PROGRESS_LIMIT',
          {usedTokens,limitTokens,remainingTokens:Math.max(0,limitTokens-usedTokens),excessTokens:Math.max(0,usedTokens-limitTokens),executed:false,
            nextAction:'shorten_progress_preserving_required_sources'});
      }
      const version = (task.handoff?.version ?? 0) + 1;
      tx.touch('tasks', task).handoff = { text: body, version };
      const progressEntry = {id:`progress:${call.operationId}`,taskId:task.id,text:body,
        version,sequence:call.sequence??this.repo.state.lastSeq,createdAt:now(),sourceRefs};
      (tx.touch('workspaces', owner(this.repo.state,task)).progressEvents??=[]).push(progressEntry);
      if (this.getSession(task.sessionId).mode !== 'temporary' && body.trim()) {
        this.repo.cold.upsertHistoryFts({
          canvasId: task.canvasId, sessionId: task.sessionId, taskId: task.id,
          recordId: progressEntry.id, kind: 'progress', text: body,
        });
        this.repo.markColdMutation();
      }
      return { status: 'ok', version };
    }
    if (call.name === 'ui_present' || call.name === 'ui_focus') {
      const targets = args.targetRefs ? graphRefs(args.targetRefs) : [];
      const operationIds = args.relatedOperationIds ? strings(args.relatedOperationIds, '操作引用') : [];
      requireValue(operationIds.every(op => this.repo.state.changes.some(change => change.operationId === op && change.taskId === task.id && change.status === 'committed')), '过程说明引用的操作尚未提交');
      const sourceRefs = args.sourceRefs ? this.validateSources(task, args.sourceRefs, call.stepId) : [];
      const body = call.name === 'ui_present' ? text(args.text, '过程说明', 20000) : '';
      const message = this.message(task, 'assistant', body, 'progress', targets, operationIds);
      message.stepId = call.stepId; message.presentationCallId = call.id;
      message.sourceRefs = sourceRefs;
      this.repo.event(task.workspaceId, 'ui.presentation', { messageId: message.id, targetRefs: targets, focus: call.name === 'ui_focus' }, task.id, call.stepId);
      return { status: 'ok', messageId: message.id, targetRefs: targets };
    }
    if (call.name === 'interaction_ask') {
      this.wait(task, 'question', text(args.question, '问题', 12000), args.options ? strings(args.options, '选项', 12) : []); return { waiting: true };
    }
    throw new DomainError('未实现的工具', 'TOOL_NOT_ALLOWED');
  }
  private validateSources(task: Task, raw: unknown, stepId: string) {
    requireValue(Array.isArray(raw) && raw.length <= 100, '来源引用必须是列表');
    const bindings = this.repo.state.contextManifests.find(manifest => manifest.taskId === task.id && manifest.stepId === stepId)?.canvasSources ?? [];
    const refs = structuredClone(raw) as import('../domain').SourceRef[], readable = this.allowedRead(task);
    for (const ref of refs) if (ref && ref.version === undefined && ['node', 'document', 'edge'].includes(ref.kind)) {
      const matches=bindings.filter(source=>source.kind===ref.kind&&source.id===ref.id);
      const binding=matches.find(s=>s.start===undefined||(ref.start!==undefined&&ref.end!==undefined&&ref.start>=s.start&&ref.end<=s.end!));
      requireValue(binding, '来源正文未出现在本次AI画布视图中，请先读取再引用', 'OUT_OF_SCOPE');
      requireValue(binding.start===undefined||(ref.start!==undefined&&ref.end!==undefined&&ref.start>=binding.start&&ref.end<=binding.end!), '仅展示了部分正文，请按实际读取的片段范围引用','OUT_OF_SCOPE');
      ref.version = binding.version;
    }
    const workspace = this.repo.state.workspaces.find(w => w.id === task.workspaceId)!;
    const memories = this.repo.state.snapshots.filter(snapshot => workspace.snapshotIds.includes(snapshot.id)
      && !snapshot.revoked);
    const history = historyTurns(this.repo.state, task.sessionId, task.id);
    const historyMessageKeys = new Set(history.flatMap(turn => turn.messages.map(message => `${message.id}:${message.version}`)));
    const historyNoteKeys = new Set(history.flatMap(turn => turn.notes.map(note => `${note.id}:${note.version}`)));
    const notebook = notebookWorkspace(this.repo.state, this.getSession(task.sessionId));
    const sharedNotes = notebook && notebook.id !== workspace.id
      ? [...notebook.workNotes, ...(notebook.archivedWorkNotes ?? []), ...(notebook.noteVersions ?? [])]
      : [];
    const allowedNotes = [
      ...workspace.workNotes,
      ...(workspace.archivedWorkNotes ?? []),
      ...(workspace.noteVersions ?? []),
      ...workspace.pinnedNotes,
      ...sharedNotes,
      ...memories.flatMap(memory => memory.notes).filter(note => historyNoteKeys.has(`${note.id}:${note.version}`)),
    ];
    const memoryMessages = memories.flatMap(memory => memory.messages);
    const referenceMessages = [...this.repo.state.messages.filter(message => message.workspaceId === task.workspaceId), ...memoryMessages];
    const visibleSources = (sources: import('../domain').SourceRef[], visiting = new Set<string>()): boolean => sources.every(source => {
      const key = `${source.kind}:${source.id}:${source.version}`;
      if (visiting.has(key)) return false;
      const next = new Set(visiting); next.add(key);
      if (source.kind === 'message') {
        const message = referenceMessages.find(message => message.id === source.id && message.version === source.version);
        if (message) return visibleSources(message.sourceRefs, next);
        // Same-canvas completed normal-session message (read-only historical citation).
        const crossMessage = findAuthorizedMessage(this.repo.state, task, source.id, typeof source.version === 'number' ? source.version : undefined);
        return Boolean(crossMessage);
      }
      if (source.kind === 'note') {
        const note = allowedNotes.find(note => note.id === source.id && note.version === source.version);
        if (note && (sharedNotes.includes(note) || note.status === 'archived')) return true;
        return Boolean(note && visibleSources(note.sourceRefs, next));
      }
      if (source.kind === 'snapshot') {
        const memory = memories.find(memory => memory.id === source.id && memory.contentHash === source.version);
        return Boolean(memory && visibleSources(memory.sourceRefs, next));
      }
      return true;
    });
    // Snapshot-level provenance contains the union of all selected records.
    // Only records within the selected recent history may grant frozen excerpts.
    const inheritedSources = memories.flatMap(memory => [
      ...memory.messages.filter(message => historyMessageKeys.has(`${message.id}:${message.version}`)
        && visibleSources([{ kind: 'message', id: message.id, version: message.version }])).flatMap(message => message.sourceRefs),
      ...memory.notes.filter(note => historyNoteKeys.has(`${note.id}:${note.version}`)
        && visibleSources(note.sourceRefs)).flatMap(note => note.sourceRefs),
    ]);
    for (const ref of refs) {
      requireValue(ref && typeof ref.id === 'string' && ref.id.length > 0 && ['message', 'artifact', 'node', 'document', 'edge', 'note', 'snapshot'].includes(ref.kind)
        && (typeof ref.version === 'string' && ref.version.length > 0 || typeof ref.version === 'number' && Number.isSafeInteger(ref.version) && ref.version > 0), '来源引用无效');
      requireValue(ref.start === undefined && ref.end === undefined || Number.isSafeInteger(ref.start) && Number.isSafeInteger(ref.end) && ref.start! >= 0 && ref.end! > ref.start!, '来源片段范围无效');
      requireValue(ref.page === undefined || ref.kind === 'artifact' && Number.isSafeInteger(ref.page) && ref.page > 0, '来源页码无效');
      requireValue(ref.tracking === undefined || ['current','historical'].includes(ref.tracking), '来源跟踪方式无效');
      // A frozen citation grants only that inherited excerpt, never access to
      // the parent's full attachment or current graph object.
      const inheritedExcerpt = inheritedSources.some(source => source.kind === ref.kind && source.id === ref.id
        && source.version === ref.version && source.page === ref.page && (ref.start === undefined ? source.start === undefined
          : source.start !== undefined && source.end !== undefined && ref.start >= source.start && ref.end! <= source.end));
      if (inheritedExcerpt && ['artifact', 'node', 'document', 'edge'].includes(ref.kind)) continue;
      let content: string | undefined;
      if (ref.kind === 'message') {
        const localOrInherited = [...this.repo.state.messages.filter(m => m.workspaceId === task.workspaceId),
          ...memories.flatMap(memory => memory.messages).filter(message => historyMessageKeys.has(`${message.id}:${message.version}`))]
          .find(m => m.id === ref.id && m.version === ref.version);
        if (localOrInherited) {
          requireValue(visibleSources([ref]), '消息来源不在当前历史中或版本无效', 'OUT_OF_SCOPE');
          content = localOrInherited.text;
        } else {
          const crossMessage = findAuthorizedMessage(this.repo.state, task, ref.id, typeof ref.version === 'number' ? ref.version : undefined);
          requireValue(crossMessage, '消息来源不在当前画布授权历史中或版本无效', 'OUT_OF_SCOPE');
          ref.tracking ??= 'historical';
          content = crossMessage.text;
        }
      } else if (ref.kind === 'artifact') {
        const artifact = resolveAttachment(this.repo.state, task, ref.id, ref.version, ref.versionKey, this.repo.cold);
        const chunks = this.repo.cold.getChunksByArtifact(artifact);
        if (ref.start !== undefined) requireValue(chunks.some(chunk => ref.start! >= chunk.start && ref.end! <= chunk.end && (ref.page === undefined || ref.page === chunk.page)), '资料片段未成功解析或范围不存在', 'VERSION_CONFLICT');
        if (ref.page !== undefined) requireValue(chunks.some(chunk => chunk.page === ref.page)
          || ref.start === undefined && artifact.visualState === 'available' && ref.page <= (artifact.pages ?? 0), '资料来源页不可用', 'VERSION_CONFLICT');
      } else if (ref.kind === 'note') {
        const note = allowedNotes.find(n => n.id === ref.id && n.version === ref.version);
        requireValue(note && (sharedNotes.includes(note) || note.status === 'archived' || visibleSources(note.sourceRefs)), '笔记来源版本无效或来源不可用', 'OUT_OF_SCOPE'); content = note.text;
      } else if (ref.kind === 'snapshot') {
        requireValue(memories.some(snapshot => snapshot.id === ref.id && snapshot.contentHash === ref.version
          && snapshot.messages.every(message => historyMessageKeys.has(`${message.id}:${message.version}`))
          && snapshot.notes.every(note => historyNoteKeys.has(`${note.id}:${note.version}`)) && visibleSources(snapshot.sourceRefs)), '快照来源已退出历史范围、版本无效或已经撤销', 'OUT_OF_SCOPE');
        requireValue(ref.start === undefined, '完整快照来源不能伪造文本偏移');
      } else {
        assertAiObjectRefs(this.graph(), [ref.id]);
        const value = entity(this.graph(), ref.id) as Record<string, unknown> | null;
        requireValue(readable.has(ref.id) && value && hash(value) === String(ref.version), '图来源不在允许范围或版本已变化', 'OUT_OF_SCOPE');
        const metadata = value.metadata as Record<string, unknown> | undefined;
        content = String(value.content ?? value.edgeContent ?? metadata?.description ?? value.description ?? '');
      }
      if (content !== undefined && ref.end !== undefined) requireValue(ref.end <= content.length, '来源片段超出原文范围', 'VERSION_CONFLICT');
    }
    return structuredClone(refs);
  }
  private async prepareCanvasEdit(task:Task,args:Record<string,unknown>):Promise<CanvasEditPlan>{
    const signal=this.active.get(task.id)?.controller.signal;
    const baseline=task.stepBaseSeen??{};
    for(let attempt=0;;attempt++){
      const before=this.graph(),allowed=memberIds(before,task.canvasId);
      const plan=await prepareEdit(before,task.canvasId,baseline,args.operations as Record<string,unknown>[],this.repo.state.lastSeq,signal,task.id,
        figure=>loadFigure(this.repo.db,figure),owner(this.repo.state,task).canvasSeen);
      let planned=plan.planned;const commands=plan.commands;
      // A child the plan newly put on the canvas has no user-authored position:
      // the AI writes a path, so the region has to place it on insertion.
      const plannedMembers = getCanvasMembership(planned, canvasOf(planned, task.canvasId)).members;
      const insertedIds = [...plannedMembers].filter(ref => !entity(before, ref));
      const provisionalIds = generationLayoutIds(planned, task.canvasId, plannedMembers, task.id, this.repo.state.changes, insertedIds);
      const movableIds = [...new Set([
        ...insertedIds,
        ...commands.filter(command => ['move', 'moveCanvasItems', 'reparentContent', 'createSubgraph'].includes(String(command.type)))
          .flatMap(command => Array.isArray(command.ids) ? command.ids as string[] : []),
      ])];
      const changedEdgeIds = changedInternalEdgeIds(before, planned, task.canvasId);
      const protectedIds = [...this.editOccupancies].filter(([, value]) => value.expiresAt > Date.now()).map(([ref]) => ref)
        .concat([...this.placementOccupancies].filter(([, time]) => time > Date.now()).map(([ref]) => ref));
      if (movableIds.length || changedEdgeIds.length) planned = (await this.layoutPlanner(planned, { canvasId: task.canvasId,
        mode: 'auto', movableIds, insertedIds, provisionalIds, changedEdgeIds, permittedIds: [...allowed], protectedIds, solveTime: Date.now() }, this.active.get(task.id)?.controller.signal)).state;
      this.guard(task);
      if(this.graph()===before){settleReviewLayout(plan.reviewUnits,planned);return {...plan,planned};}
      const signature=(graph:GraphState)=>hash([...canvasObjects(graph,task.canvasId)].map(([id,x])=>[id,x.hash]).sort((a,b)=>a[0].localeCompare(b[0])));
      requireValue(attempt===0&&signature(before)===signature(this.graph()),'规划期间画布内容已变化，请重新读取并提交','CONCURRENT_MODIFICATION');
    }
  }
  private commitEdit(task:Task,call:ToolCallRecord,localOnly:boolean){
    const state=this.repo.state,existing=state.changes.find(c=>c.operationId===call.operationId);
    if(existing){requireValue(existing.taskId===task.id&&existing.status==='committed','操作记录已变更','OPERATION_CONFLICT');
      return {status:'committed',repeated:true,operationId:existing.operationId,changeSetId:existing.id,temporaryRefs:existing.temporaryRefs,affectedRefs:existing.affectedRefs,
        replacements:existing.replacements,affectedCanvasCount:existing.affectedCanvasCount ?? existing.affectedCanvasIds.length};}
    const plan=this.editPlans.get(call.id);
    requireValue(plan&&state.graph===plan.before,'写入前画布已变化，请重试','CONCURRENT_MODIFICATION');
    requireValue(this.canWrite(task)&&task.checkpoint?.stepId===call.stepId,'写入步骤已失效','RUN_INVALID');
    const {before,planned,commands}=plan,patches=graphDiff(before,planned),placement=changedPlacementRefs(patches);
    const replacements = plan.replacements.length ? plan.replacements : undefined;
    if (!patches.length) return { status:'unchanged', affectedRefs:[], affectedCanvasCount:0, replacements,
      message:'没有实际变更，未创建审核记录。请按实际命中数和变化说明结果。' };
    const occupied=[...this.editOccupancies].filter(([,x])=>x.expiresAt>Date.now()).map(([id])=>id);
    const positioning=[...this.placementOccupancies].filter(([,time])=>time>Date.now()).map(([id])=>id);
    const affectedRefs=[...new Set([...plan.touches,...patches.filter(p=>p.collection!=='canvases').map(p=>p.id),...placement])];
    requireValue(affectedRefs.every(ref=>!occupied.includes(ref)),'用户正在编辑受影响的对象','USER_EDITING');
    const protectedIds=activePlacementProtection(before,task.canvasId,[...occupied,...positioning]);
    requireValue(placement.every(ref=>!protectedIds.has(ref))&&affectedRefs.every(ref=>!positioning.includes(ref)),'用户正在定位受影响的对象','USER_POSITIONING');
    // An unmount touches the old subtree in this view, but leaves its data
    // unchanged elsewhere. Only actual content, edge or placement changes propagate.
    const affectedCanvases=planned.canvases.filter(c=>c.canvasId===task.canvasId || patches.some(p =>
      p.collection === 'canvases' ? p.id === c.canvasId :
        canvasObjects(before,c.canvasId).has(p.id) || canvasObjects(planned,c.canvasId).has(p.id)));
    const affectedCanvasIds=affectedCanvases.map(c=>c.canvasId);
    const affectedCanvasCount=affectedCanvases.filter(c=>countsForSharing(planned,c,task.canvasId)).length;
    if (affectedCanvasCount > 1 && (localOnly || task.blockedLocalRefs?.length)) {
      const protectedRefs = new Set(task.blockedLocalRefs);
      const objects = canvasObjects(before,task.canvasId);
      const targets = [...plan.touches].filter(ref => objects.get(ref)?.sharing);
      // A new cross-document edge may be the only shared object. Its existing
      // endpoints, unlike the provisional edge id, are stable across retries.
      if (!targets.length) targets.push(...[...plan.touches].filter(ref => objects.has(ref)));
      if (localOnly || targets.some(ref=>protectedRefs.has(ref)))
        throw new SharedEditBlocked(localOnly ? targets : [],affectedCanvasCount);
    }
    const change:ChangeSet={id:id('change:'),operationId:call.operationId,workspaceId:task.workspaceId,taskId:task.id,stepId:call.stepId,
      status:'committed',commands,patches,expectedHashes:{},affectedRefs,affectedCanvasIds,affectedCanvasCount,replacements,temporaryRefs:plan.temporary,createdAt:now(),committedAt:now(),
      instructionRevision:task.instructionRevision,digest:hash([commands,patches]),review:{canvasId:task.canvasId,revision:0,units:plan.reviewUnits,policy:'group'}};
    const nextResources=resourcesFor(planned,task.canvasId,memberIds(planned,task.canvasId));
    requireValue(nextResources.every(r=>!this.claims.has(r)||this.claims.get(r)===task.id),'共享范围已有其他编辑任务','CONCURRENT_MODIFICATION');
    const tx = this.repo.tx;
    tx.touch('tasks', task);
    for (const figure of plan.figures) storeFigure(this.repo.db,figure);
    tx.add('changes', change);state.graph=planned;state.graphRevision++;registerReview(state,task,change,call);
    this.userUndoStack.externalCommit(tx, before, planned, patches);
    const workspace=tx.touch('workspaces', owner(state,task)).canvasSeen??={},live=canvasObjects(planned,task.canvasId);
    for(const ref of new Set([...Object.keys(plan.initial),...Object.keys(plan.seen)])){
      const entry=plan.seen[ref],old=plan.initial[ref];if(hash(entry??null)===hash(old??null))continue;
      if(!entry){delete workspace[ref];continue;}
      const extra=workspace[ref];
      workspace[ref]=structuredClone(entry);
      // Same-step reads do not authorize this write, but keep delivered fields still true afterwards.
      if(extra&&old&&extra.hash===old.hash&&live.get(ref)?.hash===entry.hash){
        if(extra.fullBody)workspace[ref].fullBody=true;
        if(extra.hasMembers&&canvasObjects(before,task.canvasId).get(ref)?.children.join()===live.get(ref)?.children.join())workspace[ref].hasMembers=true;
      }
    }
    trimSeen(workspace,live);task.stepBaseSeen=plan.seen;trimSeen(task.stepBaseSeen,live);
    task.checkpoint!.operationIds=[...new Set([...task.checkpoint!.operationIds,change.operationId])];
    this.repo.event(task.workspaceId,'changes.committed',{changeSetId:change.id,operationId:change.operationId,affectedRefs,graphRevision:state.graphRevision},task.id,call.stepId);
    return {status:'committed',operationId:change.operationId,changeSetId:change.id,affectedRefs,temporaryRefs:plan.temporary,affectedCanvasIds,
      affectedCanvasCount,replacements,
      ...(plan.conversions.length?{conversions:plan.conversions,...(plan.conversions.length===1?plan.conversions[0]:{})}:{})};
  }
  mutateGraph(payload: { canvasId: string; command: Record<string, unknown>; expectedGraphRevision?: number; operationId?: string;
    expectedFields?: Array<{ refId: string; field: string; value: string }> }) {
    const capturedEpoch = this.userUndoStack.activeEpoch;
    const operationId = payload.operationId ?? id('user-op:');
    const old = this.repo.state.events.find(event => event.type === 'graph.user_committed' && event.payload.operationId === operationId);
    const requestHash = hash([payload.canvasId, payload.command]);
    if (old) {
      requireValue(old.payload.requestHash === requestHash || old.payload.requestHash === hash([payload.canvasId,payload.command,old.payload.originSessionId??null]), '相同操作 ID 携带了不同参数', 'OPERATION_CONFLICT');
      return { ok: true, id: old.payload.id, changeSetId: old.payload.changeSetId, cleared: old.payload.cleared as boolean | undefined,
        graphRevision: this.repo.state.graphRevision, repeated: true };
    }
    const current = this.graph();
    for (const expected of payload.expectedFields ?? []) {
      const value = entity(current, expected.refId) as Record<string, unknown> | null;
      requireValue(value && value[expected.field] === expected.value, '此字段在编辑期间已更新，输入仍保留，请核对后再保存', 'VERSION_CONFLICT');
    }
    requireValue(payload.expectedGraphRevision === undefined || payload.expectedGraphRevision === this.repo.state.graphRevision, '画布已更新，请同步后重新操作', 'VERSION_CONFLICT');
    const revision = this.repo.state.graphRevision;
    const commit = (before: GraphState, result: ReturnType<typeof planMutation>, hasLayout: boolean) =>
      this.commitUserMutation(payload, operationId, requestHash, capturedEpoch, before, result, hasLayout);
    const activePositions = (graph: GraphState) => activePlacementProtection(graph, payload.canvasId,
      [...this.editOccupancies].filter(([, value]) => value.expiresAt > Date.now()).map(([ref]) => ref)
        .concat([...this.placementOccupancies].filter(([, time]) => time > Date.now()).map(([ref]) => ref)));
    const result = planMutation(current, text(payload.canvasId, '画布'), payload.command, 'user', activePositions(current));
    const movedId = payload.command.type === 'moveBlock' ? String(payload.command.id) : undefined;
    const expandedId = payload.command.type === 'toggleCollapse' && canvasOf(current, payload.canvasId).collapsed[String(payload.command.id)]
      ? String(payload.command.id) : undefined;
    const changedObject = movedId ?? expandedId;
    const moveBasis = changedObject && manualMoveBasis(current, payload.canvasId, changedObject);
    const intentKey = movedId ? JSON.stringify(['position', current.documents[String(payload.command.parentId)] ? 'document' : payload.canvasId,
      payload.command.parentId, movedId]) : payload.command.type === 'toggleCollapse'
        ? JSON.stringify(['collapse', payload.canvasId, payload.command.id]) : undefined;
    if (intentKey) {
      const pending = this.pendingLayoutIntents.get(intentKey);
      requireValue(!pending || pending.operationId !== operationId || pending.requestHash === requestHash,
        '相同操作 ID 携带了不同参数', 'OPERATION_CONFLICT');
      this.pendingLayoutIntents.set(intentKey, { operationId, requestHash });
    }
    const releaseIntent = () => {
      if (intentKey && this.pendingLayoutIntents.get(intentKey)?.operationId === operationId) this.pendingLayoutIntents.delete(intentKey);
    };
    const skipLayout = ['mountDraftDocument', 'clearDraftPreviews', 'destroyDocument'].includes(String(payload.command.type));
    const changedEdgeIds = skipLayout ? [] : changedInternalEdgeIds(current, result.state, payload.canvasId);
    if ((changedEdgeIds.length || changedObject && result.state.edges.some(edge => !edge.removed)) && !result.identityMap) {
      const finish = (layout?: RelationshipLayoutResult) => {
        const old = this.repo.state.events.find(e => e.type === 'graph.user_committed' && e.payload.operationId === operationId);
        if (old) { requireValue(old.payload.requestHash === requestHash, '相同操作 ID 携带了不同参数', 'OPERATION_CONFLICT');
          return { ok: true, id: old.payload.id as string | undefined, changeSetId: old.payload.changeSetId,
            graphRevision: this.repo.state.graphRevision, cleared: old.payload.cleared as boolean | undefined, repeated: true }; }
        requireValue(!this.shuttingDown, '应用正在关闭，请重新操作', 'VERSION_CONFLICT');
        requireValue(!intentKey || this.pendingLayoutIntents.get(intentKey)?.operationId === operationId,
          movedId ? '对象位置已变化：后一次拖动已取代本次操作' : '折叠状态已变化：后一次操作已取代本次展开', 'VERSION_CONFLICT');
        if (revision !== this.repo.state.graphRevision) {
          const latest = this.graph();
          requireValue(changedObject && moveBasis && moveBasis === manualMoveBasis(latest, payload.canvasId, changedObject),
            '布局期间对象或其父级位置已变化，请同步后重新操作', 'VERSION_CONFLICT');
          // An unrelated edit need not discard the user's drop. Reapply only
          // that intent to fresh state; the stale optional refinement is lost.
          const fresh = planMutation(latest, payload.canvasId, payload.command, 'user', activePositions(latest));
          return commit(latest, fresh, true);
        }
        const active = activePositions(result.state);
        const primaryConflict = changedObject && changedPlacementRefs(graphDiff(current, result.state))
          .some(ref => ref !== movedId && active.has(ref));
        if (primaryConflict) {
          // Occupancy can change without changing the graph revision. Respect
          // editors that started while the optional layout worker was running.
          const fresh = planMutation(current, payload.canvasId, payload.command, 'user', activePositions(current));
          return commit(current, fresh, true);
        }
        const moved = layout ? changedPlacementRefs(graphDiff(result.state, layout.state)) : [];
        const conflict = moved.some(ref => active.has(ref));
        requireValue(changedObject || !conflict, '用户正在编辑或拖动受影响对象，请重新操作', 'USER_EDITING');
        const accepted = layout && !conflict ? { ...result, state: layout.state } : result;
        return commit(current, accepted, Boolean(changedObject) || moved.length > 0);
      };
      return this.layoutPlanner(result.state, { canvasId: payload.canvasId, mode: 'auto', changedEdgeIds,
        ...(changedObject ? { changedObjectIds: [changedObject], viewOnly: true } : {}), solveTime: Date.now(),
        ...(movedId ? { dragDistance: visibleDragDistance(current, result.state, payload.canvasId, String(payload.command.parentId), movedId) } : {}),
        protectedIds: [...activePositions(result.state), ...(movedId ? [movedId] : [])],
        permittedIds: [...memberIds(result.state, payload.canvasId)], budgetMs: changedObject ? 80 : 12 })
        .then(finish, error => { if (!changedObject) throw error; return finish(); }).finally(releaseIntent);
    }
    const beforeCanvas = current.canvases.find(canvas => canvas.canvasId === payload.canvasId);
    const afterCanvas = result.state.canvases.find(canvas => canvas.canvasId === payload.canvasId);
    const expansionLayout = payload.command.type === 'toggleCollapse' &&
      hash([beforeCanvas?.placements, beforeCanvas?.presentationPlacements]) !== hash([afterCanvas?.placements, afterCanvas?.presentationPlacements]);
    try { return commit(current, result, Boolean(movedId) || expansionLayout); }
    finally { releaseIntent(); }
  }
  private interruptCanvasSessionsAfterDocumentChange(state: AppSnapshot, canvasId: string, options: {
    identityMap?: Record<string, string>; isGlobalDissolve: boolean;
    pauseReason: string; rejectCode: string; rejectMessage: string;
  }) {
    const { identityMap, isGlobalDissolve } = options;
    const tx = this.repo.tx;
    const preservedReferences = identityMap ? rebindCanvasReferences(state, canvasId, identityMap, isGlobalDissolve) : 0;
    const sessions = state.sessions.filter(session => session.canvasId === canvasId);
    const workspaceIds = new Set(sessions.map(session => session.workspaceId));
    const live = canvasObjects(state.graph!, canvasId);
    for (const workspace of state.workspaces) if (workspaceIds.has(workspace.id)) {
      tx.touch('workspaces', workspace);
      if (workspace.canvasSeen) for (const [id, entry] of Object.entries(workspace.canvasSeen)) {
        if (identityMap ? Object.hasOwn(identityMap, id) : live.get(id)?.hash !== entry.hash) delete workspace.canvasSeen[id];
      }
      delete workspace.canvasView; delete workspace.contextStage; delete workspace.memoryAttempt;
    }
    const members = memberIds(state.graph!, canvasId);
    const tasks = state.tasks.filter(task => task.canvasId === canvasId);
    const interrupted: string[] = [];
    for (const task of tasks) {
      if (isTerminal(task)) continue;
      tx.touch('tasks', task);
      task.fencingToken++; delete task.stepBaseSeen; task.readHashes = {}; delete task.responseReadHashes;
      delete task.interaction; delete task.waitReason;
      const update = (refs: string[]) => refs.map(ref => identityMap && Object.hasOwn(identityMap, ref) && (isGlobalDissolve || !members.has(ref))
        ? identityMap[ref] : ref).filter(ref => members.has(ref));
      task.inputBindings.targetIds = update(task.inputBindings.targetIds);
      const groups = task.inputBindings.targetGroups ?? state.messages.find(message => message.id === task.rootUserMessageId)?.targetGroups;
      if (groups) task.inputBindings.targetGroups = groups.map(group => ({ ...group, targetIds: update(group.targetIds) }));
      for (const step of state.steps.filter(s => s.taskId === task.id && ['prepared', 'streaming'].includes(s.status))) {
        tx.touch('steps', step);
        step.status = 'aborted'; step.error = options.pauseReason;
        this.repo.event(task.workspaceId, 'step.aborted', { reason: options.pauseReason }, task.id, step.id);
      }
      this.parkFailure(task, options.pauseReason);
      interrupted.push(task.id);
    }
    const taskIds = new Set(tasks.map(task => task.id));
    for (const change of state.changes) if (taskIds.has(change.taskId) && change.status === 'proposed') tx.touch('changes', change).status = 'superseded';
    for (const call of state.toolCalls) if (taskIds.has(call.taskId) && (call.status === 'prepared' || call.status === 'waiting')) {
      tx.touch('toolCalls', call);
      call.status = 'rejected';
      call.result = JSON.stringify({ status: 'rejected', code: options.rejectCode, message: options.rejectMessage });
    }
    if (identityMap) this.repo.event('system', 'graph.document_replaced', { canvasId, identityMap, preservedReferences });
    return { sessions: sessions.map(session => session.id), interrupted };
  }

  private commitUserMutation(payload: { canvasId: string; command: Record<string, unknown> }, operationId: string, requestHash: string,
    capturedEpoch: number, before: GraphState, result: ReturnType<typeof planMutation>, hasLayout: boolean) {
    const changeSetId = hasLayout ? id('change:') : undefined;
    const commandType = String(payload.command.type);
    const drag = commandType === 'moveBlock' ? { id: String(payload.command.id), parentId: String(payload.command.parentId), at: Date.now() } : undefined;
    const replacedSessions: string[] = [], interruptedTasks = new Map<string, string>();
    this.repo.transaction((state, tx) => {
      if (result.state !== before) {
        if (commandType === 'setNodeFigure' && payload.command.figure) storeFigure(this.repo.db,prepareFigure(payload.command.figure));
        protectReviewWrites(state, before, result.state, tx);
        state.graph = result.state;
        state.graphRevision++;
      }
      const mappings = result.identityMapsByCanvas ?? (result.identityMap ? { [payload.canvasId]: result.identityMap } : {});
      for (const canvasId of new Set([...Object.keys(mappings), ...result.affectedFormalCanvasIds ?? []])) {
        const identityMap = Object.hasOwn(mappings, canvasId) ? mappings[canvasId] : undefined;
        const replacement = Boolean(identityMap);
        const { sessions, interrupted } = this.interruptCanvasSessionsAfterDocumentChange(state, canvasId, {
          identityMap, isGlobalDissolve: payload.command.type === 'destroyDocument',
          pauseReason: replacement ? '图文档已替换为普通子图，请继续任务以重新读取和核对副本。'
            : '图文档已删除，当前画布的引用关系已更新，请继续任务以重新读取并规划。',
          rejectCode: replacement ? 'DOCUMENT_REPLACED' : 'DOCUMENT_DELETED',
          rejectMessage: replacement ? '图文档已替换，请重新读取后规划。' : '图文档已删除，请重新读取后规划。',
        });
        replacedSessions.push(...sessions);
        for (const id of interrupted) interruptedTasks.set(id, replacement ? 'document-replaced' : 'document-deleted');
      }
      const patches = changeSetId ? graphDiff(before, result.state) : undefined;
      if (changeSetId && patches) {
        const refs = patches.map(p => p.id);
        const affectedCanvasIds = before.canvases.filter(canvas => {
          if (refs.includes(canvas.canvasId)) return true;
          const members = memberIds(before, canvas.canvasId); return refs.some(ref => members.has(ref));
        }).map(canvas => canvas.canvasId);
        tx.add('changes', { id: changeSetId, operationId, workspaceId: 'system', taskId: 'user-layout', stepId: operationId, status: 'committed',
          commands: [payload.command], patches, expectedHashes: semanticHashes(before), affectedRefs: refs, affectedCanvasIds,
          createdAt: now(), committedAt: now(), instructionRevision: 0, digest: requestHash });
      }
      reconcileSessionRoots(this.repo);
      if (payload.command.type === 'clearCanvas') for (const task of state.tasks.filter(t => t.canvasId === payload.canvasId && !isTerminal(t))) {
        tx.touch('tasks', task).fencingToken++;this.parkFailure(task,'画布已清空，已保存任务进度，请检查后继续。');
        interruptedTasks.set(task.id, 'canvas-cleared');
      }
      this.repo.event('system', 'graph.user_committed', { operationId, requestHash, commandType, graphRevision: state.graphRevision, id: result.id, canvasId: payload.canvasId,changeSetId, cleared: result.cleared });
      this.userUndoStack.userCommit(tx, payload.canvasId, capturedEpoch, commandType, before, result.state, drag, patches);
    });
    this.repo.afterCommit(() => {
      for (const sessionId of replacedSessions) this.privateContinuations.delete(sessionId);
      for (const [taskId, reason] of interruptedTasks) this.active.get(taskId)?.controller.abort(reason);
    });
    return { ok: true, id: result.id, cleanedEdges: result.cleanedEdges, cleared: result.cleared, graphRevision: this.repo.state.graphRevision, changeSetId };
  }
  async previewLayout(canvasId: string, regionId: string) {
    const epoch = this.userUndoStack.activeEpoch;
    const before = this.graph(), canvas = canvasOf(before, canvasId), graphRevision = this.repo.state.graphRevision;
    requireValue(canvasDirectory(canvas, regionId) || before.documents[regionId] && memberIds(before, canvasId).has(regionId), '整理目录不在当前画布', 'OUT_OF_SCOPE');
    const request = (this.layoutRequests.get(canvasId) ?? 0) + 1; this.layoutRequests.set(canvasId, request);
    for (const [key, value] of this.layoutPreviews) if (value.expiresAt <= Date.now() || value.canvasId === canvasId) this.layoutPreviews.delete(key);
    const result = await this.layoutPlanner(before, { canvasId, regionId, mode: 'organize', solveTime: Date.now(),
      permittedIds: [...memberIds(before, canvasId)], protectedIds: [...this.editOccupancies].filter(([, v]) => v.expiresAt > Date.now()).map(([ref]) => ref)
        .concat([...this.placementOccupancies].filter(([, time]) => time > Date.now()).map(([ref]) => ref)) });
    requireValue(!this.shuttingDown && this.layoutRequests.get(canvasId) === request && this.repo.state.graphRevision === graphRevision,
      '整理期间画布已更新，请重新生成预览', 'VERSION_CONFLICT');
    const proposalId = id('layout:');
    const patches = graphDiff(before, result.state), changedRefs = patches.map(patch => patch.id);
    const affectedCanvasIds = before.canvases.filter(canvas => {
      if (changedRefs.includes(canvas.canvasId)) return true;
      const members = memberIds(before, canvas.canvasId); return changedRefs.some(ref => members.has(ref));
    }).map(canvas => canvas.canvasId);
    if (this.layoutPreviews.size >= 8) this.layoutPreviews.delete(this.layoutPreviews.keys().next().value!);
    this.layoutPreviews.set(proposalId, { canvasId, regionId, graphRevision, epoch, before, result, affectedCanvasIds, expiresAt: Date.now() + 120000 });
    return { ok: true, proposalId, graphRevision, graph: result.state, stats: result.stats, affectedCanvasIds };
  }
  applyLayout(proposalId: string, operationId: string) {
    const old = this.repo.state.changes.find(c => c.operationId === operationId);
    if (old) { requireValue(old.digest === hash(proposalId), '相同操作 ID 携带了不同参数', 'OPERATION_CONFLICT');
      requireValue(old.status === 'committed', '该布局操作已撤销或失效，请重新生成预览', 'STALE_CHANGE');
      return { ok: true, changeSetId: old.id, graphRevision: this.repo.state.graphRevision, repeated: true }; }
    const preview = this.layoutPreviews.get(proposalId);
    requireValue(preview && preview.expiresAt > Date.now(), '整理预览已过期，请重新生成', 'STALE_CHANGE');
    requireValue(preview.graphRevision === this.repo.state.graphRevision, '预览之后画布已更新，请重新生成', 'VERSION_CONFLICT');
    const patches = graphDiff(preview.before, preview.result.state);
    const movedRefs = changedPlacementRefs(patches);
    const activePositions = activePlacementProtection(preview.before, preview.canvasId,
      [...this.editOccupancies].filter(([, value]) => value.expiresAt > Date.now()).map(([ref]) => ref)
        .concat([...this.placementOccupancies].filter(([, time]) => time > Date.now()).map(([ref]) => ref)));
    requireValue(movedRefs.every(ref => !activePositions.has(ref)), '用户正在编辑或拖动受影响对象，请重新生成预览', 'USER_EDITING');
    const changeSetId = id('change:');
    this.repo.transaction((state, tx) => {
      protectReviewWrites(state, preview.before, preview.result.state, tx);
      state.graph = preview.result.state; state.graphRevision++;
      tx.add('changes', { id: changeSetId, operationId, workspaceId: 'system', taskId: 'user-layout', stepId: proposalId, status: 'committed',
        commands: [], patches, expectedHashes: semanticHashes(preview.before), affectedRefs: movedRefs,
        affectedCanvasIds: preview.affectedCanvasIds,
        createdAt: now(), committedAt: now(), instructionRevision: 0, digest: hash(proposalId) });
      this.repo.event('system', 'layout.committed', { proposalId, changeSetId, operationId, canvasId: preview.canvasId, graphRevision: state.graphRevision });
      this.userUndoStack.userCommit(tx, preview.canvasId, preview.epoch, 'layout.apply', preview.before, preview.result.state, undefined, patches);
    });
    this.repo.afterCommit(() => this.layoutPreviews.delete(proposalId));
    return { ok: true, changeSetId, graphRevision: this.repo.state.graphRevision };
  }
  cancelLayout(proposalId: string) { this.layoutPreviews.delete(proposalId); return { ok: true }; }
  positioning(refId: string, active: boolean) {
    requireValue(entity(this.graph(), refId), '拖动对象不存在', 'NOT_FOUND');
    if (active) this.placementOccupancies.set(refId, Date.now() + 45000); else this.placementOccupancies.delete(refId);
    return { ok: true };
  }
  previewReview(payload: { canvasId: string; unitIds?: string[]; groupIds?: string[]; action: ReviewAction }): ReviewPreview {
    const canvasId = text(payload.canvasId, '画布'), unitIds = strings(payload.unitIds ?? [], '修改项', 10000), groupIds = strings(payload.groupIds ?? [], '审阅组', 10000);
    const plan = planReview(this.repo.state, canvasId, unitIds, payload.action, groupIds);
    for (const [token, old] of this.reviewPreviews) if (old.expiresAt < Date.now()) this.reviewPreviews.delete(token);
    if (this.reviewPreviews.size >= 128) this.reviewPreviews.delete(this.reviewPreviews.keys().next().value!);
    const planToken = id('review-plan:');
    this.reviewPreviews.set(planToken, { canvasId, selectedIds: unitIds, groupIds, action: payload.action, signature: plan.signature, expiresAt: Date.now() + 120000 });
    return { ...plan.preview, planToken };
  }
  applyReview(payload: { planToken: string; requestId: string }): ReviewResult {
    const planToken = text(payload.planToken, '决策预览'), requestId = text(payload.requestId, '决策请求', 200);
    const old = this.repo.state.events.find(e => e.type === 'changes.reviewed' && e.payload.requestId === requestId);
    if (old) { requireValue(old.payload.planToken === planToken, '相同请求 ID 携带了不同决定', 'OPERATION_CONFLICT');
      return { ...(old.payload.result as unknown as ReviewResult), repeated: true }; }
    const saved = this.reviewPreviews.get(planToken);
    requireValue(saved && saved.expiresAt > Date.now(), '决策预览已过期，请刷新选择', 'STALE_REVIEW');
    const plan = planReview(this.repo.state, saved.canvasId, saved.selectedIds, saved.action, saved.groupIds);
    requireValue(plan.signature === saved.signature, '画布或决定已变化，请刷新联动范围', 'STALE_REVIEW');
    requireValue(!plan.preview.conflicts.length, '存在冲突，请调整选择后重试', 'REVIEW_CONFLICT', { conflicts: plan.preview.conflicts });
    const selectedEntries = reviewEntries(this.repo.state).filter(e => plan.preview.unitIds.includes(e.unit.id));
    const refs = new Set(selectedEntries.flatMap(e => reviewUnitRefs(e.unit)));
    if (saved.action === 'revert') for (const ref of refs) {
      requireValue((this.editOccupancies.get(ref)?.expiresAt ?? 0) <= Date.now() && (this.placementOccupancies.get(ref) ?? 0) <= Date.now(),
        '相关对象正在编辑或拖动，请完成后重新预览', 'USER_EDITING');
    }
    const interrupted: string[] = [];
    const result = this.repo.transaction((state, tx) => {
      const before = state.graph;
      decideReview(state, plan.preview, plan.graph);
      if (saved.action === 'revert' && state.graph) this.userUndoStack.externalCommit(tx, before, state.graph);
      const affectedWorkspaces = reviewAffectedWorkspaces(state, [...new Set(selectedEntries.map(e => e.change))], selectedEntries.map(e => e.unit));
      for (const workspace of state.workspaces) {
        if (!affectedWorkspaces.has(workspace.id) || saved.action !== 'revert') continue;
        // The successful write remains historical evidence. Preserve frozen prompt
        // entries and completed provider continuation; append the rollback notice
        // on the next request. Fences below still reject in-flight stale writes.
        tx.touch('workspaces', workspace);
        delete workspace.memoryAttempt;
        for (const task of state.tasks.filter(t => t.workspaceId === workspace.id)) {
          if (saved.action !== 'revert' || isTerminal(task)) continue;
          const executing = this.active.has(task.id);
          tx.touch('tasks', task);
          task.fencingToken++; task.instructionRevision++; task.readHashes = {};
          delete task.responseReadHashes;
          for (const c of state.changes.filter(c => c.taskId === task.id && c.status === 'proposed')) tx.touch('changes', c).status = 'superseded';
          for (const c of state.toolCalls.filter(c => c.taskId === task.id && c.status === 'prepared')) {
            tx.touch('toolCalls', c);
            c.status = 'rejected'; c.result = JSON.stringify({ status: 'rejected', code: 'USER_REVIEW', message: '用户已回退部分画布修改，请基于最新画布和决定重新规划' });
          }
          for (const step of state.steps.filter(s => s.taskId === task.id && ['prepared', 'streaming'].includes(s.status))) {
            tx.touch('steps', step);
            step.status = 'aborted';
            this.repo.event(task.workspaceId, 'step.aborted', { reason: '用户回退画布修改，旧请求已失效' }, task.id, step.id);
          }
          for (const message of state.messages.filter(m => m.taskId === task.id && m.status === 'streaming')) tx.touch('messages', message).status = 'incomplete';
          if (executing) { interrupted.push(task.id); if (!task.pauseRequested && task.status !== 'paused' && task.status !== 'waiting_user') task.status = 'queued'; }
          this.repo.event(task.workspaceId, 'task.review_changed', { unitIds: plan.preview.unitIds }, task.id);
        }
      }
      const result: ReviewResult = { ok: true, requestId, action: saved.action, unitIds: plan.preview.unitIds, graphRevision: state.graphRevision };
      this.repo.event('system', 'changes.reviewed', { requestId, planToken, result, action:saved.action, canvasId: saved.canvasId, affectedCanvasIds: plan.preview.affectedCanvasIds });
      return result;
    });
    this.repo.afterCommit(() => {
      for (const taskId of interrupted) { this.reviewRestarts.add(taskId); this.active.get(taskId)?.controller.abort('user-review'); }
      this.reviewPreviews.delete(planToken); this.kick();
    });
    return result;
  }
  undo(changeSetId: string) {
    const change = allReviewChanges(this.repo.state).find(c => c.id === changeSetId); requireValue(change && change.status === 'committed', '该批修改不可撤销');
    requireValue(!change.review?.callId, '请在画布决策面板选择仍待决策的修改；已批准内容不能撤销', 'REVIEW_REQUIRED');
    const current = this.graph();
      for (const patch of change.patches) {
        const value = entity(current, patch.id);
        requireValue(patchCanUndo(value, patchValue(patch.collection, patch.before), patchValue(patch.collection, patch.after)), '这批修改的字段已有后续编辑，不能覆盖当前内容；请检查差异后局部调整', 'UNDO_CONFLICT');
      }
    const next = applyPatches(current, change.patches, true);
    for (const edge of next.edges.filter(e => !e.removed)) requireValue(Boolean(entity(next, edge.sourceNodeId)) && Boolean(entity(next, edge.targetNodeId)), '新增内容已有后续关系依赖，不能直接撤销', 'UNDO_CONFLICT');
    for (const patch of change.patches.filter(p => p.collection === 'documents')) {
      const record = next.documents[patch.id];
      if (record) { record.rev = (current.documents[patch.id]?.rev ?? record.rev) + 1; record.metadata.updatedAt = now(); }
    }
    this.repo.transaction((state, tx) => { protectReviewWrites(state, current, next, tx); state.graph = next; state.graphRevision++;
      tx.touch(tx.rows.get('changes', change.id) === change ? 'changes' : 'reviewChanges', change).status = 'reverted';
      this.repo.event(change.workspaceId, 'changes.reverted', { changeSetId, operationId: id('undo:') }, change.taskId);
      this.userUndoStack.externalCommit(tx, current, next);
    });
    return { ok: true, graphRevision: this.repo.state.graphRevision };
  }
  sealUserUndo(canvasId?: string, reason?: string) {
    return this.userUndoStack.seal(canvasId, reason);
  }
  applyUserHistory(direction: 'undo' | 'redo', request: Parameters<UserUndoStack['apply']>[1]) {
    const time = Date.now(), occupied = new Set<string>();
    for (const [ref, value] of this.editOccupancies) if (value.expiresAt > time) occupied.add(ref);
    for (const [ref, expiresAt] of this.placementOccupancies) if (expiresAt > time) occupied.add(ref);
    return this.userUndoStack.apply(direction, request, occupied);
  }
  editing(ref: string, field: string, active: boolean, expectedValue?: string) {
    requireValue(['name', 'content', 'edgeContent'].includes(field), '编辑字段无效');
    const value = entity(this.graph(), ref) as Record<string, unknown> | null;
    requireValue(value && field in value, '编辑对象或字段已不存在', 'NOT_FOUND');
    if (active && expectedValue !== undefined) requireValue(value[field] === expectedValue, '此字段刚刚更新，请读取最新内容后再编辑', 'VERSION_CONFLICT');
    if (active) this.editOccupancies.set(ref, { field, expiresAt: Date.now() + 45000 });
    else if (this.editOccupancies.get(ref)?.field === field) this.editOccupancies.delete(ref);
    return { ok: true };
  }
  clearSummaryCache() {
    this.repo.transaction((state, tx) => {
      for (const workspace of state.workspaces) if (Object.hasOwn(workspace, 'memoryAttempt')) delete tx.touch('workspaces', workspace).memoryAttempt;
    });
  }
  clearPrivateContinuations() { this.privateContinuations.clear(); }
  hasActiveRuns() { return this.active.size > 0; }
  async dispose() {
    if (this.shuttingDown) { await Promise.allSettled([...this.runs]); return; }
    this.repo.transaction((state, tx) => {
      for (const task of state.tasks.filter(t => this.active.has(t.id))) {
        tx.touch('tasks', task);
        task.fencingToken++; task.updatedAt = now();
        if(!isTerminal(task))this.parkFailure(task,'本地服务已关闭，进度已保存，重新启动后可继续。');
        for (const step of state.steps.filter(s => s.taskId === task.id && ['prepared', 'streaming'].includes(s.status))) tx.touch('steps', step).status = 'aborted';
        for (const message of state.messages.filter(m => m.taskId === task.id && m.status === 'streaming')) tx.touch('messages', message).status = 'incomplete';
      }
    });
    this.shuttingDown = true;
    for (const active of this.active.values()) active.controller.abort('shutdown');
    await Promise.allSettled([...this.runs]);
    this.userUndoStack.dispose();
    this.claims.clear(); this.editOccupancies.clear();this.privateContinuations.clear();this.wirePrefixes.clear();this.inputTokenEstimators.clear();
  }
}

