import { createReadStream, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ALLOW_LAN_ACCESS,
  DEFAULT_AGENT_BASE_URL,
  DEFAULT_MCP_READ_ONLY,
  DEFAULT_UI_PORT,
  loadSettings,
  normalizeAgentBaseUrl,
  parseBoolean,
  parsePort,
  isLanAddress,
  isRequestAddressAllowed,
  resolveDirectoryPath
} from "./settings.mjs";
import { AgentRunManager } from "./agent-run-manager.mjs";
import { DirectoryBrowser } from "./directory-browser.mjs";
import { SessionRepository } from "./session-store.mjs";
import { WorkspaceManager } from "./workspace-manager.mjs";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const settingsFile = process.env.YOUR_AGENT_SETTINGS_FILE ||
  path.join(projectRoot, ".electron-data", "settings.json");
const savedSettings = loadSettings(settingsFile, {
  agentBaseUrl: DEFAULT_AGENT_BASE_URL,
  mcpRoot: projectRoot,
  uiPort: DEFAULT_UI_PORT,
  mcpReadOnly: DEFAULT_MCP_READ_ONLY,
  allowLanAccess: DEFAULT_ALLOW_LAN_ACCESS
});
const agentBaseUrl = normalizeAgentBaseUrl(
  process.env.AGENT_BASE_URL || savedSettings.agentBaseUrl
);
const uiPort = parsePort(process.env.UI_PORT, savedSettings.uiPort, "UI_PORT");
const mcpRoot = resolveDirectoryPath(
  process.env.MCP_ROOT || savedSettings.mcpRoot
);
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
const uiHost = process.env.UI_HOST ||
  (allowLanAccess ? "0.0.0.0" : "127.0.0.1");
const mcpServerEntry = path.resolve(
  process.env.MCP_SERVER_ENTRY ||
    path.join(
      projectRoot,
      "node_modules",
      "@modelcontextprotocol",
      "server-filesystem",
      "dist",
      "index.js"
    )
);
const workspaceMappingsFile = process.env.YOUR_AGENT_WORKSPACES_FILE ||
  path.join(path.dirname(settingsFile), "workspaces.json");
const sessionsFile = process.env.YOUR_AGENT_SESSIONS_FILE ||
  path.join(path.dirname(settingsFile), "sessions.json");
const serviceInstanceId = randomUUID();

mkdirSync(mcpRoot, { recursive: true });

const workspaceManager = new WorkspaceManager({
  baseRoot: mcpRoot,
  mappingsFile: workspaceMappingsFile,
  serverEntry: mcpServerEntry,
  readOnly: mcpReadOnly
});
const directoryBrowser = new DirectoryBrowser(mcpRoot);
const sessionRepository = new SessionRepository(sessionsFile);

class LocalEventHub {
  constructor() {
    this.clients = new Set();
    this.sequence = 0;
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) client.write(": heartbeat\n\n");
    }, 15000);
    this.heartbeat.unref();
  }

  subscribe(request, response, initialData) {
    response.writeHead(200, {
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no"
    });
    response.write("retry: 1000\n\n");
    this.clients.add(response);
    this.send(response, "sync.ready", initialData);
    request.once("close", () => this.clients.delete(response));
  }

  send(response, type, data) {
    const event = {
      id: ++this.sequence,
      type,
      data,
      timestamp: Date.now()
    };
    response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  broadcast(type, data) {
    for (const client of this.clients) this.send(client, type, data);
  }

  close() {
    clearInterval(this.heartbeat);
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}

const eventHub = new LocalEventHub();
const publishSession = (session, sourceClientId = null) => {
  eventHub.broadcast("session.updated", { session, sourceClientId });
};
const runManager = new AgentRunManager({
  agentBaseUrl,
  sessionRepository,
  workspaceManager,
  publishSession,
  broadcast: (type, data) => eventHub.broadcast(type, data)
});

const mimeTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"]
]);

function resolveRequestPath(url) {
  const pathname = decodeURIComponent(new URL(url, "http://localhost").pathname);
  const requested = pathname === "/" ? "index.html" : pathname.slice(1);
  const resolved = path.resolve(projectRoot, requested);
  if (resolved !== projectRoot && !resolved.startsWith(`${projectRoot}${path.sep}`)) {
    return null;
  }
  return resolved;
}

function sendJson(response, status, body) {
  const content = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-cache",
    "Content-Length": Buffer.byteLength(content),
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(content);
}

function sendApiError(response, error) {
  sendJson(response, error.statusCode || 400, { error: error.message });
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error("Request body is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function runDirectoryPicker(command, args, cancelCodes = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const stdout = [];
    const stderr = [];

    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8").trim() || null);
        return;
      }
      if (cancelCodes.includes(code)) {
        resolve(null);
        return;
      }
      const message = Buffer.concat(stderr).toString("utf8").trim();
      reject(new Error(message || `Directory picker exited with code ${code}`));
    });
  });
}

