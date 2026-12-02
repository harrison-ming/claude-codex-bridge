import type { LogLevel } from "./config.js";

const PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

function writeLog(
  configuredLevel: LogLevel,
  level: LogLevel,
  message: string,
  fields?: Record<string, unknown>,
): void {
  if (PRIORITY[level] < PRIORITY[configuredLevel]) {
    return;
  }

  const record: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    message,
  };

  if (fields !== undefined) {
    Object.assign(record, fields);
  }

  // MCP owns stdout. Operational logs must remain on stderr.
  process.stderr.write(`${JSON.stringify(record)}\n`);
}

export function createLogger(configuredLevel: LogLevel): Logger {
  return {
    debug: (message, fields) =>
      writeLog(configuredLevel, "debug", message, fields),
    info: (message, fields) =>
      writeLog(configuredLevel, "info", message, fields),
    warn: (message, fields) =>
      writeLog(configuredLevel, "warn", message, fields),
    error: (message, fields) =>
      writeLog(configuredLevel, "error", message, fields),
  };
}
