# Architecture

This document describes how `claude-codex-bridge` is put together, based on the code in `src/`.

## Overview

```
Claude Code
   |  MCP over stdio (JSON-RPC on stdin/stdout)
   v
server.ts            tool definitions, input validation (zod), result/error shaping
   |
   v
bridge-service.ts    per-turn orchestration
   |-- session-lock.ts      cross-process lock per session_key
   |-- workspace-policy.ts  cwd allow-list check
   |-- session-store.ts     SQLite mapping: session_key -> Codex thread
   |
   v
codex-client.ts      @openai/codex-sdk wrapper, filtered child environment
   |
   v
Codex CLI (child process, local login)
```

Logs go to stderr as JSON lines (`logger.ts`); stdout is reserved for the MCP protocol.

## Components

### `index.ts` (entry point)

1. Loads configuration (`config.ts`).
2. Creates the state directory with mode `0700`.
3. Builds the `WorkspacePolicy`, `SessionStore`, `SessionLockManager` and `LocalCodexRunner`, and wires them into a `BridgeService`.
4. Serves the MCP server over stdio.
5. On `SIGINT` / `SIGTERM`, closes the transport and the database.

If startup fails, a single JSON error line is written to stderr and the process exits with code 1.

### `config.ts`

Reads three environment variables:

- `CODEX_BRIDGE_ALLOWED_ROOTS`: split on the platform path delimiter, trimmed, resolved, de-duplicated. If unset or empty, the allow-list is the current working directory of the server process.
- `CODEX_BRIDGE_STATE_DIR`: if unset, a per-OS default (macOS `~/Library/Application Support/claude-codex-bridge`, Windows `%LOCALAPPDATA%\claude-codex-bridge`, otherwise `$XDG_STATE_HOME/claude-codex-bridge` or `~/.local/state/claude-codex-bridge`).
- `CODEX_BRIDGE_LOG_LEVEL`: `debug`, `info` (default), `warn` or `error`; any other value is a startup error.

Derived paths: `<state>/sessions.sqlite3` and `<state>/locks/`.

### `server.ts`

Registers four MCP tools and the server instructions:

| Tool | Service call | Annotations |
|---|---|---|
| `codex_analyze` | `runAnalyze` | read-only |
| `codex_execute` | `runExecute` | destructive |
| `codex_sessions` | `listSessions` | read-only, idempotent |
| `codex_session_archive` | `archiveSession` | idempotent, not destructive |

Inputs are validated with zod: `session_key` is 1-128 chars matching `^[A-Za-z0-9][A-Za-z0-9._:-]*$`, `prompt` is 1-200,000 chars. Every result carries both a text block and `structuredContent`. Errors are converted to `isError: true` results with a code (`BridgeServiceError`, `WorkspacePolicyError` and `SessionLockBusyError` codes, otherwise `INTERNAL_ERROR`) and a redacted, truncated message.

Turn results put Codex's final response in the text block. `codex_sessions` returns `{ sessions: [...] }` and `codex_session_archive` returns `{ session: ... }`; each session object (`serializeSession`) has `session_key`, `thread_id`, `cwd`, `sandbox_mode`, `status`, `archived`, `created_at`, `updated_at`, `last_used_at`, `archived_at` and `last_error`. `status` is the state of the last turn (`pending`, `active` or `error`); `archived` is a separate boolean derived from `archived_at`.

### `bridge-service.ts`

The core logic of a turn (`codex_analyze` / `codex_execute`), all inside the session lock:

1. Load the existing session record, if any.
2. Resolve the workspace:
   - new session without `cwd` -> `CWD_REQUIRED`;
   - existing session: the saved `cwd` is re-checked against the allow-list, and if it now resolves to a different canonical path (for example it was replaced by a symlink) -> `SESSION_CWD_MISMATCH`;
   - if `cwd` is given for an existing session and its canonical path differs from the saved one -> `SESSION_CWD_MISMATCH`.
3. Reject archived sessions (`SESSION_ARCHIVED`).
4. If a record exists but has no thread ID (a previous first turn failed before Codex produced one), require `retry_failed: true` (`SESSION_RETRY_REQUIRED`).
5. Insert a new `pending` record or mark the existing one `pending` with the requested mode.
6. Call the Codex runner, resuming the saved thread ID when there is one.
7. On success, save the thread ID and mark the record `active`. On failure, mark it `error`, keep any thread ID that was obtained, store the redacted error, and return `CODEX_TURN_FAILED`. A replacement thread is never created automatically.

`codex_analyze` maps to sandbox mode `read-only`, `codex_execute` to `workspace-write`. The mode is stored per record but is chosen per call, so one thread can alternate between the two.

`listSessions` validates the optional `cwd` filter against the allow-list and matches it exactly (no subdirectory matching); it drops sessions whose saved `cwd` is outside the current allowed roots. `archiveSession` takes the same session lock and toggles `archived_at`; it fails with `SESSION_NOT_FOUND` for unknown keys and for sessions outside the current allowed roots.

