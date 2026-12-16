import { create } from 'zustand';
import { useAiStore } from '@/ai/client';
import type { PanelState } from './api';
import { flushPaperEditors } from '@/ai/ui/PaperEditor';
import { flushCanvasEdits } from '@/new/canvasEditFlush';
import { flushDraftActions } from '@/ai/draftTransfers';
import { flushUserNoteEditors } from '@/ai/ui/UserNoteEditor';

const initial: PanelState = { ready: !window.tujiDesktop, host: 'none', background: false, detached: false, used: false,
  activeTab: 'notebook', canvasId: '', width: 520, notePageId: '', drafts: {}, reading: {}, enteredSessionByCanvas: {},
  orb: { flipX: false, flipY: false, dock: '' } };
try {
  if (!window.tujiDesktop) {
    const parsed: unknown = JSON.parse(localStorage.getItem('tuji:notebook-view') ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const saved = parsed as Record<string, unknown>;
      if (Array.isArray(saved.noteTabs)) initial.noteTabs = saved.noteTabs;
      if (Array.isArray(saved.dockedAiCanvases)) initial.dockedAiCanvases = saved.dockedAiCanvases.filter((id: unknown): id is string => typeof id === 'string');
      if (typeof saved.noteDirectoryId === 'string') initial.noteDirectoryId = saved.noteDirectoryId;
      if (typeof saved.notePageId === 'string') initial.notePageId = saved.notePageId;
      if (typeof saved.activeTab === 'string') initial.activeTab = saved.activeTab;
      if (saved.reading && typeof saved.reading === 'object' && !Array.isArray(saved.reading)) initial.reading = saved.reading as PanelState['reading'];
    }
  }
} catch { /* An invalid view cache must not prevent the notebook from opening. */ }
export const usePanelState = create<PanelState>(() => initial);
usePanelState.subscribe(state => {
  if (window.tujiDesktop) return;
  try { localStorage.setItem('tuji:notebook-view', JSON.stringify({ noteTabs: state.noteTabs, noteDirectoryId: state.noteDirectoryId,
    notePageId: state.notePageId, activeTab: state.activeTab, reading: state.reading, dockedAiCanvases: state.dockedAiCanvases })); } catch { /* Content is saved independently. */ }
});
let applying = false;
let transferring = false;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let initialized = false;
let localDraftEpoch = 0;
let lastPublishedEpoch = 0;
export async function preparePanelTransfer() {
  transferring = true;
  try {
    (document.activeElement as HTMLElement | null)?.blur();
    await flushPaperEditors();
    await flushUserNoteEditors();
    await flushDraftActions();
    const canvas = usePanelState.getState().canvasId;
    if (window.tujiDesktop?.role === 'main' && canvas) await flushCanvasEdits(canvas);
    // Keep flushing inside the epoch convergence loop ONLY when this window owns the panel host
    // or actually has unpublished local draft edits; non-host windows with zero unpublished drafts
    // must pass beforeQuit cleanly without being rejected by main's host-ownership check!
    const panelState = usePanelState.getState();
    const isDesktop = Boolean(window.tujiDesktop);
    const hasLoadedDesktopState = Boolean(isDesktop && panelState.ready && useAiStore.getState().snapshot);
    const isDraftHost = !isDesktop || panelState.host === window.tujiDesktop!.role;
    if (isDraftHost || localDraftEpoch > lastPublishedEpoch) {
      let attempts = 0;
      let lastAccepted = true;
      do {
        lastAccepted = await publishDrafts();
        if (!lastAccepted) break;
        attempts++;
      } while (localDraftEpoch > lastPublishedEpoch && attempts < 10);
      if (hasLoadedDesktopState && (localDraftEpoch > lastPublishedEpoch || (isDraftHost && !lastAccepted))) {
        throw new Error('草稿尚未完成主进程同步确认，已中止窗口交接以防丢失编辑');
      }
    }
  } finally {
    transferring = false;
  }
}
async function publishDrafts(): Promise<boolean> {
  clearTimeout(draftTimer);
  const store = useAiStore.getState();
  // Startup can request a window transfer before either source of draft state has loaded.
  if (!usePanelState.getState().ready || !store.snapshot) return false;
  const ids = new Set(store.snapshot.sessions.filter(s => s.mode === 'temporary' && s.lifecycle === 'active').map(s => s.id));
  const drafts = Object.fromEntries(Object.entries(store.draftsBySession).filter(([id]) => ids.has(id)));
  const publishingEpoch = localDraftEpoch;
  let accepted = true;
  if (window.tujiDesktop) {
    const res = await window.tujiDesktop.command('patch-view', { drafts, reading: usePanelState.getState().reading }) as { accepted?: boolean } | undefined;
    if (res && res.accepted === false) accepted = false;
  } else {
    usePanelState.setState({ drafts });
  }
  // Advance lastPublishedEpoch ONLY AFTER the main process explicitly accepts the write!
  if (accepted && publishingEpoch > lastPublishedEpoch) lastPublishedEpoch = publishingEpoch;
  return accepted;
}
function temporaryDraftsSignature(store: ReturnType<typeof useAiStore.getState>): string {
  const sessions = store.snapshot?.sessions;
  if (!sessions) return '';
  const ids = new Set(sessions.filter(s => s.mode === 'temporary' && s.lifecycle === 'active').map(s => s.id));
  const entries = Object.entries(store.draftsBySession)
    .filter(([id]) => ids.has(id))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}
