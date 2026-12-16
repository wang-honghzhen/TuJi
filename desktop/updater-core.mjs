import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const DEFAULT_REPO_OWNER = 'wang-honghzhen';
export const DEFAULT_REPO_NAME = 'TuJi';
export const CURRENT_DATA_SCHEMA_VERSION = 4;
export const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap

const DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

export function parseRepositoryInfo(pkg = {}) {
  const raw = typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url;
  let owner = DEFAULT_REPO_OWNER;
  let repo = DEFAULT_REPO_NAME;
  if (typeof raw === 'string') {
    const match = raw.match(/github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?$/i);
    if (match) {
      owner = match[1];
      repo = match[2];
    }
  }
  const repoUrl = `https://github.com/${owner}/${repo}`;
  return {
    owner,
    repo,
    repoUrl,
    releasesUrl: `${repoUrl}/releases`,
    latestApiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
  };
}

/** Parse SemVer 2.0 (with optional leading "v"). */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4]
    ? match[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease, normalized: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ''}` };
}

/** Return 1 if a > b, -1 if a < b, 0 if equal (or invalid). */
export function compareSemver(aRaw, bRaw) {
  const a = typeof aRaw === 'string' ? parseSemver(aRaw) : aRaw;
  const b = typeof bRaw === 'string' ? parseSemver(bRaw) : bRaw;
  if (!a || !b) return 0;
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1;
  }
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (!ap.length && !bp.length) return 0;
  if (!ap.length) return 1;
  if (!bp.length) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const left = ap[i];
    const right = bp[i];
    if (left === right) continue;
    const leftNum = typeof left === 'number';
    const rightNum = typeof right === 'number';
    if (leftNum && rightNum) return left > right ? 1 : -1;
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return String(left) > String(right) ? 1 : -1;
  }
  return 0;
}

function isLoopbackUrl(url) {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}

export function isAllowedReleasePageUrl(rawUrl, owner = DEFAULT_REPO_OWNER, repo = DEFAULT_REPO_NAME) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    if (url.hostname.toLowerCase() !== 'github.com') return false;
    const prefix = `/${owner}/${repo}/releases`.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    return pathname === prefix || pathname.startsWith(`${prefix}/`);
  } catch {
    return false;
  }
}

export function isAllowedAssetUrl(rawUrl, owner = DEFAULT_REPO_OWNER, repo = DEFAULT_REPO_NAME, { allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return false;
    if (allowLoopbackHttp && isLoopbackUrl(url)) return true;
    if (url.protocol !== 'https:') return false;
    if (url.hostname.toLowerCase() !== 'github.com') return false;
    const prefix = `/${owner}/${repo}/releases/download/`.toLowerCase();
    return url.pathname.toLowerCase().startsWith(prefix);
  } catch {
    return false;
  }
}

/** Validate redirect hops for update downloads (initial URLs must pass `isAllowedAssetUrl`). */
export function isAllowedUpdateUrl(rawUrl, owner = DEFAULT_REPO_OWNER, repo = DEFAULT_REPO_NAME, { allowLoopbackHttp = false } = {}) {
  if (isAllowedAssetUrl(rawUrl, owner, repo, { allowLoopbackHttp })) return true;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return false;
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return host !== 'github.com' && DOWNLOAD_HOSTS.has(host);
  } catch {
    return false;
  }
}

/** Build verbatim NSIS `/DATA_DIR="..."` argument so paths containing spaces are preserved by NSIS GetOptions. */
export function buildInstallerArgs(dataDirectory) {
  const raw = String(dataDirectory ?? '').trim().replace(/"/g, '');
  if (!raw) return [];
  const cleaned = raw.length > 3 ? raw.replace(/[\\/]+$/, '') : raw;
  return [`/DATA_DIR="${cleaned}"`];
}

export function sanitizeInstallerFilename(name) {
  const base = path.basename(String(name ?? '').trim());
  if (!base || base.length > 160 || !/^[0-9A-Za-z][0-9A-Za-z._-]*\.exe$/i.test(base)) {
    return null;
  }
  return base;
}

export function extractSha256Digest(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(raw.trim());
  return match ? match[1].toLowerCase() : null;
}

/** Parse GNU sha256sum files (SHA256SUMS.txt) or single-hash .sha256 files. */
export function parseChecksumFile(text, assetName) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (!lines.length) return null;
  if (lines.length === 1) {
    const single = extractSha256Digest(lines[0]);
    if (single) return single;
  }
  const target = path.basename(String(assetName ?? '')).toLowerCase();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const file = path.basename(match[2].trim()).toLowerCase();
    if (file === target) return match[1].toLowerCase();
  }
  return null;
}

function selectWindowsInstallerAsset(assets, { owner, repo, allowLoopbackHttp }) {
  if (!Array.isArray(assets)) return null;
  const candidates = assets.filter(asset => {
    const name = sanitizeInstallerFilename(asset?.name);
    if (!name) return false;
    return isAllowedAssetUrl(asset?.browser_download_url, owner, repo, { allowLoopbackHttp });
  });
  if (!candidates.length) return null;
  const score = asset => {
    const lower = String(asset.name).toLowerCase();
    if (lower.includes('win-x64-setup.exe')) return 0;
    if (lower.includes('x64') && lower.includes('setup.exe')) return 1;
    if (lower.includes('setup.exe')) return 2;
    return 3;
  };
  candidates.sort((a, b) => score(a) - score(b) || String(a.name).localeCompare(String(b.name)));
  const chosen = candidates[0];
  const chosenName = sanitizeInstallerFilename(chosen.name);
  const checksumAsset = assets.find(asset => {
    const lower = String(asset?.name ?? '').toLowerCase();
    if (!isAllowedAssetUrl(asset?.browser_download_url, owner, repo, { allowLoopbackHttp })) return false;
    return lower === `${chosenName.toLowerCase()}.sha256`
      || lower === 'sha256sums.txt'
      || lower === 'checksums.txt'
      || lower === 'sha256.txt';
  });
  return {
    name: chosenName,
    size: Number.isSafeInteger(chosen.size) && chosen.size > 0 ? chosen.size : 0,
    downloadUrl: chosen.browser_download_url,
    sha256: extractSha256Digest(chosen.digest),
    checksumUrl: checksumAsset?.browser_download_url ?? null,
  };
}

/** Normalize a GitHub `/releases/latest` JSON payload into our stable ReleaseInfo shape. */
export function parseGitHubRelease(payload, currentVersion, {
  owner = DEFAULT_REPO_OWNER,
  repo = DEFAULT_REPO_NAME,
  allowLoopbackHttp = false,
} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('仓库返回的版本信息格式无效。');
  }
  if (payload.draft === true || payload.prerelease === true) {
    return null;
  }
  const tagName = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const parsed = parseSemver(tagName);
  if (!parsed) {
    throw new Error(`仓库最新标签“${tagName || '空'}”不是有效的语义化版本号。`);
  }
  const fallbackReleaseUrl = `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`;
  const releaseUrl = isAllowedReleasePageUrl(payload.html_url, owner, repo) ? payload.html_url : fallbackReleaseUrl;
  const rawBody = typeof payload.body === 'string' ? payload.body.trim() : '';
  const notes = rawBody.length > 16384 ? `${rawBody.slice(0, 16383)}…` : rawBody;
  const installer = selectWindowsInstallerAsset(payload.assets, { owner, repo, allowLoopbackHttp });

  return {
    version: parsed.normalized,
    tagName,
    title: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : tagName,
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
    releaseUrl,
    notes,
    installer,
    hasUpdate: compareSemver(parsed.normalized, currentVersion) > 0,
  };
}

export function defaultUpdatePrefs() {
  return {
    version: 1,
    autoCheck: true,
    skippedVersion: null,
    lastCheckedAt: null,
    lastKnownRelease: null,
  };
}

export function readUpdatePrefs(filePath) {
  const defaults = defaultUpdatePrefs();
  if (!filePath || !existsSync(filePath)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return {
      version: 1,
      autoCheck: typeof parsed.autoCheck === 'boolean' ? parsed.autoCheck : true,
      skippedVersion: typeof parsed.skippedVersion === 'string' && parseSemver(parsed.skippedVersion)
        ? parseSemver(parsed.skippedVersion).normalized
        : null,
      lastCheckedAt: typeof parsed.lastCheckedAt === 'string' && Number.isFinite(Date.parse(parsed.lastCheckedAt))
        ? parsed.lastCheckedAt
        : null,
      lastKnownRelease: parsed.lastKnownRelease && typeof parsed.lastKnownRelease === 'object' && !Array.isArray(parsed.lastKnownRelease)
        && typeof parsed.lastKnownRelease.version === 'string' && parseSemver(parsed.lastKnownRelease.version)
        ? parsed.lastKnownRelease
        : null,
    };
  } catch {
    return defaults;
  }
}

export function writeUpdatePrefs(filePath, prefs) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify({
    version: 1,
    autoCheck: Boolean(prefs.autoCheck),
    skippedVersion: prefs.skippedVersion ?? null,
    lastCheckedAt: prefs.lastCheckedAt ?? null,
    lastKnownRelease: prefs.lastKnownRelease ?? null,
  }, null, 2) + '\n';
  const temp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(temp, payload, 'utf8');
    renameSync(temp, filePath);
  } finally {
    if (existsSync(temp)) {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
  }
}

export function shouldRunAutoCheck(prefs, nowMs = Date.now(), intervalMs = AUTO_CHECK_INTERVAL_MS) {
  if (!prefs?.autoCheck) return false;
  if (!prefs.lastCheckedAt) return true;
  const last = Date.parse(prefs.lastCheckedAt);
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= intervalMs;
}

/** Build a clear, actionable desktop startup error message for packaged Electron dialogs. */
export function formatStartupError(error, dataDirectory) {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  const lines = [raw];
  if (/更新版本|高于本应用支持|高于当前应用支持/.test(raw)) {
    lines.push('', '提示：你的本地数据已由更新版本的图记升级，旧版本已拒绝打开以避免破坏数据。请前往 GitHub 发布页下载安装最新版本。');
  } else if (/api-config\.json|API 配置/.test(raw) && dataDirectory) {
    lines.push('', `请检查配置文件：${path.join(dataDirectory, 'api-config.json')}`);
  } else if (/已有本地服务在运行/.test(raw)) {
    lines.push('', '提示：请先完全退出已打开的图记窗口（包括系统托盘中的图标），再重新启动。');
  }
  if (dataDirectory) {
    lines.push('', `数据目录：${dataDirectory}`, `自动备份目录：${path.join(dataDirectory, 'backups')}`);
  }
  return lines.join('\n');
}
