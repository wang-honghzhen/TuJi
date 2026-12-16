import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, FileText, Image as ImageIcon, Layers, Table2, X } from 'lucide-react';
import { useAiStore } from '../client';
import type { ArtifactChunk } from '../domain';
import { canPromoteTemporaryArtifact, type CanvasSource, type SourceOutline, type SourceOutlineNode, type SourceTableSchema, type SourceVersionRecord } from '../sources';
import { AiError, useAction } from './common';

export interface SourcePreviewTarget {
  sourceId: string;
  name?: string;
  version?: number;
  versionKey?: string;
  page?: number;
  start?: number;
  end?: number;
  sectionId?: string;
}

interface PreviewResponse {
  source: CanvasSource | null;
  version: SourceVersionRecord | null;
  outline: SourceOutline | null;
  tables: SourceTableSchema[];
  totalChunks: number;
  excerpt: { chunks: ArtifactChunk[]; start?: number; end?: number; page?: number; sectionId?: string } | null;
  imageDataUrl?: string;
}

function renderHighlightedChunk(chunk: ArtifactChunk, hlStart?: number, hlEnd?: number) {
  if (hlStart === undefined || hlEnd === undefined || hlEnd <= chunk.start || hlStart >= chunk.end) {
    return chunk.text;
  }
  const relStart = Math.max(0, hlStart - chunk.start);
  const relEnd = Math.min(chunk.text.length, hlEnd - chunk.start);
  return (
    <>
      {chunk.text.slice(0, relStart)}
      <mark className="rounded bg-amber-400/30 px-0.5 text-amber-100">{chunk.text.slice(relStart, relEnd)}</mark>
      {chunk.text.slice(relEnd)}
    </>
  );
}

