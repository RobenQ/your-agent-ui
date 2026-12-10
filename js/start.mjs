import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FilesystemMcpClient } from "./filesystem-mcp-client.mjs";
import {
  DEFAULT_MCP_PORT,
  DEFAULT_MCP_READ_ONLY,
  DEFAULT_UI_PORT,
  loadSettings,
  parseBoolean,
  parsePort,
  resolveDirectoryPath,
  saveSettings,
  validateSettings
} from "./settings.mjs";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const settingsFile = process.env.YOUR_AGENT_SETTINGS_FILE ||
  path.join(projectRoot, ".electron-data", "settings.json");
const savedSettings = loadSettings(settingsFile, {
  mcpRoot: projectRoot,
  uiPort: DEFAULT_UI_PORT,
  mcpPort: DEFAULT_MCP_PORT,
  mcpReadOnly: DEFAULT_MCP_READ_ONLY
});
const uiHost = process.env.UI_HOST || "127.0.0.1";
const uiPort = parsePort(process.env.UI_PORT, savedSettings.uiPort, "UI_PORT");
const mcpHost = process.env.MCP_HOST || "127.0.0.1";
const mcpPort = parsePort(process.env.MCP_PORT, savedSettings.mcpPort, "MCP_PORT");
const mcpRoot = resolveDirectoryPath(
  process.env.MCP_ROOT || savedSettings.mcpRoot
);
const mcpReadOnly = parseBoolean(
  process.env.MCP_READ_ONLY,
  savedSettings.mcpReadOnly
);
const mcpClientHost = mcpHost === "0.0.0.0" || mcpHost === "::"
  ? "127.0.0.1"
  : mcpHost;
const mcpClientUrl = `http://${formatUrlHost(mcpClientHost)}:${mcpPort}/mcp`;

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

function formatUrlHost(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" ||
    address === "::ffff:127.0.0.1";
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("Request body is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const uiServer = createServer(async (request, response) => {
  const requestUrl = new URL(request.url || "/", "http://localhost");

  if (requestUrl.pathname === "/local-settings") {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      sendJson(response, 403, { error: "Local access only" });
      return;
    }

    const activeSettings = {
      mcpRoot,
      uiPort,
      mcpPort,
      mcpReadOnly
    };

    if (request.method === "GET") {
      sendJson(response, 200, {
        settings: loadSettings(settingsFile, activeSettings),
        active: activeSettings
      });
      return;
    }

    if (request.method === "PUT") {
      try {
        const settings = validateSettings(await readJsonBody(request));
        saveSettings(settingsFile, settings);
        sendJson(response, 200, {
          settings,
          restartRequired: JSON.stringify(settings) !== JSON.stringify(activeSettings)
        });
      } catch (error) {
        sendJson(response, 400, { error: error.message });
      }
      return;
    }

    response.writeHead(405, { Allow: "GET, PUT" });
    response.end();
    return;
  }

  if (requestUrl.pathname === "/local-mcp/tools") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return;
    }
    if (!mcpClient) {
      sendJson(response, 503, { error: "MCP client is not ready" });
      return;
    }
    try {
      sendJson(response, 200, { tools: await mcpClient.listTools() });
    } catch (error) {
      sendJson(response, 502, { error: error.message });
    }
    return;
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
const mcpArgs = [
  mcpServerEntry,
  "--transport",
  "streamable-http"
];
if (mcpReadOnly) mcpArgs.push("--read-only");
mcpArgs.push(mcpRoot);

const mcpProcess = spawn(process.execPath, mcpArgs, {
  cwd: mcpRoot,
  env: {
    ...process.env,
    HOST: mcpHost,
    PORT: String(mcpPort)
  },
  stdio: "inherit"
});

let shuttingDown = false;
let mcpClient = null;

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (uiServer.listening) {
    await new Promise((resolve) => uiServer.close(resolve));
  }
  if (mcpClient) {
    await mcpClient.close().catch((error) => {
      console.error(`[start] Failed to close MCP client: ${error.message}`);
    });
    mcpClient = null;
  }
  if (!mcpProcess.killed) mcpProcess.kill("SIGTERM");
  process.exitCode = exitCode;
}

async function connectMcpClient() {
  const attempts = 40;
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (shuttingDown) throw new Error("Startup cancelled");

    const candidate = new FilesystemMcpClient({ url: mcpClientUrl });
    try {
      await candidate.connect();
      const tools = await candidate.listTools();
      mcpClient = candidate;
      return tools;
    } catch (error) {
      lastError = error;
      await candidate.close().catch(() => {});
      if (attempt < attempts) await delay(250);
    }
  }

  throw new Error(
    `Filesystem MCP client could not connect to ${mcpClientUrl}: ${lastError?.message}`
  );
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

mcpProcess.once("error", async (error) => {
  console.error(`[start] Failed to launch Filesystem MCP: ${error.message}`);
  await shutdown(1);
});

mcpProcess.once("exit", async (code, signal) => {
  if (shuttingDown) return;
  console.error(
    `[start] Filesystem MCP exited unexpectedly (${signal || `code ${code}`})`
  );
  await shutdown(code || 1);
});

async function start() {
  const tools = await connectMcpClient();
  await listenUi();
  const mode = mcpReadOnly ? "read-only" : "read-write";
  console.log(`[start] UI: http://${uiHost}:${uiPort}`);
  console.log(`[start] MCP: http://${mcpHost}:${mcpPort}/mcp`);
  console.log(`[start] MCP root: ${mcpRoot} (${mode})`);
  console.log(`[start] MCP client connected (${tools.length} tools)`);
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

start().catch(async (error) => {
  console.error(`[start] ${error.message}`);
  await shutdown(1);
});
