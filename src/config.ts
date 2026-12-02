import { homedir, platform } from "node:os";
import { delimiter, join, resolve } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface BridgeConfig {
  readonly stateDir: string;
  readonly databasePath: string;
  readonly lockDir: string;
  readonly allowedRoots: readonly string[];
  readonly logLevel: LogLevel;
}

const LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

function readLogLevel(value: string | undefined): LogLevel {
  if (value === undefined || value === "") {
    return "info";
  }

  if (LOG_LEVELS.has(value as LogLevel)) {
    return value as LogLevel;
  }

  throw new Error(
    `Invalid CODEX_BRIDGE_LOG_LEVEL "${value}". Expected debug, info, warn, or error.`,
  );
}

// Without CODEX_BRIDGE_ALLOWED_ROOTS the bridge only allows the directory it
// was launched from (Claude Code starts MCP servers in the project directory).
function readAllowedRoots(value: string | undefined, cwd: string): string[] {
  const roots =
    value === undefined || value.trim() === ""
      ? [cwd]
      : value
          .split(delimiter)
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");

  if (roots.length === 0) {
    throw new Error("CODEX_BRIDGE_ALLOWED_ROOTS must contain at least one path.");
  }

  return [...new Set(roots.map((entry) => resolve(entry)))];
}

function defaultStateDir(environment: NodeJS.ProcessEnv): string {
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Application Support", "claude-codex-bridge");
  }
  if (platform() === "win32" && environment.LOCALAPPDATA) {
    return join(environment.LOCALAPPDATA, "claude-codex-bridge");
  }
  const xdg = environment.XDG_STATE_HOME;
  return join(xdg && xdg !== "" ? xdg : join(homedir(), ".local", "state"), "claude-codex-bridge");
}

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): BridgeConfig {
  const override = environment.CODEX_BRIDGE_STATE_DIR?.trim();
  const stateDir = resolve(override ? override : defaultStateDir(environment));

  return {
    stateDir,
    databasePath: join(stateDir, "sessions.sqlite3"),
    lockDir: join(stateDir, "locks"),
    allowedRoots: readAllowedRoots(environment.CODEX_BRIDGE_ALLOWED_ROOTS, cwd),
    logLevel: readLogLevel(environment.CODEX_BRIDGE_LOG_LEVEL),
  };
}