function OutlineBranch({
  nodes,
  activeSectionId,
  onSelect,
}: {
  nodes: SourceOutlineNode[];
  activeSectionId?: string;
  onSelect: (node: SourceOutlineNode) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {nodes.map(node => (
        <li key={node.sectionId}>
          <button
            type="button"
            onClick={() => onSelect(node)}
            className={`w-full truncate rounded px-2 py-1 text-left text-xs transition ${
              activeSectionId === node.sectionId
                ? 'bg-sky-500/20 text-sky-200'
                : 'text-slate-300 hover:bg-slate-800'
            }`}
            style={{ paddingLeft: `${Math.min(4, Math.max(0, node.level - 1)) * 12 + 8}px` }}
            title={node.title}
          >
            <span>{node.title}</span>
            {node.startPage ? <span className="ml-1 text-[10px] text-slate-500">p.{node.startPage}</span> : null}
          </button>
          {node.children?.length ? (
            <OutlineBranch nodes={node.children} activeSectionId={activeSectionId} onSelect={onSelect} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function AiSourcePreviewModal({
  sessionId,
  target,
  onClose,
}: {
  sessionId: string;
  target: SourcePreviewTarget;
  onClose: () => void;
}) {
  const command = useAiStore(s => s.command);
  const [data, setData] = useState<PreviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState<number | undefined>(target.page);
  const [sectionId, setSectionId] = useState<string | undefined>(target.sectionId);
  const [viewMode, setViewMode] = useState<'text' | 'image'>(target.page ? 'image' : 'text');
  const [reload, setReload] = useState(0);
  const promotion = useAction();
  const canPromote = useAiStore(s => canPromoteTemporaryArtifact(s.snapshot,
    s.snapshot?.sessions.find(session => session.id === sessionId),
    s.snapshot?.canvasSources?.find(source => source.id === target.sourceId) ?? data?.source));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    void command<PreviewResponse>('source.preview', {
      sessionId,
      sourceId: target.sourceId,
      ...(target.version !== undefined ? { version: target.version } : {}),
      ...(target.versionKey ? { versionKey: target.versionKey } : {}),
      ...(sectionId ? { sectionId } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(target.start !== undefined && target.end !== undefined && !sectionId && page === target.page
        ? { start: target.start, end: target.end } : {}),
    }, { reportError: false }).then(res => {
      if (!alive) return;
      setData(res);
      if (res.version?.format === 'image' || res.source?.format === 'image') setViewMode('image');
      setLoading(false);
    }).catch(err => {
      if (!alive) return;
      setError(err instanceof Error ? err.message : '加载预览失败');
      setLoading(false);
    });
    return () => { alive = false; };
  }, [command, sessionId, target.sourceId, target.version, target.versionKey, target.start, target.end, target.page, page, sectionId, reload]);

  const title = data?.source?.name ?? data?.version?.name ?? target.name ?? '资料预览';
  const format = data?.version?.format ?? data?.source?.format ?? 'text';
  const totalPages = data?.version?.pages ?? data?.source?.pages;
  const isPdf = format === 'pdf';
  const isImage = format === 'image';
  const hasOutline = Boolean(data?.outline?.sections?.length || data?.tables?.length);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`资料预览 ${title}`}
      className="ai-source-preview-backdrop fixed inset-0 z-[235] flex items-center justify-center bg-black/75 p-3 sm:p-6"
      onClick={onClose}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-700/80 bg-slate-900 text-slate-100 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-800 px-3 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {isImage ? <ImageIcon size={16} className="shrink-0 text-sky-400" /> : <FileText size={16} className="shrink-0 text-sky-400" />}
            <span className="truncate font-medium">{title}</span>
            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] uppercase text-slate-400">{format}</span>
            {data?.source?.folderPath && data.source.folderPath !== '/' && (
              <span className="truncate text-xs text-slate-500">{data.source.folderPath}</span>
            )}
            {totalPages ? <span className="text-xs text-slate-400">{totalPages} 页</span> : null}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {isPdf && (
              <div className="flex items-center gap-1 rounded bg-slate-800 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setViewMode('text')}
                  className={`rounded px-2 py-0.5 ${viewMode === 'text' ? 'bg-slate-700 text-white' : 'text-slate-400'}`}
                >文本</button>
                <button
                  type="button"
                  onClick={() => { setViewMode('image'); if (!page) setPage(1); }}
                  className={`rounded px-2 py-0.5 ${viewMode === 'image' ? 'bg-slate-700 text-white' : 'text-slate-400'}`}
                >原页图像</button>
              </div>
            )}
            {canPromote && <button type="button" disabled={promotion.busy}
              className="flex items-center gap-1 whitespace-nowrap rounded bg-sky-500/15 px-2 py-1 text-xs text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
              onClick={() => void promotion.run(async () => {
                await command('source.promoteTemporary', { sessionId, sourceId: target.sourceId }, { reportError: false });
                setData(previous => previous?.source ? { ...previous, source: { ...previous.source, temporary: false } } : previous);
                setReload(value => value + 1);
              })}>
              <ArrowUpRight size={13} /> 存入画布库
            </button>}
            <button type="button" aria-label="关闭资料预览" onClick={onClose} className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row">
          {hasOutline && (
            <aside className="max-h-28 shrink-0 overflow-y-auto border-b border-slate-800 p-3 new-scroll sm:max-h-none sm:w-60 sm:border-b-0 sm:border-r">
              {data?.outline?.sections?.length ? (
                <div className="mb-4">
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                    <Layers size={12} /> 文档大纲
                  </div>
                  <OutlineBranch
                    nodes={data.outline.sections}
                    activeSectionId={sectionId}
                    onSelect={node => {
                      setSectionId(node.sectionId);
                      if (node.startPage) setPage(node.startPage);
                    }}
                  />
                </div>
              ) : null}
              {data?.tables?.length ? (
                <div>
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                    <Table2 size={12} /> 数据表结构
                  </div>
                  <div className="space-y-2 text-xs text-slate-300">
                    {data.tables.map(t => (
                      <div key={t.sheet} className="rounded border border-slate-800 bg-slate-950/50 p-2">
                        <div className="font-medium text-slate-200">{t.sheet}</div>
                        <div className="text-[11px] text-slate-400">{t.rowCount} 行 · {t.columns.length} 列</div>
                        <div className="mt-1 truncate text-[11px] text-slate-500">{t.columns.map(c => c.name).join(', ')}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </aside>
          )}

          <main className="flex-1 overflow-y-auto p-4 new-scroll">
            <AiError text={promotion.error} />
            {loading && <p className="text-sm text-slate-400">正在加载资料预览…</p>}
            {error && <p className="text-sm text-rose-400">{error}</p>}
            {!loading && !error && (
              <>
                {(viewMode === 'image' || isImage) && data?.imageDataUrl ? (
                  <div className="flex flex-col items-center gap-3">
                    {isPdf && totalPages ? (
                      <div className="flex items-center gap-2 text-xs text-slate-300">
                        <button
                          type="button"
                          disabled={(page ?? 1) <= 1}
                          onClick={() => setPage(p => Math.max(1, (p ?? 1) - 1))}
                          className="rounded bg-slate-800 p-1 disabled:opacity-40"
                        ><ChevronLeft size={14} /></button>
                        <span>第 {page ?? 1} / {totalPages} 页</span>
                        <button
                          type="button"
                          disabled={(page ?? 1) >= totalPages}
                          onClick={() => setPage(p => Math.min(totalPages, (p ?? 1) + 1))}
                          className="rounded bg-slate-800 p-1 disabled:opacity-40"
                        ><ChevronRight size={14} /></button>
                      </div>
                    ) : null}
                    <img src={data.imageDataUrl} alt={title} className="max-h-[68vh] max-w-full rounded border border-slate-800 object-contain" />
                  </div>
                ) : (
                  <div className="space-y-3">
                    {data?.outline?.summary && (
                      <p className="rounded bg-slate-800/60 px-3 py-2 text-xs text-slate-300">{data.outline.summary}</p>
                    )}
                    {data?.excerpt?.chunks?.length ? (
                      data.excerpt.chunks.map(chunk => (
                        <article key={chunk.id} className="rounded border border-slate-800 bg-slate-950/60 p-3">
                          <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-500">
                            <span>
                              片段 #{chunk.ordinal}
                              {chunk.page ? ` · 第 ${chunk.page} 页` : ''}
                              {chunk.sectionPath?.length ? ` · ${chunk.sectionPath.join(' / ')}` : ''}
                            </span>
                            {chunk.extraction === 'ocr' && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">OCR 识别（建议对照原页）</span>
                            )}
                          </div>
                          <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed text-slate-200">
                            {renderHighlightedChunk(chunk, data.excerpt?.start, data.excerpt?.end)}
                          </pre>
                        </article>
                      ))
                    ) : (
                      <p className="text-sm text-slate-400">
                        {data?.source?.status === 'stored' || data?.source?.status === 'parsing'
                          ? '资料正在后台解析，稍后自动就绪。'
                          : '该资料暂无可预览的文本片段。'}
                      </p>
                    )}
                  </div>
                )}
              </>
            )}
          </main>
        </div>
      </div>
    </div>,
    document.body,
  );
}
