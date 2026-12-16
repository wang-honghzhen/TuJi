import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import { ipcMain, shell } from 'electron';
import { trustedWindowEvent } from './window-gestures.mjs';
import {
  CURRENT_DATA_SCHEMA_VERSION,
  isAllowedAssetUrl,
  isAllowedReleasePageUrl,
  isAllowedUpdateUrl,
  MAX_INSTALLER_BYTES,
  parseChecksumFile,
  parseGitHubRelease,
  parseRepositoryInfo,
  readUpdatePrefs,
  sanitizeInstallerFilename,
  shouldRunAutoCheck,
  writeUpdatePrefs,
} from './updater-core.mjs';

const CHECK_TIMEOUT_MS = 12_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const AUTO_CHECK_STARTUP_DELAY_MS = 12_000;
const AUTO_CHECK_REPEAT_MS = 12 * 60 * 60 * 1000;
const MAX_REDIRECTS = 5;

async function fetchWithValidatedRedirects(initialUrl, { headers, signal, owner, repo, allowLoopbackHttp }) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(currentUrl, { headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error('下载链接重定向缺少目标地址。');
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isAllowedUpdateUrl(nextUrl, owner, repo, { allowLoopbackHttp })) {
        throw new Error('下载重定向目标不在允许的 GitHub 域名范围内，已中止下载。');
      }
      currentUrl = nextUrl;
      continue;
    }
    return response;
  }
  throw new Error('下载链接重定向次数过多，请改用浏览器在发布页手动下载。');
}