### `workspace-policy.ts`

At startup every configured root is resolved with `realpath` and must be an existing directory. For each request, the candidate path must be non-empty and absolute; it is resolved with `realpath`, must be a directory, and must be equal to or inside one of the canonical roots (checked with `path.relative`, so a sibling sharing a prefix is not accepted). The returned canonical path is what gets stored and passed to Codex.

### `session-store.ts`

A single SQLite database via `node:sqlite` (`DatabaseSync`), opened with WAL journaling, `synchronous = FULL` and a 5 s busy timeout. The file is chmod `0600`.

Table `sessions` (STRICT):

| Column | Meaning |
|---|---|
| `session_key` | primary key |
| `thread_id` | Codex thread ID, `NULL` until a turn obtains one |
| `cwd` | canonical workspace, fixed at creation |
| `mode` | `read-only` or `workspace-write` (last used) |
| `status` | `pending`, `active` or `error` |
| `created_at`, `updated_at`, `last_used_at` | ISO timestamps |
| `archived_at` | `NULL` unless archived |
| `last_error` | redacted message of the last failure |

An index on `(cwd, archived_at)` supports listing by workspace. Updates to `pending` / `active` / `error` only apply to non-archived rows.

### `session-lock.ts`

A filesystem lock per session key, so that two bridge processes (for example two Claude Code windows) cannot run turns on the same Codex thread at once.

- Lock path: `<state>/locks/<sha256(session_key)>.lock`, created atomically with `mkdir`.
- Inside it, `owner.json` records a random token, PID, hostname, session key, acquisition time and lease expiry. It is written via a temp file and rename.
- A heartbeat rewrites `owner.json` every `max(1 s, lease / 3)` (lease defaults to 30 s), so long Codex turns keep the lock.
- Acquisition retries every 50 ms for up to 750 ms, then fails with `SESSION_BUSY`.
- A lock is considered stale and reclaimed when its owner process on the same host is gone, or when it has no readable `owner.json` and is older than the lease. Locks owned by another hostname are only reclaimed after their lease expires.
- Release removes the lock directory only if the token still matches.

### `codex-client.ts`

`LocalCodexRunner` wraps `@openai/codex-sdk`. It constructs the `Codex` client with an explicit environment built by `buildLocalLoginEnvironment`:

- auth variables `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORGANIZATION`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `CODEX_API_KEY` are skipped by name before their values are read;
- only an allow-list is forwarded: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `CODEX_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, the proxy variables (upper and lower case), and `__CF_USER_TEXT_ENCODING`.

As a result Codex authenticates with its local login under `CODEX_HOME` (or `~/.codex`).

Each turn starts or resumes a thread with these options:

| Option | Value |
|---|---|
| `workingDirectory` | canonical `cwd` |
| `sandboxMode` | `read-only` or `workspace-write` (`danger-full-access` is excluded by type) |
| `approvalPolicy` | `never` |
| `networkAccessEnabled` | `false` |
| `skipGitRepoCheck` | `true` |

The turn returns the thread ID, Codex's final response and token usage. If Codex finishes without a thread ID, or throws, a `CodexRunError` carries the redacted message and whatever thread ID was obtained.

### `sanitize.ts`

`redactSensitiveText` replaces `sk-...` style tokens, `OPENAI_API_KEY=` / `CODEX_API_KEY=` assignments and `Bearer` tokens. It is applied to every error message before it is stored or returned.

### `logger.ts`

Structured JSON-line logger with a minimum level. Writes only to stderr. Startup logs the state directory and the allowed roots. Turn start logs the session key, cwd, sandbox mode and whether the thread is resumed; completion logs the session key and thread ID; failure logs the session key, thread ID and the redacted error. Prompts and responses are not logged.

## Data flow of one turn

1. Claude Code sends `tools/call` for `codex_execute` with `session_key`, `prompt`, and (on first use) `cwd`.
2. `server.ts` validates the input and calls `BridgeService.runExecute`.
3. The service acquires the lock for `session_key`.
4. The workspace is resolved and checked; the session record is created or marked `pending`.
5. `LocalCodexRunner` starts or resumes the Codex thread in `workspace-write` mode at that `cwd` and waits for the turn to finish.
6. The record is marked `active` with the thread ID (or `error` with the redacted message).
7. The lock is released, and the tool result returns `session_key`, `thread_id`, `cwd`, `sandbox_mode`, `resumed`, `response` and `usage`.

## Tests

`tests/` uses the Node test runner via `tsx` (`npm test`) and covers: config defaults and parsing, the child environment filter, workspace allow-list edge cases (relative paths, same-prefix siblings, escaping symlinks, missing paths), session persistence and archiving, lock contention and release, and the service's mode switching, archived-session rejection and failure handling.