async function selectNativeDirectory() {
  if (process.platform === "darwin") {
    return runDirectoryPicker(
      "osascript",
      [
        "-e",
        'set selectedFolder to choose folder with prompt "选择当前会话的工作目录"',
        "-e",
        "POSIX path of selectedFolder"
      ],
      [1]
    );
  }

  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dialog.Description = '选择当前会话的工作目录'",
      "$dialog.ShowNewFolderButton = $true",
      "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {",
      "  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "  Write-Output $dialog.SelectedPath",
      "}"
    ].join("\n");
    return runDirectoryPicker(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", script]
    );
  }

  return runDirectoryPicker(
    "zenity",
    ["--file-selection", "--directory", "--title=选择当前会话的工作目录"],
    [1]
  );
}

function requireLocalRequest(request, response) {
  if (isRequestAddressAllowed(
    request.socket.remoteAddress,
    allowLanAccess
  )) return true;
  sendJson(response, 403, { error: "Local access only" });
  return false;
}

async function handleLocalApi(request, response, requestUrl) {
  if (!requireLocalRequest(request, response)) return true;

  if (requestUrl.pathname === "/local-health") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return true;
    }
    sendJson(response, 200, { ready: true, instanceId: serviceInstanceId });
    return true;
  }

  if (requestUrl.pathname === "/local-settings") {
    const activeSettings = {
      agentBaseUrl,
      mcpRoot,
      uiPort,
      mcpReadOnly,
      allowLanAccess
    };

    if (request.method === "GET") {
      sendJson(response, 200, {
        settings: loadSettings(settingsFile, activeSettings),
        active: activeSettings
      });
      return true;
    }

    if (request.method === "PUT") {
      sendJson(response, 403, {
        error: "Web clients cannot modify application settings"
      });
      return true;
    }

    response.writeHead(405, { Allow: "GET, PUT" });
    response.end();
    return true;
}

  if (requestUrl.pathname === "/local-events") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return true;
    }
    eventHub.subscribe(request, response, {
      sessions: sessionRepository.list(),
      runs: runManager.list()
    });
    return true;
  }

  if (requestUrl.pathname === "/local-runs") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return true;
    }
    sendJson(response, 200, { runs: runManager.list() });
    return true;
  }

  if (requestUrl.pathname === "/local-chat/invoke") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end();
      return true;
    }
    try {
      const run = await runManager.start(await readJsonBody(request));
      sendJson(response, 202, { run });
    } catch (error) {
      sendApiError(response, error);
    }
    return true;
  }

  if (requestUrl.pathname === "/local-chat/resume") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end();
      return true;
    }
    try {
      const run = await runManager.resume(await readJsonBody(request));
      sendJson(response, 202, { run });
    } catch (error) {
      sendApiError(response, error);
    }
    return true;
  }

  if (requestUrl.pathname === "/local-chat/cancel") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end();
      return true;
    }
    try {
      const run = await runManager.cancel(await readJsonBody(request));
      sendJson(response, 202, { run });
    } catch (error) {
      sendApiError(response, error);
    }
    return true;
  }

  if (requestUrl.pathname === "/local-sessions") {
    try {
      if (request.method === "GET") {
        sendJson(response, 200, { sessions: sessionRepository.list() });
        return true;
      }
      if (request.method === "PUT") {
        const body = await readJsonBody(request);
        const session = sessionRepository.upsert(
          body.session,
          body.expectedRevision
        );
        publishSession(session, body.clientId);
        sendJson(response, 200, { session });
        return true;
      }
      if (request.method === "PATCH") {
        const body = await readJsonBody(request);
        const session = sessionRepository.patch(
          body.sessionId,
          body.changes,
          body.expectedRevision
        );
        publishSession(session, body.clientId);
        sendJson(response, 200, { session });
        return true;
      }
      if (request.method === "POST") {
        const body = await readJsonBody(request);
        const sessions = sessionRepository.importSessions(body.sessions);
        eventHub.broadcast("sessions.reset", {
          sessions,
          sourceClientId: body.clientId || null
        });
        sendJson(response, 200, { sessions });
        return true;
      }
      if (request.method === "DELETE") {
        const sessionId = requestUrl.searchParams.get("session_id");
        if (runManager.has(sessionId)) {
          const error = new Error("Session has an active run");
          error.statusCode = 409;
          throw error;
        }
        const removed = sessionRepository.remove(
          sessionId,
          requestUrl.searchParams.get("expected_revision") ?? undefined
        );
        if (removed) {
          eventHub.broadcast("session.deleted", {
            sessionId,
            sourceClientId: requestUrl.searchParams.get("client_id")
          });
        }
        sendJson(response, 200, { removed });
        return true;
      }
    } catch (error) {
      sendApiError(response, error);
      return true;
    }

    response.writeHead(405, { Allow: "GET, PUT, PATCH, POST, DELETE" });
    response.end();
    return true;
  }

  if (requestUrl.pathname === "/local-directory-picker") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end();
      return true;
    }
    if (request.headers["x-your-agent-ui"] !== "1") {
      sendJson(response, 403, { error: "Invalid local UI request" });
      return true;
    }
    try {
      const directory = await selectNativeDirectory();
      sendJson(response, 200, { directory });
    } catch (error) {
      sendJson(response, 500, { error: error.message });
    }
    return true;
  }

  if (requestUrl.pathname === "/local-workspace-browser/roots") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return true;
    }
    try {
      sendJson(response, 200, { roots: await directoryBrowser.getRoots() });
    } catch (error) {
      sendApiError(response, error);
    }
    return true;
  }

  if (requestUrl.pathname === "/local-workspace-browser/children") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return true;
    }
    try {
      const result = await directoryBrowser.listChildren(
        requestUrl.searchParams.get("directory_id")
      );
      sendJson(response, 200, result);
    } catch (error) {
      sendApiError(response, error);
    }
    return true;
  }

  if (requestUrl.pathname === "/local-workspace") {
    try {
      if (request.method === "GET") {
        const workspace = workspaceManager.getWorkspace(
          requestUrl.searchParams.get("session_id")
        );
        sendJson(response, 200, { workspace });
        return true;
      }
      if (request.method === "PUT") {
        const body = await readJsonBody(request);
        if (
          Object.hasOwn(body, "directoryId") &&
          Object.hasOwn(body, "workspaceRoot")
        ) {
          const error = new Error(
            "Use either directoryId or workspaceRoot, not both"
          );
          error.statusCode = 400;
          throw error;
        }
        const requestedRoot = Object.hasOwn(body, "directoryId")
          ? await directoryBrowser.resolveDirectory(body.directoryId)
          : body.workspaceRoot;
        const workspace = await workspaceManager.ensureWorkspace(
          body.sessionId,
          requestedRoot
        );
        sendJson(response, 200, { workspace });
        return true;
      }
      if (request.method === "DELETE") {
        const removed = await workspaceManager.removeWorkspace(
          requestUrl.searchParams.get("session_id")
        );
        sendJson(response, 200, { removed });
        return true;
      }
    } catch (error) {
      sendJson(response, 400, { error: error.message });
      return true;
    }

    response.writeHead(405, { Allow: "GET, PUT, DELETE" });
    response.end();
    return true;
  }

  if (requestUrl.pathname === "/local-mcp/tools") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return true;
    }
    try {
      const sessionId = requestUrl.searchParams.get("session_id");
      const workspace = await workspaceManager.ensureWorkspace(sessionId);
      const tools = await workspaceManager.listTools(sessionId);
      sendJson(response, 200, { tools, workspace });
    } catch (error) {
      sendJson(response, 502, { error: error.message });
    }
    return true;
  }

  if (requestUrl.pathname === "/local-mcp/call") {
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" });
      response.end();
      return true;
    }
    try {
      const body = await readJsonBody(request);
      const result = await workspaceManager.callTool(
        body.sessionId,
        body.name,
        body.arguments || {}
      );
      sendJson(response, 200, { result });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return true;
  }

  return false;
}

