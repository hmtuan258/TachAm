// Bridge between the page and the main process (the page has no Node access).
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('tachAm', {
    info: () => ipcRenderer.invoke('app:info'),
    pickFile: () => ipcRenderer.invoke('dialog:pickFile'),
    pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
    pickFolder: (current) => ipcRenderer.invoke('dialog:pickFolder', current),
    pathForFile: (file) => webUtils.getPathForFile(file),
    probe: (filePath) => ipcRenderer.invoke('file:probe', filePath),
    start: (params) => ipcRenderer.invoke('job:start', params),
    cancel: () => ipcRenderer.invoke('job:cancel'),
    showItem: (filePath) => ipcRenderer.invoke('shell:showItem', filePath),
    openFolder: (dirPath) => ipcRenderer.invoke('shell:openFolder', dirPath),
    clearCache: () => ipcRenderer.invoke('cache:clear'),
    downloadModel: () => ipcRenderer.invoke('model:download'),
    cancelModelDownload: () => ipcRenderer.invoke('model:cancel'),
    importModel: () => ipcRenderer.invoke('model:import'),
    installPyTorch: () => ipcRenderer.invoke('pytorch:install'),
    cancelPyTorchInstall: () => ipcRenderer.invoke('pytorch:cancel'),
    pickPyTorchPython: () => ipcRenderer.invoke('pytorch:pickPython'),
    minimize: () => ipcRenderer.invoke('window:minimize'),
    flash: () => ipcRenderer.invoke('window:flash'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onModelProgress: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on('model:progress', listener);
        return () => ipcRenderer.removeListener('model:progress', listener);
    },
    onPyTorchProgress: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on('pytorch:progress', listener);
        return () => ipcRenderer.removeListener('pytorch:progress', listener);
    },
    onJobEvent: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on('job:event', listener);
        return () => ipcRenderer.removeListener('job:event', listener);
    },
});
