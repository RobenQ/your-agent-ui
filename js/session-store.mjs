import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SESSIONS = 100;
const MAX_MESSAGES = 1000;

export class SessionConflictError extends Error {
  constructor(message = "Session revision conflict") {
    super(message);
    this.name = "SessionConflictError";
    this.statusCode = 409;
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeSession(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Session must be an object");
  }

  const id = String(input.id || "").trim();
  if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id");

  const messages = Array.isArray(input.messages)
    ? cloneJson(input.messages.slice(-MAX_MESSAGES))
    : [];
  const updatedAt = Number(input.updatedAt);
  const revision = Number(input.revision);

  return {
    id,
    title: String(input.title || "新会话").trim().slice(0, 50) || "新会话",
    messages,
    workspaceRoot:
      typeof input.workspaceRoot === "string" && input.workspaceRoot
        ? input.workspaceRoot
        : null,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
    revision: Number.isInteger(revision) && revision >= 0 ? revision : 0
  };
}

function sortAndTrim(sessions) {
  return sessions
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS);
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

export class SessionRepository {
  constructor(filePath) {
    this.filePath = filePath;
    this.sessions = this.#load();
  }

  #load() {
    try {
      const value = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!Array.isArray(value)) throw new Error("root value must be an array");
      return sortAndTrim(value.map(normalizeSession));
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`[sessions] Ignoring invalid sessions file: ${error.message}`);
      }
      return [];
    }
  }

  #save() {
    writeJsonAtomic(this.filePath, this.sessions);
  }

  list() {
    return cloneJson(this.sessions);
  }

  get(sessionId) {
    const session = this.sessions.find((item) => item.id === sessionId);
    return session ? cloneJson(session) : null;
  }

  upsert(input, expectedRevision) {
    const session = normalizeSession(input);
    const index = this.sessions.findIndex((item) => item.id === session.id);
    const existing = index >= 0 ? this.sessions[index] : null;
    const expected = Number(expectedRevision);
    if (
      expectedRevision !== undefined &&
      (!Number.isInteger(expected) || expected !== (existing?.revision || 0))
    ) {
      throw new SessionConflictError();
    }
    session.revision = (existing?.revision || 0) + 1;
    if (index >= 0) this.sessions[index] = session;
    else this.sessions.push(session);
    this.sessions = sortAndTrim(this.sessions);
    this.#save();
    return cloneJson(session);
  }

  patch(sessionId, changes, expectedRevision) {
    const id = String(sessionId || "").trim();
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id");
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      throw new Error("Session changes must be an object");
    }
    const existing = this.sessions.find((session) => session.id === id);
    if (!existing) throw new Error("Session not found");
    const expected = Number(expectedRevision);
    if (!Number.isInteger(expected) || expected !== existing.revision) {
      throw new SessionConflictError();
    }

    const next = { ...existing };
    if (Object.hasOwn(changes, "title")) next.title = changes.title;
    if (Object.hasOwn(changes, "workspaceRoot")) {
      next.workspaceRoot = changes.workspaceRoot;
    }
    next.updatedAt = Date.now();
    return this.upsert(next, existing.revision);
  }

  update(sessionId, updater) {
    const existing = this.get(sessionId);
    if (!existing) throw new Error("Session not found");
    const updated = updater(existing) || existing;
    updated.id = existing.id;
    updated.updatedAt = Date.now();
    return this.upsert(updated, existing.revision);
  }

  remove(sessionId, expectedRevision) {
    const id = String(sessionId || "").trim();
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id");
    const existing = this.sessions.find((session) => session.id === id);
    if (
      existing &&
      expectedRevision !== undefined &&
      Number(expectedRevision) !== existing.revision
    ) {
      throw new SessionConflictError();
    }
    const previousLength = this.sessions.length;
    this.sessions = this.sessions.filter((session) => session.id !== id);
    if (this.sessions.length !== previousLength) this.#save();
    return previousLength !== this.sessions.length;
  }

  importSessions(input) {
    if (!Array.isArray(input)) throw new Error("Sessions must be an array");

    const deduplicated = new Map(
      this.sessions.map((session) => [session.id, session])
    );
    for (const value of input) {
      const session = normalizeSession(value);
      const existing = deduplicated.get(session.id);
      if (!existing || session.updatedAt > existing.updatedAt) {
        deduplicated.set(session.id, session);
      }
    }
    this.sessions = sortAndTrim([...deduplicated.values()]);
    if (input.length > 0) this.#save();
    return this.list();
  }
}