const uiServer = createServer(async (request, response) => {
  const requestUrl = new URL(request.url || "/", "http://localhost");

  if (requestUrl.pathname.startsWith("/local-")) {
    if (await handleLocalApi(request, response, requestUrl)) return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end();
    return;
  }

  let filePath;
  try {
    filePath = resolveRequestPath(request.url || "/");
  } catch {
    response.writeHead(400);
    response.end("Bad request");
    return;
  }

  if (!filePath) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) throw new Error("Not a file");

    response.writeHead(200, {
      "Cache-Control": "no-cache",
      "Content-Length": fileStat.size,
      "Content-Type": mimeTypes.get(path.extname(filePath).toLowerCase()) ||
        "application/octet-stream"
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    createReadStream(filePath).pipe(response);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
});

let shuttingDown = false;

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  await runManager.close();
  eventHub.close();
  if (uiServer.listening) {
    await new Promise((resolve) => uiServer.close(resolve));
  }
  await workspaceManager.close();
  process.exitCode = exitCode;
}

function listenUi() {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      uiServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      uiServer.off("error", onError);
      resolve();
    };
    uiServer.once("error", onError);
    uiServer.once("listening", onListening);
    uiServer.listen(uiPort, uiHost);
  });
}

function listLanUrls() {
  const urls = new Set();
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === "IPv4" && isLanAddress(address.address)) {
        urls.add(`http://${address.address}:${uiPort}`);
      }
    }
  }
  return [...urls];
}

async function start() {
  await listenUi();
  const mode = mcpReadOnly ? "read-only" : "read-write";
  console.log(`[start] UI: http://${uiHost}:${uiPort}`);
  console.log(`[start] LAN access: ${allowLanAccess ? "enabled" : "disabled"}`);
  if (allowLanAccess) {
    for (const url of listLanUrls()) console.log(`[start] LAN UI: ${url}`);
  }
  console.log(`[start] Workspace parent: ${mcpRoot} (${mode})`);
  console.log("[start] Session MCP processes start on demand");
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

start().catch(async (error) => {
  console.error(`[start] ${error.message}`);
  await shutdown(1);
});
