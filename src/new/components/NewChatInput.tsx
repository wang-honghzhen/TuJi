import { attachmentLimits, attachmentBatchError } from '@/ai/attachments';
import { isMinimalSession } from '@/ai/temporaryModes';
import { AiAttachmentChip } from '@/ai/ui/AiAttachmentChip';
import { AiSourceLibraryPanel } from '@/ai/ui/AiSourceLibraryPanel';
import { mentionableCanvasSources, workspaceTemporarySources } from '@/ai/sources';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Paperclip, BookOpen, FolderOpen, Globe, Square, Play, X } from 'lucide-react';
import { presentationOwner, taskParts, usePlaybackStore } from '@/ai/presentationClient';
import { activeTask, ApiRequestError, getDraft, getSession, sessionTasks, uploadSourceStream, useAiStore } from '@/ai/client';
import { DEEPSEEK_MODELS, type Artifact, type SendInput, type Session, type Task } from '@/ai/domain';
import { AiWorkspacePanel } from '@/ai/ui/AiWorkspacePanel';
import { AiCreateChildButton, AiSessionBar } from '@/ai/ui/AiSessionBar';
import { AiArtifactJobs } from '@/ai/ui/AiArtifactJobs';
import { AiModelPicker } from '@/ai/ui/AiModelPicker';
import { AiError, useAction } from '@/ai/ui/common';
import { AiInteractionView } from '@/ai/ui/AiTaskView';
import { AiTargetRefs } from '@/ai/ui/AiTargetRefs';
import { canvasMemberIds } from '@/ai/canvasScope';
import { filterTargetGroups, targetGroupRefs } from '@/ai/targetGroups';
import { flushCanvasEdits } from '../canvasEditFlush';
import { trackDraftAction } from '@/ai/draftTransfers';

