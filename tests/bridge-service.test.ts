import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BridgeService,
  BridgeServiceError,
} from "../src/bridge-service.js";
import type {
  CodexRunner,
  CodexTurnRequest,
  CodexTurnResult,
} from "../src/codex-client.js";
import type { Logger } from "../src/logger.js";
import { SessionLockManager } from "../src/session-lock.js";
import { SessionStore } from "../src/session-store.js";
import { WorkspacePolicy } from "../src/workspace-policy.js";

const USAGE = {
  input_tokens: 1,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 1,
  reasoning_output_tokens: 0,
};

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

class FakeCodexRunner implements CodexRunner {
  readonly requests: CodexTurnRequest[] = [];
  behavior: (request: CodexTurnRequest) => Promise<CodexTurnResult>;

  constructor() {
    this.behavior = async () => ({
      threadId: "thread-default",
      finalResponse: "ok",
      usage: USAGE,
    });
  }

  async runTurn(request: CodexTurnRequest): Promise<CodexTurnResult> {
    this.requests.push(request);
    return this.behavior(request);
  }
}

interface BridgeFixture {
  readonly service: BridgeService;
  readonly sessions: SessionStore;
  readonly codex: FakeCodexRunner;
  readonly workspace: string;
}

async function bridgeFixture(t: test.TestContext): Promise<BridgeFixture> {
  const base = await mkdtemp(join(tmpdir(), "codex-bridge-service-"));
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const workspacePath = join(base, "workspace");
  await mkdir(workspacePath);
  const workspace = await realpath(workspacePath);
  const sessions = new SessionStore(join(base, "state", "sessions.sqlite3"));
  t.after(() => sessions.close());
  const policy = await WorkspacePolicy.create([workspace]);
  const codex = new FakeCodexRunner();
  const service = new BridgeService(
    sessions,
    new SessionLockManager(join(base, "state", "locks")),
    policy,
    codex,
    silentLogger,
  );
  return { service, sessions, codex, workspace };
}

test("analyze is read-only and execute is workspace-write on the same thread", async (t) => {
  const { service, sessions, codex, workspace } = await bridgeFixture(t);
  let turnNumber = 0;
  codex.behavior = async () => {
    turnNumber += 1;
    return {
      threadId: "thread-persistent",
      finalResponse: `turn-${turnNumber}`,
      usage: USAGE,
    };
  };

  const analysis = await service.runAnalyze({
    sessionKey: "project-main",
    prompt: "analyze",
    cwd: workspace,
  });
  assert.equal(analysis.sandbox_mode, "read-only");
  assert.equal(analysis.resumed, false);
  assert.deepEqual(codex.requests[0], {
    prompt: "analyze",
    cwd: workspace,
    sandboxMode: "read-only",
  });

  const execution = await service.runExecute({
    sessionKey: "project-main",
    prompt: "make the approved change",
  });
  assert.equal(execution.sandbox_mode, "workspace-write");
  assert.equal(execution.resumed, true);
  assert.deepEqual(codex.requests[1], {
    prompt: "make the approved change",
    cwd: workspace,
    sandboxMode: "workspace-write",
    threadId: "thread-persistent",
  });
  assert.equal(sessions.get("project-main")?.mode, "workspace-write");
  assert.equal(sessions.get("project-main")?.threadId, "thread-persistent");
});

test("an archived session is rejected without invoking Codex", async (t) => {
  const { service, codex, workspace } = await bridgeFixture(t);
  await service.runAnalyze({
    sessionKey: "archived",
    prompt: "first",
    cwd: workspace,
  });
  const archived = await service.archiveSession({
    sessionKey: "archived",
    archived: true,
  });
  assert.ok(archived.archivedAt);
  const callsBeforeRetry = codex.requests.length;

  await assert.rejects(
    service.runAnalyze({
      sessionKey: "archived",
      prompt: "must not run",
    }),
    (error: unknown) =>
      error instanceof BridgeServiceError &&
      error.code === "SESSION_ARCHIVED",
  );
  assert.equal(codex.requests.length, callsBeforeRetry);
});

test("a failed first turn is sanitized and never silently replaced", async (t) => {
  const { service, sessions, codex, workspace } = await bridgeFixture(t);
  const fakeApiKeyValue = "secret-" + "test-value";
  const fakeToken = "sk-" + "test_" + "x".repeat(12);
  const fakeBearer = "bearer_" + "x".repeat(12);
  codex.behavior = async () => {
    throw new Error(
      `OPENAI_API_KEY=${fakeApiKeyValue} ${fakeToken} Bearer ${fakeBearer}`,
    );
  };

  await assert.rejects(
    service.runAnalyze({
      sessionKey: "failed-first-turn",
      prompt: "fail once",
      cwd: workspace,
    }),
    (error: unknown) =>
      error instanceof BridgeServiceError &&
      error.code === "CODEX_TURN_FAILED" &&
      !error.message.includes(fakeApiKeyValue) &&
      !error.message.includes(fakeToken) &&
      !error.message.includes(fakeBearer),
  );

  const failed = sessions.get("failed-first-turn");
  assert.ok(failed);
  assert.equal(failed.status, "error");
  assert.equal(failed.threadId, null);
  assert.ok(failed.lastError);
  assert.equal(failed.lastError.includes(fakeApiKeyValue), false);
  assert.equal(failed.lastError.includes(fakeToken), false);
  assert.equal(failed.lastError.includes(fakeBearer), false);
  assert.match(failed.lastError, /\[REDACTED/);
  assert.equal(codex.requests.length, 1);

  await assert.rejects(
    service.runAnalyze({
      sessionKey: "failed-first-turn",
      prompt: "do not replace implicitly",
    }),
    (error: unknown) =>
      error instanceof BridgeServiceError &&
      error.code === "SESSION_RETRY_REQUIRED",
  );
  assert.equal(codex.requests.length, 1);

  codex.behavior = async () => ({
    threadId: "thread-explicit-retry",
    finalResponse: "recovered",
    usage: USAGE,
  });
  const recovered = await service.runAnalyze({
    sessionKey: "failed-first-turn",
    prompt: "explicit replacement",
    retryFailed: true,
  });
  assert.equal(recovered.thread_id, "thread-explicit-retry");
  assert.equal(recovered.resumed, false);
  assert.equal(codex.requests.length, 2);
});
