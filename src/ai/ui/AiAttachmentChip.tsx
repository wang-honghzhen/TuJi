import { useEffect, useState } from 'react';
import { ArrowUpRight, FileText, X } from 'lucide-react';
import type { Artifact } from '../domain';
import { useAiStore } from '../client';
import { AiSourcePreviewModal } from './AiSourcePreviewModal';
import { canPromoteTemporaryArtifact } from '../sources';
import { AiError, useAction } from './common';

const STATUS_BADGE: Partial<Record<Artifact['status'], string>> = {
  stored: '（已上传）',
  parsing: '（解析中…）',
  partial: '（部分解析）',
  failed: '（解析失败）',
};

export function AiAttachmentChip({ artifact, sessionId, version, versionKey, onRemove, disabled, loadThumbnail = true }: {
  artifact: Artifact; sessionId: string; version?: number; versionKey?: string; onRemove?: () => void; disabled?: boolean; loadThumbnail?: boolean;
}) {
  const command = useAiStore(s => s.command);
  const canPromote = useAiStore(s => canPromoteTemporaryArtifact(s.snapshot, s.snapshot?.sessions.find(session => session.id === sessionId), artifact));
  const promotion = useAction();
  const [preview, setPreview] = useState<string>();
  const [open, setOpen] = useState(false);
  const targetVersion = version ?? artifact.version;
  const targetVersionKey = versionKey ?? artifact.versionKey;

  useEffect(() => {
    let live = true;
    if (loadThumbnail && artifact.mimeType.startsWith('image/') && artifact.status === 'ready') {
      void command<{ dataUrl: string }>('artifact.preview', {
        sessionId,
        artifactId: artifact.id,
        version: targetVersion,
        ...(targetVersionKey ? { versionKey: targetVersionKey } : {}),
      }, { reportError: false })
        .then(result => { if (live) setPreview(result.dataUrl); })
        .catch(() => undefined);
    }
    return () => { live = false; };
  }, [artifact.id, targetVersion, targetVersionKey, artifact.mimeType, artifact.status, sessionId, command, loadThumbnail]);

  return (
    <>
      <span className="ai-chip" data-ai-attachment={artifact.id}>
        <button type="button" onClick={() => setOpen(true)} aria-label={`预览附件 ${artifact.name}`} className="flex min-w-0 items-center gap-1">
          {preview ? <img src={preview} alt="" className="h-9 w-9 shrink-0 rounded object-cover" /> : <FileText size={14} className="shrink-0" />}
          <span>{artifact.name}{artifact.firstFrameOnly ? '（首帧）' : ''}</span>
        </button>
        {STATUS_BADGE[artifact.status] && <span className="text-[11px] opacity-80">{STATUS_BADGE[artifact.status]}</span>}
        {canPromote && <button type="button" disabled={disabled || promotion.busy}
          className="shrink-0 rounded p-1 text-sky-300 hover:bg-sky-500/20 disabled:opacity-50"
          title="存入画布库" aria-label={`将 ${artifact.name} 存入画布库`}
          onClick={() => void promotion.run(() => command('source.promoteTemporary', { sessionId, sourceId: artifact.id }, { reportError: false }))}>
          <ArrowUpRight size={13} />
        </button>}
        {onRemove && (
          <button type="button" disabled={disabled} className="shrink-0 rounded p-1" aria-label={`移除附件 ${artifact.name}`} onClick={onRemove}>
            <X size={12} />
          </button>
        )}
      </span>
      <AiError text={promotion.error} />
      {open && (
        <AiSourcePreviewModal
          sessionId={sessionId}
          target={{
            sourceId: artifact.id,
            name: artifact.name,
            version: targetVersion,
            versionKey: targetVersionKey,
            ...(artifact.mimeType === 'application/pdf' ? { page: 1 } : {}),
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
