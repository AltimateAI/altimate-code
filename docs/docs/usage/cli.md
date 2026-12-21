---
title: "CLI Reference — Altimate Code"
description: "Command-line reference for Altimate Code: subcommands for launching the TUI, running headless prompts, and more."
---

# CLI

altimate provides subcommands for headless operation, automation, and integration.

## Basic Usage

```bash
# Launch the TUI (default)
altimate

# Run a prompt non-interactively
altimate run "analyze my most expensive queries"

# Start with a specific agent
altimate --agent analyst
```

> **Note:** `altimate-code` still works as a backward-compatible alias for all commands.

## Subcommands

| Command     | Description                    |
| ----------- | ------------------------------ |
| `run`       | Run a prompt non-interactively |
| `check`     | Run deterministic SQL checks (no LLM required) -- see [SQL Check](check.md) |
| `tool`      | Run the data tools without a model, optionally via a warm daemon -- see [Tool CLI](tool.md) |
| `integrations` | Connect GitHub, Jira and Linear with your own credentials -- see [Integrations](#integrations) |
| `apps`      | Connect your apps (Linear, GitHub, Jira, ...) through your Dippr workspace -- see [Apps through Dippr](#apps-through-dippr) |
| `serve`     | Start the HTTP API server      |
| `web`       | Start the web UI               |
| `agent`     | Agent management               |
| `auth`      | Authentication                 |
| `mcp`       | Model Context Protocol tools -- `mcp list` to see configured servers, `mcp status` for each server's real connection state and any drift between discovered and on-disk config |
| `acp`       | Agent Communication Protocol   |
| `models`    | List available models          |
| `stats`     | Usage statistics               |
| `export`    | Export session data            |
| `import`    | Import session data            |
| `session`   | Session management             |
| `link`      | Link this project to an Altimate workspace |
| `workspace` | List workspaces, or show, refresh, sync or unlink this project's workspace from a shell |
| `trace`     | List and view session traces (recordings of agent sessions) |
| `github`    | GitHub integration             |
| `pr`        | Pull request tools             |
| `debug`     | Troubleshooting tools -- `debug bundle` writes a diagnostic report to send to support and sends no model requests; `debug probe` starts the project and sends one live request each to the chat and title models (counted as provider usage); see [Debug Mode](../reference/troubleshooting.md#debug-mode) |
| `upgrade`   | Upgrade to latest version      |
| `uninstall` | Uninstall altimate             |

### Workspaces

Workspace features are on by default. When you are signed in to Altimate, altimate-code asks the Altimate service whether the project is linked to a workspace: it sends the project's git `origin` URL (credentials removed), and only if that finds no link, the project's folder path. The answer is kept in memory by the running process and asked again at most every 5 minutes; a failed request is retried on the next turn. Nothing is sent when you are not signed in. Set `ALTIMATE_DISABLE_WORKSPACE=1` to turn all of them off, these lookups included (the value is trimmed and read without regard to case; anything other than `0`, `false` or an empty value counts as set): no post-scan prompt, no `link` or `skill publish`, no `/workspace` menu or sidebar, no skill or memory sync, and no workspace engine. In a project that is already linked, the link is ignored rather than removed: workspace skills already pulled into the project are taken out of service, the agent is not told about the workspace, and the MCP entries the workspace manages can be edited by hand again. Unset it and the link applies again.

With workspaces on:

- `altimate-code link` links the current project to a workspace (or creates one), then shows what the workspace provides (its skills, knowledge, integrations and whether memory is on) and a few prompts to start with. The sidebar then names the workspace and shows how many memories are not yet synced and when skills last synced.
- From a shell, script or CI job, without the TUI:
    - `altimate-code link --workspace <name|id>` links to an existing workspace (an id is matched before a name), and `altimate-code link --create [name]` creates one (named after the repo by default) and links to it. Neither prompts. If the project is already linked to a different workspace they refuse unless `--yes` is passed. Running `--create` again when the project is already linked to a workspace of that name creates nothing, so it is safe in a devcontainer's setup command; if another workspace already has that name it refuses and names its id, unless `--allow-duplicate` is passed. Linking to the workspace the project is already linked to confirms that link on this machine, which a fresh clone needs before `workspace sync` sends its memory.
    - `altimate-code workspace list [--json]` lists the workspaces your account can link to, with their ids, for `link --workspace`.
    - `altimate-code workspace status [--json]` shows the linked workspace and, when known, how many saved memories have not reached it and when skills last synced.
    - `altimate-code workspace review status [--json]` lists your own review requests on the linked workspace (skills from `skill publish`, and knowledge bases you submitted in the web app): kind, name, status, new or update, the reviewer and their reason, and whether a pending request has waited past 14 days (`expired`; it can still be approved). It changes nothing on the server: it does not open the project, so it starts no sync (checking the link may refresh this machine's record of it, as `workspace status` does). Approving and rejecting happen in the Altimate web app.
    - `altimate-code workspace refresh` pulls the workspace's skills (memory is loaded by the next session started in the project); `altimate-code workspace sync` sends memory the workspace has not received; `altimate-code workspace unlink [--yes]` detaches the project (`--yes` is required without a terminal).
    - These commands accept `--directory`. Exit codes: `0` done, `1` failed (including when the workspace service could not be reached), `2` a request to change (not signed in, a re-link or unlink without `--yes` and no terminal to confirm on, or a `sync` to a link not yet confirmed on this machine), `3` the project is not linked. With `--json`, `ok` is `true` exactly when the exit code is `0`.
- `/workspace` in the TUI opens a menu: **Get started** shows what the workspace provides and prompts to try (choosing one puts it in the prompt without sending it; after you link from the TUI, the confirmation shows the same summary and prompts), **Refresh** pulls the workspace's skills and memory into this project, **Sync** re-sends local memory the workspace never received, **Open in browser** (when a web URL is available) shows the workspace on the web, **Switch workspace** relinks the project, **Unlink** detaches it. In a project that is not linked yet, it offers **Link to a workspace** instead.
- `/integrations` in the TUI opens the workspace's integration status directly (the same view as `/workspace` → Status). In a project that is not linked it offers the link, and when the workspace engine is missing or too old it offers the install and says which.
- In a project linked to a workspace, integrations come only from the workspace's engine, so the `datamate_manager` tool is not offered there and refuses to run. `datamate-*` MCP servers already in the config still load, and a one-time notice names the file they are in; the config is not edited.
- `altimate-code skill publish <name>` uploads a project skill to the linked workspace, attached directly for the workspace owner or an admin and sent for review for a member when review is on; see [Skills](../configure/skills.md#cli-commands).
- When the owner or an admin approves or rejects one of your skill or knowledge base requests that altimate-code has seen pending (submitted from it, or listed by an earlier check), or that is decided after it began checking, the TUI shows a notice once in each project linked to that workspace, with the reason for a rejection. Every altimate-code process that opens a linked project checks at start and every 5 minutes while workspaces are on and you are signed in: it lists your own requests on the workspace (up to 10 pages of 50); a server without review is asked again only after 6 hours. The decision is kept per account and workspace in your own state directory (`$XDG_STATE_HOME/altimate-code/workspace-reviews/`, the 50 most recent), so a TUI that was closed or disconnected when it arrived shows it when it next starts. The first time a TUI opens a project, decisions already kept are recorded without a notice; `altimate-code workspace review status` lists them. Withdrawing a waiting request and removing an approved one happen in the web app or from `/rules` in the TUI, which lists your skill and knowledge requests with your rule proposals. Editor and agent plugins read decisions with `altimate-code workspace review decisions --json` (see [Skills](../configure/skills.md#cli-commands)), which always prints one JSON object and exits 0. When the owner or an admin removes one of yours that altimate-code has seen approved or waiting (up to the 200 approved ones it tracks per workspace), the TUI shows that once too, with the reason; your own removal and withdrawal show nothing.
- A few seconds after the TUI starts in a linked project, it says in one line what changed in the skills and knowledge the workspace gives its team since you last looked, for example "Since your last session in Growth: 2 skills added (naming, cost-guard), 1 knowledge base removed (Glossary)." It reads the workspace's recent changes (the last 30 days) and keeps when you last looked per account, workspace and client in your own state directory (`$XDG_STATE_HOME/altimate-code/workspace-activity/`); the first time it only records where to start from. All TUIs on the same account and workspace share one last look: usually the first to start shows the line and the others say nothing, though two that start at the same moment can both show it. When the service gives each change an id, each look also asks again from a few minutes before the last one, so a change saved a little late is still reported, and a change it already reported is skipped; a service without ids is asked from the last look itself, so there a change saved late, or at the same moment as the last one it reported, can be missed. With more changes since the last look than it reads at once (50), it says there were more and names the newest instead of giving counts; a burst of more than 50 changes within a few minutes can leave a late one unreported. It waits while a review decision notice is showing; if one is still up after a minute, or the TUI closes first, the line is shown the next time instead. The VS Code extension asks `altimate-code serve` for the same line (`GET /altimate/workspace/activity?host=vscode`), with its own last look; a client can add `defer=1` and confirm with `POST /altimate/workspace/activity/seen` once it showed the line. Changes the service does not record (the owner detaching their own skill, the owner's knowledge selection) are not listed.
- Workspace skills are synced at the version the workspace serves you: the approved version, or your own pending version of a skill you submitted. The next sync follows what the workspace serves: a skill whose first submission is rejected, or that is detached from the workspace, is removed from the project; when an update to an approved skill is rejected or replaced, the skill stays at its approved version. Each skill is downloaded as one version: if it is approved or rejected while its files are being read, nothing of it is installed from that sync and it is fetched again on the next one. When a download fails, the copy already in the project is kept only if it is still the version the workspace serves, as far as the server has said (its list, or a read refused because the version just changed), or if neither the copy nor the list names a version (a copy synced before revisions, or an older server), in which case it is kept until the server says otherwise; a copy of a version it no longer serves (for example your rejected pending version), or of a skill it no longer lists, is removed until the download succeeds, even when no other skill could be downloaded. Two processes syncing the same project take turns: a sync never replaces or removes a snapshot another process installed after it started, and the next sync starts from the newer one.
- When the linked workspace has knowledge, the agent is told to check it for best practices and team conventions before answering, without you having to mention the knowledge base.
- In an ordinary session the agent is told every turn which workspace the project is linked to — or that none is, or that the link could not be verified just now. In an extension-pinned session it is told the pinned workspace instead, and that it differs from the project's own link. Either way "which workspace am I in?" has an answer, and the agent is told not to confuse it with a Databricks workspace or an IDE workspace folder.
- When `altimate-code serve` is launched by the VS Code / Cursor extension, the workspace selected in the extension's panel governs that session's skills, memory and (unless `--integrations local` is set) warehouse tool routing, taking priority over whatever the project is linked to on the backend, and is scoped to the folder it was launched for. A pin is fixed for the life of the `serve` process, so the extension relaunches `serve` when the selection changes; nothing updates a running one.
- `serve` also gives the IDE extension what the TUI shows: `GET /altimate/workspace/starter` (the starter message after a link) and `GET /altimate/trace` with `GET /altimate/trace/<session>/view` (the trace list and viewer behind `/traces`). Traces hold prompts and tool output, including SQL and query results. Like every `serve` route, these need no password unless `OPENCODE_SERVER_PASSWORD` is set, so set one on a shared machine.
- When you are signed in to Altimate, each session you start in the TUI (not the agent's subagent sessions) sends up to two GETs to the Altimate service, `/auth/tenant-info` and `/users/me`, with a 5 second budget each; a session that starts while one lookup is still running shares it. If your workspace is offered the move to Dippr, a one-line notice at the bottom of the TUI says so: Owners get **Migrate**, which opens the migrate page on your tenant's https web address (`/settings/migrate-to-dippr`), and other roles are asked to contact their Owner. **Not now** hides it for 7 days, separately for each migration state (not started, running, failed). Once the workspace has moved, "This workspace has moved to Dippr" shows once per signed-in user (the TUI stores only a hash of the user id to remember it); after that it is in the command palette as **View Dippr workspaces**. The notice is hidden when you sign out or switch accounts, and nothing shows when the service is unreachable or its answer is incomplete. `/users/me` is skipped while the notice is dismissed. `ALTIMATE_DISABLE_WORKSPACE=1` turns the lookups and the notice off.

### Integrations

`altimate-code integrations` connects GitHub, Jira (Cloud or Server / Data Center) and Linear with your own credentials. A credential can stay on this machine or be saved to the linked workspace. Every subcommand accepts `--json`.

```bash
altimate-code integrations status                 # each provider's state
altimate-code integrations detect                 # find credentials already on this machine (secrets are never printed)
altimate-code integrations fields jira            # the fields a provider needs, pre-filled where possible
altimate-code integrations set jira jiraDomain mycompany
altimate-code integrations set-secret jira jiraApiToken --from-clipboard
altimate-code integrations connect jira           # check the credential with the provider, then save it
```

- `set-secret` reads a secret only from `--from-clipboard`, `--from-env <VAR>` or `--stdin`, never from the command line. `open-token-page <provider>` opens the page where the provider's token is created.
- `connect` checks the credential with the provider before saving it. With `--local-only` it stays on this machine. Otherwise it is saved to the linked workspace. Attaching it to a workspace that is not private, so its members can use it, needs `--share`.
- `update <provider>` saves a new credential and keeps the sync mode. `sync [provider] | --all` pushes credentials to the workspace. `block` and `unblock` keep a provider on this machine only or allow it to sync again. `block` refuses a provider whose connection is saved only in the workspace; when the workspace can't be checked it blocks anyway, and a copy already saved there stays until you `disconnect` it. `discard` forgets fields typed in but not connected. `disconnect` removes the local credential and the workspace connection.
- On macOS, secrets are kept in the keychain, unless `ALTIMATE_INTEGRATIONS_DIR` is set, which keeps them in a file in that folder. On Linux and Windows they are kept in a file in your altimate-code data directory (or `ALTIMATE_INTEGRATIONS_DIR`), readable only by you on Linux (mode 0600). Windows does not apply that mode.

### Apps through Dippr

`altimate-code apps` connects your own apps (Linear, GitHub, Jira, ...) through your Dippr workspace. Unlike `integrations`, the apps' own credentials are never kept on this machine or in an Altimate workspace: Dippr runs the sign-in in your browser, keeps the login, and serves the app's tools to your AI. This machine keeps only your Dippr connection: a Dippr key in `DIPPR_API_KEY` or `~/.altimate/dippr.json`, or the MCP sign-in tokens from `altimate-code mcp auth`. Every subcommand accepts `--json`.

```bash
altimate-code apps list                       # each app, whether you are connected, and its sign-in methods
altimate-code apps connect                    # choose an app (or one to reconnect) and how to sign in
altimate-code apps connect linear --method api_key
altimate-code apps disconnect linear
```

- `connect` prints Dippr's one-use sign-in link and opens it in your browser (`--no-open` only prints it; with `--json` the browser opens only with `--open`). A link that is not https (loopback http is accepted only when the MCP URL is itself loopback http, for local development), or that contains spaces, quotes, `$`, backticks or control characters, is refused and never opened. An app Dippr turns on without a sign-in is reported connected.
- An app is connected when Dippr reports its connection as connected. One whose connection expired or was revoked is offered as "Reconnect". Apps that need access approved by an admin are not offered; `apps list` shows them. Without a terminal, or with `--json`, name the app: `apps connect <app>`.

**Configuration.** The Dippr MCP URL and key are read as a pair from one place: `DIPPR_MCP_URL` and `DIPPR_API_KEY` when either is set, otherwise `mcpUrl` and `apiKey` in `~/.altimate/dippr.json` (`${env:NAME}` in that file is replaced by the variable's value). The environment variables take precedence over the file, which is then not read. With only `DIPPR_MCP_URL` set, `apps` uses altimate-code's own sign-in to that URL (below) if there is one; otherwise it fails and says the two are read as a pair and the file is ignored. With only `DIPPR_API_KEY` set it always fails that way. A malformed MCP URL is reported as such, naming where it was set:

```json
{ "mcpUrl": "https://<workspace>.mcp.us.dippr.ai", "apiKey": "${env:DIPPR_TOKEN}" }
```

Dippr connects apps only for a person, so the credential sent is the first that applies:

1. A key that is not a Dippr API key (`alt_...`), i.e. a token issued to you.
2. altimate-code's own sign-in to that MCP URL: add it as a remote MCP server and sign in once. Tokens are refreshed automatically, with the server's `oauth.clientId` / `clientSecret` when it uses a pre-registered client and is still configured at the URL it signed in to (read from your local config files; remote and account configs are not read). If more than one MCP server is signed in to the same URL, `apps` refuses until you sign out of the extras with `altimate-code mcp logout <name>`.
   ```bash
   altimate-code mcp add --type remote --name dippr --url https://<workspace>.mcp.us.dippr.ai
   altimate-code mcp auth dippr
   ```
3. A Dippr API key (`alt_...`). It acts as a service user, so `apps list` works but Dippr refuses `connect`; the error then names the two steps above.

Connecting to Dippr and each call after that, sign-in refresh included, gives up after 30 seconds. If Dippr, or a proxy in between, never answers, `apps` cancels its open requests and stops with `Dippr at <url> (<source>) did not answer within 30 seconds` and exit code 1 instead of waiting.

## Global Flags

| Flag | Description |
|------|------------|
| `--model <provider/model>` | Override the default model |
| `--agent <name>` | Start with a specific agent |
| `--yolo` | Auto-approve all permission prompts (explicit `deny` rules still enforced) |
| `--dangerously-skip-permissions` | Same as `--yolo` (alias for upstream compatibility); auto-approves prompts that aren't explicitly denied. `run` subcommand only. |
| `--integrations <local>` | Use only local warehouse tools instead of routing them through a bound workspace's engine. Sets `ALTIMATE_INTEGRATIONS` for the process, so child processes inherit it. |
| `--print-logs` | Print logs to stderr |
| `--log-level <level>` | Set log level: `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `--help`, `-h` | Show help |
| `--version`, `-v` | Show version |

## Environment Variables

Configuration can be controlled via environment variables:

### Core Configuration

| Variable                      | Description                  |
| ----------------------------- | ---------------------------- |
| `ALTIMATE_CLI_CONFIG`         | Path to custom config file   |
| `ALTIMATE_DEBUG`              | `1` turns on debug mode: every tool call and a heartbeat for long ones are recorded in the log (see [Debug Mode](../reference/troubleshooting.md#debug-mode)) |
| `ALTIMATE_CLI_CONFIG_DIR`     | Custom config directory      |
| `ALTIMATE_CLI_CONFIG_CONTENT` | Inline config as JSON string |
| `ALTIMATE_CLI_GIT_BASH_PATH`  | Path to Git Bash (Windows)   |

### Feature Toggles

| Variable                               | Description                          |
| -------------------------------------- | ------------------------------------ |
| `ALTIMATE_CLI_DISABLE_AUTOUPDATE`      | Disable automatic updates (still shows upgrade indicator) |
| `ALTIMATE_CLI_DISABLE_LSP_DOWNLOAD`    | Don't auto-download LSP servers      |
| `ALTIMATE_CLI_DISABLE_AUTOCOMPACT`     | Disable automatic context compaction |
| `ALTIMATE_CLI_DISABLE_DEFAULT_PLUGINS` | Skip loading default plugins         |
| `ALTIMATE_CLI_DISABLE_EXTERNAL_SKILLS` | Disable external skill discovery     |
| `ALTIMATE_CLI_DISABLE_PROJECT_CONFIG`  | Ignore project-level config files    |
| `ALTIMATE_CLI_DISABLE_TERMINAL_TITLE`  | Don't set terminal title             |
| `ALTIMATE_CLI_DISABLE_PRUNE`           | Disable database pruning             |
| `ALTIMATE_CLI_DISABLE_MODELS_FETCH`    | Don't fetch models from models.dev   |
| `ALTIMATE_DISABLE_WORKSPACE`           | Set to `1` to turn off every workspace feature (linking, skill and memory sync, the workspace engine, and the project lookup each session makes). The value is trimmed and read without regard to case; anything other than `0`, `false` or an empty value counts as set. Workspaces are on by default |
| `ALTIMATE_DISABLE_SCHEMA_VALUES`       | Set to `1` to turn off `schema_inspect`'s column value profiles for every call, whatever the model passes as `values`, so no cell values are sampled or sent to the model provider. The value is trimmed and read without regard to case; anything other than `0`, `false` or an empty value counts as set |
| `ALTIMATE_DISABLE_DEPENDENCY_INSTALL`  | Set to `1` to skip the background install of `@opencode-ai/plugin` into config directories that hold custom tools or plugins. Use it where that package is already provided or the npm registry is not reachable; custom tools or plugins that import the package then need it installed some other way. The value is trimmed and read without regard to case; anything other than `0`, `false` or an empty value counts as set |
| `ALTIMATE_DISABLE_TRACE_EXPORTERS`     | Set to `1` to stop session traces from being sent to the HTTP exporters listed in `tracing.exporters`, whatever config layer lists them. Local trace files are unaffected: they are written whenever tracing is on. The hosted profile (`ALTIMATE_CODE_HOSTED=1`) does the same, and so does an unrecognized `ALTIMATE_CODE_HOSTED` value on a command that still runs with it. The value is trimmed and read without regard to case; anything other than `0`, `false` or an empty value counts as set |
| `ALTIMATE_WORKSPACE_WEB_URL`           | Development only: the base URL of a local web app's Workspaces pages, used instead of the tenant's for `link`'s browser hand-off and workspace links. Include the mount path, e.g. `http://acme.localhost:3000/workspaces` |
| `ALTIMATE_INTEGRATIONS`                | Set to `local` to keep warehouse tools local rather than routing them through a bound workspace's engine |
| `ALTIMATE_CODE_SERVE`                  | Set to `1` by `altimate-code serve` itself, whether the IDE extension or you launched it. Marks that process as the extension's host — so it is the one that reads the pin variables — and is stripped from every child the bash and shell tools start |
| `ALTIMATE_PINNED_WORKSPACE_ID` / `_NAME` / `_ROOT` | Set together by the IDE extension on `serve`: the workspace selected in its panel and the folder it applies to. All three or none — a partial pin is refused rather than ignored. Read only when `ALTIMATE_CODE_SERVE` is set; never persisted; stripped from child processes |

### Server & Security

| Variable                       | Description                     |
| ------------------------------ | ------------------------------- |
| `ALTIMATE_CLI_SERVER_USERNAME` | Server HTTP basic auth username |
| `ALTIMATE_CLI_SERVER_PASSWORD` | Server HTTP basic auth password |
| `ALTIMATE_CLI_PERMISSION`      | Permission config as JSON       |

### Permissions & Safety

| Variable | Description |
|----------|------------|
| `ALTIMATE_CLI_YOLO` | Auto-approve all permission prompts (`true`/`false`). Explicit `deny` rules still enforced. |
| `OPENCODE_YOLO` | Fallback for `ALTIMATE_CLI_YOLO`. When both are set, `ALTIMATE_CLI_YOLO` takes precedence. |

### Memory & Training

| Variable | Description |
|----------|------------|
| `ALTIMATE_DISABLE_MEMORY` | Disable the persistent memory system |
| `ALTIMATE_MEMORY_AUTO_EXTRACT` | Auto-extract memories at session end |
| `ALTIMATE_DISABLE_TRAINING` | Disable the AI teammate training system |

### Experimental

| Variable                                            | Description                                                                                                                                                                                                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALTIMATE_CLI_EXPERIMENTAL`                         | Enable all experimental features                                                                                                                                                                                                                                              |
| `ALTIMATE_CLI_EXPERIMENTAL_FILEWATCHER`             | Enable file watcher                                                                                                                                                                                                                                                           |
| `ALTIMATE_CLI_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS` | Custom bash timeout (ms)                                                                                                                                                                                                                                                      |
| `ALTIMATE_CLI_EXPERIMENTAL_OUTPUT_TOKEN_MAX`        | Max output tokens                                                                                                                                                                                                                                                             |
| `ALTIMATE_CLI_EXPERIMENTAL_PLAN_MODE`               | Enable plan mode                                                                                                                                                                                                                                                              |
| `ALTIMATE_CLI_ENABLE_EXA`                           | Enable Exa web search                                                                                                                                                                                                                                                         |
| `ALTIMATE_CALM_MODE`                                | Enables all streaming optimizations: smooth rendering, line-at-a-time buffering, and 100-column width cap. Recommended for a Claude Code-like experience. Equivalent to setting `ALTIMATE_SMOOTH_STREAMING=true ALTIMATE_LINE_STREAMING=true ALTIMATE_CONTENT_MAX_WIDTH=100`. |
| `ALTIMATE_SMOOTH_STREAMING`                         | Uses lightweight `<code>` rendering during LLM streaming, then swaps to rich markdown after completion. Reduces text jumps and scroll jitter. Included in `ALTIMATE_CALM_MODE`.                                                                                               |
| `ALTIMATE_LINE_STREAMING`                           | Buffers LLM output and reveals one complete line at a time (on `\n`). Gives a calm, steady flow. Remaining text flushes on message completion or abort. Included in `ALTIMATE_CALM_MODE`.                                                                                     |
| `ALTIMATE_CONTENT_MAX_WIDTH`                        | Cap text content width in columns (e.g. `100`). Improves readability on wide screens. Automatically disabled on small terminals. Set to `100` by `ALTIMATE_CALM_MODE`.                                                                                                        |

#### Calm Mode Quick Start

For a Claude Code-like streaming experience, add to your shell profile:

```bash
export ALTIMATE_CALM_MODE=true
```

Or use individual flags for fine-grained control:

```bash
# Smooth rendering only (no line buffering)
export ALTIMATE_SMOOTH_STREAMING=true

# Line buffering only (no rendering changes)
export ALTIMATE_LINE_STREAMING=true

# Custom width cap (e.g., 80 columns)
export ALTIMATE_CONTENT_MAX_WIDTH=80
```

## Non-interactive Usage

```bash
# Pipe input
echo "explain this SQL" | altimate run

# With a specific model
altimate run --model anthropic/claude-sonnet-4-6 "optimize my warehouse"

# Print logs for debugging
altimate --print-logs --log-level DEBUG run "test query"

# Disable tracing for a single run
altimate run --no-trace "quick question"
```

`run` reads piped input to the end, however long the command before the pipe takes. One exception: when `run` already has a message or `--command` and its stdin is a socket, which is what an agent's shell tool or a Node `spawn` hands a child, it waits only 3 seconds for the first byte and then continues without stdin. Set `ALTIMATE_RUN_STDIN_WAIT_MS` to change that wait, or to `0` to always wait. A caller that never writes to or closes stdin, and whose stdin is not a socket (for example a pipe on Windows), should redirect it from an empty source: `< /dev/null`, or `< NUL` in `cmd.exe`.

A plain `run` prompt given as several arguments is joined with spaces and reaches the model as typed; arguments are no longer wrapped in quotes. With `--command`, arguments that contain spaces are still quoted so `$1` and `$2` expand to whole values.

For CI pipelines and headless automation, see [CI & Automation](ci-headless.md).

## Trace

Every `run` command automatically saves a trace file (a recording of the agent session) with the full session details, including generations, tool calls, tokens, cost, and timing. See [Trace](../configure/trace.md) for configuration options.

```bash
# List recent traces
altimate trace list

# View a trace in the browser
altimate trace view <session-id>
```
