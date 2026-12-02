#!/usr/bin/env node

import { mkdir, chmod } from "node:fs/promises";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { BridgeService } from "./bridge-service.js";
import { LocalCodexRunner } from "./codex-client.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createMcpServer } from "./server.js";
import { SessionLockManager } from "./session-lock.js";
import { SessionStore } from "./session-store.js";
import { WorkspacePolicy } from "./workspace-policy.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  await chmod(config.stateDir, 0o700);
  const workspacePolicy = await WorkspacePolicy.create(config.allowedRoots);
  const sessionStore = new SessionStore(config.databasePath);
  const lockManager = new SessionLockManager(config.lockDir);
  const codexRunner = new LocalCodexRunner();
  const service = new BridgeService(
    sessionStore,
    lockManager,
    workspacePolicy,
    codexRunner,
    logger,
  );

  const handle = serveStdio(() => createMcpServer(service), {
    onerror: (error) => {
      logger.error("MCP transport error", { error: error.message });
    },
  });
  logger.info("Claude-Codex bridge started", {
    state_dir: config.stateDir,
    allowed_roots: workspacePolicy.roots,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info("Claude-Codex bridge stopping", { signal });
    await handle.close().catch((error: unknown) => {
      logger.error("Failed to close MCP transport", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    sessionStore.close();
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM").finally(() => process.exit(0));
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      message: "Claude-Codex bridge failed to start",
      error: message,
    })}\n`,
  );
  process.exitCode = 1;
});
