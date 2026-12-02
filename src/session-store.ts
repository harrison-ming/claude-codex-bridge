import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SessionStatus = "pending" | "active" | "error";
export type SessionMode = "read-only" | "workspace-write";

export interface SessionRecord {
  readonly sessionKey: string;
  readonly threadId: string | null;
  readonly cwd: string;
  readonly mode: SessionMode;
  readonly status: SessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
  readonly archivedAt: string | null;
  readonly lastError: string | null;
}

interface SessionRow {
  session_key: string;
  thread_id: string | null;
  cwd: string;
  mode: SessionMode;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  archived_at: string | null;
  last_error: string | null;
}

export interface ListSessionsOptions {
  readonly workspace?: string;
  readonly includeArchived?: boolean;
}

export class SessionStore {
  private readonly database: DatabaseSync;

  constructor(readonly databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(databasePath);
    chmodSync(databasePath, 0o600);
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA synchronous = FULL");
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA busy_timeout = 5000");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_key TEXT PRIMARY KEY NOT NULL,
        thread_id TEXT,
        cwd TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('read-only', 'workspace-write')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'error')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT,
        archived_at TEXT,
        last_error TEXT
      ) STRICT
    `);
    this.database.exec(
      "CREATE INDEX IF NOT EXISTS sessions_cwd_idx ON sessions(cwd, archived_at)",
    );
  }

  get(sessionKey: string): SessionRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT session_key, thread_id, cwd, mode, status, created_at,
                updated_at, last_used_at, archived_at, last_error
           FROM sessions
          WHERE session_key = ?`,
      )
      .get(sessionKey) as SessionRow | undefined;

    return row === undefined ? undefined : mapRow(row);
  }

  list(options: ListSessionsOptions = {}): SessionRecord[] {
    const clauses: string[] = [];
    const parameters: string[] = [];

    if (options.workspace !== undefined) {
      clauses.push("cwd = ?");
      parameters.push(options.workspace);
    }
    if (options.includeArchived !== true) {
      clauses.push("archived_at IS NULL");
    }

    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const rows = this.database
      .prepare(
        `SELECT session_key, thread_id, cwd, mode, status, created_at,
                updated_at, last_used_at, archived_at, last_error
           FROM sessions
           ${where}
          ORDER BY updated_at DESC, session_key ASC`,
      )
      .all(...parameters) as unknown as SessionRow[];

    return rows.map(mapRow);
  }

  beginNew(sessionKey: string, cwd: string, mode: SessionMode): void {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO sessions (
           session_key, thread_id, cwd, mode, status, created_at, updated_at,
           last_used_at, archived_at, last_error
         ) VALUES (?, NULL, ?, ?, 'pending', ?, ?, NULL, NULL, NULL)`,
      )
      .run(sessionKey, cwd, mode, now, now);
  }

  markPending(sessionKey: string, mode: SessionMode): void {
    const result = this.database
      .prepare(
        `UPDATE sessions
            SET mode = ?, status = 'pending', updated_at = ?, last_error = NULL
          WHERE session_key = ? AND archived_at IS NULL`,
      )
      .run(mode, new Date().toISOString(), sessionKey);

    if (result.changes !== 1) {
      throw new Error(`Session is unavailable: ${sessionKey}`);
    }
  }

  markSuccess(
    sessionKey: string,
    threadId: string,
    mode: SessionMode,
  ): void {
    const now = new Date().toISOString();
    const result = this.database
      .prepare(
        `UPDATE sessions
            SET thread_id = ?, mode = ?, status = 'active', updated_at = ?,
                last_used_at = ?, last_error = NULL
          WHERE session_key = ? AND archived_at IS NULL`,
      )
      .run(threadId, mode, now, now, sessionKey);

    if (result.changes !== 1) {
      throw new Error(`Session disappeared while saving: ${sessionKey}`);
    }
  }

  markFailure(
    sessionKey: string,
    threadId: string | null,
    mode: SessionMode,
    lastError: string,
  ): void {
    const result = this.database
      .prepare(
        `UPDATE sessions
            SET thread_id = COALESCE(?, thread_id), mode = ?, status = 'error',
                updated_at = ?, last_error = ?
          WHERE session_key = ? AND archived_at IS NULL`,
      )
      .run(
        threadId,
        mode,
        new Date().toISOString(),
        lastError,
        sessionKey,
      );

    if (result.changes !== 1) {
      throw new Error(`Session disappeared while recording failure: ${sessionKey}`);
    }
  }

  setArchived(sessionKey: string, archived: boolean): boolean {
    const now = new Date().toISOString();
    const result = this.database
      .prepare(
        `UPDATE sessions
            SET archived_at = ?, updated_at = ?
          WHERE session_key = ?`,
      )
      .run(archived ? now : null, now, sessionKey);

    return result.changes === 1;
  }

  close(): void {
    this.database.close();
  }
}

function mapRow(row: SessionRow): SessionRecord {
  return {
    sessionKey: row.session_key,
    threadId: row.thread_id,
    cwd: row.cwd,
    mode: row.mode,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    archivedAt: row.archived_at,
    lastError: row.last_error,
  };
}
