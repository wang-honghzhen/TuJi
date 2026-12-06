import { useEffect, useState } from 'react';
import { FileText, X } from 'lucide-react';
import type { Artifact } from '../domain';
import { useAiStore } from '../client';
import { AiSourcePreviewModal } from './AiSourcePreviewModal';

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
      <span className="ai-chip relative pr-5" data-ai-attachment={artifact.id}>
        <button type="button" onClick={() => setOpen(true)} aria-label={`预览附件 ${artifact.name}`} className="flex items-center gap-1">
          {preview ? <img src={preview} alt="" className="h-9 w-9 rounded object-cover" /> : <FileText size={14} />}
          <span>{artifact.name}{artifact.firstFrameOnly ? '（首帧）' : ''}</span>
        </button>
        {STATUS_BADGE[artifact.status] && <span className="text-[11px] opacity-80">{STATUS_BADGE[artifact.status]}</span>}
        {onRemove && (
          <button type="button" disabled={disabled} className="absolute right-0 top-0" aria-label={`移除附件 ${artifact.name}`} onClick={onRemove}>
            <X size={12} />
          </button>
        )}
      </span>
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
