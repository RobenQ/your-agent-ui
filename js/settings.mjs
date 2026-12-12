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

export const DEFAULT_UI_PORT = 2617;
export const DEFAULT_MCP_READ_ONLY = true;
export const DEFAULT_ALLOW_LAN_ACCESS = false;
export const DEFAULT_AGENT_BASE_URL = "http://127.0.0.1:8090";

export function normalizeAgentBaseUrl(value) {
  const input = String(value || "").trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("AGENT_BASE_URL must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("AGENT_BASE_URL must use http or https");
  }
  return input;
}

export function parsePort(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

export function parseBoolean(value, fallback, name = "value") {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function parseIpv4(address) {
  const normalized = String(address || "").replace(/^::ffff:/, "");
  const parts = normalized.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map(Number);
  return numbers.every(
    (part, index) =>
      Number.isInteger(part) &&
      part >= 0 &&
      part <= 255 &&
      String(part) === parts[index]
  )
    ? numbers
    : null;
}

export function isLoopbackAddress(address) {
  const normalized = String(address || "").toLowerCase();
  const ipv4 = parseIpv4(normalized);
  return normalized === "::1" || (ipv4 && ipv4[0] === 127);
}

export function isLanAddress(address) {
  const ipv4 = parseIpv4(address);
  if (!ipv4) return false;
  const [first, second] = ipv4;
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254);
}

export function isRequestAddressAllowed(address, allowLanAccess = false) {
  return isLoopbackAddress(address) ||
    (allowLanAccess && isLanAddress(address));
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
    agentBaseUrl: defaults.agentBaseUrl,
    mcpRoot: typeof saved.mcpRoot === "string" && saved.mcpRoot.trim()
      ? resolveDirectoryPath(saved.mcpRoot)
      : defaults.mcpRoot,
    uiPort: defaults.uiPort,
    mcpReadOnly: defaults.mcpReadOnly,
    allowLanAccess: defaults.allowLanAccess ?? DEFAULT_ALLOW_LAN_ACCESS
  };

  try {
    settings.agentBaseUrl = normalizeAgentBaseUrl(
      saved.agentBaseUrl || defaults.agentBaseUrl
    );
    settings.uiPort = parsePort(saved.uiPort, defaults.uiPort, "UI_PORT");
    settings.mcpReadOnly = parseBoolean(
      saved.mcpReadOnly,
      defaults.mcpReadOnly,
      "MCP_READ_ONLY"
    );
    settings.allowLanAccess = parseBoolean(
      saved.allowLanAccess,
      defaults.allowLanAccess ?? DEFAULT_ALLOW_LAN_ACCESS,
      "ALLOW_LAN_ACCESS"
    );
  } catch (error) {
    console.warn(`[settings] Ignoring invalid values: ${error.message}`);
  }

  return settings;
}

export function validateSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Settings must be an object");
  }

  if (input.uiPort === undefined) {
    throw new Error("UI_PORT is required");
  }
  if (typeof input.mcpReadOnly !== "boolean") {
    throw new Error("MCP_READ_ONLY must be a boolean");
  }
  if (typeof input.allowLanAccess !== "boolean") {
    throw new Error("ALLOW_LAN_ACCESS must be a boolean");
  }

  const settings = {
    agentBaseUrl: normalizeAgentBaseUrl(input.agentBaseUrl),
    mcpRoot: resolveDirectoryPath(input.mcpRoot),
    uiPort: parsePort(input.uiPort, undefined, "UI_PORT"),
    mcpReadOnly: input.mcpReadOnly,
    allowLanAccess: input.allowLanAccess
  };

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
