import { createPortal } from 'react-dom';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Eye, FolderOpen, Plus, RefreshCw, Search, Trash2, Upload, X } from 'lucide-react';
import { getDraft, uploadSourceStream, useAiStore } from '../client';
import type { Session } from '../domain';
import { canPromoteTemporaryArtifact, sharedLibrarySources, workspaceTemporarySources, type CanvasSource } from '../sources';
import { AiError, useAction } from './common';
import { AiSourcePreviewModal, type SourcePreviewTarget } from './AiSourcePreviewModal';

const STATUS_LABELS: Record<CanvasSource['status'], { label: string; cls: string }> = {
  stored: { label: '已上传', cls: 'bg-slate-700 text-slate-200' },
  parsing: { label: '解析中…', cls: 'bg-sky-500/20 text-sky-300' },
  ready: { label: '就绪', cls: 'bg-emerald-500/15 text-emerald-300' },
  partial: { label: '部分解析', cls: 'bg-amber-500/20 text-amber-300' },
  failed: { label: '失败', cls: 'bg-rose-500/20 text-rose-300' },
  deleted: { label: '已删除', cls: 'bg-slate-800 text-slate-500' },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AiSourceLibraryPanel({
  session,
  onClose,
}: {
  session: Session;
  onClose: () => void;
}) {
  const snapshot = useAiStore(s => s.snapshot);
  const command = useAiStore(s => s.command);
  const setDraft = useAiStore(s => s.setDraft);
  const draft = useAiStore(s => s.draftsBySession[session.id]) ?? getDraft(session.id);
  const action = useAction();
  const [query, setQuery] = useState('');
  const [selectedFolder, setSelectedFolder] = useState<string>('__all__');
  const [previewTarget, setPreviewTarget] = useState<SourcePreviewTarget | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !previewTarget) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, previewTarget]);

  const workspace = useMemo(
    () => snapshot?.workspaces.find(w => w.id === session.workspaceId),
    [snapshot?.workspaces, session.workspaceId],
  );
  const activeDeskIds = useMemo(() => {
    const set = new Set<string>(draft.artifactIds);
    for (const anchor of workspace?.activeSources ?? []) set.add(anchor.sourceId);
    return set;
  }, [draft.artifactIds, workspace?.activeSources]);

  const readOnly = session.mode === 'temporary';
  const sources = useMemo(() => sharedLibrarySources(snapshot?.canvasSources, session.canvasId),
    [snapshot?.canvasSources, session.canvasId]);
  const temporarySources = useMemo(() => workspaceTemporarySources(snapshot?.canvasSources, session),
    [snapshot?.canvasSources, session]);

  const folders = useMemo(() => {
    const set = new Set<string>(['/']);
    for (const s of sources) set.add(s.folderPath || '/');
    return [...set].sort();
  }, [sources]);

  const q = query.trim().toLowerCase();
  const matches = (source: CanvasSource) => !q || [source.name, source.brief, source.folderPath]
    .some(value => value?.toLowerCase().includes(q));
  const filtered = sources.filter(source => (selectedFolder === '__all__' || (source.folderPath || '/') === selectedFolder) && matches(source));
  const filteredTemporary = temporarySources.filter(matches);

  const attachToDraft = (source: CanvasSource) => {
    const current = getDraft(session.id);
    const nextIds = [...new Set([...current.artifactIds, source.id])];
    const nextBindings = [
      ...(current.artifactBindings ?? []).filter(b => b.id !== source.id),
      {
        id: source.id,
        version: source.currentVersion,
        parseGeneration: source.currentParseGeneration,
        versionKey: source.currentVersionKey,
      },
    ];
    setDraft(session.id, { artifactIds: nextIds, artifactBindings: nextBindings, pendingMessageId: undefined });
  };

  const handleUpload = (files: File[]) => void action.run(async () => {
    const folderPath = selectedFolder === '__all__' ? '/' : selectedFolder;
    for (const file of files) {
      await uploadSourceStream(session.id, file, { folderPath });
    }
  });

  const renderSource = (source: CanvasSource) => {
    const statusInfo = STATUS_LABELS[source.status];
    const inDraft = draft.artifactIds.includes(source.id);
    return (
      <div key={source.id} className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-3.5 transition-colors hover:border-white/[0.14] hover:bg-white/[0.04]">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-slate-100" title={source.name}>{source.name}</span>
          <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] uppercase text-slate-400">{source.format}</span>
          <span className={`rounded-md px-1.5 py-0.5 text-[10px] ${statusInfo.cls}`}>{statusInfo.label}</span>
          {activeDeskIds.has(source.id) && <span className="rounded-md bg-[#f1cd86]/15 px-1.5 py-0.5 text-[10px] text-[#f3d390]">桌面活跃</span>}
          {source.temporary && <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200">临时</span>}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500 tabular-nums">
          <span>{formatBytes(source.size)}</span>
          {source.pages ? <span>{source.pages} 页</span> : null}
          {source.folderPath && source.folderPath !== '/' && <span>{source.folderPath}</span>}
          {source.brief && <span className="truncate text-slate-400">{source.brief}</span>}
        </div>
        {source.error && <p className="mt-1 text-[11px] text-rose-300">{source.error}</p>}
        {source.temporary && <p className="mt-1 text-[11px] text-slate-400">当前为本会话私有临时资料，存入画布库后可在消息中直接发送</p>}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button type="button" onClick={() => attachToDraft(source)} disabled={inDraft || Boolean(source.temporary)}
            className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] text-slate-200 transition-colors hover:border-white/[0.18] hover:bg-white/[0.09] disabled:opacity-45">
            <Plus size={12} /> {inDraft && !source.temporary ? '已在草稿中' : '加入本条消息'}
          </button>
          <button type="button"
            onClick={() => setPreviewTarget({ sourceId: source.id, name: source.name, version: source.currentVersion, versionKey: source.currentVersionKey })}
            className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] text-slate-300 transition-colors hover:border-white/[0.18] hover:bg-white/[0.09] hover:text-white">
            <Eye size={12} /> 预览
          </button>
          {!readOnly && !source.temporary && (source.status === 'failed' || source.status === 'partial') && (
            <button type="button" disabled={action.busy}
              onClick={() => void action.run(() => command('source.retry', { sessionId: session.id, sourceId: source.id }))}
              className="flex items-center gap-1 rounded-lg border border-amber-400/25 bg-amber-500/12 px-2.5 py-1 text-[11px] text-amber-200 transition-colors hover:bg-amber-500/22">
              <RefreshCw size={12} /> 重试解析
            </button>
          )}
          {!readOnly && canPromoteTemporaryArtifact(snapshot, session, source) && (
            <button type="button" disabled={action.busy}
              onClick={() => void action.run(() => command('source.promoteTemporary', { sessionId: session.id, sourceId: source.id }))}
              className="flex items-center gap-1 rounded-lg border border-sky-400/25 bg-sky-500/12 px-2.5 py-1 text-[11px] text-sky-200 transition-colors hover:bg-sky-500/22">
              <ArrowUpRight size={12} /> 存入画布库
            </button>
          )}
          {!readOnly && !source.temporary && (
            <button type="button" disabled={action.busy}
              onClick={() => void action.run(() => command('source.delete', { sessionId: session.id, sourceId: source.id }))}
              className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 transition-colors hover:bg-rose-500/15 hover:text-rose-300">
              <Trash2 size={12} /> 删除
            </button>
          )}
        </div>
      </div>
    );
  };

  return createPortal(
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="画布资料架"
        className="ai-source-library-backdrop fixed inset-0 z-[220] flex justify-end bg-[#03060e]/65 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          className="flex h-full w-full max-w-lg flex-col border-l border-[var(--space-border)] bg-[#0b1322]/96 text-[var(--space-text)] shadow-2xl backdrop-blur-xl"
          onClick={e => e.stopPropagation()}
        >
          <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--space-divider)] bg-[#0d1627]/80 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <FolderOpen size={17} className="shrink-0 text-[#d7bc84]" />
              <h2 className="truncate text-sm font-semibold tracking-wide">画布资料架</h2>
              <span className="shrink-0 rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] text-slate-400 tabular-nums">{sources.length + temporarySources.length}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {!readOnly && <>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                accept=".txt,.md,.markdown,.json,.csv,.html,.htm,.pdf,.docx,.xlsx,.pptx,.epub,.png,.jpg,.jpeg,.webp,.gif,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.cpp,.sql,.yaml,.yml,.toml,.xml,.css,.log,.tsv"
                onChange={e => {
                  const list = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  if (list.length) handleUpload(list);
                }}
              />
              <button
                type="button"
                disabled={action.busy}
                onClick={() => fileInput.current?.click()}
                className="ai-button ai-button-primary !py-1.5 !px-3"
              >
                <Upload size={13} /> 上传资料
              </button>
              </>}
              <button type="button" aria-label="关闭画布资料架" onClick={onClose} className="ai-icon-button">
                <X size={16} />
              </button>
            </div>
          </header>

          <div className="space-y-2.5 border-b border-[var(--space-divider)] px-5 py-3">
            {readOnly && <p className="text-xs leading-relaxed text-slate-400">临时会话仅可浏览与引用当前画布资料；通过输入框上传的附件为临时文件，未转存的临时附件会在关闭会话后自动清理。</p>}
            <div className="graph-search-field">
              <Search size={14} />
              <input
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="筛选文件名、目录或简介…"
              />
            </div>
            {folders.length > 1 && (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedFolder('__all__')}
                  className={`rounded-md px-2.5 py-1 text-[11px] transition-colors ${selectedFolder === '__all__' ? 'bg-[#f1cd86]/15 text-[#f3d390] ring-1 ring-inset ring-[#f1cd86]/30' : 'bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-200'}`}
                >全部</button>
                {folders.map(folder => (
                  <button
                    key={folder}
                    type="button"
                    onClick={() => setSelectedFolder(folder)}
                    className={`rounded-md px-2.5 py-1 text-[11px] transition-colors ${selectedFolder === folder ? 'bg-[#f1cd86]/15 text-[#f3d390] ring-1 ring-inset ring-[#f1cd86]/30' : 'bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-200'}`}
                  >{folder}</button>
                ))}
              </div>
            )}
            <AiError text={action.error} />
          </div>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4 new-scroll">
            {filtered.length ? filtered.map(renderSource) : (
              <p className="py-10 text-center text-xs text-slate-500">
                {q || sources.length ? '没有符合筛选条件的共享资料。'
                  : readOnly ? '当前画布暂无共享资料。可在正式会话中上传，或将临时会话附件手动存入画布库。'
                    : '当前画布暂无共享资料。拖放文件到输入框或点击右上角上传，同画布所有会话均可按需查阅。'}
              </p>
            )}
            {filteredTemporary.length > 0 && (
              <section className="space-y-2 border-t border-slate-800 pt-3" aria-labelledby="ai-library-temporary">
                <h3 id="ai-library-temporary" className="text-xs font-semibold text-slate-300">待转存的临时资料</h3>
                {filteredTemporary.map(renderSource)}
              </section>
            )}
          </div>
        </div>
      </div>
      {previewTarget && (
        <AiSourcePreviewModal sessionId={session.id} target={previewTarget} onClose={() => setPreviewTarget(null)} />
      )}
    </>,
    document.body,
  );
}
