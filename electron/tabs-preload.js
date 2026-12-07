const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fon', {
  show: (name) => ipcRenderer.send('tab:show', name),
  reload: () => ipcRenderer.send('tab:reload'),
  back: () => ipcRenderer.send('tab:back'),
  home: () => ipcRenderer.send('tab:home'),
  list: () => ipcRenderer.invoke('tab:list'),
  onActive: (cb) => ipcRenderer.on('tab:active', (_e, name) => cb(name)),
  onUrl: (cb) => ipcRenderer.on('tab:url', (_e, data) => cb(data)),
});
