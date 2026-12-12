import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DirectoryBrowser } from "../js/directory-browser.mjs";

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

async function waitForServer(url, child) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Local server exited with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The local server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for local server");
}

test("directory browser returns opaque directory-only entries", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "your-agent-browser-"));
  const authorizedRoot = path.join(tempRoot, "authorized");
  const outsideRoot = path.join(tempRoot, "outside");
  mkdirSync(path.join(authorizedRoot, "alpha", "nested"), { recursive: true });
  mkdirSync(outsideRoot);
  writeFileSync(path.join(authorizedRoot, "file.txt"), "not a directory");
  symlinkSync(outsideRoot, path.join(authorizedRoot, "outside-link"), "dir");

  try {
    const browser = new DirectoryBrowser(authorizedRoot);
    const [root] = await browser.getRoots();
    assert.deepEqual(Object.keys(root).sort(), ["id", "name", "parentId"]);
    assert.equal(JSON.stringify(root).includes(authorizedRoot), false);

    const listing = await browser.listChildren(root.id);
    assert.deepEqual(listing.children.map((item) => item.name), ["alpha"]);
    assert.equal(JSON.stringify(listing).includes(authorizedRoot), false);
    assert.equal(
      await browser.resolveDirectory(listing.children[0].id),
      realpathSync(path.join(authorizedRoot, "alpha"))
    );
    await assert.rejects(
      browser.resolveDirectory("directory-forged"),
      /Invalid directory_id/
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("directory browser revalidates changed symbolic links", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "your-agent-browser-link-"));
  const authorizedRoot = path.join(tempRoot, "authorized");
  const insideRoot = path.join(authorizedRoot, "inside");
  const outsideRoot = path.join(tempRoot, "outside");
  const linkPath = path.join(authorizedRoot, "switchable");
  mkdirSync(insideRoot, { recursive: true });
  mkdirSync(outsideRoot);
  symlinkSync(insideRoot, linkPath, "dir");

  try {
    const browser = new DirectoryBrowser(authorizedRoot);
    const [root] = await browser.getRoots();
    const listing = await browser.listChildren(root.id);
    const link = listing.children.find((item) => item.name === "switchable");
    assert(link);
    unlinkSync(linkPath);
    symlinkSync(outsideRoot, linkPath, "dir");
    await assert.rejects(
      browser.resolveDirectory(link.id),
      /outside the authorized root/
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("local directory browser API uses directory IDs for workspace selection", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "your-agent-browser-api-"));
  const workspaceRoot = path.join(tempRoot, "workspace");
  const projectAPath = path.join(workspaceRoot, "project-a");
  const projectBPath = path.join(workspaceRoot, "project-b");
  mkdirSync(projectAPath, { recursive: true });
  mkdirSync(projectBPath, { recursive: true });
  writeFileSync(path.join(projectAPath, "from-a.txt"), "a");
  writeFileSync(path.join(projectBPath, "from-b.txt"), "b");
  const port = await reservePort();
  let output = "";
  const child = spawn(process.execPath, ["js/start.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: {
      ...process.env,
      MCP_ROOT: workspaceRoot,
      UI_PORT: String(port),
      YOUR_AGENT_SETTINGS_FILE: path.join(tempRoot, "settings.json"),
      YOUR_AGENT_SESSIONS_FILE: path.join(tempRoot, "sessions.json"),
      YOUR_AGENT_WORKSPACES_FILE: path.join(tempRoot, "workspaces.json")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForServer(`${baseUrl}/local-health`, child);

    const rootsResponse = await fetch(
      `${baseUrl}/local-workspace-browser/roots`
    );
    assert.equal(rootsResponse.status, 200);
    const rootsText = await rootsResponse.text();
    assert.equal(rootsText.includes(workspaceRoot), false);
    const root = JSON.parse(rootsText).roots[0];

    const childrenResponse = await fetch(
      `${baseUrl}/local-workspace-browser/children?directory_id=${encodeURIComponent(root.id)}`
    );
    assert.equal(childrenResponse.status, 200);
    const childrenText = await childrenResponse.text();
    assert.equal(childrenText.includes(workspaceRoot), false);
    const browserChildren = JSON.parse(childrenText).children;
    const projectA = browserChildren.find(
      (item) => item.name === "project-a"
    );
    const projectB = browserChildren.find(
      (item) => item.name === "project-b"
    );
    assert(projectA);
    assert(projectB);

    const selectionResponse = await fetch(`${baseUrl}/local-workspace`, {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sessionId: "directory-browser-test",
        directoryId: projectA.id
      })
    });
    assert.equal(selectionResponse.status, 200);
    assert.equal(
      (await selectionResponse.json()).workspace.workspaceRoot,
      realpathSync(projectAPath)
    );

    const callTool = (toolPath) => fetch(`${baseUrl}/local-mcp/call`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sessionId: "directory-browser-test",
        name: "list_directory",
        arguments: { path: toolPath }
      })
    });
    const projectAResult = await callTool(realpathSync(projectAPath));
    assert.equal(projectAResult.status, 200);
    assert.match(
      JSON.stringify((await projectAResult.json()).result),
      /from-a\.txt/
    );

    const switchResponse = await fetch(`${baseUrl}/local-workspace`, {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sessionId: "directory-browser-test",
        directoryId: projectB.id
      })
    });
    assert.equal(switchResponse.status, 200);
    assert.equal(
      (await switchResponse.json()).workspace.workspaceRoot,
      realpathSync(projectBPath)
    );

    const projectBResult = await callTool(realpathSync(projectBPath));
    assert.equal(projectBResult.status, 200);
    assert.match(
      JSON.stringify((await projectBResult.json()).result),
      /from-b\.txt/
    );
    const oldProjectResult = await callTool(realpathSync(projectAPath));
    assert.equal(oldProjectResult.status, 200);
    assert.equal((await oldProjectResult.json()).result.isError, true);

    const forgedResponse = await fetch(`${baseUrl}/local-workspace`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "directory-browser-test",
        directoryId: "directory-forged"
      })
    });
    assert.equal(forgedResponse.status, 400);

    const emptyIdResponse = await fetch(`${baseUrl}/local-workspace`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "directory-browser-test",
        directoryId: ""
      })
    });
    assert.equal(emptyIdResponse.status, 400);

    const ambiguousResponse = await fetch(`${baseUrl}/local-workspace`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "directory-browser-test",
        directoryId: projectB.id,
        workspaceRoot
      })
    });
    assert.equal(ambiguousResponse.status, 400);
  } catch (error) {
    if (output) console.error(output);
    throw error;
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) {
      await new Promise((resolve) => child.once("exit", resolve));
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
