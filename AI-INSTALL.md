# Installing claude-codex-bridge (instructions for AI assistants)

You are an AI assistant helping a user install or adopt claude-codex-bridge. Follow these steps in order.
Do not skip the checks. Stop and ask the user whenever a step says ASK.

Repository: https://github.com/harrison-ming/claude-codex-bridge

## What this is

claude-codex-bridge is a local MCP (Model Context Protocol) stdio server. Claude Code starts it and calls its tools; the bridge drives OpenAI Codex through `@openai/codex-sdk`, keeping one persistent Codex thread per `session_key`. It lets Claude Code act as the commander and hand small, bounded tasks to Codex. It provides four tools: `codex_analyze` (read-only sandbox), `codex_execute` (workspace-write sandbox), `codex_sessions` and `codex_session_archive`.

What it changes on the user's machine:

- A clone of this repository, with `node_modules/` and a built `dist/` folder, in a directory the user chooses.
- One MCP server entry in Claude Code's configuration (`.mcp.json` in the project for project scope, or Claude Code's own user-level configuration for user / local scope).
- A state directory created on first start, holding `sessions.sqlite3` and `locks/` (see section 7 for the location per OS).

It uses the user's existing local Codex login. It does not read `OPENAI_API_KEY`, and it never forwards `OPENAI_API_KEY`, `OPENAI_BASE_URL` or `CODEX_API_KEY` to Codex. Codex runs with approval policy `never`, network access disabled, and never with the `danger-full-access` sandbox.

## Decide the path first

| User's situation | What to do |
|---|---|
| Has both Claude Code and Codex CLI, and wants Claude Code to hand tasks to Codex | Continue with section 1 |
| Has only one of them, or neither (for example uses Cursor, CodeBuddy or other models) | Stop. This bridge is not useful for them. Point them to https://github.com/harrison-ming/ai-workflows and its guide `claude-codex-workflow/guides/domestic-models.md`, which describes the same method with any tools |
| Only wants to understand the method, not install anything | Stop. Summarize the README section "How I use it" and point to https://github.com/harrison-ming/ai-workflows |

## 1. Check prerequisites

All commands below are read-only.

| Check | Command | Expected | If it fails |
|---|---|---|---|
| Node.js version | `node --version` | `v22.13.0` or newer (the bridge needs the built-in `node:sqlite` module) | Ask the user to install or upgrade Node.js to 22.13 or newer (any LTS line that satisfies it). Do not continue on an older version |
| npm | `npm --version` | A version number | npm ships with Node.js; reinstall Node.js |
| git | `git --version` | A version number | Ask the user to install git |
| Claude Code | `claude --version` | A version number | Ask the user to install Claude Code first; without it this bridge is useless (see "Decide the path first") |
| Codex CLI | `codex --version` | A version number | Ask the user to install Codex CLI first; without it this bridge is useless |
| Codex logged in | `codex login status` | Reports that the user is logged in (the exact wording varies by version) | Ask the user to run `codex login` themselves in their own terminal. Do not run it for them and do not handle their credentials. Logging in with an API key is not used by the bridge, because it never passes `OPENAI_API_KEY` to Codex |
| `claude mcp` available | `claude mcp list` | A list of configured MCP servers (may be empty) | Claude Code is too old or not on PATH; ask the user to update it |

If `claude mcp list` already shows a server named `codex-bridge` (or a similar name pointing at `claude-codex-bridge/dist/index.js`), tell the user it is already installed and ask whether to stop, reinstall, or pick a different name.

## 2. ASK the user before changing anything

Ask these questions and wait for the answers:

