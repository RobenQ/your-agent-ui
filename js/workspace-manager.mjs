import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function validateSessionId(sessionId) {
  const value = String(sessionId || "").trim();
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new Error("Invalid session_id");
  }
  return value;
}

function resolveExistingDirectory(value) {
  const root = path.resolve(String(value || "").trim());
  let directoryStat;
  try {
    directoryStat = statSync(root);
  } catch {
    throw new Error("Workspace directory does not exist");
  }
  if (!directoryStat.isDirectory()) {
    throw new Error("Workspace path must be a directory");
  }
  return realpathSync.native(root);
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    if (error.code !== "EEXIST" && error.code !== "EPERM") throw error;
    rmSync(filePath, { force: true });
    renameSync(tempPath, filePath);
  }
}

export class WorkspaceManager {
  constructor({
    baseRoot,
    mappingsFile,
    serverEntry,
    readOnly = true,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    nodePath = process.execPath
  }) {
    this.baseRoot = path.resolve(baseRoot);
    this.mappingsFile = path.resolve(mappingsFile);
    this.serverEntry = path.resolve(serverEntry);
    this.readOnly = readOnly;
    this.idleTimeoutMs = idleTimeoutMs;
    this.nodePath = nodePath;
    this.mappings = this.#loadMappings();
    this.instances = new Map();
    this.pending = new Map();
    this.closed = false;
  }

  #loadMappings() {
    let stored = {};
    try {
      stored = JSON.parse(readFileSync(this.mappingsFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(
          `[workspace] Ignoring invalid workspace mappings: ${error.message}`
        );
      }
    }

    const mappings = {};
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      return mappings;
    }
    for (const [sessionId, workspaceRoot] of Object.entries(stored)) {
      if (!SESSION_ID_PATTERN.test(sessionId) || typeof workspaceRoot !== "string") {
        continue;
      }
      try {
        mappings[sessionId] = resolveExistingDirectory(workspaceRoot);
      } catch {
        console.warn(
          `[workspace] Ignoring unavailable directory for ${sessionId}`
        );
      }
    }
    return mappings;
  }

  #saveMappings() {
    writeJsonAtomic(this.mappingsFile, this.mappings);
  }

  #defaultRoot() {
    return this.baseRoot;
  }

  getWorkspace(sessionId) {
    const id = validateSessionId(sessionId);
    const workspaceRoot = this.mappings[id] || null;
    return { sessionId: id, workspaceRoot };
  }

  async ensureWorkspace(sessionId, requestedRoot) {
    if (this.closed) throw new Error("Workspace manager is closed");
    const id = validateSessionId(sessionId);
    let workspaceRoot;

    if (requestedRoot !== undefined && requestedRoot !== null) {
      workspaceRoot = resolveExistingDirectory(requestedRoot);
    } else if (this.mappings[id]) {
      workspaceRoot = resolveExistingDirectory(this.mappings[id]);
    } else {
      workspaceRoot = this.#defaultRoot();
      mkdirSync(workspaceRoot, { recursive: true });
      workspaceRoot = resolveExistingDirectory(workspaceRoot);
    }

    const previousRoot = this.mappings[id]
      ? path.resolve(this.mappings[id])
      : null;
    if (previousRoot && previousRoot !== workspaceRoot) {
      await this.#closeInstance(id);
    }
    if (previousRoot !== workspaceRoot) {
      this.mappings[id] = workspaceRoot;
      this.#saveMappings();
    }
    return { sessionId: id, workspaceRoot };
  }

  async removeWorkspace(sessionId) {
    const id = validateSessionId(sessionId);
    await this.#closeInstance(id);
    const existed = Object.hasOwn(this.mappings, id);
    if (existed) {
      delete this.mappings[id];
      this.#saveMappings();
    }
    return existed;
  }

  async listTools(sessionId, options = {}) {
    const instance = await this.#getInstance(sessionId);
    this.#touch(instance);
    if (!instance.tools || options.refresh) {
      const result = await instance.client.listTools();
      instance.tools = result.tools;
    }
    return instance.tools;
  }

  async callTool(sessionId, name, args = {}, options) {
    if (typeof name !== "string" || !name) {
      throw new TypeError("Tool name must be a non-empty string");
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("Tool arguments must be an object");
    }

    const instance = await this.#getInstance(sessionId);
    const tools = await this.listTools(sessionId);
    if (!tools.some((tool) => tool.name === name)) {
      throw new Error(`Unknown tool: ${name}`);
    }
    this.#touch(instance);
    return instance.client.callTool({ name, arguments: args }, options);
  }

  async #getInstance(sessionId) {
    if (this.closed) throw new Error("Workspace manager is closed");
    const id = validateSessionId(sessionId);
    await this.ensureWorkspace(id);

    const existing = this.instances.get(id);
    if (existing) return existing;
    if (this.pending.has(id)) return this.pending.get(id);

    const creation = this.#createInstance(id);
    this.pending.set(id, creation);
    try {
      return await creation;
    } finally {
      this.pending.delete(id);
    }
  }

  async #createInstance(sessionId) {
    const workspaceRoot = this.mappings[sessionId];
    const args = [this.serverEntry];
    if (this.readOnly) args.push("--read-only");
    args.push(workspaceRoot);

    const transport = new StdioClientTransport({
      command: this.nodePath,
      args,
      cwd: workspaceRoot,
      env: process.env,
      stderr: "inherit"
    });
    const client = new Client({
      name: `your-agent-ui-${sessionId}`,
      version: "1.0.0"
    });

    try {
      await client.connect(transport);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }

    const instance = {
      client,
      transport,
      tools: null,
      idleTimer: null
    };
    this.instances.set(sessionId, instance);
    this.#touch(instance, sessionId);
    return instance;
  }

  #touch(instance, sessionId) {
    if (instance.idleTimer) clearTimeout(instance.idleTimer);
    const id = sessionId ||
      [...this.instances.entries()].find(([, value]) => value === instance)?.[0];
    if (!id || this.idleTimeoutMs <= 0) return;
    instance.idleTimer = setTimeout(() => {
      void this.#closeInstance(id).catch((error) => {
        console.error(
          `[workspace] Failed to close idle workspace ${id}: ${error.message}`
        );
      });
    }, this.idleTimeoutMs);
    instance.idleTimer.unref?.();
  }

  async #closeInstance(sessionId) {
    const pending = this.pending.get(sessionId);
    if (pending) {
      await pending.catch(() => {});
    }
    const instance = this.instances.get(sessionId);
    if (!instance) return;
    this.instances.delete(sessionId);
    if (instance.idleTimer) clearTimeout(instance.idleTimer);
    await instance.client.close();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled(
      [...this.instances.keys()].map((sessionId) =>
        this.#closeInstance(sessionId)
      )
    );
  }
}
