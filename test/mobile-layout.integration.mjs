import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import electronPath from "electron";

const root = path.resolve(import.meta.dirname, "..");
const tempRoot = mkdtempSync(path.join(tmpdir(), "your-agent-ui-mobile-"));
const workspaceRoot = path.join(tempRoot, "workspace");
mkdirSync(workspaceRoot);

function reservePort() {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitFor(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      // The Electron renderer is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let sequence = 0;

    socket.addEventListener("error", reject, { once: true });
    socket.addEventListener("open", () => {
      resolve({
        close: () => socket.close(),
        call(method, params = {}) {
          const id = ++sequence;
          return new Promise((callResolve, callReject) => {
            pending.set(id, { resolve: callResolve, reject: callReject });
            socket.send(JSON.stringify({ id, method, params }));
          });
        }
      });
    }, { once: true });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) return;
      const handler = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) handler.reject(new Error(message.error.message));
      else handler.resolve(message.result);
    });
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.call("Runtime.evaluate", {
    expression,
    returnByValue: true
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "Renderer evaluation failed");
  }
  return result.result.value;
}

async function click(cdp, selector) {
  const result = await evaluate(
    cdp,
    `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2
      );
      const clickable = hit === element || element.contains(hit);
      if (clickable) element.click();
      return { clickable, hit: hit?.id || hit?.className || hit?.tagName || null };
    })()`
  );
  assert(result, `Missing click target: ${selector}`);
  assert.equal(result.clickable, true, `${selector} is covered by ${result.hit}`);
}

const uiPort = await reservePort();
const debugPort = await reservePort();
let electron;
let cdp;
let output = "";

try {
  electron = spawn(
    electronPath,
    [`--remote-debugging-port=${debugPort}`, root],
    {
      cwd: root,
      env: {
        ...process.env,
        MCP_ROOT: workspaceRoot,
        UI_PORT: String(uiPort),
        YOUR_AGENT_RUNTIME_DATA: path.join(tempRoot, "runtime"),
        YOUR_AGENT_SETTINGS_FILE: path.join(tempRoot, "settings.json"),
        YOUR_AGENT_SESSIONS_FILE: path.join(tempRoot, "sessions.json"),
        YOUR_AGENT_WORKSPACES_FILE: path.join(tempRoot, "workspaces.json")
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  electron.stdout.on("data", (chunk) => {
    output += chunk;
  });
  electron.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json`);
    const targets = await response.json();
    return targets.find(
      (item) => item.type === "page" && item.url.includes(`:${uiPort}/`)
    );
  }, "Electron renderer");
  cdp = await connectCdp(target.webSocketDebuggerUrl);
  await cdp.call("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false
  });
  await cdp.call("Page.reload", { ignoreCache: true });

  await waitFor(
    () => evaluate(cdp, "Boolean(document.querySelector('.session-item'))"),
    "initial session"
  );
  await waitFor(
    () => evaluate(
      cdp,
      "document.querySelector('#workspaceButtonLabel').textContent === 'workspace'"
    ),
    "visible workspace label"
  );

  const stateExpression = `(() => ({
    width: innerWidth,
    overflow: document.documentElement.scrollWidth > innerWidth,
    sidebarOpen: document.querySelector('.sidebar').classList.contains('mobile-open'),
    sidebarHidden: document.querySelector('.sidebar').getAttribute('aria-hidden'),
    sidebarInert: document.querySelector('.sidebar').inert,
    backdropHidden: document.querySelector('#sidebarBackdrop').hidden,
    chatVisible: !document.querySelector('#chatPage').hidden,
    settingsVisible: !document.querySelector('#settingsPage').hidden,
    menuVisible: getComputedStyle(document.querySelector('#mobileMenuBtn')).display !== 'none',
    workspaceLabel: document.querySelector('#workspaceButtonLabel').textContent
  }))()`;

  const initial = await evaluate(cdp, stateExpression);
  assert.equal(initial.width, 390);
  assert.equal(initial.overflow, false);
  assert.equal(initial.sidebarOpen, false);
  assert.equal(initial.sidebarHidden, "true");
  assert.equal(initial.sidebarInert, true);
  assert.equal(initial.chatVisible, true);
  assert.equal(initial.menuVisible, true);
  assert.equal(initial.workspaceLabel, "workspace");

  await evaluate(
    cdp,
    "document.querySelector('#directoryDialog').showModal()"
  );
  const directoryDialog = await evaluate(
    cdp,
    `(() => {
      const dialog = document.querySelector('#directoryDialog');
      const rect = dialog.getBoundingClientRect();
      return {
        open: dialog.open,
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        overflow: dialog.scrollWidth > dialog.clientWidth
      };
    })()`
  );
  assert.equal(directoryDialog.open, true);
  assert.equal(directoryDialog.left, 0);
  assert.equal(directoryDialog.top, 0);
  assert.equal(directoryDialog.width, 390);
  assert.equal(directoryDialog.height, 844);
  assert.equal(directoryDialog.overflow, false);
  await evaluate(cdp, "document.querySelector('#directoryDialog').close()");

  await click(cdp, "#mobileMenuBtn");
  const opened = await evaluate(cdp, stateExpression);
  assert.equal(opened.sidebarOpen, true);
  assert.equal(opened.sidebarHidden, "false");
  assert.equal(opened.sidebarInert, false);
  assert.equal(opened.backdropHidden, false);
  await waitFor(
    () => evaluate(
      cdp,
      "document.querySelector('.sidebar').getBoundingClientRect().left >= -1"
    ),
    "sidebar opening transition"
  );

  await click(cdp, ".session-item .session-main");
  const afterSession = await evaluate(cdp, stateExpression);
  assert.equal(afterSession.sidebarOpen, false);
  assert.equal(afterSession.chatVisible, true);

  await click(cdp, "#mobileMenuBtn");
  await waitFor(
    () => evaluate(
      cdp,
      "document.querySelector('.sidebar').getBoundingClientRect().left >= -1"
    ),
    "sidebar reopening transition"
  );
  await click(cdp, "#settingsBtn");
  const settings = await evaluate(cdp, stateExpression);
  assert.equal(settings.sidebarOpen, false);
  assert.equal(settings.settingsVisible, true);
  assert.equal(settings.overflow, false);

  console.log("Mobile layout integration passed: collapsed drawer, navigation, no overflow.");
} catch (error) {
  console.error(error);
  if (output) console.error(output);
  process.exitCode = 1;
} finally {
  cdp?.close();
  if (electron && electron.exitCode === null) {
    electron.kill("SIGTERM");
    await new Promise((resolve) => electron.once("exit", resolve));
  }
  rmSync(tempRoot, { recursive: true, force: true });
}
