import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";

import { loadConfig } from "../src/config.js";

test("allowed roots default to the launch directory", () => {
  const config = loadConfig({ CODEX_BRIDGE_STATE_DIR: "/tmp/ccb-state" }, "/work/project");
  assert.deepEqual(config.allowedRoots, [resolve("/work/project")]);
  assert.equal(config.databasePath, resolve("/tmp/ccb-state", "sessions.sqlite3"));
});

test("allowed roots come from CODEX_BRIDGE_ALLOWED_ROOTS when set", () => {
  const config = loadConfig(
    { CODEX_BRIDGE_ALLOWED_ROOTS: ["/a", "/b", "/a"].join(process.platform === "win32" ? ";" : ":") },
    "/ignored",
  );
  assert.deepEqual(config.allowedRoots, [resolve("/a"), resolve("/b")]);
});

test("invalid log level is rejected", () => {
  assert.throws(() => loadConfig({ CODEX_BRIDGE_LOG_LEVEL: "loud" }, "/x"), /Invalid CODEX_BRIDGE_LOG_LEVEL/);
});
