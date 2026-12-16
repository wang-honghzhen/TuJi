const SPLASH_FIRST_PAINT_MS = 600;
const MAIN_HANDOFF_TIMEOUT_MS = 5000;
const MAIN_READY_CHANNEL = 'tuji:main-ready';

export function createSplash({ window, version, onUserClose }) {
  const contents = window.webContents;
  let splashClosedByHandoff = false;
  let painted = false;
  let text = '正在加载本地数据…';
  let firstPaintTimer;
  let resolveFirstPaint;

  function finishFirstPaint() {
    clearTimeout(firstPaintTimer);
    resolveFirstPaint?.();
    resolveFirstPaint = undefined;
  }

  function dismiss() {
    finishFirstPaint();
    if (window.isDestroyed()) return;
    splashClosedByHandoff = true;
    window.destroy();
  }

  function sendStatus() {
    if (painted && !window.isDestroyed()) contents.send('tuji:splash-status', { text, version: `v${version}` });
  }

  window.once('ready-to-show', () => {
    if (splashClosedByHandoff || window.isDestroyed()) return;
    painted = true;
    window.show();
    sendStatus();
    finishFirstPaint();
  });
  window.once('closed', () => {
    finishFirstPaint();
    if (!splashClosedByHandoff) onUserClose();
  });
  contents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) dismiss();
  });
  contents.once('render-process-gone', dismiss);
  // The inline subscriber can finish loading after the initial paint.
  contents.once('did-finish-load', sendStatus);

  return {
    get closedByHandoff() { return splashClosedByHandoff; },
    load(file) {
      return new Promise(resolve => {
        resolveFirstPaint = resolve;
        // Release startup if the first paint is slow on a busy disk, while letting
        // the splash still appear until the main window takes over.
        firstPaintTimer = setTimeout(finishFirstPaint, SPLASH_FIRST_PAINT_MS);
        try { void window.loadFile(file).catch(dismiss); }
        catch { dismiss(); }
      });
    },
    setStatus(status) { text = status; sendStatus(); },
    focus() {
      if (window.isDestroyed()) return false;
      if (painted) {
        window.show();
        window.focus();
      }
      return true;
    },
    dismiss,
  };
}

export function createMainHandoff({ window, splash, ipcMain, isShuttingDown, onFailure }) {
  const contents = window.webContents;
  let painted = false;
  let appReady = false;
  let fallbackTimedOut = false;
  let revealed = false;
  let disposed = false;
  let timer;

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    ipcMain.off(MAIN_READY_CHANNEL, onAppReady);
    window.off('ready-to-show', onPainted);
    window.off('closed', onMainClosed);
    contents.off('did-fail-load', onLoadFailed);
    contents.off('render-process-gone', onRendererGone);
  }

  function reveal() {
    if (revealed || disposed || isShuttingDown() || window.isDestroyed()) return false;
    revealed = true;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    splash?.dismiss();
    dispose();
    return true;
  }

  function tryReveal() {
    if ((painted && appReady) || fallbackTimedOut) reveal();
  }

  function onAppReady(event) {
    if (window.isDestroyed() || event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame) return;
    appReady = true;
    tryReveal();
  }

  function onPainted() {
    painted = true;
    tryReveal();
  }

  function fail(error) {
    if (disposed || isShuttingDown()) return;
    dispose();
    splash?.dismiss();
    onFailure(error);
  }

  function onLoadFailed(_event, code, description, _url, isMainFrame) {
    if (isMainFrame && code !== -3) fail(new Error(`主界面加载失败（${description}，${code}）。`));
  }

  function onRendererGone(_event, { reason }) {
    fail(new Error(`主界面进程在启动期间退出（${reason}）。`));
  }

  function onMainClosed() {
    fail(new Error('主窗口在启动期间关闭。'));
  }

  ipcMain.on(MAIN_READY_CHANNEL, onAppReady);
  window.once('ready-to-show', onPainted);
  window.once('closed', onMainClosed);
  contents.on('did-fail-load', onLoadFailed);
  contents.once('render-process-gone', onRendererGone);

  return {
    get revealed() { return revealed; },
    async navigate(url) {
      if (!disposed) {
        timer = setTimeout(() => {
          fallbackTimedOut = true;
          tryReveal();
        }, MAIN_HANDOFF_TIMEOUT_MS);
      }
      try { await window.loadURL(url); }
      catch (error) { if (error?.errno !== -3 && error?.code !== 'ERR_ABORTED') throw error; }
    },
    reveal,
    dispose,
  };
}
