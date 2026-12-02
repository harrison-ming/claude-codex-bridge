import type {
  AllowedSandboxMode,
  CodexRunner,
  CodexTurnResult,
} from "./codex-client.js";
import { CodexRunError } from "./codex-client.js";
import type { Logger } from "./logger.js";
import { SessionLockManager } from "./session-lock.js";
import {
  SessionStore,
  type SessionMode,
  type SessionRecord,
} from "./session-store.js";
import { WorkspacePolicy } from "./workspace-policy.js";
import { redactSensitiveText } from "./sanitize.js";

export interface RunBridgeTurnInput {
  readonly sessionKey: string;
  readonly prompt: string;
  readonly cwd?: string;
  readonly retryFailed?: boolean;
}

export interface RunBridgeTurnOutput {
  readonly session_key: string;
  readonly thread_id: string;
  readonly cwd: string;
  readonly sandbox_mode: AllowedSandboxMode;
  readonly resumed: boolean;
  readonly response: string;
  readonly usage: CodexTurnResult["usage"];
}

export interface ListBridgeSessionsInput {
  readonly cwd?: string;
  readonly includeArchived?: boolean;
}

export interface ArchiveBridgeSessionInput {
  readonly sessionKey: string;
  readonly archived: boolean;
}

export class BridgeService {
  constructor(
    readonly sessions: SessionStore,
    readonly locks: SessionLockManager,
    readonly workspacePolicy: WorkspacePolicy,
    readonly codex: CodexRunner,
    readonly logger: Logger,
  ) {}

  runAnalyze(input: RunBridgeTurnInput): Promise<RunBridgeTurnOutput> {
    return this.runTurn(input, "read-only");
  }

  runExecute(input: RunBridgeTurnInput): Promise<RunBridgeTurnOutput> {
    return this.runTurn(input, "workspace-write");
  }

  async listSessions(
    input: ListBridgeSessionsInput,
  ): Promise<SessionRecord[]> {
    const workspace =
      input.cwd === undefined
        ? undefined
        : await this.workspacePolicy.resolveAllowed(input.cwd);
    // A shared state database can hold sessions of other projects: only show
    // sessions whose workspace is inside the roots this server allows.
    return this.sessions
      .list({
        ...(workspace === undefined ? {} : { workspace }),
        includeArchived: input.includeArchived === true,
      })
      .filter((record) => this.workspacePolicy.contains(record.cwd));
  }

  archiveSession(
    input: ArchiveBridgeSessionInput,
  ): Promise<SessionRecord> {
    return this.locks.withLock(input.sessionKey, async () => {
      const existing = this.sessions.get(input.sessionKey);
      if (existing === undefined || !this.workspacePolicy.contains(existing.cwd)) {
        throw new BridgeServiceError(
          "SESSION_NOT_FOUND",
          `Session does not exist: ${input.sessionKey}`,
        );
      }

      this.sessions.setArchived(input.sessionKey, input.archived);
      const updated = this.sessions.get(input.sessionKey);
      if (updated === undefined) {
        throw new BridgeServiceError(
          "SESSION_NOT_FOUND",
          `Session disappeared while updating: ${input.sessionKey}`,
        );
      }
      return updated;
    });
  }

  private runTurn(
    input: RunBridgeTurnInput,
    mode: SessionMode,
  ): Promise<RunBridgeTurnOutput> {
    return this.locks.withLock(input.sessionKey, async () => {
      const existing = this.sessions.get(input.sessionKey);
      const workspace = await this.resolveWorkspace(input.cwd, existing);

      if (existing !== undefined && existing.archivedAt !== null) {
        throw new BridgeServiceError(
          "SESSION_ARCHIVED",
          `Session is archived: ${input.sessionKey}`,
        );
      }

      const hasPersistentThread =
        existing !== undefined && existing.threadId !== null;
      if (
        existing !== undefined &&
        !hasPersistentThread &&
        input.retryFailed !== true
      ) {
        throw new BridgeServiceError(
          "SESSION_RETRY_REQUIRED",
          `Session "${input.sessionKey}" has no saved Codex thread after a prior ${existing.status} attempt. Retry explicitly with retry_failed=true; the bridge will not silently replace it.`,
        );
      }

      if (existing === undefined) {
        this.sessions.beginNew(input.sessionKey, workspace, mode);
      } else {
        this.sessions.markPending(input.sessionKey, mode);
      }

      this.logger.info("Starting Codex turn", {
        session_key: input.sessionKey,
        cwd: workspace,
        sandbox_mode: mode,
        resumed: hasPersistentThread,
      });

      try {
        const result = await this.codex.runTurn({
          prompt: input.prompt,
          cwd: workspace,
          sandboxMode: mode,
          ...(hasPersistentThread && existing?.threadId !== null
            ? { threadId: existing.threadId }
            : {}),
        });
        this.sessions.markSuccess(input.sessionKey, result.threadId, mode);
        this.logger.info("Codex turn completed", {
          session_key: input.sessionKey,
          thread_id: result.threadId,
        });

        return {
          session_key: input.sessionKey,
          thread_id: result.threadId,
          cwd: workspace,
          sandbox_mode: mode,
          resumed: hasPersistentThread,
          response: result.finalResponse,
          usage: result.usage,
        };
      } catch (error: unknown) {
        const message = errorMessage(error);
        const threadId =
          error instanceof CodexRunError ? error.threadId : existing?.threadId ?? null;
        this.sessions.markFailure(
          input.sessionKey,
          threadId,
          mode,
          message,
        );
        this.logger.error("Codex turn failed", {
          session_key: input.sessionKey,
          thread_id: threadId,
          error: message,
        });
        throw new BridgeServiceError(
          "CODEX_TURN_FAILED",
          `Codex turn failed for "${input.sessionKey}". The saved mapping was retained and no replacement thread was created. ${message}`,
          error instanceof Error ? { cause: error } : undefined,
        );
      }
    });
  }

  private async resolveWorkspace(
    requestedCwd: string | undefined,
    existing: SessionRecord | undefined,
  ): Promise<string> {
    if (existing === undefined && requestedCwd === undefined) {
      throw new BridgeServiceError(
        "CWD_REQUIRED",
        "cwd is required when creating a new session.",
      );
    }

    const savedWorkspace =
      existing === undefined
        ? undefined
        : await this.workspacePolicy.resolveAllowed(existing.cwd);
    if (
      existing !== undefined &&
      savedWorkspace !== undefined &&
      savedWorkspace !== existing.cwd
    ) {
      // The saved directory now resolves somewhere else (for example it was
      // replaced by a symlink): never send the old thread to a new place.
      throw new BridgeServiceError(
        "SESSION_CWD_MISMATCH",
        `Session "${existing.sessionKey}" is bound to ${existing.cwd}, which now resolves to ${savedWorkspace}.`,
      );
    }
    if (requestedCwd === undefined) {
      return savedWorkspace!;
    }

    const requestedWorkspace =
      await this.workspacePolicy.resolveAllowed(requestedCwd);
    if (
      savedWorkspace !== undefined &&
      requestedWorkspace !== savedWorkspace
    ) {
      throw new BridgeServiceError(
        "SESSION_CWD_MISMATCH",
        `Session "${existing?.sessionKey}" is bound to ${savedWorkspace}, not ${requestedWorkspace}.`,
      );
    }

    return requestedWorkspace;
  }
}

export class BridgeServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "BridgeServiceError";
  }
}

function errorMessage(error: unknown): string {
  const message = redactSensitiveText(
    error instanceof Error ? error.message : String(error),
  );
  return message.length <= 2_000 ? message : `${message.slice(0, 1_997)}...`;
}
