import { useRef, useState } from 'react';
import { AiError, AiModal, useAction } from '@/ai/ui/common';
import { ApiRequestError, useAiStore } from '@/ai/client';
import { MODE_LABELS } from '@/v3/design';
import { analyzeDocumentDeleteImpact } from '@/v3/structure';
import { listDocumentMeta } from '@/v3/storage';

type DeletionMode = 'keepSubgraphs' | 'purge';

function confirmationFor(documentId: string) {
  const snapshot = useAiStore.getState().snapshot;
  if (snapshot?.graph?.documents[documentId]?.kind !== 'document') return null;
  const document = listDocumentMeta(snapshot.graph).find(item => item.documentId === documentId)!;
  return { document, revision: snapshot.graphRevision, impact: analyzeDocumentDeleteImpact(snapshot.graph, documentId) };
}

export function DocumentDeleteDialog({ documentId, onDelete, onClose }: {
  documentId: string;
  onDelete: (mode: DeletionMode, expectedGraphRevision: number) => Promise<void>;
  onClose: () => void;
}) {
  const [confirmation, setConfirmation] = useState(() => confirmationFor(documentId));
  const [keep, setKeep] = useState(true);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [notice, setNotice] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  const action = useAction();
  const reset = () => { setAcknowledged(false); setConfirmName(''); };
  const mode: DeletionMode = keep && confirmation?.impact.directFormalCanvases.length ? 'keepSubgraphs' : 'purge';
  const needsName = mode === 'purge' && confirmation?.impact.hasAnyExternalImpact;
  const canSubmit = confirmation && acknowledged && (!needsName || confirmName.trim() === confirmation.document.documentName.trim());
  const submit = () => {
    if (!confirmation || !canSubmit) return;
    void action.run(async () => {
      try {
        await onDelete(mode, confirmation.revision);
        onClose();
      } catch (cause) {
        if (!(cause instanceof ApiRequestError) || cause.code !== 'VERSION_CONFLICT') throw cause;
        reset();
        setNotice('');
        await useAiStore.getState().refresh();
        const latest = confirmationFor(documentId);
        if (!confirmation.impact.directFormalCanvases.length) setKeep(true);
        setConfirmation(latest);
        setNotice('画布或图文档引用关系已变化，已刷新最新影响范围，请重新核对确认。');
        cancel.current?.focus();
      }
    });
  };
  const footer = <>
    <button ref={cancel} type="button" className="ai-button" disabled={action.busy} onClick={onClose}>取消</button>
    <button type="button" className="space-danger-button px-4 py-2 text-xs disabled:opacity-50"
      disabled={!canSubmit || action.busy} onClick={submit}>{action.busy ? '处理中…' : mode === 'keepSubgraphs' ? '解除图文档' : '彻底删除'}</button>
  </>;

  return <AiModal title="删除图文档" className="document-delete-dialog" initialFocus={cancel}
    onClose={onClose} dismissible={!action.busy} footer={footer}>
    {notice && <p role="status" className="mb-3 text-amber-200">{notice}</p>}
    <AiError text={action.error} />
    {confirmation ? (() => {
      const { document, impact } = confirmation;
      const { directFormalCanvases, indirectDocuments, indirectFormalCanvases, previewDraftCanvases } = impact;
      return <div className="space-y-3" data-document-delete={documentId}>
        <div className="break-words">
          <strong className="text-sm">{document.documentName}</strong> <span className="ai-chip">{MODE_LABELS[document.mode]}</span>
          <p className="ai-muted">{document.stats.nodeCount} 个节点 · {document.stats.subgraphCount} 个子图 · {document.stats.edgeCount} 条关系</p>
        </div>
        {!impact.hasAnyExternalImpact && <p>此图文档未被任何正式画布或其他图文档使用或引用，删除后将从图文档库永久移除。</p>}
        {directFormalCanvases.length > 0 && <ImpactList label="直接挂载的正式画布" items={directFormalCanvases.map(canvas => canvas.canvasName)} />}
        {indirectDocuments.length > 0 && <ImpactList label="有引用关系的图文档" items={indirectDocuments.map(doc => doc.name)} />}
        {indirectFormalCanvases.length > 0 && <ImpactList label="间接受影响的正式画布" items={indirectFormalCanvases.map(canvas => canvas.canvasName)} />}
        {previewDraftCanvases.length > 0 && <ImpactList label="将移出临时预览" items={previewDraftCanvases.map(canvas => canvas.canvasName)} />}
        {impact.hasAnyExternalImpact && <p className="ai-muted">
          跨边界关系 {impact.affectedCrossEdgeCount} 条 · 组合成员边 {impact.affectedMembershipEdgeCount} 条 · 设计引用 {impact.affectedDesignRefCount} 项
          （指向此文档 {impact.affectedInboundDesignRefCount} 项，从此文档指向外部 {impact.affectedOutboundDesignRefCount} 项）
        </p>}
        {directFormalCanvases.length > 0 ? <fieldset className="space-y-2" disabled={action.busy}>
          <legend className="sr-only">删除方式</legend>
          <label className="flex items-start gap-2 rounded border border-slate-700 px-3 py-2">
            <input type="radio" name="document-delete-mode" checked={keep} onChange={() => { setKeep(true); reset(); }} />
            <span>解除图文档并保留内容<span className="block text-slate-400">从图文档库删除，在直接挂载的正式画布中保留独立普通子图及可保留的连线。</span></span>
          </label>
          <label className="flex items-start gap-2 rounded border border-slate-700 px-3 py-2">
            <input type="radio" name="document-delete-mode" checked={!keep} onChange={() => { setKeep(false); reset(); }} />
            <span>彻底删除图文档及所有画布中的内容<span className="block text-slate-400">移除所有挂载、节点、子图及相关连线。此操作不可撤销。</span></span>
          </label>
        </fieldset> : <p className="text-amber-200">删除图文档及相关连线和引用。此操作不可撤销。</p>}
        {mode === 'keepSubgraphs' && <div className="space-y-1 text-amber-200">
          {(impact.uncoveredOwnedNodeCount > 0 || impact.uncoveredOwnedSubgraphCount > 0) && <p>
            另有 {impact.uncoveredOwnedNodeCount} 个节点（{impact.uncoveredOwnedSubgraphCount} 个子图）未被任何正式画布挂载，删除后将永久删除。
          </p>}
          {impact.droppedEdgeCountOnKeepSubgraphs > 0 && <p>
            另有 {impact.droppedEdgeCountOnKeepSubgraphs} 条连线不会保留在任何正式画布中（例如两端分散挂载在不同画布或端点未挂载）。
          </p>}
          {impact.affectedInboundDesignRefCount > 0 && indirectDocuments.length > 0 && <p>其他图文档中指向此文档的设计引用将清理。</p>}
        </div>}
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={action.busy} checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
          {mode === 'purge' ? '我确认永久删除，此操作不可撤销' : '我已核对影响范围，确认解除图文档'}
        </label>
        {needsName && <label className="ai-label">输入完整图文档名称
          <input className="ai-input" value={confirmName} disabled={action.busy} onChange={event => setConfirmName(event.target.value)} />
        </label>}
      </div>;
    })() : <p>此图文档已从图文档库移除。</p>}
  </AiModal>;
}

function ImpactList({ label, items }: { label: string; items: string[] }) {
  return <div>
    <h3 className="font-medium">{label}（{items.length}）</h3>
    <ul className="list-disc break-words pl-5 text-slate-300">{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
  </div>;
}
