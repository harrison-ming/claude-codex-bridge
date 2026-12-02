import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  SessionLockBusyError,
  SessionLockManager,
} from "../src/session-lock.js";

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function temporaryLockRoot(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "codex-bridge-lock-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return join(directory, "locks");
}

test("a second owner for the same session is rejected while the first runs", async (t) => {
  const lockRoot = await temporaryLockRoot(t);
  const first = new SessionLockManager(lockRoot);
  const second = new SessionLockManager(lockRoot, {
    acquireTimeoutMs: 30,
    retryDelayMs: 5,
  });
  const entered = deferred();
  const release = deferred();

  const firstTurn = first.withLock("same-session", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;

  await assert.rejects(
    second.withLock("same-session", async () => {
      assert.fail("the second owner must not enter");
    }),
    (error: unknown) =>
      error instanceof SessionLockBusyError &&
      error.code === "SESSION_BUSY" &&
      error.sessionKey === "same-session",
  );

  release.resolve();
  await firstTurn;
});

test("a freshly created lock directory without owner.json is not stolen", async (t) => {
  const lockRoot = await temporaryLockRoot(t);
  const sessionKey = "initializing-session";
  const lockName = createHash("sha256").update(sessionKey).digest("hex");
  await mkdir(join(lockRoot, `${lockName}.lock`), { recursive: true });
  const manager = new SessionLockManager(lockRoot, {
    acquireTimeoutMs: 25,
    retryDelayMs: 5,
  });
  let operationEntered = false;

  await assert.rejects(
    manager.withLock(sessionKey, async () => {
      operationEntered = true;
    }),
    SessionLockBusyError,
  );
  assert.equal(operationEntered, false);
});

test("different sessions do not block each other", async (t) => {
  const lockRoot = await temporaryLockRoot(t);
  const manager = new SessionLockManager(lockRoot);
  const bothEntered = deferred();
  const release = deferred();
  let enteredCount = 0;

  const turn = (key: string) =>
    manager.withLock(key, async () => {
      enteredCount += 1;
      if (enteredCount === 2) {
        bothEntered.resolve();
      }
      await release.promise;
      return key;
    });

  const first = turn("one");
  const second = turn("two");
  await bothEntered.promise;
  assert.equal(enteredCount, 2);
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["one", "two"]);
});

test("the lock is released when the protected operation throws", async (t) => {
  const lockRoot = await temporaryLockRoot(t);
  const manager = new SessionLockManager(lockRoot);

  await assert.rejects(
    manager.withLock("retryable", async () => {
      throw new Error("expected test failure");
    }),
    /expected test failure/,
  );

  assert.equal(
    await manager.withLock("retryable", async () => "reacquired"),
    "reacquired",
  );
});
