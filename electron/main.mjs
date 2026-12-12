import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import {
  DEFAULT_ALLOW_LAN_ACCESS,
  DEFAULT_AGENT_BASE_URL,
  DEFAULT_MCP_READ_ONLY,
  DEFAULT_UI_PORT,
  loadSettings,
  normalizeAgentBaseUrl,
  parseBoolean,
  parsePort,
  resolveDirectoryPath,
  saveSettings as persistSettings,
  validateSettings
} from "../js/settings.mjs";

const electronDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = app.getAppPath();
const isPackaged = app.isPackaged && path.basename(appRoot) === "app.asar";
const projectRoot = isPackaged ? process.resourcesPath : path.resolve(electronDir, "..");
const preloadEntry = path.join(electronDir, "preload.cjs");
const runtimeDataRoot = process.env.YOUR_AGENT_RUNTIME_DATA ||
  (isPackaged ? null : path.join(projectRoot, ".electron-data"));

if (runtimeDataRoot) {
  for (const name of ["cache", "crash-dumps", "logs", "session", "user"]) {
    mkdirSync(path.join(runtimeDataRoot, name), { recursive: true });
  }
  app.setPath("cache", path.join(runtimeDataRoot, "cache"));
  app.setPath("crashDumps", path.join(runtimeDataRoot, "crash-dumps"));
  app.setPath("logs", path.join(runtimeDataRoot, "logs"));
  app.setPath("sessionData", path.join(runtimeDataRoot, "session"));
  app.setPath("userData", path.join(runtimeDataRoot, "user"));
}

const serviceEntry = path.join(appRoot, "js", "start.mjs");
const mcpServerEntry = isPackaged
  ? path.join(
      process.resourcesPath,
      "app.asar.unpacked",
      "node_modules",
      "@modelcontextprotocol",
      "server-filesystem",
      "dist",
      "index.js"
    )
  : path.join(
      projectRoot,
      "node_modules",
      "@modelcontextprotocol",
      "server-filesystem",
      "dist",
      "index.js"
    );
const defaultMcpRoot = isPackaged
  ? path.join(app.getPath("home"), "your-agent")
  : projectRoot;
const settingsFile = process.env.YOUR_AGENT_SETTINGS_FILE ||
  (isPackaged
    ? path.join(app.getPath("userData"), "settings.json")
    : path.join(projectRoot, ".electron-data", "settings.json"));

const savedSettings = loadSettings(settingsFile, {
  agentBaseUrl: DEFAULT_AGENT_BASE_URL,
  mcpRoot: defaultMcpRoot,
  uiPort: DEFAULT_UI_PORT,
  mcpReadOnly: DEFAULT_MCP_READ_ONLY,
  allowLanAccess: DEFAULT_ALLOW_LAN_ACCESS
});
const agentBaseUrl = normalizeAgentBaseUrl(
  process.env.AGENT_BASE_URL || savedSettings.agentBaseUrl
);
const mcpRoot = resolveDirectoryPath(process.env.MCP_ROOT || savedSettings.mcpRoot);
if (isPackaged && mcpRoot === defaultMcpRoot) {
  mkdirSync(defaultMcpRoot, { recursive: true });
}
const uiPort = parsePort(process.env.UI_PORT, savedSettings.uiPort, "UI_PORT");
const mcpReadOnly = parseBoolean(
  process.env.MCP_READ_ONLY,
  savedSettings.mcpReadOnly,
  "MCP_READ_ONLY"
);
const allowLanAccess = parseBoolean(
  process.env.ALLOW_LAN_ACCESS,
  savedSettings.allowLanAccess,
  "ALLOW_LAN_ACCESS"
);
const serviceHost = process.env.UI_HOST ||
  (allowLanAccess ? "0.0.0.0" : "127.0.0.1");
const browserHost = serviceHost === "0.0.0.0"
  ? "127.0.0.1"
  : serviceHost === "::"
    ? "[::1]"
    : serviceHost;
const uiUrl = `http://${browserHost}:${uiPort}`;
const activeSettings = {
  agentBaseUrl,
  mcpRoot,
  uiPort,
  mcpReadOnly,
  allowLanAccess
};

let mainWindow = null;
let serviceProcess = null;
let quitting = false;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForUi() {
  let lastError;

  for (let attempt = 1; attempt <= 80; attempt += 1) {
    if (!serviceProcess || serviceProcess.exitCode !== null) {
      throw new Error("Local service exited before the UI became ready");
    }

    try {
      const response = await fetch(`${uiUrl}/local-health`);
      if (response.ok) return;
      lastError = new Error(`UI readiness check returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    await delay(250);
  }

  throw new Error(`UI did not become ready: ${lastError?.message}`);
}

function startLocalService() {
  serviceProcess = spawn(process.execPath, [serviceEntry], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      AGENT_BASE_URL: agentBaseUrl,
      MCP_ROOT: mcpRoot,
      MCP_SERVER_ENTRY: mcpServerEntry,
      MCP_READ_ONLY: String(mcpReadOnly),
      ALLOW_LAN_ACCESS: String(allowLanAccess),
      UI_HOST: serviceHost,
      UI_PORT: String(uiPort),
      YOUR_AGENT_SETTINGS_FILE: settingsFile
    },
    stdio: ["ignore", "inherit", "inherit", "ipc"]
  });

  serviceProcess.on("message", (message) => {
    if (message?.type !== "app:restart" || quitting) return;
    app.relaunch();
    app.quit();
  });

  serviceProcess.once("error", (error) => {
    console.error(`[electron] Failed to start local service: ${error.message}`);
    if (!quitting) app.quit();
  });

  serviceProcess.once("exit", (code, signal) => {
    serviceProcess = null;
    if (quitting) return;
    console.error(
      `[electron] Local service exited unexpectedly (${signal || `code ${code}`})`
    );
    app.quit();
  });
}

async function stopLocalService() {
  if (!serviceProcess || serviceProcess.exitCode !== null) return;

  const child = serviceProcess;
  const exited = new Promise((resolve) => child.once("exit", resolve));

  if (process.platform === "win32" && child.pid) {
    const taskkill = spawn(
      "taskkill",
      ["/pid", String(child.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" }
    );
    await new Promise((resolve) => {
      taskkill.once("error", resolve);
      taskkill.once("exit", resolve);
    });
    return;
  }

  child.kill("SIGTERM");

  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: "your-agent",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadEntry,
      sandbox: true
    }
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  void mainWindow.loadURL(uiUrl);
}

const hasLock = app.requestSingleInstanceLock();

if (!hasLock) {
  app.quit();
} else {
  ipcMain.handle("settings:select-directory", async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory", "createDirectory"]
    });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle("settings:save", (event, input) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      throw new Error("Settings can only be changed from the desktop window");
    }
    const settings = validateSettings(input);
    persistSettings(settingsFile, settings);
    return {
      settings,
      restartRequired:
        JSON.stringify(settings) !== JSON.stringify(activeSettings)
    };
  });

  ipcMain.handle("app:restart", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    app.relaunch();
    app.quit();
    return true;
  });

  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on("window-all-closed", () => app.quit());

  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void stopLocalService().finally(() => app.quit());
  });

  app.whenReady()
    .then(async () => {
      startLocalService();
      await waitForUi();
      createWindow();
    })
    .catch((error) => {
      console.error(`[electron] ${error.message}`);
      app.quit();
    });
}
