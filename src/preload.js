const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('rz', {
  listDrives: () => ipcRenderer.invoke('list-drives'),
  startScan: (opts) => ipcRenderer.invoke('start-scan', opts),
  stopScan: () => ipcRenderer.invoke('stop-scan'),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  pickImage: () => ipcRenderer.invoke('pick-image'),
  previewFile: (p) => ipcRenderer.invoke('preview-file', p),
  recoverFiles: (args) => ipcRenderer.invoke('recover-files', args),
  saveScan: (a) => ipcRenderer.invoke('save-scan', a),
  loadScan: (a) => ipcRenderer.invoke('load-scan', a),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  engineInfo: () => ipcRenderer.invoke('engine-info'),
  onProgress: (cb) => ipcRenderer.on('scan-progress', (e, d) => cb(d)),
  onDone: (cb) => ipcRenderer.on('scan-done', (e, d) => cb(d))
});
contextBridge.exposeInMainWorld('rzTest', {
  shot: (name) => ipcRenderer.invoke('test-shot', name)
});
