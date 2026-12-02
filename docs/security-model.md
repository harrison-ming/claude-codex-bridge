# Security model

`claude-codex-bridge` lets one AI agent (Claude Code) start another (Codex) on your machine. This document states what the bridge does to limit that, and what it does not.

## Trust assumptions

- The bridge runs locally, as your user, launched by Claude Code over stdio. It opens no network port.
- The caller (Claude Code) is trusted to call the tools, but its requests are still checked: an agent can be steered by content it reads, so the bridge does not accept arbitrary directories or sandbox modes.
- Codex itself, its sandbox implementation and your local Codex configuration are trusted. The bridge relies on them for the actual filesystem isolation.

## What the bridge enforces

### Workspace allow-list

- The allowed roots come from `CODEX_BRIDGE_ALLOWED_ROOTS`, or default to the single directory the server was launched from. Each root must exist and is canonicalized with `realpath` at startup.
- Every `cwd` must be an absolute path to an existing directory. It is canonicalized with `realpath` (resolving symlinks) and must be the same as, or inside, an allowed root. Relative paths, same-prefix siblings (`/a/app` does not allow `/a/app-other`) and symlinks whose target is outside the roots are rejected with `WORKSPACE_NOT_ALLOWED`.
- A session is bound to its first canonical `cwd` for its whole life. A later call with a different directory fails with `SESSION_CWD_MISMATCH`, and the saved `cwd` is re-checked against the current allow-list on every turn, so removing a root from the configuration also blocks existing sessions bound to it.
- The `codex_sessions` filter is checked against the same allow-list.
- `codex_sessions` and `codex_session_archive` only see sessions whose saved `cwd` is inside the current allowed roots (archiving any other key fails with `SESSION_NOT_FOUND`), so a shared state database does not expose other projects' sessions.

### Sandbox modes

- `codex_analyze` always runs Codex with sandbox `read-only`.
- `codex_execute` always runs Codex with sandbox `workspace-write`.
- `danger-full-access` cannot be requested; it is excluded at the type level and no tool exposes a mode parameter.
- Every turn uses approval policy `never` (Codex does not stop to ask for permission escalation) and `networkAccessEnabled: false`.

The MCP tool annotations mark `codex_analyze` as read-only and `codex_execute` as destructive, so a client that honors annotations can ask the user before an execute call.

### Environment filtering

The Codex child process does not inherit the bridge's environment. It receives only an allow-list of variables needed to run (paths, locale, terminal, proxy and CA certificate settings, `CODEX_HOME` and `XDG_*` directories). Authentication variables (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORGANIZATION`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `CODEX_API_KEY`) are skipped by name, without reading their values. Other variables in your shell, including unrelated secrets, are not forwarded either.

Effect: Codex uses its local ChatGPT / Codex login, and API keys present in the environment that launched Claude Code do not reach Codex through the bridge.

### Session locking

Each `session_key` has a filesystem lock under the state directory. Only one turn (or archive operation) per key runs at a time, across processes on the same machine. A concurrent request waits at most 750 ms and then fails with `SESSION_BUSY` instead of queuing. Locks are kept alive by a heartbeat during long turns and are reclaimed only when the owning process on the same host is gone, or, for a lock from another host or without a readable owner file, after the lease expires. This prevents two callers from interleaving turns on one Codex thread; it is a consistency control, not an access control.

### No silent replacement

If a first turn fails before Codex produces a thread ID, the record stays in `error` and further calls fail with `SESSION_RETRY_REQUIRED` until the caller explicitly passes `retry_failed: true`. If a turn fails after a thread exists, the thread ID is kept. The bridge never quietly starts a fresh thread under an existing key.

### Local state and logs

- The state directory is created with mode `0700`, the SQLite database is chmod `0600`, lock directories `0700`, lock owner files `0600`.
- The database stores session keys, thread IDs, canonical paths, modes, timestamps and the last (redacted) error. It does not store prompts or responses.
- Logs are written to stderr only and contain metadata (session key, cwd, mode, thread ID, errors), not prompts or responses.
- Error messages are passed through a redaction filter (OpenAI-style `sk-` tokens, `OPENAI_API_KEY=` / `CODEX_API_KEY=` assignments, `Bearer` tokens) and truncated to 2000 characters before they are stored, logged or returned.

## What the bridge does not protect against

- **Anything inside the allowed workspace under `codex_execute`.** `workspace-write` lets Codex create, modify and delete files in the working directory. The bridge does not review diffs, limit file types or keep backups. Use version control and review changes.
- **Weaknesses in Codex's sandbox.** Filesystem and network isolation are implemented by Codex and the operating system. Local Codex configuration may also affect what the sandbox allows. The bridge cannot make the sandbox stronger than it is.
- **Reads in `read-only` mode.** Read-only means no writes; Codex may still be able to read files outside the workspace, depending on Codex's sandbox. Do not rely on the allow-list to hide files from Codex.
- **Prompt content.** The bridge forwards prompts as-is. It does not detect prompt injection, and it does not stop Claude from sending sensitive data to Codex in a prompt. What Codex returns is passed back to Claude unchanged.
- **Data sent to the model provider.** Prompts and the files Codex reads are processed by the Codex service under your account, as with any Codex use.
- **Redaction gaps.** The redaction filter only covers the patterns listed above and only applies to error messages, not to normal responses.
- **Other local users or processes running as you.** Anything running as your user can read the state directory, start its own Codex, or edit the database and lock files.
- **The environment of Claude Code itself.** Filtering applies only to the Codex child process started by the bridge.
- **Cross-host locking.** Locks are designed for one machine. If the state directory is shared across hosts, a lock from another host is respected only until its lease expires.
- **Concurrent stale-lock takeover.** Reclaiming a stale lock is a check-then-remove sequence. If two bridge processes reclaim the same stale lock at the same moment, both may proceed. In normal single-user use this needs a crashed turn plus two simultaneous retries on the same `session_key`.
- **Error text.** Error messages from the SDK could contain fragments the redaction filter does not recognize; they are still stored, logged and returned (see "Local state and logs").
- **Proxy and locale variables.** Proxy variables are forwarded unchanged, including any credentials embedded in the proxy URL; all `LC_*` variables are forwarded.
- **Windows permissions.** The `0700` / `0600` modes are POSIX permissions. On Windows they do not create an owner-only ACL; keep the state directory inside your user profile.
- **Workspace replaced after validation.** The workspace path is validated, then passed to Codex as a path. Replacing the directory in between (for example with a symlink) can change where Codex runs. Use stable workspace paths you control. On resume, a saved workspace that now resolves somewhere else is rejected.
- **Resource limits.** There is no timeout, rate limit or cost cap on turns; a turn runs until Codex finishes.

## Recommendations

- Keep `CODEX_BRIDGE_ALLOWED_ROOTS` as narrow as practical; the default (the launch directory only) is the narrowest.
- Start with `codex_analyze`; use `codex_execute` only when you intend changes, and review the diff afterwards.
- Work in a git repository with a clean tree before an execute turn, so changes are easy to inspect and revert.
- Do not put secrets in prompts.
