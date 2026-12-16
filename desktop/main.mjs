import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCredentialStorage } from '../scripts/credential-storage.mjs';
import { resolveDataDirectory } from './data-directory.mjs';
import { attachWindowControls } from './window-controls.mjs';
import { createCompanion } from './companion.mjs';
import { createMainHandoff, createSplash } from './splash.mjs';
import { attachUpdater, sha256OfFile } from './updater.mjs';
import { buildInstallerArgs, formatStartupError } from './updater-core.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let appVersion = app.getVersion();
try {
  const pkg = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  if (typeof pkg.version === 'string' && pkg.version.trim()) appVersion = pkg.version.trim();
} catch { /* fallback to Electron app.getVersion() */ }
app.setName('图记');
app.setAppUserModelId('io.github.wang-honghzhen.tuji');
Menu.setApplicationMenu(null);
let directory;
try {
  directory = resolveDataDirectory({ appData: app.getPath('appData'), installDirectory: path.dirname(process.execPath),
    projectRoot, packaged: app.isPackaged, override: process.env.QIXUE_DATA_DIR });
} catch (error) {
  dialog.showErrorBox('无法打开图记数据目录', error instanceof Error ? error.message : '请重新运行安装程序选择可用的数据目录。');
  app.exit(1);
}
app.setPath('userData', path.join(directory, 'desktop-profile'));
if (!app.requestSingleInstanceLock() || process.argv.includes('--quit')) { app.quit(); }
else {
  let window;
  let splash;
  let handoff;
  let host;
  let vite;
  let companion;
  let updater;
  let pendingStartupResource;
  let pendingInstaller = null;
  let startingUp = true;
  let startupFailed = false;
  let shuttingDown = false;
  let mayQuit = false;
  const credentialStorage = createCredentialStorage(directory, { safeStorage });
  const shutdown = async () => {
    if (shuttingDown) return false;
    shuttingDown = true;
    // Only a revealed editor can have user edits to flush.
    try { if (handoff?.revealed && !startupFailed) await companion?.beforeQuit(); }
    catch (error) {
      shuttingDown = false;
      pendingInstaller = null;
      try { process.stdout.write('QIXUE_SHUTDOWN_CANCELLED\n'); } catch { /* ignore */ }
      console.error('图记退出前保存失败', error);
      dialog.showErrorBox('请先保存编辑内容', String(error?.message ?? error));
      return false;
    }
    handoff?.dispose();
    splash?.dismiss();
    companion?.destroy();
    updater?.destroy();
    if (window && !window.isDestroyed()) window.destroy();
    // A server created after the quit request still belongs to this shutdown.
    await pendingStartupResource?.catch(() => {});
    try { process.stdout.write('QIXUE_SHUTDOWN_DRAINING\n'); } catch { /* ignore */ }
    host?.beginShutdown();
    try { await vite?.close(); } catch (error) { console.error('关闭开发服务失败', error); }
    try { await host?.close(); } catch (error) { console.error('关闭本地服务失败', error); }
    if (pendingInstaller) {
      const { filePath: installerPath, sha256: expectedSha256 } = pendingInstaller;
      pendingInstaller = null;
      try {
        if (!existsSync(installerPath) || lstatSync(installerPath).isSymbolicLink() || !statSync(installerPath).isFile()) {
          throw new Error('安装包文件已缺失或被替换。');
        }
        const finalDigest = await sha256OfFile(installerPath);
        if (finalDigest !== expectedSha256) {
          throw new Error('启动前最终 SHA-256 校验未通过，已中止安装以确保安全。');
        }
        const quotedExe = `"${installerPath.replace(/"/g, '')}"`;
        const child = spawn(installerPath, buildInstallerArgs(directory), {
          argv0: quotedExe,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          windowsVerbatimArguments: true,
        });
        child.on('error', err => console.error('安装包进程启动异常', err));
        child.unref();
      } catch (error) {
        console.error('启动安装包失败', error);
        if (process.env.TUJI_NO_ERROR_DIALOG !== '1') {
          dialog.showErrorBox('无法启动安装程序', `安装包启动失败：${error instanceof Error ? error.message : String(error)}\n\n你也可以前往 GitHub 发布页手动下载安装。`);
        }
      }
    }
    mayQuit = true; if (process.exitCode === 1) app.exit(1); else app.quit();
    return true;
  };
  const requestInstallQuit = async installSpec => {
    if (shuttingDown) return false;
    pendingInstaller = installSpec;
    const proceeded = await shutdown();
    if (!proceeded) pendingInstaller = null;
    return proceeded;
  };
  function failStartup(error) {
    if (shuttingDown || startupFailed) return;
    startupFailed = true;
    splash?.dismiss();
    console.error(`图记桌面启动失败：${error instanceof Error ? error.message : '未知错误'}`);
    if (process.env.TUJI_NO_ERROR_DIALOG !== '1') {
      dialog.showErrorBox('图记启动失败', formatStartupError(error, directory));
    }
    process.exitCode = 1;
    void shutdown();
  }
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--quit')) { void shutdown(); return; }
    if (shuttingDown || startupFailed) return;
    if (!handoff?.revealed && splash?.focus()) return;
    if (companion) void companion.showMain();
  });
  app.on('before-quit', event => { if (!mayQuit) { event.preventDefault(); void shutdown().catch(() => { mayQuit = true; app.quit(); }); } });
  app.on('window-all-closed', () => {
    if (!companion && (!startingUp || !splash?.closedByHandoff) && BrowserWindow.getAllWindows().length === 0) void shutdown();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void shutdown(); });
  process.stdin.setEncoding('utf8');
  let control = '';
  process.stdin.on('data', chunk => {
    control += chunk;
    for (let end; (end = control.indexOf('\n')) >= 0;) {
      const command = control.slice(0, end).trim(); control = control.slice(end + 1);
      if (command === 'QIXUE_SHUTDOWN') void shutdown();
    }
  });
  // Electron emits ready after the main ESM finishes evaluating. Awaiting it at
  // module top level would make startup wait for itself.
  void app.whenReady().then(async () => { try {
    if (shuttingDown) return;
    const icon = path.join(projectRoot, app.isPackaged ? 'dist' : 'public', 'brand', 'app-icon.png');
    try {
      const splashWindow = new BrowserWindow({ width: 480, height: 296, frame: false, resizable: false,
        minimizable: false, maximizable: false, center: true, show: false, backgroundColor: '#050912',
        skipTaskbar: false, title: '图记', icon,
        webPreferences: { preload: path.join(projectRoot, 'desktop', 'splash-preload.cjs'),
          contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInWorker: false,
          webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, spellcheck: false } });
      splashWindow.removeMenu();
      splashWindow.setMenuBarVisibility(false);
      splashWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      splashWindow.webContents.on('will-navigate', event => event.preventDefault());
      splashWindow.webContents.on('will-attach-webview', event => event.preventDefault());
      splash = createSplash({ window: splashWindow, version: appVersion, onUserClose: () => {
        if (!handoff?.revealed && !shuttingDown) void shutdown();
      } });
      await splash.load(path.join(projectRoot, 'desktop', 'splash.html'));
    } catch (error) {
      splash?.dismiss();
      console.warn('启动窗口加载失败', error);
    }
    if (shuttingDown) return;
    const runtimeRoot = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : projectRoot;
    if (app.isPackaged && !process.env.QIXUE_OCR_DATA_DIR) process.env.QIXUE_OCR_DATA_DIR = path.join(process.resourcesPath, 'ocr');
    const runtimeDirectory = !app.isPackaged && process.env.TUJI_WORKSPACE_RUNTIME
      ? process.env.TUJI_WORKSPACE_RUNTIME : path.join(runtimeRoot, 'dist-ai');
    const useVite = !app.isPackaged && Boolean(process.env.QIXUE_USE_VITE);
    const runtimeModule = await import(pathToFileURL(path.join(runtimeDirectory, 'server.cjs')).href);
    if (shuttingDown) return;
    const runtime = runtimeModule.default ?? runtimeModule;
    pendingStartupResource = runtime.startApplicationServer({ databasePath: path.join(directory, 'qixue.sqlite'),
      artifactDirectory: path.join(directory, 'artifacts'), credentialStorage, port: Number(process.env.QIXUE_PORT ?? 0),
      ...(useVite ? {} : { distDirectory: path.join(projectRoot, 'dist') }) }).then(server => { host = server; });
    await pendingStartupResource;
    if (shuttingDown) return;
    if (useVite) {
      splash?.setStatus('正在准备开发界面…');
      const { createServer } = await import('vite');
      if (shuttingDown) return;
      pendingStartupResource = createServer({ root: projectRoot, configFile: path.join(projectRoot, 'vite.config.ts'),
        server: { middlewareMode: true, host: '127.0.0.1', hmr: { server: host.server },
          ...(process.env.TUJI_WORKSPACE_RUNTIME ? {watch:{ignored:['**/docs/**','**/scripts/**','**/release/**']}} : {}) }, appType: 'spa' })
        .then(server => { vite = server; });
      await pendingStartupResource;
      if (shuttingDown) return;
      host.setMiddleware(vite.middlewares);
    }
    splash?.setStatus('正在启动界面…');
    window = new BrowserWindow({ width: 1450, height: 920, minWidth: 960, minHeight: 620, frame: false,
      title: '图记', icon, backgroundColor: '#020617', show: false,
      webPreferences: { preload: path.join(projectRoot, 'desktop', 'preload.cjs'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInWorker: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, spellcheck: false } });
    globalThis.__tujiSetWorkspaceMainWindow?.(window);
    handoff = createMainHandoff({ window, splash, ipcMain, isShuttingDown: () => shuttingDown, onFailure: failStartup });
    window.removeMenu(); window.setMenuBarVisibility(false);
    attachWindowControls(window, host.url);
    updater = attachUpdater({ window, origin: host.url, directory, projectRoot, currentVersion: appVersion, requestInstallQuit });
    const secure = targetWindow => {
    targetWindow.webContents.setWindowOpenHandler(({ url }) => {
      // Source links open in the system browser, never inside the local workspace.
      try {
        const target = new URL(url);
        if (['http:', 'https:'].includes(target.protocol) && target.hostname && !target.username && !target.password) void shell.openExternal(target.href).catch(() => {});
      } catch { /* Ignore malformed links. */ }
      return { action: 'deny' };
    });
    targetWindow.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== host.url) event.preventDefault(); });
    targetWindow.webContents.on('will-attach-webview', event => event.preventDefault());
    targetWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    };
    secure(window);
    companion = createCompanion({ main: window, origin: host.url, preload: path.join(projectRoot, 'desktop', 'preload.cjs'),
      icon: path.join(projectRoot, 'desktop', 'assets', 'app-icon.ico'), directory, secure, quit: shutdown,
      revealMain: () => shuttingDown || startupFailed || handoff.reveal(),
      onPrepareProgress: () => { if (shuttingDown) { try { process.stdout.write('QIXUE_SHUTDOWN_ALIVE\n'); } catch { /* ignore */ } } } });
    await handoff.navigate(host.url);
    if (shuttingDown) return;
  } catch (error) {
    failStartup(error);
  } finally { startingUp = false; } });
}