- **Clone location.** Where should the repository be cloned? Suggest a stable directory the user owns and keeps, for example a folder where they keep tools or source code. Do not use a temporary directory: Claude Code will run `<clone>/dist/index.js` from there every time it starts the server, so the clone must stay in place.
- **Server name.** Default `codex-bridge`. This is the name shown in `claude mcp list`.
- **Scope.**
  - `--scope project`: only this project. Writes the entry to `.mcp.json` in the project root, which may be committed and shared with the team. Note that the entry contains the absolute path of the clone on this machine. Claude Code asks for approval before using project-scoped servers.
  - `--scope local` (Claude Code's default): only this project, private to this user, not written into the project.
  - `--scope user`: available in all of the user's projects.
  Recommend project or local scope unless the user wants it everywhere.
- **Which directories Codex may work in.** By default the bridge only allows the directory Claude Code launches it from, which is the project directory, plus its subdirectories. That is usually right. If the user wants more directories, they set `CODEX_BRIDGE_ALLOWED_ROOTS` to a list of absolute paths, separated by `:` on macOS / Linux and `;` on Windows. Each path must exist and be a directory.
- **Existing files.** If the user chose project scope and `.mcp.json` already exists in the project, `claude mcp add` will add an entry to it. Tell the user this file will change.

Then show the user the full list of what you will create or change:

1. The clone directory `<CLONE_DIR>` (new).
2. `node_modules/` and `dist/` inside it (new).
3. One MCP server entry `<NAME>` in the chosen scope (and `.mcp.json` in the project, for project scope).
4. The state directory, created automatically on first start.

Wait for the user's confirmation before section 3.

## 3. Install

Fill in the placeholders from section 2:

- `<PARENT_DIR>`: the directory that will contain the clone.
- `<CLONE_DIR>`: the absolute path of the clone, `<PARENT_DIR>/claude-codex-bridge`.
- `<NAME>`: the server name, default `codex-bridge`.
- `<SCOPE>`: `project`, `local` or `user`.

Step 1: clone and build.

```bash
cd <PARENT_DIR>
git clone https://github.com/harrison-ming/claude-codex-bridge.git
cd claude-codex-bridge
npm ci
npm run build
```

Expected: `npm ci` and `npm run build` finish without errors.

Step 2: confirm the entry point exists.

```bash
ls <CLONE_DIR>/dist/index.js
```

Expected: the file is listed. On Windows PowerShell use `Test-Path <CLONE_DIR>\dist\index.js` (expected `True`).

Step 3: register the server with Claude Code. Run this from the user's project root (it matters for project and local scope). The server command goes after `--`; always use the absolute path of `dist/index.js`.

Default (Codex may only work in the project directory):

```bash
claude mcp add --scope <SCOPE> <NAME> -- node <CLONE_DIR>/dist/index.js
```

Examples:

```bash
# Only this project, written to .mcp.json
claude mcp add --scope project codex-bridge -- node <CLONE_DIR>/dist/index.js

# All of the user's projects
claude mcp add --scope user codex-bridge -- node <CLONE_DIR>/dist/index.js
```

With extra allowed directories (only if the user asked for them in section 2):

```bash
# macOS / Linux: separate paths with ':'
claude mcp add --scope <SCOPE> <NAME> -e CODEX_BRIDGE_ALLOWED_ROOTS="<ABS_PATH_1>:<ABS_PATH_2>" -- node <CLONE_DIR>/dist/index.js

# Windows: separate paths with ';'
claude mcp add --scope <SCOPE> <NAME> -e CODEX_BRIDGE_ALLOWED_ROOTS="<ABS_PATH_1>;<ABS_PATH_2>" -- node <CLONE_DIR>/dist/index.js
```

Put `-e KEY=value` after the name, as shown: `-e` accepts several values, and if it comes directly before the name it can swallow the name. When `CODEX_BRIDGE_ALLOWED_ROOTS` is set, it replaces the default, so include the project directory itself in the list if Codex should still work there.

Optional environment variables (only if the user asks): `CODEX_BRIDGE_STATE_DIR` (custom state directory) and `CODEX_BRIDGE_LOG_LEVEL` (`debug`, `info`, `warn` or `error`; default `info`).

## 4. Verify

| Step | Command / action | Expected |
|---|---|---|
| 1 | `claude mcp list` (run from the project root) | `<NAME>` is listed with the `node <CLONE_DIR>/dist/index.js` command and reported as connected. For project scope, Claude Code may first ask the user to approve the server |
| 2 | Ask the user to start a NEW Claude Code session in the project (servers are loaded at session start), then ask Claude Code to call the `codex_sessions` tool of `<NAME>` | A JSON result like `{"sessions": []}`, or a list of existing sessions. No error |
| 3 (optional, end-to-end) | In that session, ask Claude Code to call `codex_analyze` with `session_key` = `install-check`, `cwd` = the absolute path of the project root, `prompt` = `List the top-level files in this directory. Do not modify anything.` | A text response from Codex listing files, and structured output with `sandbox_mode` = `read-only` and a `thread_id`. This call uses the user's Codex usage |
| 4 (optional, cleanup) | Call `codex_session_archive` with `session_key` = `install-check` | `Session archived: install-check`. This only hides the mapping; it does not delete Codex history |

## 5. Troubleshooting

Tool errors are returned as `[CODE] message`.

| Symptom | Likely cause | Fix |
|---|---|---|
| Server fails to start; stderr mentions `node:sqlite`, or "No such built-in module" | Node.js older than 22.13 | Upgrade Node.js to 22.13 or newer. If several Node versions are installed, make sure the `node` that Claude Code starts is the new one, or register the server with the absolute path of the right `node` binary |
| `<NAME>` not in `claude mcp list`, or shown as failed | Wrong path to `dist/index.js`, project not built, command run from a different directory (project / local scope), or the session started before the server was added | Check `<CLONE_DIR>/dist/index.js` exists (rerun `npm run build`), check the path in the entry, run `claude mcp list` from the project root, start a new Claude Code session |
| Server exits at start with "Allowed root does not resolve" or "Allowed root is not a directory" | A path in `CODEX_BRIDGE_ALLOWED_ROOTS` does not exist or is a file, or the wrong separator was used | Fix the list: absolute paths of existing directories, `:` on macOS / Linux, `;` on Windows. Remove and re-add the server with the corrected `-e` value |
| `[CWD_REQUIRED]` | First call of a new `session_key` without `cwd` | Pass `cwd` as an absolute path on the first call |
| `[WORKSPACE_NOT_ALLOWED] ... outside the configured allowlist` | `cwd` is not inside an allowed root (symlinks are resolved first; same-prefix sibling folders are rejected) | Use a `cwd` inside the project, or ASK the user whether to add that directory to `CODEX_BRIDGE_ALLOWED_ROOTS` |
| `[WORKSPACE_NOT_ALLOWED] Workspace path must be absolute` | Relative `cwd` | Pass an absolute path |
| `[SESSION_CWD_MISMATCH]` | The `session_key` is permanently bound to the directory of its first use, and a different `cwd` was passed (or the saved directory now resolves elsewhere) | Use a new `session_key` for the other directory |
| `[SESSION_BUSY]` | Another turn on the same `session_key` is still running | Wait for it to finish, or use a different `session_key` |
| `[SESSION_ARCHIVED]` | The session was archived | Restore it with `codex_session_archive` and `archived: false`, or use a new `session_key` |
| `[SESSION_RETRY_REQUIRED]` | An earlier attempt failed before Codex returned a thread ID | Call again with `retry_failed: true` to start a replacement thread |
| `[SESSION_NOT_FOUND]` | Archiving a `session_key` that does not exist, or whose directory is outside this server's allowed roots | Check the name with `codex_sessions` |
| `[CODEX_TURN_FAILED]` mentioning login, authentication or 401 | Codex is not logged in locally, or the login expired | Ask the user to run `codex login status` and, if needed, `codex login` in their own terminal. Setting `OPENAI_API_KEY` will not help; the bridge never forwards it |
| `[CODEX_TURN_FAILED]` during a step that needs the internet (for example installing dependencies) | Codex network access is disabled by the bridge | Run that step yourself or ask the user, then hand the rest back to Codex |

## 6. Safety rules for the assistant

- Do not commit, push or publish anything on the user's behalf.
- Do not read, print or move the user's credentials, tokens or API keys. Do not open Codex's login files.
- Do not change global configuration unless the user chose global scope in step 2. Use `--scope user` only if the user chose it.
- Do not delete or overwrite existing user files without explicit confirmation.
- Never put the user's home directory or the filesystem root (`/`, or a drive root such as `C:\`) into `CODEX_BRIDGE_ALLOWED_ROOTS` unless the user explicitly chooses it after you explain that Codex could then edit anything under it.
- Do not run `codex login` or handle login for the user; ask them to do it.
- After installing, use `codex_analyze` (read-only) for checks. Do not call `codex_execute` as part of the installation.

## 7. Uninstall

1. Remove the MCP entry with the same name and scope used in section 3 (run from the project root for project / local scope):

   ```bash
   claude mcp remove <NAME> --scope <SCOPE>
   ```

   Expected: `claude mcp list` no longer shows `<NAME>`. For project scope, `.mcp.json` loses the entry; if the file was created only for this server and is now empty of servers, ASK the user whether to delete it.

2. Delete the clone directory `<CLONE_DIR>` (ASK first; it contains only this repository, its `node_modules/` and `dist/`).

3. Optionally delete the state directory (session mappings only; Codex's own thread history is not stored there). ASK first. Default location:
   - macOS: `~/Library/Application Support/claude-codex-bridge`
   - Windows: `%LOCALAPPDATA%\claude-codex-bridge`
   - Linux and others: `$XDG_STATE_HOME/claude-codex-bridge`, or `~/.local/state/claude-codex-bridge` when `XDG_STATE_HOME` is not set
   - If `CODEX_BRIDGE_STATE_DIR` was set, that directory instead.
