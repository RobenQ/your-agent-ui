import { randomUUID } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative));
}

export class DirectoryBrowser {
  constructor(baseRoot) {
    this.baseRoot = path.resolve(baseRoot);
    this.rootId = `directory-${randomUUID()}`;
    this.records = new Map();
    this.childIds = new Map();
    this.ready = this.#initialize();
  }

  async #initialize() {
    const resolvedRoot = await realpath(this.baseRoot);
    const rootStat = await stat(resolvedRoot);
    if (!rootStat.isDirectory()) {
      throw new Error("Directory browser root must be a directory");
    }
    this.baseRoot = resolvedRoot;
    this.records.set(this.rootId, {
      id: this.rootId,
      name: path.basename(resolvedRoot) || resolvedRoot,
      parentId: null,
      entryPath: resolvedRoot,
      resolvedPath: resolvedRoot
    });
  }

  async getRoots() {
    await this.ready;
    return [this.#toPublic(this.records.get(this.rootId))];
  }

  async listChildren(directoryId) {
    await this.ready;
    const parent = await this.#resolveRecord(directoryId);
    const entries = await readdir(parent.resolvedPath, { withFileTypes: true });
    const children = [];

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const entryPath = path.join(parent.resolvedPath, entry.name);
      try {
        const resolvedPath = await realpath(entryPath);
        if (!isContained(this.baseRoot, resolvedPath)) continue;
        if (!(await stat(resolvedPath)).isDirectory()) continue;
        children.push(this.#getOrCreateChild({
          name: entry.name,
          parentId: parent.id,
          entryPath,
          resolvedPath
        }));
      } catch {
        // Entries can disappear or become inaccessible while a directory is read.
      }
    }

    children.sort((left, right) =>
      left.name.localeCompare(right.name, undefined, {
        numeric: true,
        sensitivity: "base"
      })
    );

    return {
      directory: this.#toPublic(parent),
      breadcrumbs: this.#breadcrumbs(parent),
      children: children.map((record) => this.#toPublic(record))
    };
  }

  async resolveDirectory(directoryId) {
    await this.ready;
    return (await this.#resolveRecord(directoryId)).resolvedPath;
  }

  #getOrCreateChild({ name, parentId, entryPath, resolvedPath }) {
    const key = `${parentId}\0${name}`;
    const existingId = this.childIds.get(key);
    if (existingId) {
      const existing = this.records.get(existingId);
      existing.entryPath = entryPath;
      existing.resolvedPath = resolvedPath;
      return existing;
    }

    const record = {
      id: `directory-${randomUUID()}`,
      name,
      parentId,
      entryPath,
      resolvedPath
    };
    this.records.set(record.id, record);
    this.childIds.set(key, record.id);
    return record;
  }

  async #resolveRecord(directoryId) {
    const id = String(directoryId || "");
    const record = this.records.get(id);
    if (!record) {
      const error = new Error("Invalid directory_id");
      error.statusCode = 400;
      throw error;
    }

    let resolvedPath;
    try {
      resolvedPath = await realpath(record.entryPath);
    } catch {
      const error = new Error("Directory is no longer available");
      error.statusCode = 404;
      throw error;
    }
    if (
      resolvedPath !== record.resolvedPath ||
      !isContained(this.baseRoot, resolvedPath)
    ) {
      const error = new Error("Directory is outside the authorized root");
      error.statusCode = 403;
      throw error;
    }
    if (!(await stat(resolvedPath)).isDirectory()) {
      const error = new Error("Selected entry is not a directory");
      error.statusCode = 400;
      throw error;
    }
    return record;
  }

  #breadcrumbs(record) {
    const breadcrumbs = [];
    let current = record;
    while (current) {
      breadcrumbs.unshift(this.#toPublic(current));
      current = current.parentId ? this.records.get(current.parentId) : null;
    }
    return breadcrumbs;
  }

  #toPublic(record) {
    return {
      id: record.id,
      name: record.name,
      parentId: record.parentId
    };
  }
}
