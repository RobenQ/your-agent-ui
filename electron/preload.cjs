const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopApp", Object.freeze({
  platform: process.platform,
  restart: () => ipcRenderer.invoke("app:restart"),
  saveSettings: (settings) => ipcRenderer.invoke("settings:save", settings),
  selectDirectory: () => ipcRenderer.invoke("settings:select-directory"),
  versions: Object.freeze({
    chrome: process.versions.chrome,
    electron: process.versions.electron
  })
}));
