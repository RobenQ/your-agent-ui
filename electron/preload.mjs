import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("desktopApp", Object.freeze({
  platform: process.platform,
  restart: () => ipcRenderer.invoke("app:restart"),
  selectDirectory: () => ipcRenderer.invoke("settings:select-directory"),
  versions: Object.freeze({
    chrome: process.versions.chrome,
    electron: process.versions.electron
  })
}));
