// Bridge between the page and the main process (the page has no Node access).
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('tachAm', {
    info: () => ipcRenderer.invoke('app:info'),
    pickFile: () => ipcRenderer.invoke('dialog:pickFile'),
    pickFolder: (current) => ipcRenderer.invoke('dialog:pickFolder', current),
    pathForFile: (file) => webUtils.getPathForFile(file),
    probe: (filePath) => ipcRenderer.invoke('file:probe', filePath),
    start: (params) => ipcRenderer.invoke('job:start', params),
    cancel: () => ipcRenderer.invoke('job:cancel'),
    showItem: (filePath) => ipcRenderer.invoke('shell:showItem', filePath),
    openFolder: (dirPath) => ipcRenderer.invoke('shell:openFolder', dirPath),
    clearCache: () => ipcRenderer.invoke('cache:clear'),
    onJobEvent: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on('job:event', listener);
        return () => ipcRenderer.removeListener('job:event', listener);
    },
});