export async function sha256OfFile(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function hasPeHeader(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    const bytesRead = readSync(fd, buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x4d && buf[1] === 0x5a; // "MZ"
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const OWNED_INSTALLER_PATTERN = /^Tuji-.*\.exe(?:\.part)?$/i;

function isRealDirectory(dirPath) {
  if (!existsSync(dirPath)) return false;
  try {
    const info = lstatSync(dirPath);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

function cleanupStaleInstallers(updatesDir, keepName = null) {
  if (!isRealDirectory(updatesDir)) return;
  try {
    for (const entry of readdirSync(updatesDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (keepName && entry.name === keepName) continue;
      if (OWNED_INSTALLER_PATTERN.test(entry.name)) {
        try { unlinkSync(path.join(updatesDir, entry.name)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

export function attachUpdater({ window, origin, directory, projectRoot, currentVersion, requestInstallQuit }) {
  let pkg = {};
  try { pkg = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')); } catch { /* fallback defaults */ }
  const repoInfo = parseRepositoryInfo(pkg);
  const customApiUrl = process.env.TUJI_UPDATE_API_URL?.trim() || '';
  const allowLoopbackHttp = Boolean(customApiUrl && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(customApiUrl));
  const apiUrl = customApiUrl || repoInfo.latestApiUrl;
  const prefsPath = path.join(directory, 'update-state.json');
  const updatesDir = path.join(directory, 'updates');
  const backupDir = path.join(directory, 'backups');

  let prefs = readUpdatePrefs(prefsPath);
  let status = 'idle';
  let release = null;
  if (prefs.lastKnownRelease && prefs.lastKnownRelease.version) {
    try {
      const cached = prefs.lastKnownRelease;
      const assets = [];
      if (cached.installer && typeof cached.installer === 'object') {
        assets.push({
          name: cached.installer.name,
          size: cached.installer.size,
          browser_download_url: cached.installer.downloadUrl,
          digest: cached.installer.sha256 ? `sha256:${cached.installer.sha256}` : undefined,
        });
        if (cached.installer.checksumUrl) {
          assets.push({
            name: 'SHA256SUMS.txt',
            browser_download_url: cached.installer.checksumUrl,
          });
        }
      }
      release = parseGitHubRelease({
        tag_name: cached.tagName ?? `v${cached.version}`,
        name: cached.title,
        published_at: cached.publishedAt,
        html_url: cached.releaseUrl,
        body: cached.notes,
        assets,
      }, currentVersion, { owner: repoInfo.owner, repo: repoInfo.repo, allowLoopbackHttp });
    } catch {
      release = null;
    }
  }
  if (release?.hasUpdate) status = 'available';
  let download = null;
  let errorMessage = null;
  let activeCheck = null;
  let downloadAbort = null;
  let destroyed = false;

  const savePrefs = () => {
    try { writeUpdatePrefs(prefsPath, prefs); } catch { /* non-fatal */ }
  };

  const getState = () => ({
    supported: true,
    status,
    currentVersion,
    schemaVersion: CURRENT_DATA_SCHEMA_VERSION,
    repoUrl: repoInfo.repoUrl,
    releasesUrl: repoInfo.releasesUrl,
    dataDirectory: directory,
    backupDirectory: backupDir,
    autoCheck: prefs.autoCheck,
    skippedVersion: prefs.skippedVersion,
    lastCheckedAt: prefs.lastCheckedAt,
    release,
    download: download ? {
      fileName: download.fileName,
      downloadedBytes: download.downloadedBytes,
      totalBytes: download.totalBytes,
      percent: download.percent,
      verifiedSha256: download.verifiedSha256,
    } : null,
    error: errorMessage,
  });

  const emit = () => {
    if (!destroyed && !window.isDestroyed()) {
      try { window.webContents.send('tuji:update-state', getState()); } catch { /* ignore */ }
    }
  };

  const checkForUpdates = async ({ manual = false } = {}) => {
    if (activeCheck) return activeCheck;
    if (status === 'downloading' || status === 'installing') return getState();

    const prevStatus = status;
    const prevRelease = release;
    status = 'checking';
    if (manual) errorMessage = null;
    emit();

    activeCheck = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
      try {
        const response = await fetch(apiUrl, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `Tuji/${currentVersion}`,
          },
          signal: controller.signal,
        });
        if (response.status === 404) {
          prefs = { ...prefs, lastCheckedAt: new Date().toISOString(), lastKnownRelease: null };
          savePrefs();
          release = null;
          download = null;
          errorMessage = null;
          status = 'up-to-date';
          emit();
          return getState();
        }
        if (response.status === 403 || response.status === 429) {
          throw new Error('GitHub 接口请求过于频繁，请稍后再试或直接前往发布页查看。');
        }
        if (!response.ok) {
          throw new Error(`检查更新失败（HTTP ${response.status}），可稍后重试或直接打开 GitHub 发布页。`);
        }
        const payload = await response.json();
        const parsed = parseGitHubRelease(payload, currentVersion, {
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          allowLoopbackHttp,
        });
        const checkedAt = new Date().toISOString();
        prefs = { ...prefs, lastCheckedAt: checkedAt, lastKnownRelease: parsed };
        savePrefs();
        release = parsed;
        if (download && (!parsed?.installer || download.fileName !== parsed.installer.name)) {
          download = null;
        }
        errorMessage = null;
        status = parsed?.hasUpdate ? (download?.ready ? 'downloaded' : 'available') : 'up-to-date';
        emit();
        return getState();
      } catch (cause) {
        const message = controller.signal.aborted
          ? '连接 GitHub 超时，请检查网络后重试，或手动打开 GitHub 发布页。'
          : (cause instanceof Error ? cause.message : '检查更新失败，请检查网络连接。');
        if (manual) {
          errorMessage = message;
          status = 'error';
        } else {
          // Silent background check never disturbs the user.
          status = prevRelease?.hasUpdate ? 'available' : prevStatus === 'checking' ? 'idle' : prevStatus;
        }
        emit();
        return getState();
      } finally {
        clearTimeout(timeout);
        activeCheck = null;
      }
    })();
    return activeCheck;
  };

  const resolveExpectedSha256 = async (installer, signal) => {
    if (installer.sha256) return installer.sha256;
    if (!installer.checksumUrl) {
      throw new Error('该版本未提供 SHA-256 校验值，为确保安全请点击「前往 GitHub 发布页」手动下载安装。');
    }
    if (!isAllowedAssetUrl(installer.checksumUrl, repoInfo.owner, repoInfo.repo, { allowLoopbackHttp })) {
      throw new Error('校验文件地址不在官方仓库发布路径下，已中止下载。');
    }
    const res = await fetchWithValidatedRedirects(installer.checksumUrl, {
      headers: { 'User-Agent': `Tuji/${currentVersion}` },
      signal,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      allowLoopbackHttp,
    });
    if (!res.ok) {
      throw new Error(`无法获取安装包校验文件（HTTP ${res.status}），已中止下载以确保安全。`);
    }
    const text = await res.text();
    const expected = parseChecksumFile(text, installer.name);
    if (!expected) {
      throw new Error('发布校验文件中未找到当前安装包的 SHA-256 记录，请前往 GitHub 发布页手动核验下载。');
    }
    return expected;
  };

  const startDownload = async () => {
    if (!release?.hasUpdate || !release.installer) {
      throw new Error('当前版本没有可自动下载的 Windows 安装包，请前往 GitHub 发布页手动获取。');
    }
    if (status === 'downloading' || status === 'installing') return getState();
    const installer = release.installer;
    const safeName = sanitizeInstallerFilename(installer.name);
    if (!safeName) throw new Error('安装包文件名无效，已中止下载。');
    if (!isAllowedAssetUrl(installer.downloadUrl, repoInfo.owner, repoInfo.repo, { allowLoopbackHttp })) {
      throw new Error('安装包下载地址不在官方仓库发布路径范围内，已中止下载。');
    }

    if (existsSync(updatesDir) && !isRealDirectory(updatesDir)) {
      throw new Error('更新目录不能是符号链接或目录联接，请检查数据目录中的 updates 文件夹。');
    }
    mkdirSync(updatesDir, { recursive: true });
    if (!isRealDirectory(updatesDir)) {
      throw new Error('更新目录不可用，请检查数据目录权限。');
    }
    cleanupStaleInstallers(updatesDir, safeName);

    const finalPath = path.join(updatesDir, safeName);
    const partPath = `${finalPath}.part`;
    if (existsSync(partPath)) {
      try { unlinkSync(partPath); } catch { /* ignore */ }
    }

    const controller = new AbortController();
    downloadAbort = controller;
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    status = 'downloading';
    errorMessage = null;
    download = {
      fileName: safeName,
      filePath: finalPath,
      downloadedBytes: 0,
      totalBytes: installer.size || 0,
      percent: 0,
      verifiedSha256: false,
      sha256: null,
      ready: false,
    };
    emit();

    try {
      const expectedSha256 = await resolveExpectedSha256(installer, controller.signal);
      const response = await fetchWithValidatedRedirects(installer.downloadUrl, {
        headers: { 'User-Agent': `Tuji/${currentVersion}` },
        signal: controller.signal,
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        allowLoopbackHttp,
      });
      if (!response.ok || !response.body) {
        throw new Error(`下载安装包失败（HTTP ${response.status}）。`);
      }
      const declaredLength = Number(response.headers.get('content-length') ?? 0);
      const totalBytes = Number.isSafeInteger(declaredLength) && declaredLength > 0
        ? declaredLength
        : (installer.size || 0);
      if (totalBytes > MAX_INSTALLER_BYTES) {
        throw new Error('安装包体积超出安全上限，已中止下载。');
      }
      download.totalBytes = totalBytes;

      const hasher = createHash('sha256');
      let received = 0;
      let lastEmitAt = 0;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > MAX_INSTALLER_BYTES) {
            callback(new Error('安装包下载体积超出安全上限，已中止。'));
            return;
          }
          hasher.update(chunk);
          const now = Date.now();
          if (now - lastEmitAt >= 150) {
            lastEmitAt = now;
            download.downloadedBytes = received;
            download.percent = download.totalBytes > 0 ? Math.min(99, Math.round((received / download.totalBytes) * 100)) : 0;
            emit();
          }
          callback(null, chunk);
        },
      });

      await pipeline(response.body, meter, createWriteStream(partPath));
      if (installer.size > 0 && received !== installer.size) {
        throw new Error('安装包下载不完整（文件大小不一致），请重试。');
      }
      if (!hasPeHeader(partPath)) {
        throw new Error('下载的文件不是有效的 Windows 安装程序，已删除。');
      }
      const actualSha256 = hasher.digest('hex');
      if (actualSha256 !== expectedSha256) {
        throw new Error('安装包 SHA-256 校验失败，已自动删除以确保安全。');
      }
      if (existsSync(finalPath)) {
        try { unlinkSync(finalPath); } catch { /* ignore */ }
      }
      renameSync(partPath, finalPath);

      download = {
        fileName: safeName,
        filePath: finalPath,
        downloadedBytes: received,
        totalBytes: received,
        percent: 100,
        verifiedSha256: Boolean(expectedSha256),
        sha256: actualSha256,
        ready: true,
      };
      status = 'downloaded';
      emit();
      return getState();
    } catch (cause) {
      if (existsSync(partPath)) {
        try { unlinkSync(partPath); } catch { /* ignore */ }
      }
      const cancelled = controller.signal.aborted && downloadAbort !== controller;
      download = null;
      if (cancelled) {
        status = release?.hasUpdate ? 'available' : 'idle';
        errorMessage = null;
      } else {
        status = 'error';
        errorMessage = controller.signal.aborted
          ? '下载已取消或超时，你可以重试或前往 GitHub 发布页下载。'
          : (cause instanceof Error ? cause.message : '下载安装包失败。');
      }
      emit();
      return getState();
    } finally {
      clearTimeout(timeout);
      if (downloadAbort === controller) downloadAbort = null;
    }
  };

  const installDownloaded = async () => {
    if (status !== 'downloaded' || !download?.ready || !download.filePath || !download.sha256) {
      throw new Error('尚未准备好已下载的安装包。');
    }
    const resolved = path.resolve(download.filePath);
    const parent = path.resolve(updatesDir);
    if (!isRealDirectory(parent) || path.dirname(resolved).toLowerCase() !== parent.toLowerCase() || !existsSync(resolved) || lstatSync(resolved).isSymbolicLink() || !statSync(resolved).isFile()) {
      throw new Error('已下载的安装包不存在，请重新下载。');
    }
    // Verify before starting shutdown; desktop/main.mjs also re-verifies right before spawn after shutdown finishes.
    if (await sha256OfFile(resolved) !== download.sha256) {
      try { unlinkSync(resolved); } catch { /* ignore */ }
      download = null;
      status = 'error';
      errorMessage = '安装前校验失败（文件已被改动），已删除安装包，请重新下载。';
      emit();
      return getState();
    }

    status = 'installing';
    errorMessage = null;
    emit();

    const started = await requestInstallQuit({ filePath: resolved, sha256: download.sha256 });
    if (!started) {
      // Save barrier cancelled quit (e.g. unsaved edit error); keep ready for retry.
      status = 'downloaded';
      emit();
    }
    return getState();
  };

  const trusted = event => trustedWindowEvent(event, window, origin);

  ipcMain.handle('tuji:update-state', event => {
    if (!trusted(event)) throw new Error('Update state is only available to the application page.');
    return getState();
  });

  ipcMain.handle('tuji:update-action', async (event, action, payload) => {
    if (!trusted(event)) throw new Error('Update actions are only available to the application page.');
    switch (action) {
      case 'check':
        return await checkForUpdates({ manual: true });
      case 'set-auto-check': {
        prefs = { ...prefs, autoCheck: Boolean(payload) };
        savePrefs();
        emit();
        return getState();
      }
      case 'skip-version': {
        const nextSkip = typeof payload === 'string' && payload.trim() ? payload.trim() : null;
        prefs = { ...prefs, skippedVersion: nextSkip };
        savePrefs();
        emit();
        return getState();
      }
      case 'download':
        return await startDownload();
      case 'cancel-download': {
        if (downloadAbort) {
          const controller = downloadAbort;
          downloadAbort = null;
          controller.abort();
        }
        return getState();
      }
      case 'install':
        return await installDownloaded();
      case 'open-release-page': {
        const target = release?.releaseUrl && isAllowedReleasePageUrl(release.releaseUrl, repoInfo.owner, repoInfo.repo)
          ? release.releaseUrl
          : repoInfo.releasesUrl;
        await shell.openExternal(target);
        return getState();
      }
      case 'open-data-dir': {
        await shell.openPath(directory);
        return getState();
      }
      case 'open-backup-dir': {
        if (!existsSync(backupDir)) mkdirSync(backupDir, { recursive: true });
        await shell.openPath(backupDir);
        return getState();
      }
      default:
        throw new Error(`未知更新操作：${String(action)}`);
    }
  });

  // Clean up orphaned temporary partial downloads from prior crashed runs.
  cleanupStaleInstallers(updatesDir);

  let startupTimer;
  let repeatTimer;
  if (process.env.TUJI_DISABLE_AUTO_UPDATE !== '1') {
    startupTimer = setTimeout(() => {
      if (!destroyed && shouldRunAutoCheck(prefs)) void checkForUpdates({ manual: false });
    }, AUTO_CHECK_STARTUP_DELAY_MS);
    startupTimer.unref?.();
    repeatTimer = setInterval(() => {
      if (!destroyed && shouldRunAutoCheck(prefs)) void checkForUpdates({ manual: false });
    }, AUTO_CHECK_REPEAT_MS);
    repeatTimer.unref?.();
  }

  return {
    getState,
    destroy() {
      destroyed = true;
      clearTimeout(startupTimer);
      clearInterval(repeatTimer);
      if (downloadAbort) {
        const controller = downloadAbort;
        downloadAbort = null;
        controller.abort();
      }
      ipcMain.removeHandler('tuji:update-state');
      ipcMain.removeHandler('tuji:update-action');
    },
  };
}