export function initializePanelBridge() {
  if (initialized) return; initialized = true;
  const api = window.tujiDesktop;
  if (!api) return;
  const accept = (state: PanelState) => {
    const previous = usePanelState.getState();
    const localOwner = previous.ready && previous.host === api.role && state.host === api.role;
    const takingOwnership = state.host === api.role && (!previous.ready || previous.host !== api.role);
    // Block stale remote broadcasts whenever we still have unacknowledged local edits or an active transfer flush!
    const hasUnpublishedLocalDraft = transferring || localDraftEpoch > lastPublishedEpoch;
    applying = true;
    usePanelState.setState({ ...state, ready: true, ...(localOwner ? { reading: previous.reading } : {}) });
    // Ordinary main-window drafts are local; only temporary drafts (including artifactBindings) move between hosts.
    const shouldAdoptRemoteDrafts = takingOwnership || (!localOwner && !hasUnpublishedLocalDraft);
    const store = useAiStore.getState(), draftsBySession = { ...store.draftsBySession };
    if (shouldAdoptRemoteDrafts) {
      for (const session of store.snapshot?.sessions ?? []) if (session.mode === 'temporary') delete draftsBySession[session.id];
      Object.assign(draftsBySession, state.drafts);
      lastPublishedEpoch = localDraftEpoch;
    }
    useAiStore.setState({ ...(shouldAdoptRemoteDrafts ? { draftsBySession } : {}), ...(api.role === 'panel' ? { enteredSessionByCanvas: state.enteredSessionByCanvas, activeSessionByCanvas: state.enteredSessionByCanvas } : {}) });
    applying = false;
  };
  api.onState(accept);
  void api.getState().then(accept).catch(cause => useAiStore.setState({ error: String(cause) }));
  api.onPrepare(preparePanelTransfer);
  useAiStore.subscribe((state, previous) => {
    if (applying || api.role === 'orb' || state.draftsBySession === previous.draftsBySession) return;
    // Ordinary main-window drafts never cross the host bridge; only bump localDraftEpoch when
    // transferable temporary-session drafts actually change so main never triggers rejected quit flushes.
    if (temporaryDraftsSignature(state) === temporaryDraftsSignature(previous)) return;
    localDraftEpoch++;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => { void publishDrafts().catch(() => undefined); }, 100);
  });
}
export async function panelCommand(action: string, payload: Record<string, unknown> = {}) {
  if (window.tujiDesktop) { await window.tujiDesktop.command(action, payload); return; }
  const state = usePanelState.getState();
  if (action === 'set-canvas-ai-dock') {
    const ids = new Set(state.dockedAiCanvases);
    if (payload.docked) ids.add(String(payload.canvasId)); else ids.delete(String(payload.canvasId));
    usePanelState.setState({ dockedAiCanvases: [...ids] });
  } else if (action === 'open-panel') { await preparePanelTransfer(); usePanelState.setState({ host: 'main', used: true, activeTab: String(payload.tab ?? state.activeTab) }); }
  else if (action === 'hide-panel') { await preparePanelTransfer(); usePanelState.setState({ host: 'none' }); }
  else if (action === 'toggle-detach') { await preparePanelTransfer(); usePanelState.setState({ detached: !state.detached }); }
  else if (action === 'patch-view' || action === 'set-context') usePanelState.setState(payload as Partial<PanelState>);
  else if (action === 'forget-tab') { const drafts = { ...state.drafts }, reading = { ...state.reading }; delete drafts[String(payload.id)]; delete reading[String(payload.id)];
    usePanelState.setState({ drafts, reading, ...(state.activeTab === payload.id ? { activeTab: String(payload.next ?? 'notebook') } : {}) }); }
}
export function setPanelReading(id: string, position: { top: number; following: boolean }) {
  const reading = { ...usePanelState.getState().reading, [id]: position };
  usePanelState.setState({ reading });
}
