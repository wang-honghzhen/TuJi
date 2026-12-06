import { createPortal } from 'react-dom';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Eye, FolderOpen, Plus, RefreshCw, Search, Trash2, Upload, X } from 'lucide-react';
import { getDraft, uploadSourceStream, useAiStore } from '../client';
import type { Session } from '../domain';
import type { CanvasSource } from '../sources';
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

  const sources = useMemo(() => {
    const list = (snapshot?.canvasSources ?? []).filter(source => {
      if (source.lifecycle === 'deleted' || source.status === 'deleted') return false;
      if (source.canvasId !== session.canvasId) return false;
      if (source.temporary && source.workspaceId !== session.workspaceId) return false;
      return true;
    });
    return list;
  }, [snapshot?.canvasSources, session.canvasId, session.workspaceId]);

  const folders = useMemo(() => {
    const set = new Set<string>(['/']);
    for (const s of sources) set.add(s.folderPath || '/');
    return [...set].sort();
  }, [sources]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sources.filter(s => {
      if (selectedFolder !== '__all__' && (s.folderPath || '/') !== selectedFolder) return false;
      if (!q) return true;
      return s.name.toLowerCase().includes(q)
        || (s.brief ?? '').toLowerCase().includes(q)
        || (s.folderPath ?? '').toLowerCase().includes(q);
    });
  }, [sources, selectedFolder, query]);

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

  return createPortal(
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="画布资料架"
        className="fixed inset-0 z-[100] flex justify-end bg-black/50"
        onClick={onClose}
      >
        <div
          className="flex h-full w-full max-w-lg flex-col border-l border-slate-700/80 bg-slate-900 text-slate-100 shadow-2xl"
          onClick={e => e.stopPropagation()}
        >
          <header className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
            <div className="flex items-center gap-2">
              <FolderOpen size={17} className="text-sky-400" />
              <h2 className="text-sm font-semibold">画布资料架</h2>
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-slate-400">{sources.length}</span>
            </div>
            <div className="flex items-center gap-2">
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
                className="flex items-center gap-1 rounded bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                <Upload size={13} /> 上传资料
              </button>
              <button type="button" aria-label="关闭画布资料架" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white">
                <X size={16} />
              </button>
            </div>
          </header>

          <div className="space-y-2 border-b border-slate-800 px-4 py-2.5">
            <div className="flex items-center gap-2 rounded border border-slate-700/80 bg-slate-950/60 px-2.5 py-1.5">
              <Search size={14} className="text-slate-500" />
              <input
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="筛选文件名、目录或简介…"
                className="w-full bg-transparent text-xs text-slate-200 placeholder:text-slate-500 outline-none"
              />
            </div>
            {folders.length > 1 && (
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => setSelectedFolder('__all__')}
                  className={`rounded px-2 py-0.5 text-[11px] ${selectedFolder === '__all__' ? 'bg-sky-500/20 text-sky-200' : 'bg-slate-800 text-slate-400 hover:text-slate-200'}`}
                >全部</button>
                {folders.map(folder => (
                  <button
                    key={folder}
                    type="button"
                    onClick={() => setSelectedFolder(folder)}
                    className={`rounded px-2 py-0.5 text-[11px] ${selectedFolder === folder ? 'bg-sky-500/20 text-sky-200' : 'bg-slate-800 text-slate-400 hover:text-slate-200'}`}
                  >{folder}</button>
                ))}
              </div>
            )}
            <AiError text={action.error} />
          </div>

          <div className="flex-1 space-y-2 overflow-y-auto p-3 new-scroll">
            {filtered.length === 0 ? (
              <p className="py-10 text-center text-xs text-slate-500">
                当前画布暂无资料。拖放文件到输入框或点击右上角上传，同画布所有会话均可按需查阅。
              </p>
            ) : (
              filtered.map(source => {
                const statusInfo = STATUS_LABELS[source.status] ?? STATUS_LABELS.ready;
                const isOnDesk = activeDeskIds.has(source.id);
                const inDraft = draft.artifactIds.includes(source.id);
                return (
                  <div key={source.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-slate-100" title={source.name}>{source.name}</span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase text-slate-400">{source.format}</span>
                          <span className={`rounded px-1.5 py-0.5 text-[10px] ${statusInfo.cls}`}>{statusInfo.label}</span>
                          {isOnDesk && <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-200">桌面活跃</span>}
                          {source.temporary && <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">临时</span>}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                          <span>{formatBytes(source.size)}</span>
                          {source.pages ? <span>{source.pages} 页</span> : null}
                          {source.folderPath && source.folderPath !== '/' && <span>{source.folderPath}</span>}
                          {source.brief && <span className="truncate text-slate-400">{source.brief}</span>}
                        </div>
                        {source.error && <p className="mt-1 text-[11px] text-rose-400">{source.error}</p>}
                      </div>
                    </div>
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => attachToDraft(source)}
                        disabled={inDraft}
                        className="flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                      >
                        <Plus size={12} /> {inDraft ? '已在草稿中' : '加入本条消息'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewTarget({ sourceId: source.id, name: source.name, version: source.currentVersion, versionKey: source.currentVersionKey })}
                        className="flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
                      >
                        <Eye size={12} /> 预览
                      </button>
                      {(source.status === 'failed' || source.status === 'partial') && (
                        <button
                          type="button"
                          disabled={action.busy}
                          onClick={() => void action.run(() => command('source.retry', { sessionId: session.id, sourceId: source.id }))}
                          className="flex items-center gap-1 rounded bg-amber-500/15 px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-500/25"
                        >
                          <RefreshCw size={12} /> 重试解析
                        </button>
                      )}
                      {source.temporary && (
                        <button
                          type="button"
                          disabled={action.busy}
                          onClick={() => void action.run(() => command('source.promoteTemporary', { sessionId: session.id, sourceId: source.id }))}
                          className="flex items-center gap-1 rounded bg-sky-500/15 px-2 py-1 text-[11px] text-sky-200 hover:bg-sky-500/25"
                        >
                          <ArrowUpRight size={12} /> 存入画布库
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={action.busy}
                        onClick={() => void action.run(() => command('source.delete', { sessionId: session.id, sourceId: source.id }))}
                        className="ml-auto flex items-center gap-1 rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 size={12} /> 删除
                      </button>
                    </div>
                  </div>
                );
              })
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
