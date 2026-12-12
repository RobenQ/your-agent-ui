import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tempRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), "your-agent-ui-realtime-"))
);
const sessionsFile = path.join(tempRoot, "sessions.json");
const settingsFile = path.join(tempRoot, "settings.json");
const workspacesFile = path.join(tempRoot, "workspaces.json");
const workspaceRoot = path.join(tempRoot, "workspace");
writeFileSync(path.join(tempRoot, "tool-result.txt"), "local tool result", "utf8");

const threadModes = new Map();
let resumeCount = 0;
let externalToolResult = null;
let slowResponse = null;

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

function openSse(response) {
  response.writeHead(200, {
    "Cache-Control": "no-cache",
    "Content-Type": "text/event-stream"
  });
}

function sendSse(response, value) {
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

const mockAgent = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/chat/invoke_stream") {
    const body = await readBody(request);
    const mode = body.message;
    threadModes.set(body.thread_id, mode);
    openSse(response);

    if (mode === "approve") {
      sendSse(response, { type: "token", content: "before approval" });
      sendSse(response, {
        type: "interrupt",
        interrupt: {
          id: "approval-1",
          kind: "tool_approval",
          message: "Allow operation?",
          response: {
            type: "choice",
            options: [
              { value: "y", label: "Allow" },
              { value: "n", label: "Reject" }
            ]
          }
        }
      });
      response.end();
      return;
    }

    if (mode === "external") {
      sendSse(response, {
        type: "interrupt",
        interrupt: {
          id: "external-1",
          kind: "external_tool",
          data: {
            tool_call: {
              id: "call-1",
              name: "read_text_file",
              args: { path: path.join(tempRoot, "tool-result.txt") }
            }
          }
        }
      });
      response.end();
      return;
    }

    if (mode === "slow") {
      sendSse(response, { type: "token", content: "partial" });
      slowResponse = response;
      request.once("close", () => {
        if (slowResponse === response) slowResponse = null;
      });
      return;
    }

    sendSse(response, { type: "reasoning", content: "thinking" });
    sendSse(response, { type: "token", content: "hello" });
    sendSse(response, { type: "token", content: " world" });
    response.end();
    return;
  }

  if (url.pathname === "/chat/resume_stream") {
    const body = await readBody(request);
    resumeCount += 1;
    openSse(response);
    if (threadModes.get(body.thread_id) === "external") {
      externalToolResult = JSON.parse(body.resume);
      sendSse(response, { type: "token", content: "external complete" });
    } else {
      sendSse(response, { type: "token", content: "after approval" });
    }
    response.end();
    return;
  }

  if (/^\/chat\/[^/]+\/cancel$/.test(url.pathname)) {
    if (slowResponse) {
      slowResponse.end();
      slowResponse = null;
    }
    sendJson(response, 200, { cancelled: true });
    return;
  }

  sendJson(response, 404, { error: "Not found" });
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

async function waitFor(check, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function api(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers
    }
  });
  const payload = await response.json();
  return { response, payload };
}

async function startCollector(baseUrl) {
  const response = await fetch(`${baseUrl}/local-events`);
  assert.equal(response.status, 200);
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      for (const frame of frames) {
        const data = frame
          .split("\n")
          .find((line) => line.startsWith("data:"));
        if (data) events.push(JSON.parse(data.slice(5).trim()));
      }
    }
  })();
  await waitFor(
    () => events.find((event) => event.type === "sync.ready"),
    "initial sync"
  );
  return {
    events,
    close: async () => {
      await reader.cancel();
      await pump;
    }
  };
}

function eventFor(collector, type, sessionId, predicate = () => true) {
  return collector.events.find(
    (event) =>
      event.type === type &&
      (!sessionId || event.data?.sessionId === sessionId) &&
      predicate(event.data)
  );
}

async function createSession(baseUrl, suffix) {
  const session = {
    id: `session-${suffix}`,
    title: "新会话",
    messages: [],
    workspaceRoot: tempRoot,
    updatedAt: Date.now(),
    revision: 0
  };
  const result = await api(baseUrl, "/local-sessions", {
    method: "PUT",
    body: JSON.stringify({ session, expectedRevision: 0, clientId: "test" })
  });
  assert.equal(result.response.status, 200);
  const workspace = await api(baseUrl, "/local-workspace", {
    method: "PUT",
    body: JSON.stringify({ sessionId: session.id, workspaceRoot: tempRoot })
  });
  assert.equal(workspace.response.status, 200);
  return result.payload.session;
}

async function invoke(baseUrl, sessionId, message) {
  const result = await api(baseUrl, "/local-chat/invoke", {
    method: "POST",
    body: JSON.stringify({ sessionId, message, tools: [], clientId: "test" })
  });
  assert.equal(result.response.status, 202);
  return result.payload.run;
}

let localService;
let collectorA;
let collectorB;
let serviceOutput = "";

