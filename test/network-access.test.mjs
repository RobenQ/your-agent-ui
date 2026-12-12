import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_ALLOW_LAN_ACCESS,
  isRequestAddressAllowed,
  loadSettings,
  validateSettings
} from "../js/settings.mjs";

test("LAN access is disabled by default", () => {
  assert.equal(DEFAULT_ALLOW_LAN_ACCESS, false);
  assert.equal(isRequestAddressAllowed("127.0.0.1", false), true);
  assert.equal(isRequestAddressAllowed("::ffff:127.0.0.1", false), true);
  assert.equal(isRequestAddressAllowed("192.168.1.20", false), false);
});

test("LAN access accepts private IPv4 addresses but rejects public addresses", () => {
  for (const address of [
    "10.0.0.8",
    "172.16.0.8",
    "172.31.255.8",
    "192.168.1.8",
    "169.254.1.8",
    "::ffff:192.168.1.8"
  ]) {
    assert.equal(isRequestAddressAllowed(address, true), true, address);
  }
  for (const address of ["8.8.8.8", "172.32.0.8", "203.0.113.8", "::1ff"]) {
    assert.equal(isRequestAddressAllowed(address, true), false, address);
  }
});

test("settings persist and validate allowLanAccess", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "your-agent-settings-"));
  const settingsFile = path.join(directory, "settings.json");
  const defaults = {
    agentBaseUrl: "http://127.0.0.1:8090",
    mcpRoot: directory,
    uiPort: 2617,
    mcpReadOnly: true,
    allowLanAccess: false
  };
  try {
    writeFileSync(settingsFile, JSON.stringify({ allowLanAccess: true }));
    assert.equal(loadSettings(settingsFile, defaults).allowLanAccess, true);
    assert.equal(validateSettings(defaults).allowLanAccess, false);
    assert.throws(
      () => validateSettings({ ...defaults, allowLanAccess: "true" }),
      /ALLOW_LAN_ACCESS must be a boolean/
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
