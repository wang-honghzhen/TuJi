const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  const onStatus = callback => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('tuji:splash-status', listener);
    return () => ipcRenderer.removeListener('tuji:splash-status', listener);
  };
  contextBridge.exposeInMainWorld('tujiSplash', Object.freeze({ onStatus }));
}
