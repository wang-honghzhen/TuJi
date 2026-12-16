import { useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useAiStore } from '@/ai/client';
import { AiError } from '@/ai/ui/common';
import { runUpdateAction, useUpdateState } from '@/desktop/updaterClient';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function repoLabel(repoUrl: string): string {
  return repoUrl.replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
}

export function AppUpdateSettings() {
  const state = useUpdateState();
  const snapshotSchema = useAiStore(s => s.snapshot?.schemaVersion);
  const [actionError, setActionError] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const schemaVersion = snapshotSchema ?? state.schemaVersion;
  const isBusy = state.status === 'checking' || state.status === 'downloading' || state.status === 'installing' || busyAction !== null;
  const release = state.release;
  const isSkipped = Boolean(release?.hasUpdate && state.skippedVersion === release.version);

  const invoke = async (name: Parameters<typeof runUpdateAction>[0], payload?: unknown) => {
    setActionError('');
    setBusyAction(name);
    try {
      await runUpdateAction(name, payload);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="ai-column" data-app-update-settings>
      <section className="ai-card ai-column" aria-label="版本与自动更新" data-app-update-card>
        <div className="ai-update-hero">
          <div className="ai-update-identity">
            <span className="ai-update-logo">
              <img src="/brand/app-icon.png" width={42} height={42} alt="图记" />
            </span>
            <div className="min-w-0">
              <div className="ai-update-title-row">
                <h3>图记</h3>
                <span className="ai-update-version" data-app-version>v{state.currentVersion}</span>
                <span className="ai-update-schema">数据格式 v{schemaVersion}</span>
              </div>
              <p className="ai-muted ai-update-repo-row">
                <span>更新源：</span>
                <a
                  href={state.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ai-update-link"
                >
                  {repoLabel(state.repoUrl)}
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </p>
            </div>
          </div>

          <div className="ai-row">
            {state.supported ? (
              <button
                type="button"
                className="ai-button ai-button-primary"
                data-update-check
                disabled={isBusy}
                onClick={() => void invoke('check')}
              >
                <RefreshCw size={14} className={state.status === 'checking' ? 'animate-spin' : ''} aria-hidden="true" />
                {state.status === 'checking' ? '正在检查…' : '检查更新'}
              </button>
            ) : (
              <button
                type="button"
                className="ai-button"
                data-update-open-releases
                onClick={() => void invoke('open-release-page')}
              >
                <ExternalLink size={14} aria-hidden="true" />
                前往 GitHub 发布页
              </button>
            )}
          </div>
        </div>

        {state.supported ? (
          <div className="ai-update-prefs">
            <label className="ai-check">
              <input
                type="checkbox"
                data-update-auto-check
                checked={state.autoCheck}
                disabled={busyAction === 'set-auto-check'}
                onChange={event => void invoke('set-auto-check', event.target.checked)}
              />
              <span>启动时自动检查更新（静默连接 GitHub 仓库，不弹窗打扰）</span>
            </label>
            {state.lastCheckedAt && (
              <span className="ai-update-meta" data-update-last-checked>
                上次检查：{formatDateTime(state.lastCheckedAt)}
              </span>
            )}
          </div>
        ) : (
          <p className="ai-muted">
            当前运行在浏览器预览模式；Windows 桌面端支持自动连接仓库检查版本、校验安装包并在安全保存数据后启动安装程序。
          </p>
        )}

        {state.status === 'checking' && (
          <div className="ai-update-status" role="status">
            <Loader2 size={15} className="animate-spin text-[#9bbff5]" aria-hidden="true" />
            <span>正在从 GitHub 仓库获取最新版本信息…</span>
          </div>
        )}

        {state.status === 'up-to-date' && (
          <div className="ai-update-status ai-update-status-ok" role="status" data-update-status="up-to-date">
            <CheckCircle2 size={15} aria-hidden="true" />
            <span>当前已是最新版本（v{state.currentVersion}）。</span>
          </div>
        )}

        {release?.hasUpdate && state.status !== 'checking' && (
          <div className="ai-update-release" data-update-available={release.version}>
            <div className="ai-update-release-head">
              <div className="ai-update-release-title">
                <Sparkles size={15} className="text-[#f3d390] shrink-0" aria-hidden="true" />
                <strong>发现新版本 v{release.version}</strong>
                {release.publishedAt && (
                  <span className="ai-update-meta">发布于 {formatDateTime(release.publishedAt)}</span>
                )}
                {isSkipped && <span className="ai-update-skipped">已忽略提醒</span>}
              </div>
              {state.supported && state.status === 'available' && (
                <button
                  type="button"
                  className="ai-update-ghost-btn"
                  onClick={() => void invoke('skip-version', isSkipped ? null : release.version)}
                >
                  {isSkipped ? '恢复提醒' : '忽略此版本'}
                </button>
              )}
            </div>

            {release.notes && (
              <pre className="ai-update-notes new-scroll">{release.notes}</pre>
            )}

            {state.status === 'downloading' && state.download && (
              <div className="ai-update-progress-wrap" role="status">
                <div className="ai-update-progress-meta">
                  <span>正在下载 {state.download.fileName}…</span>
                  <span className="tabular-nums">
                    {formatBytes(state.download.downloadedBytes)}
                    {state.download.totalBytes > 0 ? ` / ${formatBytes(state.download.totalBytes)}` : ''}
                    {state.download.totalBytes > 0 ? ` · ${state.download.percent}%` : ''}
                  </span>
                </div>
                <div className="ai-update-progress-track" aria-hidden="true">
                  <div
                    className="ai-update-progress-fill"
                    style={{ width: `${Math.max(4, Math.min(100, state.download.percent || 4))}%` }}
                  />
                </div>
                <div className="ai-row">
                  <button
                    type="button"
                    className="ai-button"
                    onClick={() => void invoke('cancel-download')}
                  >
                    <X size={14} aria-hidden="true" />
                    取消下载
                  </button>
                </div>
              </div>
            )}

            {state.status === 'downloaded' && state.download && (
              <div className="ai-column">
                <div className="ai-update-status ai-update-status-ok" role="status">
                  <ShieldCheck size={15} aria-hidden="true" />
                  <span>
                    安装包已就绪（{state.download.fileName}，{formatBytes(state.download.totalBytes)}）·{' '}
                    {state.download.verifiedSha256 ? '已通过 SHA-256 完整性校验' : '已通过文件体积与可执行签名头校验'}
                  </span>
                </div>
                <div className="ai-row">
                  <button
                    type="button"
                    className="ai-button ai-button-primary"
                    data-update-install
                    onClick={() => void invoke('install')}
                  >
                    <Download size={14} aria-hidden="true" />
                    保存并退出安装
                  </button>
                  <button
                    type="button"
                    className="ai-button"
                    onClick={() => void invoke('open-release-page')}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    前往发布页
                  </button>
                </div>
                <p className="ai-muted">
                  点击后将先保存所有未提交编辑、安全关闭本地数据库，再启动安装向导并自动沿用当前数据目录。
                </p>
              </div>
            )}

            {state.status === 'installing' && (
              <div className="ai-update-status" role="status">
                <Loader2 size={15} className="animate-spin text-[#f3d390]" aria-hidden="true" />
                <span>正在保存当前工作区并移交安装程序…</span>
              </div>
            )}

            {(state.status === 'available' || state.status === 'error') && (
              <div className="ai-row">
                {state.supported && release.installer && (
                  <button
                    type="button"
                    className="ai-button ai-button-primary"
                    data-update-download
                    onClick={() => void invoke('download')}
                  >
                    <Download size={14} aria-hidden="true" />
                    下载 Windows 安装包{release.installer.size > 0 ? `（${formatBytes(release.installer.size)}）` : ''}
                  </button>
                )}
                <button
                  type="button"
                  className="ai-button"
                  onClick={() => void invoke('open-release-page')}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  前往 GitHub 发布页
                </button>
              </div>
            )}
          </div>
        )}

        {(state.error || actionError) && (
          <div className="ai-column">
            <AiError text={actionError || state.error || ''} />
            {!release?.hasUpdate && (
              <div className="ai-row">
                <button
                  type="button"
                  className="ai-button"
                  onClick={() => void invoke('open-release-page')}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  手动打开 GitHub 发布页
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="ai-card ai-column" aria-label="数据兼容与升级保障" data-app-compat-card>
        <div className="ai-update-section-head">
          <HardDrive size={15} className="text-[#9bbff5]" aria-hidden="true" />
          <h3>数据兼容与升级保障</h3>
        </div>

        <ul className="ai-update-guarantees">
          <li>
            <strong>程序与数据分离</strong>
            <span>覆盖安装新版本仅更新程序目录并自动沿用原数据目录，卸载或升级都不会删除你的画布、会话、笔记与附件。</span>
          </li>
          <li>
            <strong>升级前自动校验备份</strong>
            <span>未来版本如涉及数据库结构升级，将在写入前自动生成独立 SQLite 快照并核验完整性与指纹；任何异常都会完整回滚，自动保留最近 8 份迁移备份。</span>
          </li>
          <li>
            <strong>防降级损坏与旧文件兼容</strong>
            <span>若旧版图记尝试打开已被新版升级的数据库或配置文件，会主动提示并拒绝写入；导入旧布局版本的图文档文件时会自动升级为当前布局格式。</span>
          </li>
        </ul>

        {state.supported && state.dataDirectory && (
          <div className="ai-update-paths">
            <div className="ai-update-path-row">
              <span className="ai-update-path-label">当前数据目录</span>
              <code className="ai-update-path-code" title={state.dataDirectory}>{state.dataDirectory}</code>
              <button
                type="button"
                className="ai-button"
                data-update-open-data-dir
                onClick={() => void invoke('open-data-dir')}
              >
                <FolderOpen size={13} aria-hidden="true" />
                打开
              </button>
            </div>
            {state.backupDirectory && (
              <div className="ai-update-path-row">
                <span className="ai-update-path-label">自动备份目录</span>
                <code className="ai-update-path-code" title={state.backupDirectory}>{state.backupDirectory}</code>
                <button
                  type="button"
                  className="ai-button"
                  data-update-open-backup-dir
                  onClick={() => void invoke('open-backup-dir')}
                >
                  <FolderOpen size={13} aria-hidden="true" />
                  打开
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
