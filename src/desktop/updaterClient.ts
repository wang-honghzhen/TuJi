import { useEffect } from 'react';
import { create } from 'zustand';
import type { UpdateAction, UpdateState } from './window-api';

const fallbackRepoUrl = typeof __TUJI_REPO_URL__ === 'string' && __TUJI_REPO_URL__
  ? __TUJI_REPO_URL__
  : 'https://github.com/wang-honghzhen/TuJi';

const fallbackVersion = typeof __TUJI_APP_VERSION__ === 'string' && __TUJI_APP_VERSION__
  ? __TUJI_APP_VERSION__
  : '1.3.0';

export const DEFAULT_UPDATE_STATE: UpdateState = {
  supported: false,
  status: 'idle',
  currentVersion: fallbackVersion,
  schemaVersion: 4,
  repoUrl: fallbackRepoUrl,
  releasesUrl: `${fallbackRepoUrl}/releases`,
  dataDirectory: null,
  backupDirectory: null,
  autoCheck: true,
  skippedVersion: null,
  lastCheckedAt: null,
  release: null,
  download: null,
  error: null,
};

export const useUpdaterStore = create<UpdateState>(() => DEFAULT_UPDATE_STATE);

let subscribed = false;

export function ensureUpdaterSubscribed() {
  if (subscribed || typeof window === 'undefined' || !window.tujiUpdater) return;
  subscribed = true;
  const api = window.tujiUpdater;
  api.onState(next => {
    if (next && typeof next === 'object') useUpdaterStore.setState(next);
  });
  void api.getState().then(next => {
    if (next && typeof next === 'object') useUpdaterStore.setState(next);
  }).catch(() => { /* Desktop bridge may not be ready yet; push events will hydrate. */ });
}

export function useUpdateState(): UpdateState {
  useEffect(() => { ensureUpdaterSubscribed(); }, []);
  return useUpdaterStore();
}

export async function runUpdateAction(action: UpdateAction, payload?: unknown): Promise<UpdateState> {
  if (typeof window !== 'undefined' && window.tujiUpdater) {
    ensureUpdaterSubscribed();
    const next = await window.tujiUpdater.action(action, payload);
    if (next && typeof next === 'object') useUpdaterStore.setState(next);
    return useUpdaterStore.getState();
  }
  const current = useUpdaterStore.getState();
  if (action === 'open-release-page' && typeof window !== 'undefined') {
    window.open(current.release?.releaseUrl ?? current.releasesUrl, '_blank', 'noopener,noreferrer');
  }
  return current;
}

export function hasVisibleUpdate(state: UpdateState): boolean {
  if (!state.supported) return false;
  if (state.status === 'downloading' || state.status === 'downloaded' || state.status === 'installing') return true;
  if (!state.release?.hasUpdate) return false;
  return state.release.version !== state.skippedVersion;
}
