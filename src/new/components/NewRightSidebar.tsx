import { FilePlus, MoreHorizontal, Upload } from 'lucide-react';
import { SidebarToggle } from './SidebarToggle';
import { DocumentMeta } from '@/types/document';
import { useNewUiStore, beginSidebarResize } from '../newUiStore';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { SearchField, SearchHighlight, type SidebarSearchKind, type SidebarSearchValues } from './SearchField';
import { searchContains } from '../graphSearch';
import { DirectoryTab, ReviewTab } from './NewDirectoryDock';
import { GraphNameLabel } from './GraphPathLabel';
import { NewTreeIcon } from './NewTreeIcon';
import { useAiStore } from '@/ai/client';
import { AiError, downloadJson, useAction } from '@/ai/ui/common';
import { modeOf, MODE_LABELS } from '@/v3/design';
import type { CanvasMode } from '@/v3/types';
import { GraphContextMenu } from './GraphContextMenu';

interface NewRightSidebarProps {
  documents: DocumentMeta[];
  /** 当前正在画布上渲染的文档 id（可能多个） */
  activeDocumentIds: ReadonlySet<string>;
  canvasMode: CanvasMode;
  isDraftCanvas: boolean;
  /** 点击：在画布上加入 / 移出该文档 */
  onAddDocument: (documentId: string) => void;
  onRemoveDocument?: (documentId: string) => void;
  onCreateDocument: () => void;
  onRenameDocument: (document: DocumentMeta) => void;
  onDeleteDocument: (document: DocumentMeta) => void;
  directoryPanel: ReactNode;
  reviewPanel: ReactNode;
  canvasId: string;
  searches: SidebarSearchValues;
  onSearchChange: (kind: SidebarSearchKind, value: string) => void;
  onSearchEnter: (kind: SidebarSearchKind) => void;
}

/* ============================================================
 * 右侧边栏（图文档栏）—— 可折叠 · 可拖拽调宽 · 玻璃面板
 *
 * 列表排序：
 *   基准顺序 = 按修改时间倒序（最新的在最上面）
 *   画布上的文档整体**置顶**，置顶组内部同样按修改时间倒序
 *
 *   关键：置顶只是**显示层的重排**，不修改底层数组、也不改 updatedAt。
 *   所以文档从画布移出后，会自然落回它按时间该在的位置，
 *   整个列表的顺序不会被打乱。
 * ============================================================ */

