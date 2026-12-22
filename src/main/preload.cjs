const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  openFolder: (sessionId) => ipcRenderer.invoke('open-folder', sessionId),
  login: (agent) => ipcRenderer.invoke('login', agent),
});
