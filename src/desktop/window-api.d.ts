export interface DesktopWindowState { maximized: boolean }

export interface DesktopWindowApi {
  notifyReady(): void;
  minimize(): void;
  toggleMaximize(): void;
  drag(phase: 'start' | 'move' | 'end' | 'cancel'): void;
  close(): void;
  getState(): Promise<DesktopWindowState>;
  onStateChanged(callback: (state: DesktopWindowState) => void): () => void;
  onControlsPointer(callback: (pointer: { edge: boolean; inside: boolean }) => void): () => void;
}

export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';

export interface UpdateInstallerAsset {
  name: string;
  size: number;
  downloadUrl: string;
  sha256: string | null;
  checksumUrl: string | null;
}

export interface UpdateReleaseInfo {
  version: string;
  tagName: string;
  title: string;
  publishedAt: string | null;
  releaseUrl: string;
  notes: string;
  installer: UpdateInstallerAsset | null;
  hasUpdate: boolean;
}

export interface UpdateDownloadState {
  fileName: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  verifiedSha256: boolean;
}

export interface UpdateState {
  supported: boolean;
  status: UpdateStatus;
  currentVersion: string;
  schemaVersion: number;
  repoUrl: string;
  releasesUrl: string;
  dataDirectory: string | null;
  backupDirectory: string | null;
  autoCheck: boolean;
  skippedVersion: string | null;
  lastCheckedAt: string | null;
  release: UpdateReleaseInfo | null;
  download: UpdateDownloadState | null;
  error: string | null;
}

export type UpdateAction =
  | 'check'
  | 'set-auto-check'
  | 'skip-version'
  | 'download'
  | 'cancel-download'
  | 'install'
  | 'open-release-page'
  | 'open-data-dir'
  | 'open-backup-dir';

export interface DesktopUpdaterApi {
  getState(): Promise<UpdateState>;
  action(action: UpdateAction, payload?: unknown): Promise<UpdateState>;
  onState(callback: (state: UpdateState) => void): () => void;
}

declare global {
  const __TUJI_APP_VERSION__: string;
  const __TUJI_REPO_URL__: string;
  interface Window {
    tujiWindow?: DesktopWindowApi;
    tujiUpdater?: DesktopUpdaterApi;
  }
}