export function NewRightSidebar({
  documents,
  activeDocumentIds,
  canvasMode,
  isDraftCanvas,
  onAddDocument,
  onRemoveDocument,
  onCreateDocument,
  onRenameDocument,
  onDeleteDocument,
  directoryPanel,
  reviewPanel,
  canvasId,
  searches, onSearchChange, onSearchEnter,
}: NewRightSidebarProps) {
  const isOpen = useNewUiStore((state) => state.isRightSidebarOpen);
  const toggle = useNewUiStore((state) => state.toggleRightSidebar);
  const width = useNewUiStore((state) => state.rightWidth);
  const isResizing = useNewUiStore((state) => state.isResizing);
  const placement = useNewUiStore(s => s.directoryPlacement), tab = useNewUiStore(s => s.rightPanelTab);
  const drag = useNewUiStore(s => s.directoryDrag);
  const reviewPlacement = useNewUiStore(s => s.reviewPlacement), reviewDrag = useNewUiStore(s => s.reviewDrag);
  const showDirectory = placement === 'right' && tab === 'directory' && !drag;
  const showReview = reviewPlacement === 'right' && tab === 'review' && !reviewDrag;
  const showDocuments = !showDirectory && !showReview;
  const searchKind: SidebarSearchKind = showDirectory ? 'directory' : showReview ? 'review' : 'documents';
  const query = searches[searchKind], setQuery = (value: string) => onSearchChange(searchKind, value);
  const searchLabel = showDirectory ? '搜索节点、子图…' : showReview ? '搜索待审核提交' : '搜索图文档';
  const file = useRef<HTMLInputElement>(null), action = useAction();
  const [notice, setNotice] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number; document: DocumentMeta; trigger?: HTMLButtonElement }>();
  const exportDocument = (doc: DocumentMeta) => void action.run(async () => {
    setNotice('');
    const result = await useAiStore.getState().command('document.export', { documentId: doc.documentId });
    const name = doc.documentName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 100) || '图文档';
    downloadJson(result, name + '.tuji-document.json');
    setNotice(`已导出“${doc.documentName}”及其内部嵌套内容。`);
  });
  const importDocument = (selected: File) => void action.run(async () => {
    setNotice('');
    if (selected.size > 120 * 1024 * 1024) throw new Error('图文档文件不能超过 120 MiB');
    let bundle: unknown;
    try { bundle = JSON.parse(await selected.text()); } catch { throw new Error('文件不是有效的 JSON 图文档，请重新选择'); }
    const result = await useAiStore.getState().command<{ name: string; mode: CanvasMode; downgradedNestedCount: number }>('document.import', { package: bundle });
    const current = useAiStore.getState().snapshot?.graph?.canvases.find(canvas => canvas.canvasId === canvasId);
    setNotice(`已将“${result.name}”作为独立副本导入图文档库${result.downgradedNestedCount > 0 ? `（其中 ${result.downgradedNestedCount} 个旧版嵌套图文档已转为普通子图）` : ''}。`
      + (current && !current.isDraft && modeOf(current) !== result.mode ? `可在${MODE_LABELS[result.mode]}画布引入，或在空白临时画布预览。` : '可从列表加入画布。'));
  });

  const byDate = useMemo(() => [...documents].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), [documents]);
  const documentQuery = searches.documents.trim();
  const { ordered, pinnedCount } = useMemo(() => {
    const pinned: DocumentMeta[] = [], rest: DocumentMeta[] = [];
    for (const doc of byDate) {
      if (documentQuery && !searchContains(documentQuery, doc.documentName, doc.description)) continue;
      (activeDocumentIds.has(doc.documentId) ? pinned : rest).push(doc);
    }
    return { ordered: [...pinned, ...rest], pinnedCount: pinned.length };
  }, [byDate, activeDocumentIds, documentQuery]);

  return (
    <aside
      data-sidebar="right"
      aria-hidden={!isOpen}
      style={{ width: isOpen ? width : 0 }}
      className={`relative z-10 shrink-0 h-full overflow-hidden ${
        isResizing ? '' : 'transition-[width] duration-300 ease-in-out'
      }`}
    >
      {/* 拖拽调宽的把手：贴在内侧（左）边缘 */}
      {isOpen && (
        <div
          onPointerDown={(event) => beginSidebarResize('right', event)}
          title="拖拽调整宽度"
          className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize bg-transparent hover:bg-blue-400/40 active:bg-blue-400/60 transition-colors"
        />
      )}

      {/* 半透明压暗与背景模糊；节点和边仍在侧栏后方连续绘制。 */}
      <div
        style={{ width }}
        className={`relative isolate h-full flex flex-col space-sidebar border-l transition-[visibility] ${
          isOpen ? 'visible delay-0' : 'invisible delay-300'
        }`}
      >
        <div className="library-navigation-row">
        <div className="library-tabs new-scroll" data-sidebar-tabs role="group" aria-label="右侧栏内容">
            <button type="button" data-document-tab aria-pressed={showDocuments} onClick={() => useNewUiStore.getState().setRightPanelTab('documents')}
              className="library-tab">图文档</button>
            {placement === 'right' && <DirectoryTab source="right" active={showDirectory} onClick={() => useNewUiStore.getState().setRightPanelTab('directory')} />}
            {reviewPlacement === 'right' && <ReviewTab canvasId={canvasId} source="right" active={showReview} onClick={() => useNewUiStore.getState().setRightPanelTab('review')} />}
        </div>
          <SidebarToggle side="right" expanded onClick={toggle} label="折叠右侧栏" />
        </div>
        <div className="library-search-row">
          <SearchField label={searchLabel} value={query} onChange={setQuery} onKeyDown={event => {
            if (event.key === 'Escape') setQuery('');
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) onSearchEnter(searchKind);
          }} />
        </div>
        {showDirectory || showReview ? <div className="flex-1 min-h-0 flex flex-col">{showDirectory ? directoryPanel : reviewPanel}</div> : <div data-document-library className="flex-1 min-h-0 flex flex-col">
          <div className="library-tools">
            <span className="text-[11px] text-slate-400">{documentQuery ? `匹配 ${ordered.length} / ${documents.length}` : `${documents.length} 个图文档`}</span>
            <div className="flex items-center">
            <button type="button" title="导入图文档" aria-label="导入图文档" data-document-import disabled={action.busy} onClick={() => file.current?.click()}
              className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-slate-400 hover:bg-white/5 hover:text-blue-300 disabled:opacity-40">
              <Upload size={15} />导入
            </button>
            <button type="button" title="新建图文档" aria-label="新建图文档" onClick={onCreateDocument}
              className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-slate-400 hover:bg-white/5 hover:text-blue-300 transition-colors">
              <FilePlus size={15} />新建
            </button>
            </div>
          </div>
          <input ref={file} type="file" hidden accept="application/json,.json" aria-label="选择图文档文件" onChange={event => {
            const selected = event.target.files?.[0]; event.target.value = ''; if (selected) importDocument(selected);
          }} />
          {(notice || action.error || action.busy) && <div className="px-3 pb-2 text-xs leading-5">
            <AiError text={action.error} />{action.busy ? <p role="status">正在处理图文档…</p> : notice && <p role="status" className="text-slate-300">{notice}</p>}
          </div>}
          <div className="flex-1 min-h-0 overflow-y-auto new-scroll px-2.5 pb-2.5 space-y-2">
          {!ordered.length && <p className="graph-search-empty">{query ? '没有匹配的图文档' : '还没有图文档'}</p>}
          {ordered.map((doc, index) => {
            const isOnCanvas = index < pinnedCount;
            const isFirstUnpinned = pinnedCount > 0 && index === pinnedCount;
            const otherMode = !isDraftCanvas && doc.mode !== canvasMode;
            const instruction = isOnCanvas ? (isDraftCanvas ? '点击移出预览' : '已在画布中')
              : isDraftCanvas ? '点击预览' : otherMode ? `引入需要${MODE_LABELS[doc.mode]}画布` : '点击加入画布';

            return (
              <div key={doc.documentId}>
                {isFirstUnpinned && (
                  <div className="flex items-center gap-2 px-1 pb-2 pt-1.5">
                    <span className="h-px flex-1 bg-white/[0.08]" />
                    <span className="text-[10.5px] text-slate-500">其余图文档</span>
                    <span className="h-px flex-1 bg-white/[0.08]" />
                  </div>
                )}

                <div className="library-document-row">
                  <button
                    data-library-document={doc.documentId}
                    type="button"
                    draggable
                    onClick={() => {
                      if (isOnCanvas && isDraftCanvas) onRemoveDocument?.(doc.documentId);
                      else if (!isOnCanvas) onAddDocument(doc.documentId);
                    }}
                    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setMenu({ x: event.clientX, y: event.clientY, document: doc }); }}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'copy';
                      event.dataTransfer.setData(
                        'application/x-qixue-document',
                        doc.documentId
                      );
                    }}
                    title={`${instruction}，右键可重命名、导出或删除`}
                    className={`group w-full text-left px-2.5 py-2.5 rounded-xl border transition-colors duration-150 ${
                      isOnCanvas
                        ? 'border-[#f1cd86]/25 bg-[#f1cd86]/[0.065]'
                        : 'border-transparent bg-white/[0.02] hover:border-white/[0.08] hover:bg-white/[0.05]'
                    } ${otherMode ? 'opacity-70 hover:opacity-100' : ''}`}
                  >
                    <div className="flex items-start gap-2.5">
                      {/* 图标 */}
                      <div
                        className="new-document-icon"
                        data-active={isOnCanvas}
                      >
                        <NewTreeIcon />
                      </div>

                      {/* 信息 */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <GraphNameLabel id={doc.documentId} name={doc.documentName} kind="document" className="flex-1 text-[13px] font-medium truncate"><SearchHighlight text={doc.documentName} query={query} /></GraphNameLabel>
                          {/* 在画布上的加一个状态点 */}
                          {isOnCanvas && (
                            <span
                              title="正在画布中渲染"
                              className="shrink-0 w-1.5 h-1.5 rounded-full bg-blue-400 shadow-[0_0_6px_rgba(96,165,250,0.9)]"
                            />
                          )}
                        </div>

                        <p className="text-[12px] text-slate-400 truncate mt-0.5" title={doc.description}>
                          {doc.description}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-2 mt-1.5 text-[10.5px] text-slate-400/85 tabular-nums">
                          <span className="text-slate-400">{MODE_LABELS[doc.mode]}</span>
                          <span>· {doc.stats.nodeCount} 节点</span>
                          <span>{doc.stats.edgeCount} 边</span>
                          <span className="ml-auto text-slate-500">
                            {new Date(doc.updatedAt).toLocaleDateString('zh-CN')}
                          </span>
                        </div>
                      </div>
                    </div>
                  </button>
                  <button type="button" className="library-document-menu" title="更多图文档操作"
                    aria-label={`${doc.documentName}的更多操作`} aria-haspopup="menu" aria-expanded={menu?.document.documentId === doc.documentId}
                    onClick={event => {
                      const trigger = event.currentTarget, rect = trigger.getBoundingClientRect();
                      setMenu(current => current?.trigger === trigger ? undefined : { x: rect.left, y: rect.bottom, document: doc, trigger });
                    }}>
                    <MoreHorizontal size={16} aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
          </div>
        </div>}
      </div>
      {menu && <GraphContextMenu position={menu} trigger={menu.trigger} onClose={() => setMenu(undefined)} items={[
        { key: 'renameDocument', label: '重命名图文档', disabled: action.busy, run: () => onRenameDocument(menu.document) },
        { key: 'exportDocument', label: '导出图文档', disabled: action.busy, run: () => exportDocument(menu.document) },
        { key: 'deleteLibraryDocument', label: '删除图文档…', danger: true, disabled: action.busy, run: () => onDeleteDocument(menu.document) },
      ]} />}
    </aside>
  );
}