export function NewChatInput({ canvasId = 'qixue-draft-canvas', sessionId, surface = 'canvas' }: { canvasId?: string; sessionId?: string; surface?: 'canvas' | 'chat' }) {
  const snapshot = useAiStore((state) => state.snapshot);
  const activeId = useAiStore((state) => state.activeSessionByCanvas[canvasId]);
  const session = sessionId ? snapshot?.sessions.find(s => s.id === sessionId) : getSession(snapshot, canvasId, activeId);
  const temporary = session?.mode === 'temporary';
  const minimal = isMinimalSession(session);
  const draftId = session?.id ?? `canvas:${canvasId}`;
  const draftState = useAiStore((state) => state.draftsBySession[draftId]);
  const removeInputGroup = useAiStore((state) => state.removeInputGroup);
  const requestCanvasSelection = useAiStore((state) => state.requestCanvasSelection);
  const targetGroups = useMemo(() => {
    const members = snapshot?.graph ? canvasMemberIds(snapshot.graph, canvasId) : new Set<string>();
    return minimal ? [] : filterTargetGroups(draftState?.targetGroups ?? [], members);
  }, [draftState?.targetGroups, snapshot?.graph, canvasId, minimal]);
  const selected = useMemo(() => targetGroupRefs(targetGroups), [targetGroups]);
  const availableRefs = useMemo(() => new Set(selected), [selected]);
  const displayedGroups = minimal ? [] : draftState?.targetGroups ?? [];
  const missingRefCount = targetGroupRefs(displayedGroups).filter(ref => !availableRefs.has(ref)).length;
  const command = useAiStore((state) => state.command);
  const setDraft = useAiStore((state) => state.setDraft);
  const connection = useAiStore((state) => state.connection);
  const serviceError = useAiStore((state) => state.error);
  const draft = draftState ?? getDraft(draftId);
  const canSearchWeb = snapshot?.webCapabilityAvailable === true;
  const webSearch = canSearchWeb && (draft.webSearch ?? snapshot.provider.webSearchEnabled !== false);
  const openSettings = () => useAiStore.getState().setSettingsOpen(true);
  const modelSelection = draft.modelSelection && [snapshot?.provider.model, ...(snapshot?.provider.apiFamily === 'deepseek' ? DEEPSEEK_MODELS.map(model => model.id) : [])].includes(draft.modelSelection.model)
    ? draft.modelSelection : { model: snapshot?.provider.model ?? '', thinkingEffort: snapshot?.provider.thinkingEffort ?? 'high' as const };
  const task = activeTask(snapshot, session?.id);
  const playback=usePlaybackStore(s=>s.byCanvas[canvasId]);
  const controlTask=task;
  const isPaused=Boolean(task?.pauseRequested||task?.status==='paused');
  const hasContent=Boolean(draft.text.trim()||draft.artifactIds.length);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [notice, setNotice] = useState('');
  const [menu, setMenu] = useState<'files'>();
  const menuHost = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const action = useAction();
  const uploadAction = useAction();
  const artifacts = (snapshot?.artifacts ?? []).filter((artifact) => draft.artifactIds.includes(artifact.id));
  const canvasSources = useMemo(() => minimal ? [] : mentionableCanvasSources(snapshot?.canvasSources, session),
    [snapshot?.canvasSources, session, minimal]);
  const libraryCount = canvasSources.length + workspaceTemporarySources(snapshot?.canvasSources, session).length;
  const mentionMatches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.trim().toLowerCase();
    return canvasSources.filter(s => !q || s.name.toLowerCase().includes(q) || (s.folderPath ?? '').toLowerCase().includes(q)).slice(0, 8);
  }, [canvasSources, mentionQuery]);
  useEffect(() => {
    const pointer = (event: PointerEvent) => {
      if (event.target !== input.current && document.activeElement === input.current) input.current?.blur();
      if (!menuHost.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(undefined); };
    document.addEventListener('pointerdown', pointer, true); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', pointer, true); document.removeEventListener('keydown', key); };
  }, []);
  useEffect(() => { setMenu(undefined); }, [canvasId, session?.id]);

  async function ensureSession(): Promise<Session> {
    if (session) return session;
    throw new Error(sessionId ? '临时会话已关闭。' : '请先在会话视图中选择会话。');
  }

  const send = (intent?: SendInput['intent'], target?: Task) => void action.run(() => trackDraftAction(async () => {
    if (!hasContent) return;
    if (!useAiStore.getState().snapshot?.credentialConfigured) { openSettings(); return; }
    if (session?.lifecycle === 'archived') throw new Error('此会话已归档，仅可查看历史。');
    const currentSession = await ensureSession();
    await flushCanvasEdits(canvasId);
    if (!temporary) useAiStore.getState().setActiveSession(canvasId, currentSession.id);
    const clientMessageId = draft.pendingMessageId ?? crypto.randomUUID();
    setDraft(currentSession.id, { pendingMessageId: clientMessageId });
    const targetTask = target ?? task;
    const sendIntent = intent ?? (targetTask?'amend':'new');
    let result: Task;
    try {
      result = await command<Task>('input.send', { sessionId: currentSession.id, text: draft.text.trim(), clientMessageId,
        intent: sendIntent, ...(targetTask && sendIntent === 'amend' ? { targetTaskId: targetTask.id } : {}),
        targetIds: [...selected], targetGroups, artifactIds: draft.artifactIds,
        ...(draft.artifactBindings?.length ? { artifactBindings: draft.artifactBindings } : {}),
        modelSelection, webSearch, progressSelection:draft.progressSelection,
        ...(!temporary && surface==='canvas'?{presentationOwner,
          ...(playback?.taskId&&playback.cursor>=0?{viewedPart:{taskId:playback.taskId,part:playback.cursor,
            version:snapshot?.presentationParts?.find(p=>p.taskId===playback.taskId&&p.seq===playback.cursor)?.version}}:{})}:{}) } satisfies SendInput, { reportError: false });
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'CREDENTIAL_REQUIRED') { openSettings(); return; }
      throw error;
    }
    const sentGroups = new Set(targetGroups.map(group => group.groupId));
    setDraft(currentSession.id, { text: '', pendingMessageId: undefined, artifactIds: [], artifactBindings: [], progressSelection:[], webSearch: undefined,
      targetGroups: (getDraft(currentSession.id).targetGroups ?? []).filter(group => !sentGroups.has(group.groupId)) });
    if (!temporary) usePlaybackStore.getState().set(canvasId, { taskId: result.id,
      cursor: result.presentation?.cursor ?? (result.id === playback?.taskId ? taskParts(useAiStore.getState().snapshot, result.id).at(-1)?.seq ?? 1 : 1),
      mode: 'follow', cameraFollow: true, followRequest: (usePlaybackStore.getState().byCanvas[canvasId]?.followRequest ?? 0) + 1 });
    setNotice((targetTask?.id===result.id?'已补充当前任务。':'消息已发送。') + (missingRefCount ? `已忽略 ${missingRefCount} 个不在当前画布中的对象。` : ''));
  }));

  const upload = (files: File[]) => void uploadAction.run(() => trackDraftAction(async () => {
    const currentSession = await ensureSession();
    const existing=getDraft(currentSession.id).artifactIds.map(id=>useAiStore.getState().snapshot?.artifacts.find(a=>a.id===id)).filter((a):a is Artifact=>!!a);
    const problem=attachmentBatchError([...existing,...files],attachmentLimits(snapshot??undefined),currentSession);
    if(problem)throw new Error(problem);
    // Stream files concurrently (up to 3 in flight); non-blocking send is allowed once `stored`!
    const queue = [...files];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) {
        const selectedFile = queue.shift()!;
        const relativePath = (selectedFile as File & { webkitRelativePath?: string }).webkitRelativePath;
        const folderPath = relativePath && relativePath.includes('/')
          ? '/' + relativePath.slice(0, relativePath.lastIndexOf('/'))
          : undefined;
        const artifact = await uploadSourceStream(currentSession.id, selectedFile, { folderPath });
        if (artifact.status === 'failed' && artifact.visualState !== 'available') throw new Error(artifact.error ?? '附件上传失败');
        const current = getDraft(currentSession.id);
        const nextBindings = [
          ...(current.artifactBindings ?? []).filter(b => b.id !== artifact.id),
          { id: artifact.id, version: artifact.version, parseGeneration: artifact.parseGeneration, versionKey: artifact.versionKey },
        ];
        setDraft(currentSession.id, {
          artifactIds: [...new Set([...current.artifactIds, artifact.id])],
          artifactBindings: nextBindings,
        });
      }
    });
    await Promise.all(workers);
    setNotice('附件已上传并加入本次消息（后台解析不会阻塞发送）。');
  }));

  const pickMentionSource = (source: (typeof canvasSources)[number]) => {
    if (!session) return;
    const current = getDraft(session.id);
    const cleanedText = current.text.replace(/@[^\s@]*$/, '').trimEnd();
    const nextBindings = [
      ...(current.artifactBindings ?? []).filter(b => b.id !== source.id),
      { id: source.id, version: source.currentVersion, parseGeneration: source.currentParseGeneration, versionKey: source.currentVersionKey },
    ];
    setDraft(session.id, {
      text: cleanedText ? `${cleanedText} ` : '',
      artifactIds: [...new Set([...current.artifactIds, source.id])],
      artifactBindings: nextBindings,
      pendingMessageId: undefined,
    });
    setMentionQuery(null);
    input.current?.focus();
  };

  const sessionUnavailable = !session || action.busy || uploadAction.busy || !snapshot || connection === 'disconnected';
  const unavailable = sessionUnavailable || session?.lifecycle === 'archived';
  const mainAction=()=>{if(composing)return;if(hasContent){send();return;}if(controlTask)void action.run(async()=>{await command(isPaused?'task.resume':'task.pause',{taskId:controlTask.id});});};
  const mainLabel=hasContent?(task?'补充当前任务':'发送消息'):controlTask?(isPaused?'继续任务':'暂停任务'):'发送消息';
  const replyError = surface === 'canvas' ? sessionTasks(snapshot, session?.id).at(-1)?.error || serviceError : undefined;
  return <div className="ai-composer" data-ai-composer data-ai-session-id={session?.id} data-session-unselected={!session||undefined}
    onDragOver={event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault();}}
    onDrop={event=>{if(!event.dataTransfer.files.length)return;event.preventDefault();if(!unavailable)upload(Array.from(event.dataTransfer.files));}}>
    <fieldset disabled={!session} aria-disabled={!session} className="ai-composer-box canvas-composer-surface">
    {!temporary && surface === 'canvas' && task?.interaction && <div className="canvas-composer-interaction"><AiInteractionView task={task} /></div>}
    {snapshot && !snapshot.credentialConfigured && <div className="ai-composer-credential">
      <span className="ai-muted">API 密钥尚未配置。</span>
      <button type="button" className="ai-button" onClick={openSettings}>前往配置</button>
    </div>}
    {session?.lifecycle === 'archived' && <p className="px-4 pt-2 ai-muted">此会话已归档，当前仅可查看历史。</p>}
    {uploadAction.busy && <p className="px-4 pt-2 ai-muted">正在解析附件，解析完成后即可发送（可以先继续输入）。</p>}
    {session&&displayedGroups.length>0&&<div className="ai-composer-targets"><AiTargetRefs refs={selected} groups={displayedGroups} availableRefs={availableRefs} canvasId={canvasId} pending
      onLocate={refs => { useAiStore.getState().setView('canvas'); requestCanvasSelection(canvasId, refs); }}
      removeDisabled={unavailable} onRemoveGroup={groupId=>removeInputGroup(draftId,groupId)}/>
      {!!missingRefCount&&<p role="status" className="ai-muted">有 {missingRefCount} 个对象已不在当前画布中，发送时将忽略这些对象。</p>}</div>}
    <textarea ref={input} rows={2} value={session?draft.text:''} disabled={!session || action.busy || session?.lifecycle === 'archived'}
      onChange={(event) => {
        const val = event.target.value;
        setDraft(draftId, { text: val, pendingMessageId: undefined });
        const match = !minimal ? /(?:^|\s)@([^\s@]{0,60})$/.exec(val) : null;
        setMentionQuery(match ? match[1] : null);
      }}
      onPaste={event=>{const files=Array.from(event.clipboardData.files).filter(f=>f.type.startsWith('image/'));if(files.length){event.preventDefault();if(!unavailable)upload(files);}}}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
      onKeyDown={(event) => {
        if (mentionQuery !== null && event.key === 'Escape') { event.preventDefault(); setMentionQuery(null); return; }
        if (mentionQuery !== null && mentionMatches.length && event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault(); pickMentionSource(mentionMatches[0]); return;
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing && event.keyCode !== 229) { event.preventDefault(); if (!unavailable && hasContent) send(); }
      }}
      placeholder={!session?'请先在会话视图中选择会话…':task ? '补充要求或询问进展，将继续当前任务…' : session?.mode === 'temporary' ? '输入临时问题…' : '输入问题，或输入 @ 引用画布资料…'}
      className="w-full resize-none bg-transparent px-4 pt-2.5 pb-1.5 text-[14px] leading-6 text-slate-200 placeholder:text-slate-500 outline-none new-scroll max-h-48" aria-label="消息" data-ai-input />
    {mentionQuery !== null && mentionMatches.length > 0 && (
      <div className="mx-3 mb-2 rounded-lg border border-slate-700/80 bg-slate-900/95 p-1 shadow-lg" role="listbox" aria-label="画布资料补全">
        {mentionMatches.map(source => (
          <button
            key={source.id}
            type="button"
            onClick={() => pickMentionSource(source)}
            className="flex w-full items-center justify-between gap-2 rounded px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-800"
          >
            <span className="truncate font-medium">@{source.name}</span>
            <span className="shrink-0 text-[10px] text-slate-400">{source.folderPath !== '/' ? source.folderPath : source.format}</span>
          </button>
        ))}
      </div>
    )}
    {!minimal && draft.text.length > 20000 && <div className="ai-row px-4 pb-2"><span className="ai-muted">长文本可作为文档按需读取，再输入处理要求。</span><button className="ai-button" disabled={uploadAction.busy} data-ai-paste-as-document onClick={() => void uploadAction.run(() => trackDraftAction(async () => {
      const currentSession = await ensureSession();
      const problem=attachmentBatchError([...artifacts,{size:new Blob([draft.text]).size}],attachmentLimits(snapshot??undefined),currentSession);if(problem)throw new Error(problem);
      const artifact = await uploadSourceStream(currentSession.id, new File([draft.text], `粘贴文档-${new Date().toLocaleDateString('zh-CN').replace(/\//g, '-')}.txt`, { type: 'text/plain' }));
      setDraft(currentSession.id, { text: '', pendingMessageId: undefined, artifactIds: [...draft.artifactIds, artifact.id] });
      setNotice('全文已保存为附件，请输入希望如何处理它。');
    }))}>全文转为附件</button></div>}
    {!!draft.progressSelection?.length && <div className="ai-row px-4 pb-2" data-ai-attached-progress>
      <span className="ai-chip">已携带 {draft.progressSelection.length} 个任务的选中进度（发送时补齐完整步骤）
        <button aria-label="移除携带的任务进度" onClick={()=>setDraft(draftId,{progressSelection:[]})}><X size={11}/></button></span>
    </div>}
    {artifacts.length > 0 && <div className="ai-row px-4 pb-2">
      {artifacts.map(artifact=><AiAttachmentChip key={artifact.id} artifact={artifact} sessionId={session!.id} disabled={unavailable}
        onRemove={()=>setDraft(draftId,{artifactIds:draft.artifactIds.filter(id=>id!==artifact.id),artifactBindings:(draft.artifactBindings??[]).filter(b=>b.id!==artifact.id),pendingMessageId:undefined})}/>)}
    </div>}
    <div className="ai-composer-toolbar">
      <div className="ai-composer-left-tools">
      {!temporary && <AiSessionBar canvasId={canvasId} />}
      </div>
      <input ref={file} type="file" accept={minimal?'.png,.jpg,.jpeg,.webp,.gif':'.txt,.md,.markdown,.json,.csv,.html,.htm,.pdf,.docx,.xlsx,.pptx,.epub,.png,.jpg,.jpeg,.webp,.gif,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.cpp,.sql,.yaml,.yml,.toml,.xml,.css,.log,.tsv'} multiple hidden aria-label={minimal?'上传图片':'上传附件'} onChange={(event) => { const selectedFiles = Array.from(event.target.files ?? []); event.target.value = ''; upload(selectedFiles); }} />
      <div className="ai-composer-send-tools">
        <div ref={menuHost} className="ai-composer-tools ai-composer-files">
          <button type="button" className="ai-composer-tool ai-composer-icon" title={minimal?'图片':'文件'} aria-label={minimal?'图片':'文件'} aria-expanded={menu === 'files'} data-ai-files-button onClick={() => setMenu(menu === 'files' ? undefined : 'files')}><Paperclip size={15} aria-hidden="true" /></button>
          {menu === 'files' && <div className="ai-composer-menu" data-ai-files-menu>
            <button type="button" className="ai-button" aria-label={minimal?'添加图片':'添加附件'} disabled={uploadAction.busy} onClick={() => { setMenu(undefined); file.current?.click(); }}>{minimal?'上传图片':'上传附件'}</button>
            {!minimal && <button type="button" className="ai-button" onClick={() => { setMenu(undefined); setLibraryOpen(true); }}>打开画布资料架 ({libraryCount})</button>}
            {minimal&&<p className="ai-muted">仅支持 PNG、JPEG、WebP、GIF 图片，也可拖放或粘贴图片。</p>}
          </div>}
        </div>
        {!minimal&&<button type="button" className="ai-composer-tool ai-composer-icon" title="画布资料架" aria-label="画布资料架" disabled={!session} data-ai-source-library-button onClick={() => setLibraryOpen(true)}><FolderOpen size={15} aria-hidden="true" /></button>}
        {!minimal&&<button type="button" className="ai-composer-tool ai-composer-icon" title="会话笔记" aria-label="会话笔记" disabled={sessionUnavailable} data-ai-notes-button onClick={() => void action.run(async () => { await ensureSession(); setWorkspaceOpen(true); })}><BookOpen size={15} aria-hidden="true" /></button>}
        {!temporary && <AiCreateChildButton canvasId={canvasId} />}
        {snapshot && <AiModelPicker provider={snapshot.provider} value={modelSelection} onChange={selection => setDraft(draftId, { modelSelection: selection })} />}
        {canSearchWeb && <button type="button" className="ai-composer-tool ai-composer-icon" title={webSearch ? '联网搜索：已开启' : '联网搜索：已关闭'}
          aria-label="联网搜索" aria-pressed={webSearch} data-active={webSearch} data-ai-web-toggle disabled={unavailable}
          onClick={() => setDraft(draftId, { webSearch: !webSearch })}><Globe size={15} aria-hidden="true" /></button>}
        <button type="button" className="ai-composer-send" aria-label={mainLabel} title={action.busy?'正在提交…':mainLabel} disabled={unavailable||composing||(!hasContent&&!controlTask)} data-ai-send data-ai-control={hasContent?'send':controlTask?(isPaused?'resume':'pause'):'send'} onClick={mainAction}>{hasContent||!controlTask?<ArrowUp size={19}/>:isPaused?<Play size={17}/>:<Square size={15}/>}</button>
      </div>
    </div>
    {notice && <span role="status" className="sr-only">{notice}</span>}
    {(action.error || uploadAction.error || replyError) && <div className="px-3 pb-2"><AiError text={action.error || uploadAction.error || replyError} /></div>}
    {session && <AiArtifactJobs session={session} />}
    </fieldset>
    {workspaceOpen && session && <AiWorkspacePanel session={session} onClose={() => setWorkspaceOpen(false)} />}
    {libraryOpen && session && <AiSourceLibraryPanel session={session} onClose={() => setLibraryOpen(false)} />}
  </div>;
}
