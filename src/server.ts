import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BridgeService, BridgeServiceError } from "./bridge-service.js";
import { SessionLockBusyError } from "./session-lock.js";
import type { SessionRecord } from "./session-store.js";
import { WorkspacePolicyError } from "./workspace-policy.js";
import { redactSensitiveText } from "./sanitize.js";

const sessionKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
    "Use 1-128 letters, numbers, dots, underscores, colons, or hyphens.",
  );

const turnInputSchema = {
  session_key: sessionKeySchema.describe(
    "Stable logical session name. Reuse it to continue the same Codex thread.",
  ),
  prompt: z.string().min(1).max(200_000),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("Required on first use; later calls use the saved workspace."),
  retry_failed: z
    .boolean()
    .default(false)
    .describe(
      "Explicitly start a replacement only when an earlier attempt never obtained a thread ID.",
    ),
};

export function createMcpServer(service: BridgeService): McpServer {
  const server = new McpServer(
    {
      name: "claude-codex-bridge",
      version: "0.1.0",
    },
    {
      instructions:
        "Use a stable session_key per project/task. Start with codex_analyze. Use codex_execute only when workspace changes are intended. A session is permanently bound to its first canonical cwd.",
    },
  );

  server.registerTool(
    "codex_analyze",
    {
      title: "Analyze with Codex",
      description:
        "Start or resume a persistent Codex thread in a read-only filesystem sandbox.",
      inputSchema: turnInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ session_key, prompt, cwd, retry_failed }) => {
      try {
        const output = await service.runAnalyze({
          sessionKey: session_key,
          prompt,
          ...(cwd === undefined ? {} : { cwd }),
          retryFailed: retry_failed,
        });
        return successResult(output.response, { ...output });
      } catch (error: unknown) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "codex_execute",
    {
      title: "Execute with Codex",
      description:
        "Start or resume a persistent Codex thread using Codex workspace-write at an allowlisted cwd. Effective filesystem access also follows local Codex sandbox policy.",
      inputSchema: turnInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ session_key, prompt, cwd, retry_failed }) => {
      try {
        const output = await service.runExecute({
          sessionKey: session_key,
          prompt,
          ...(cwd === undefined ? {} : { cwd }),
          retryFailed: retry_failed,
        });
        return successResult(output.response, { ...output });
      } catch (error: unknown) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "codex_sessions",
    {
      title: "List Codex sessions",
      description:
        "List persistent bridge sessions, optionally filtered by an allowlisted canonical workspace.",
      inputSchema: {
        cwd: z.string().min(1).optional(),
        include_archived: z.boolean().default(false),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ cwd, include_archived }) => {
      try {
        const sessions = await service.listSessions({
          ...(cwd === undefined ? {} : { cwd }),
          includeArchived: include_archived,
        });
        const output = { sessions: sessions.map(serializeSession) };
        return successResult(JSON.stringify(output, null, 2), output);
      } catch (error: unknown) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "codex_session_archive",
    {
      title: "Archive or restore a Codex session",
      description:
        "Soft-archive or restore a bridge mapping. This never deletes the underlying Codex thread history.",
      inputSchema: {
        session_key: sessionKeySchema,
        archived: z.boolean().default(true),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ session_key, archived }) => {
      try {
        const session = await service.archiveSession({
          sessionKey: session_key,
          archived,
        });
        const output = { session: serializeSession(session) };
        const action = archived ? "archived" : "restored";
        return successResult(`Session ${action}: ${session_key}`, output);
      } catch (error: unknown) {
        return errorResult(error);
      }
    },
  );

  return server;
}

function serializeSession(session: SessionRecord): Record<string, unknown> {
  return {
    session_key: session.sessionKey,
    thread_id: session.threadId,
    cwd: session.cwd,
    sandbox_mode: session.mode,
    // status is the state of the last turn (pending / active / error), not archival.
    status: session.status,
    archived: session.archivedAt !== null,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    last_used_at: session.lastUsedAt,
    archived_at: session.archivedAt,
    last_error: session.lastError,
  };
}

function successResult(
  text: string,
  structuredContent: Record<string, unknown>,
) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

function errorResult(error: unknown) {
  const code =
    error instanceof BridgeServiceError ||
    error instanceof WorkspacePolicyError ||
    error instanceof SessionLockBusyError
      ? error.code
      : "INTERNAL_ERROR";
  const rawMessage = error instanceof Error ? error.message : String(error);
  const redactedMessage = redactSensitiveText(rawMessage);
  const message =
    redactedMessage.length <= 2_000
      ? redactedMessage
      : `${redactedMessage.slice(0, 1_997)}...`;

  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `[${code}] ${message}`,
      },
    ],
    structuredContent: {
      error: {
        code,
        message,
      },
    },
  };
}
