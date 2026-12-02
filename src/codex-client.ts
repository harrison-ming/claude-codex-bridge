import {
  Codex,
  type RunResult,
  type SandboxMode,
  type Thread,
} from "@openai/codex-sdk";
import { redactSensitiveText } from "./sanitize.js";

export type AllowedSandboxMode = Exclude<SandboxMode, "danger-full-access">;

export interface CodexTurnRequest {
  readonly prompt: string;
  readonly cwd: string;
  readonly sandboxMode: AllowedSandboxMode;
  readonly threadId?: string;
}

export interface CodexTurnResult {
  readonly threadId: string;
  readonly finalResponse: string;
  readonly usage: RunResult["usage"];
}

export interface CodexRunner {
  runTurn(request: CodexTurnRequest): Promise<CodexTurnResult>;
}

export class CodexRunError extends Error {
  constructor(
    message: string,
    readonly threadId: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CodexRunError";
  }
}

export class LocalCodexRunner implements CodexRunner {
  private readonly codex: Codex;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.codex = new Codex({
      // Supplying an explicit environment prevents the SDK child process from
      // inheriting OPENAI_API_KEY. Codex therefore uses its local ChatGPT/Codex
      // login under CODEX_HOME (or ~/.codex).
      env: buildLocalLoginEnvironment(environment),
    });
  }

  async runTurn(request: CodexTurnRequest): Promise<CodexTurnResult> {
    const options = {
      workingDirectory: request.cwd,
      sandboxMode: request.sandboxMode,
      approvalPolicy: "never" as const,
      networkAccessEnabled: false,
      skipGitRepoCheck: true,
    };
    let thread: Thread | undefined;

    try {
      thread =
        request.threadId === undefined
          ? this.codex.startThread(options)
          : this.codex.resumeThread(request.threadId, options);
      const result = await thread.run(request.prompt);
      if (thread.id === null) {
        throw new CodexRunError(
          "Codex completed without returning a persistent thread ID.",
          null,
        );
      }

      return {
        threadId: thread.id,
        finalResponse: result.finalResponse,
        usage: result.usage,
      };
    } catch (error: unknown) {
      if (error instanceof CodexRunError) {
        throw error;
      }
      throw new CodexRunError(
        publicErrorMessage(error),
        thread?.id ?? null,
        error instanceof Error ? { cause: error } : undefined,
      );
    }
  }
}

const BLOCKED_AUTH_ENVIRONMENT_KEYS = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORGANIZATION",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "CODEX_API_KEY",
]);

const ALLOWED_ENVIRONMENT_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "__CF_USER_TEXT_ENCODING",
]);

export function buildLocalLoginEnvironment(
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  const childEnvironment: Record<string, string> = {};

  for (const key of Object.keys(environment)) {
    // Check the name before accessing the value so API key material is never
    // read by this bridge.
    if (BLOCKED_AUTH_ENVIRONMENT_KEYS.has(key)) {
      continue;
    }
    if (!ALLOWED_ENVIRONMENT_KEYS.has(key) && !key.startsWith("LC_")) {
      continue;
    }

    const value = environment[key];
    if (value !== undefined) {
      childEnvironment[key] = value;
    }
  }

  return childEnvironment;
}

function publicErrorMessage(error: unknown): string {
  const message = redactSensitiveText(
    error instanceof Error ? error.message : String(error),
  );
  return message.length <= 2_000 ? message : `${message.slice(0, 1_997)}...`;
}
