import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_UI_PORT = 4173;
export const DEFAULT_MCP_PORT = 8765;
export const DEFAULT_MCP_READ_ONLY = true;

export function parsePort(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

export function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("MCP_READ_ONLY must be true or false");
}

export function resolveDirectoryPath(value) {
  const input = String(value || "").trim();
  if (!input) throw new Error("MCP_ROOT cannot be empty");
  if (input === "~") return os.homedir();
  if (/^~[\\/]/.test(input)) {
    return path.resolve(os.homedir(), input.slice(2));
  }
  return path.resolve(input);
}

export function loadSettings(filePath, defaults) {
  let saved = {};
  try {
    saved = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn(`[settings] Ignoring invalid settings file: ${error.message}`);
    }
  }

  const settings = {
    mcpRoot: typeof saved.mcpRoot === "string" && saved.mcpRoot.trim()
      ? resolveDirectoryPath(saved.mcpRoot)
      : defaults.mcpRoot,
    uiPort: defaults.uiPort,
    mcpPort: defaults.mcpPort,
    mcpReadOnly: defaults.mcpReadOnly
  };

  try {
    settings.uiPort = parsePort(saved.uiPort, defaults.uiPort, "UI_PORT");
    settings.mcpPort = parsePort(saved.mcpPort, defaults.mcpPort, "MCP_PORT");
    settings.mcpReadOnly = parseBoolean(
      saved.mcpReadOnly,
      defaults.mcpReadOnly
    );
  } catch (error) {
    console.warn(`[settings] Ignoring invalid values: ${error.message}`);
  }

  if (settings.uiPort === settings.mcpPort) {
    settings.uiPort = defaults.uiPort;
    settings.mcpPort = defaults.mcpPort;
  }
  return settings;
}

export function validateSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Settings must be an object");
  }

  if (input.uiPort === undefined || input.mcpPort === undefined) {
    throw new Error("UI_PORT and MCP_PORT are required");
  }
  if (typeof input.mcpReadOnly !== "boolean") {
    throw new Error("MCP_READ_ONLY must be a boolean");
  }

  const settings = {
    mcpRoot: resolveDirectoryPath(input.mcpRoot),
    uiPort: parsePort(input.uiPort, undefined, "UI_PORT"),
    mcpPort: parsePort(input.mcpPort, undefined, "MCP_PORT"),
    mcpReadOnly: input.mcpReadOnly
  };

  if (settings.uiPort === settings.mcpPort) {
    throw new Error("UI_PORT and MCP_PORT must be different");
  }

  let directoryStat;
  try {
    directoryStat = statSync(settings.mcpRoot);
  } catch {
    throw new Error("MCP_ROOT does not exist");
  }
  if (!directoryStat.isDirectory()) {
    throw new Error("MCP_ROOT must be a directory");
  }

  return settings;
}

export function saveSettings(filePath, settings) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, {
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
