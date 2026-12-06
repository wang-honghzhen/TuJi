import { useLayoutEffect, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ChevronDown, ChevronRight } from 'lucide-react';
import { useAiStore } from '../client';
import type { Note, Session } from '../domain';
import { notebookUsage, notebookWorkspace } from '../notebook';
import { PaperEditor } from './PaperEditor';

interface Entry { id: string; text: string; version: number; type?: Note['type']; clientRequestId?: string; copiedFrom?: Note['copiedFrom'] }

const TYPE_LABELS: Record<Note['type'], string> = {
  pinned: '固定',
  goal: '目标',
  constraint: '约束',
  finding: '发现',
  result: '结论',
  question: '待决',
  next: '下一步',
};

function NoteLine({ session, entry, draftKey, onCreated, onDeleted, onArchived, onNext, readOnly }: {
  session: Session; entry?: Entry; draftKey: string; onCreated: (id: string) => void;
  onDeleted: () => void; onArchived?: () => void; onNext: () => void; readOnly: boolean;
}) {
  const identity = useRef(entry); if (entry) identity.current = entry;
  const command = useAiStore(s => s.command);
  const typeLabel = entry?.type ? TYPE_LABELS[entry.type] : undefined;
  return <div className="paper-note-row group relative" data-ai-note={entry?.id ?? 'draft'}>
    {typeLabel && (
      <div className="mb-0.5 flex items-center justify-between text-[10px] text-slate-400">
        <span className="flex items-center gap-1.5">
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">{typeLabel}</span>
          {entry?.copiedFrom?.sessionTitle && <span title="分支继承自原会话">承自 {entry.copiedFrom.sessionTitle}</span>}
        </span>
        {!readOnly && entry && (
          <button
            type="button"
            title="归档此条笔记（不占容量，仍可检索与恢复）"
            aria-label="归档此条笔记"
            onClick={() => void command('note.archive', { sessionId: session.id, noteId: entry.id, expectedVersion: entry.version }).then(() => onArchived?.())}
            className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-slate-400 opacity-0 transition hover:bg-slate-800 hover:text-amber-300 group-hover:opacity-100"
          >
            <Archive size={11} /> 归档
          </button>
        )}
      </div>
    )}
    <PaperEditor text={entry?.text ?? ''} version={entry?.version ?? 0} label="AI 笔记内容" autoFocus={!entry} readOnly={readOnly}
      placeholder="写下这条笔记…" onNext={onNext} save={async (value, version) => {
        if (!value.trim()) throw new Error('笔记内容为空，可右键删除这条笔记。');
        if (!identity.current) {
          const note = await command<Note>('note.save', { sessionId: session.id, kind: 'work', text: value, sourceRefs: [], clientRequestId: draftKey }, { reportError: false });
          identity.current = note; onCreated(note.id); return { text: note.text, version: note.version };
        }
        await command('note.edit', { sessionId: session.id, id: identity.current.id, text: value, expectedVersion: version }, { reportError: false });
        return { text: value, version: Number(version) + 1 };
      }} onDelete={async version => {
        if (identity.current) await command('note.delete', { sessionId: session.id, kind: 'work', noteId: identity.current.id, expectedVersion: version }, { reportError: false });
        onDeleted();
      }} />
  </div>;
}

export function AiNotebook({ session }: { session: Session }) {
  const snapshot = useAiStore(s => s.snapshot);
  const command = useAiStore(s => s.command);
  const workspace = snapshot ? notebookWorkspace(snapshot, session) : undefined;
  const [drafts, setDrafts] = useState<Array<{ key: string; noteId?: string }>>([]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const paper = useRef<HTMLDivElement>(null), addingDraft = useRef(false);
  useLayoutEffect(() => { addingDraft.current = false; }, [drafts]);
  if (!snapshot || !workspace) return <p className="paper-notebook-info">选择来源会话的聊天记录后，可查看和修改该会话的笔记。</p>;
  const entries = workspace.workNotes.filter(n => n.status !== 'archived' && n.status !== 'deleted');
  const archived = workspace.archivedWorkNotes ?? [];
  const usage = notebookUsage(snapshot, workspace);
  const ratio = usage.limit > 0 ? usage.used / usage.limit : 0;
  const owner = snapshot.sessions.find(value => value.id === workspace.sessionId), readOnly = owner?.lifecycle !== 'active';
  const add = () => {
    const empty = Array.from(paper.current?.querySelectorAll<HTMLTextAreaElement>('[data-paper-input]') ?? [])
      .find(input => !input.value.trim());
    if (empty) { empty.focus(); return; }
    if (addingDraft.current) return;
    addingDraft.current = true;
    setDrafts(values => [...values, { key: crypto.randomUUID() }]);
  };
  const rows = [...entries.map(entry => ({ key: entry.clientRequestId ?? drafts.find(draft => draft.noteId === entry.id)?.key ?? entry.id, entry })),
    ...drafts.filter(draft => !draft.noteId && !entries.some(entry => entry.clientRequestId === draft.key)).map(draft => ({ key: draft.key, entry: undefined }))];
  return <section className="paper-notebook" data-ai-notebook>
    <div ref={paper} className="notebook-paper paper-work-notes" onClick={event => { if (!readOnly && event.target === event.currentTarget) add(); }}>
      <h3>AI笔记：</h3>
      <>
        {rows.map(row => <NoteLine key={row.key} draftKey={row.key} session={session} entry={row.entry} readOnly={readOnly}
          onCreated={id => setDrafts(values => values.map(value => value.key === row.key ? { ...value, noteId: id } : value))}
          onDeleted={() => setDrafts(values => values.filter(value => value.key !== row.key))}
          onArchived={() => setDrafts(values => values.filter(value => value.key !== row.key))} onNext={add} />)}
        {!readOnly && <button type="button" className="paper-note-blank" aria-label="在空白行写入新的 AI 笔记" onClick={add}>
          {!rows.length ? '点击空白行，写下第一条笔记' : '\u00a0'}
        </button>}
      </>
    </div>
    <p className={`paper-notebook-info ${ratio >= 0.8 ? 'text-amber-300' : ''}`}>
      {session.mode === 'temporary' ? '与来源会话共享 · ' : ''}{readOnly ? '只读 · ' : ''}
      容量 {usage.used.toLocaleString()} / {usage.limit.toLocaleString()} token（{Math.round(ratio * 100)}%）
      {ratio >= 0.8 ? ' · 接近上限，建议归档旧笔记' : ''}
    </p>
    {archived.length > 0 && (
      <div className="mt-2 border-t border-slate-800 pt-2">
        <button
          type="button"
          onClick={() => setArchivedOpen(v => !v)}
          className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
        >
          {archivedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>已归档笔记（{archived.length}）</span>
        </button>
        {archivedOpen && (
          <div className="mt-2 space-y-2">
            {archived.map(note => (
              <div key={note.id} className="rounded border border-slate-800 bg-slate-950/50 p-2 text-xs text-slate-400">
                <div className="mb-1 flex items-center justify-between">
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">{TYPE_LABELS[note.type] ?? note.type}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => void command('note.restore', { sessionId: session.id, noteId: note.id })}
                      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-sky-400 hover:bg-slate-800"
                    >
                      <ArchiveRestore size={11} /> 恢复到活跃区
                    </button>
                  )}
                </div>
                <p className="whitespace-pre-wrap break-words text-slate-300">{note.text}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    )}
  </section>;
}