try {
  const agentPort = await listen(mockAgent);
  const probe = createServer();
  const uiPort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  localService = spawn(process.execPath, ["js/start.mjs"], {
    cwd: root,
    env: {
      ...process.env,
      AGENT_BASE_URL: `http://127.0.0.1:${agentPort}`,
      UI_PORT: String(uiPort),
      MCP_ROOT: workspaceRoot,
      MCP_READ_ONLY: "true",
      YOUR_AGENT_SETTINGS_FILE: settingsFile,
      YOUR_AGENT_SESSIONS_FILE: sessionsFile,
      YOUR_AGENT_WORKSPACES_FILE: workspacesFile
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  localService.stdout.on("data", (chunk) => {
    serviceOutput += chunk;
  });
  localService.stderr.on("data", (chunk) => {
    serviceOutput += chunk;
  });
  const baseUrl = `http://127.0.0.1:${uiPort}`;
  await waitFor(async () => {
    try {
      return (await fetch(`${baseUrl}/local-health`)).ok;
    } catch {
      return false;
    }
  }, "local service");

  const forbiddenSettingsWrite = await api(baseUrl, "/local-settings", {
    method: "PUT",
    body: JSON.stringify({
      agentBaseUrl: `http://127.0.0.1:${agentPort}`,
      mcpRoot: workspaceRoot,
      uiPort,
      mcpReadOnly: true,
      allowLanAccess: false
    })
  });
  assert.equal(forbiddenSettingsWrite.response.status, 403);
  assert.match(forbiddenSettingsWrite.payload.error, /cannot modify/i);

  collectorA = await startCollector(baseUrl);
  collectorB = await startCollector(baseUrl);

  const normal = await createSession(baseUrl, "normal");
  await invoke(baseUrl, normal.id, "normal");
  await waitFor(
    () => eventFor(collectorA, "run.completed", normal.id),
    "normal completion"
  );
  await waitFor(
    () => eventFor(collectorB, "run.completed", normal.id),
    "normal completion on second subscriber"
  );
  for (const collector of [collectorA, collectorB]) {
    assert(eventFor(collector, "run.started", normal.id));
    assert(
      eventFor(
        collector,
        "agent.event",
        normal.id,
        (data) => data.event?.content === "hello"
      )
    );
  }
  const normalStored = (await api(baseUrl, "/local-sessions")).payload.sessions
    .find((session) => session.id === normal.id);
  assert.deepEqual(
    normalStored.messages.map((message) => [message.role, message.content]),
    [
      ["user", "normal"],
      ["agent", "hello world"]
    ]
  );

  const approval = await createSession(baseUrl, "approval");
  const approvalRun = await invoke(baseUrl, approval.id, "approve");
  await waitFor(
    () => eventFor(collectorA, "run.waiting", approval.id),
    "approval interrupt"
  );
  const waitingRuns = (await api(baseUrl, "/local-runs")).payload.runs;
  const waitingRun = waitingRuns.find((run) => run.sessionId === approval.id);
  assert.equal(waitingRun.phase, null);
  const resumed = await api(baseUrl, "/local-chat/resume", {
    method: "POST",
    body: JSON.stringify({
      sessionId: approval.id,
      runId: approvalRun.runId,
      interruptId: "approval-1",
      answer: "y",
      clientId: "test"
    })
  });
  assert.equal(resumed.response.status, 202);
  await waitFor(
    () => eventFor(collectorB, "run.completed", approval.id),
    "approval completion"
  );
  assert.equal(resumeCount, 1);

  const external = await createSession(baseUrl, "external");
  await invoke(baseUrl, external.id, "external");
  await waitFor(
    () => eventFor(collectorA, "run.completed", external.id),
    "external tool completion",
    12000
  );
  assert.equal(externalToolResult?.tool_call_id, "call-1");
  assert.equal(
    externalToolResult?.is_error,
    false,
    JSON.stringify(externalToolResult)
  );
  assert.match(JSON.stringify(externalToolResult?.result), /local tool result/);

  const slow = await createSession(baseUrl, "slow");
  const slowRun = await invoke(baseUrl, slow.id, "slow");
  await waitFor(
    () =>
      eventFor(
        collectorA,
        "agent.event",
        slow.id,
        (data) => data.event?.content === "partial"
      ),
    "partial slow response"
  );
  const blockedDelete = await api(
    baseUrl,
    `/local-sessions?session_id=${slow.id}&expected_revision=2`,
    { method: "DELETE" }
  );
  assert.equal(blockedDelete.response.status, 409);
  const cancelled = await api(baseUrl, "/local-chat/cancel", {
    method: "POST",
    body: JSON.stringify({ sessionId: slow.id, runId: slowRun.runId })
  });
  assert.equal(cancelled.response.status, 202);
  await waitFor(
    () =>
      eventFor(
        collectorB,
        "run.completed",
        slow.id,
        (data) => data.status === "stopped"
      ),
    "cancel completion"
  );

  const stalePatch = await api(baseUrl, "/local-sessions", {
    method: "PATCH",
    body: JSON.stringify({
      sessionId: normal.id,
      changes: { title: "stale" },
      expectedRevision: 0,
      clientId: "test"
    })
  });
  assert.equal(stalePatch.response.status, 409);

  console.log("Realtime integration passed: dual SSE, approval, external tool, cancel, revision.");
} catch (error) {
  console.error(error);
  if (typeof serviceOutput === "string") console.error(serviceOutput);
  process.exitCode = 1;
} finally {
  await collectorA?.close().catch(() => {});
  await collectorB?.close().catch(() => {});
  if (localService && localService.exitCode === null) {
    localService.kill("SIGTERM");
    await new Promise((resolve) => localService.once("exit", resolve));
  }
  await new Promise((resolve) => mockAgent.close(resolve));
  rmSync(tempRoot, { recursive: true, force: true });
}
