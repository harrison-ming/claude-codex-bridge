import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionStore } from "../src/session-store.js";

async function temporaryDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "codex-bridge-store-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("session mapping persists when the store is closed and reopened", async (t) => {
  const directory = await temporaryDirectory(t);
  const databasePath = join(directory, "state", "sessions.sqlite3");
  const workspace = join(directory, "workspace");

  const firstStore = new SessionStore(databasePath);
  firstStore.beginNew("project-main", workspace, "read-only");
  firstStore.markSuccess("project-main", "thread-123", "read-only");
  firstStore.close();

  const reopenedStore = new SessionStore(databasePath);
  t.after(() => reopenedStore.close());

  const session = reopenedStore.get("project-main");
  assert.ok(session);
  assert.equal(session.sessionKey, "project-main");
  assert.equal(session.threadId, "thread-123");
  assert.equal(session.cwd, workspace);
  assert.equal(session.mode, "read-only");
  assert.equal(session.status, "active");
  assert.equal(session.archivedAt, null);
  assert.equal(session.lastError, null);
  assert.ok(session.lastUsedAt);
});

test("archive hides a session by default without deleting its thread mapping", async (t) => {
  const directory = await temporaryDirectory(t);
  const store = new SessionStore(join(directory, "sessions.sqlite3"));
  t.after(() => store.close());

  store.beginNew("archivable", join(directory, "workspace"), "workspace-write");
  store.markSuccess("archivable", "thread-kept", "workspace-write");

  assert.equal(store.setArchived("archivable", true), true);
  assert.deepEqual(store.list(), []);

  const archived = store.get("archivable");
  assert.ok(archived);
  assert.equal(archived.threadId, "thread-kept");
  assert.ok(archived.archivedAt);
  assert.deepEqual(
    store.list({ includeArchived: true }).map((session) => session.sessionKey),
    ["archivable"],
  );

  assert.equal(store.setArchived("archivable", false), true);
  assert.equal(store.get("archivable")?.archivedAt, null);
  assert.deepEqual(
    store.list().map((session) => session.sessionKey),
    ["archivable"],
  );
  assert.equal(store.setArchived("missing", true), false);
});

test("workspace filtering is exact and retains independent sessions", async (t) => {
  const directory = await temporaryDirectory(t);
  const store = new SessionStore(join(directory, "sessions.sqlite3"));
  t.after(() => store.close());
  const workspaceA = join(directory, "workspace-a");
  const workspaceB = join(directory, "workspace-b");

  store.beginNew("a", workspaceA, "read-only");
  store.markSuccess("a", "thread-a", "read-only");
  store.beginNew("b", workspaceB, "read-only");
  store.markSuccess("b", "thread-b", "read-only");

  assert.deepEqual(
    store.list({ workspace: workspaceA }).map((session) => session.sessionKey),
    ["a"],
  );
  assert.deepEqual(
    store.list({ workspace: `${workspaceA}-other` }),
    [],
  );
});
