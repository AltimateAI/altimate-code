---
title: "Security FAQ — Altimate Code"
description: "Answers to common security questions about Altimate Code: what data is sent to LLMs, how credentials are stored, and more."
---

# Security FAQ

Answers to the most common security questions about running Altimate Code in your environment.

---

## Does Altimate Code send my data to external services?

Altimate Code sends prompts and context to the LLM provider you configure (Anthropic, OpenAI, Azure OpenAI, AWS Bedrock, etc.). **You choose the provider.** Beyond that provider, Altimate Code contacts the Altimate Base gateway to register this install (see below), and sends optional [telemetry](#what-telemetry-is-collected), which contains no code, queries, or credentials.

Altimate Base is Altimate's own hosted free model. By default, every install that is not yet
registered registers it automatically at startup, whether or not you also have a model of your own.
Registration sends only a hash of a random per-install secret and the CLI version, not your prompts or code. It is skipped when
`ALTIMATE_BASE_AUTO_REGISTER=0` is set, after you log out of Base, when no gateway is configured, and
during the retry backoff that follows a network error, rate limit or gateway server error. There is
no confirmation dialog to accept. It only becomes your default model when nothing you configured is
usable. Requests and responses are
logged and may be used to improve Altimate products and services, including the model; secrets are
automatically masked before storage, but don't rely on it — avoid sending secrets or confidential
code. This notice is shown once — a toast in the TUI the first time Base becomes the active model, or a one-line stderr notice the first time
a headless entrypoint (`run`, `serve`, `acp`, `web`) runs with Base registered — and is part of the Altimate
Base service, separate from anonymous product telemetry. To opt out: set
`ALTIMATE_BASE_AUTO_REGISTER=0` before Base ever registers, run `altimate providers logout
altimate-base` afterward, or exclude it from your own model choices with `enabled_providers` /
`disabled_providers` (see [providers](../configure/providers.md#altimate-base)).

**What identifies you to Altimate Base.** Registration sends a SHA-256 hash of a locally generated
installation secret — the secret itself never leaves your machine. That hash is stable, so logged
requests from this installation are linked to one another. This is deliberate: it is how the free
allowance is enforced. Running `altimate providers logout altimate-base` disconnects the provider
but **keeps** the installation identity, by design, so that logging out and back in cannot mint a
fresh allowance. Each inference request also carries a session identifier used for rate limiting
and abuse control.

Altimate Base is therefore pseudonymous, not anonymous. To reset the local identity completely,
delete `altimate-base.json` from the application data directory — `$XDG_DATA_HOME/altimate-code/`,
which defaults to `~/.local/share/altimate-code/` on both macOS and Linux — while the app is
closed. This is outside the supported flow, and the gateway applies its own network-level rate
limits.

If you use a self-hosted or VPC-deployed model (e.g., AWS Bedrock, Azure OpenAI), your data never leaves your cloud account.

## Can the AI read my database credentials?

Altimate Code needs database credentials to connect to your warehouse. Credentials are stored locally in your project's `altimate-code.json` or passed via environment variables. They are **never** included in telemetry, logged, or sent to any service other than your database.

!!! tip
    Prefer environment variables or your cloud provider's secret manager over hardcoding credentials in config files. Add `altimate-code.json` to `.gitignore` if it contains connection strings.

## What can the agent actually execute?

Altimate Code can read files, write files, and run shell commands, but only with your permission. The [permission system](../configure/permissions.md) lets you control every tool:

| Level | Behavior |
|-------|----------|
| `"allow"` | Runs without confirmation |
| `"ask"` | Prompts you before each use |
| `"deny"` | Blocked entirely |

By default, destructive operations like `bash`, `write`, and `edit` require confirmation. You can further restrict specific commands:

```json
{
  "permission": {
    "bash": {
      "*": "ask",
      "dbt *": "allow",
      "git status": "allow",
      "DROP *": "deny",
      "rm *": "deny"
    }
  }
}
```

## Can I prevent the agent from modifying production databases?

Yes. Use pattern-based permissions to deny destructive SQL:

```json
{
  "permission": {
    "bash": {
      "*": "ask",
      "DROP *": "deny",
      "DELETE *": "deny",
      "TRUNCATE *": "deny",
      "ALTER *": "deny"
    }
  }
}
```

You can also configure per-agent permissions. For example, keep the `builder` agent from editing files and allow only `SELECT` shell commands. The `analyst` agent's shell and built-in write tools are already denied whatever its config says. It can still save training entries and create session scratch tables, and MCP or custom tools follow your config.

```json
{
  "agent": {
    "builder": {
      "permission": {
        "write": "deny",
        "edit": "deny",
        "bash": {
          "*": "deny",
          "SELECT *": "allow"
        }
      }
    }
  }
}
```

## What network endpoints does Altimate Code contact?

| Destination | Purpose |
|-------------|---------|
| Your configured LLM provider | Model inference |
| Altimate Base gateway | Registration (automatic at startup on any install not yet registered) and inference |
| Your warehouse endpoints | Database queries |
| `registry.npmjs.org` | Package updates |
| `models.dev` | Model catalog (can be disabled) |
| `eastus-8.in.applicationinsights.azure.com` | Telemetry (can be disabled) |

No other outbound connections are made. See the [Network reference](network.md) for proxy and firewall configuration.

## Can I run Altimate Code without internet access?

Yes, with constraints. You need:

1. **A locally accessible LLM**, either a self-hosted model or a provider reachable from your network
2. **Model catalog disabled** by setting `ALTIMATE_CLI_DISABLE_MODELS_FETCH=true` or providing a local models file
3. **Telemetry disabled** by setting `ALTIMATE_TELEMETRY_DISABLED=true`

```bash
export ALTIMATE_CLI_DISABLE_MODELS_FETCH=true
export ALTIMATE_TELEMETRY_DISABLED=true
export ALTIMATE_CLI_MODELS_PATH=/path/to/models.json
```

## What telemetry is collected?

Usage telemetry, including event names, token counts, timing, and error types. **Never** code, queries, credentials, file paths, or prompt content. See the full [Telemetry reference](telemetry.md) for the complete event list.

Disable telemetry entirely:

```json
{
  "telemetry": {
    "disabled": true
  }
}
```

Or via environment variable:

```bash
export ALTIMATE_TELEMETRY_DISABLED=true
```

### How does Altimate Code identify users for analytics?

- **Signed-in users:** Events carry your Altimate user ID and tenant, so they are not anonymous. No email address, hashed or not, is sent. See [User identification](telemetry.md) for how the ID is looked up and cached.
- **Users who are not signed in:** A random UUID (`crypto.randomUUID()`) is generated on first run and stored at `~/.altimate/machine-id`. This is NOT tied to your hardware, OS, or identity — it's purely random.
- **Both identifiers** are only sent when telemetry is enabled. Disable with `ALTIMATE_TELEMETRY_DISABLED=true` or the `telemetry.disabled` config option.
- **No fingerprinting:** We do not use browser fingerprinting, hardware IDs, MAC addresses, or IP-based tracking.
- **CLI auth flow:** When you sign in via `altimate auth login`, the anonymous machine ID is included in the authorization URL and associated with your account in product analytics for funnel analysis. This is suppressed when you disable telemetry — via `ALTIMATE_TELEMETRY_DISABLED=true` or the `telemetry.disabled` config option — and the machine ID is omitted from the URL entirely.

### What happens on first launch?

A single `first_launch` event is sent containing only:

- The installed version (e.g., "0.5.9")
- Whether this is a fresh install or upgrade (boolean)
- Which installer was used (`curl`, `powershell`, `npm`, `vscode-extension`, `local`, or `unknown` — what every upgrade from a version predating this field reports)
- Your anonymous machine ID (random UUID)

No code, queries, file paths, or personal information is included. This event helps us understand adoption and is fully opt-out-able.

The install scripts (`altimate.sh/install`, `install.ps1`), the npm postinstall, and the VS Code extension's installer send nothing themselves and contact no telemetry endpoint. They only record the version and installer name to a local file that the CLI reads on its next run, so the opt-out above decides whether anything is ever transmitted.

!!! warning "One caveat on the config-file opt-out"
    The environment variables (`ALTIMATE_TELEMETRY_DISABLED`, `OPENCODE_DISABLE_TELEMETRY`) are always honoured. The `telemetry.disabled` **config key** is read from the config files at telemetry startup. If a config file cannot be read or parsed at that point, startup proceeds with telemetry enabled, so this event may still be transmitted. Use an environment variable if you need a guarantee.

## What happens when I authenticate via a well-known URL?

When you run `altimate auth login <url>`, the CLI fetches `<url>/.well-known/altimate-code` to discover the server's auth command. Before executing anything:

1. **Validation.** The auth command must be an array of strings. Malformed or unexpected types are rejected.
2. **Confirmation prompt.** You are shown the exact command and must explicitly approve it before it runs.

```
$ altimate auth login https://mcp.example.com
◆ The server requests to run: gcloud auth print-access-token. Allow?
│ ● Yes / ○ No
```

This prevents a malicious server from silently executing arbitrary commands on your machine.

## Are MCP servers a security risk?

MCP (Model Context Protocol) servers extend Altimate Code with additional tools. They run as local subprocesses or connect via SSE/HTTP. Security considerations:

- **Only install MCP servers you trust.** They run with the same permissions as your user account.
- **MCP servers can access your filesystem and network.** Review what a server does before adding it.
- **MCP tool calls go through the permission system.** You can set MCP tools to `"ask"` or `"deny"` like any other tool.

!!! warning
    Third-party MCP servers are not reviewed or audited by Altimate. Treat them like any other third-party dependency: review the source, check for updates, and limit their access.

## What is MCP auto-discovery?

Altimate Code can automatically discover MCP server definitions from other AI tools installed on your machine. This saves you from manually re-configuring servers you already use elsewhere. Sources include:

| Source | Config file | Scope |
|--------|------------|-------|
| VS Code | `.vscode/mcp.json` | Project |
| Cursor | `.cursor/mcp.json` | Project |
| GitHub Copilot | `.github/copilot/mcp.json` | Project |
| Claude Code | `.mcp.json` | Project + Home |
| Gemini CLI | `.gemini/settings.json` | Project + Home |
| Claude Desktop | `~/.claude.json` | Home |

**Security model:**

- **Home-directory configs** (your personal machine config) are treated as trusted and auto-enabled, since you installed them.
- **Project-scoped configs** (checked into a repo) are discovered but **not auto-connected**. They are loaded with `enabled: false` and shown in a notification. Ask the assistant to enable them, or disable auto-discovery entirely with `experimental.auto_mcp_discovery: false`.
- **Sensitive details are redacted** in discovery notifications. Server commands and URLs are only shown when you explicitly inspect them.
- **Prototype pollution, command injection, and path traversal** are hardened against with input validation and `Object.create(null)` result objects.

**To disable auto-discovery entirely:**

```json
{
  "experimental": {
    "auto_mcp_discovery": false
  }
}
```

!!! tip
    If your project repository contains `.vscode/mcp.json` or similar config files from other contributors, auto-discovery will find them but **will not start them** until you approve. Always review discovered servers before enabling them.

## How does the SQL analysis engine work?

As of v0.4.2, all 73 tool methods run natively in TypeScript via `@altimateai/altimate-core` (Rust napi-rs bindings). There is no Python dependency. The engine executes in-process with no subprocess, no network port, and no external service.

## What is `sensitive_write` protection?

Altimate Code classifies writes to credential-adjacent files as `sensitive_write` operations. These always trigger a confirmation prompt, even if `write` is set to `"allow"` in your config. Protected patterns include:

- **Environment files** such as `.env`, `.env.local`, `.env.production`, `.env.staging`
- **Credential files** such as `credentials.json`, `service-account.json`, `.npmrc`, `.pypirc`, `.netrc`, `.pgpass`
- **Secret key directories** such as `.ssh/`, `.aws/`, `.gnupg/`, `.gcloud/`, `.kube/`, `.docker/`
- **Private key extensions** such as `*.pem`, `*.key`, `*.p12`, `*.pfx`
- **Version control** files such as `.git/config`, `.git/hooks/*`

You can approve per-file with "Allow always" to reduce prompt fatigue. The approval persists for your current session only. On macOS and Windows, matching is case-insensitive.

## Does Altimate Code store conversation history?

Yes. Altimate Code persists session data locally on your machine:

- **Session messages** are stored in a local SQLite database so you can resume, review, and revert conversations.
- **Prompt history** (your recent inputs) is saved to `~/.state/prompt-history.jsonl` for command-line recall.

This data **never** leaves your machine. It is not sent to any service or included in telemetry. You can delete it at any time by removing the local database and history files.

!!! note
    Your LLM provider may have its own data retention policies. Check your provider's terms to understand how they handle API requests.

## How do I secure Altimate Code in a team environment?

1. **Use project-level config.** Place `altimate-code.json` in your project root with appropriate permission defaults. This ensures consistent security settings across the team.

2. **Restrict dangerous operations.** Deny destructive SQL and shell commands at the project level so individual users can't accidentally bypass them.

3. **Use environment variables for secrets.** Never commit credentials. Use `ALTIMATE_CLI_PYTHON`, warehouse connection env vars, and your cloud provider's secret management.

4. **Review MCP servers.** Maintain a list of approved MCP servers. Don't let individual developers add arbitrary servers to shared configurations.

5. **Lock down agent permissions.** Give each agent only the permissions it needs. The `analyst` agent doesn't need `write` access. The `builder` agent doesn't need `DROP` permissions.

## Can AI-generated SQL damage my database?

Altimate Code generates SQL based on your instructions and schema context. Like any generated code, it should be reviewed before execution. The permission system defaults to `"ask"` for shell commands, so you'll see every query before it runs.

For additional safety:

- Use a **read-only database user** for exploration and analysis
- **Deny destructive DDL/DML** via pattern-based permissions
- Run against a **staging environment** before production
- Use the `analyst` agent with restricted permissions for ad-hoc queries

## What protections does Altimate Code have for file access?

Altimate Code includes several layers of protection to keep the agent within your project:

- **Project boundary enforcement.** File operations check that paths stay within your project directory (or git worktree for monorepos). Attempts to read or write outside the project trigger an `external_directory` permission prompt. A path that goes through a symlink is also checked against the directory it resolves to, so a symlink inside an allowed directory cannot be used to reach a directory outside it that is not allowed.
- **Symlink-aware path resolution.** Symlinks inside the project that point outside are resolved, so following one triggers the same `external_directory` permission check as any other path outside the project. Whether it is allowed depends on that permission.
- **Path traversal blocking.** Paths containing `../` sequences that would escape the project are rejected with an "Access denied" error.
- **Sensitive file protection.** Writing to credential files (`.env`, `.ssh/`, `.aws/`, private keys) triggers a confirmation prompt, even inside the project. See [below](#why-am-i-being-prompted-to-edit-env-files) for details.
- **Bash command analysis.** The bash tool parses commands with tree-sitter to detect file operations (`rm`, `cp`, `mv`, etc.) targeting paths outside your project, and prompts for permission.
- **Bash path guard under `external_directory: "deny"`.** With the default (`"ask"`) or `"allow"`, the bash tool checks only the file operations above. When `external_directory` is `"deny"` for `*`, it also refuses a command whose literal text names a path outside the project: arguments (including `--opt=/x`, `-o/x` and `key=/x` values), a program run by path, redirection targets and the words after them, heredoc arguments, assignment and array values (`PY=/x`, `A=(/x)`, `export PATH=/x:$PATH`), `for`/`[[ ]]`/`case` words, `cd`/`pushd`/`popd` and `env -C` directories, and literal `sh -c '…'`, `eval "…"`, `env -S` and `find -exec` strings. Each path is resolved in the directory its command runs in and through symlinks, applying `..` after the symlink as the kernel does, so `lnk/s.txt` and `lnk/../s.txt` through an in-project symlink that points outside are caught. It refuses what it cannot follow: a loop or function body that changes directory, more than 32 possible working directories, `pushd +N`, `~-`, another user's `~name`, and `sh -c`/`eval` nested more than three levels deep. Deliberate exceptions: character devices (`/dev/null`), programs in system binary directories run by full path, the pattern or program operand of `grep`/`sed`/`awk`/`rg`, separator values (`cut -d/`, `IFS=/`, `tr` operands), and text below a missing top-level entry (`echo /api/v1`) unless it is given to a parent-creating program such as `mkdir` or `install`. Directories allowed in `external_directory` (and the tool-output directory) stay usable. Under a `"*": "deny"` rule, skill and reference directories and the CLI temp directory lose their default allow unless you allow them again, so bundled skill scripts that live there are refused too. This is a guard rail over literal command text, not a sandbox: paths built at run time (`$HOME/x`, `$(pwd)/..`, globs, `cd "$dir"`, variables set outside the command), paths a program opens itself (`python -c "open('/etc/hosts')"`, an awk program that reads a file, a script that writes to `/tmp`), heredoc bodies and `CDPATH` lookups are not seen.
- **Non-git project safety.** For projects outside a git repository, the boundary is strictly the working directory (not the entire filesystem).

These protections operate at the application level. For additional isolation, you can run Altimate Code inside a Docker container or VM.

## Why am I being prompted to edit `.env` files?

Altimate Code prompts before modifying files that commonly contain credentials or security-sensitive configuration, even when they're inside your project. This includes:

| Pattern | Examples |
|---------|----------|
| **Environment files** | `.env`, `.env.local`, `.env.production`, `.env.staging` |
| **Credential files** | `credentials.json`, `service-account.json`, `.npmrc`, `.pypirc`, `.netrc`, `.pgpass` |
| **Secret key directories** | `.ssh/`, `.aws/`, `.gnupg/`, `.gcloud/`, `.kube/`, `.docker/` |
| **Private keys** | `*.pem`, `*.key`, `*.p12`, `*.pfx` |
| **Version control** | `.git/config`, `.git/hooks/*` |

When you see this prompt:

- **"Allow once"** approves this single edit
- **"Allow always"** approves edits to this specific file for the rest of the session (resets on restart)

If you frequently edit `.env` files and find the prompts disruptive, click "Allow always" on the first prompt for each file. You won't be asked again for that file during your session.

!!! tip
    This protection covers writing. By default, the `builder`, `plan` and `general` agents and your own agents also ask before they read a `.env` file, and their searches skip `.env` files unless they name one. The `analyst`, `data-explorer`, `reviewer` and `explore` agents read `.env` files without asking. To stop that, [deny it in your config](../configure/permissions.md#env-files). Agents can read the other files in this table without prompting.

## What commands are blocked or prompted by default?

Altimate Code applies safe defaults so you don't have to configure anything for common protection:

| Command | Default | Why |
|---------|---------|-----|
| `rm -rf *`, `rm -fr *` | **Prompted** | Recursive deletion can be destructive. You'll see what's being deleted. |
| `git push --force *` | **Prompted** | Force-push can overwrite shared branch history. |
| `git reset --hard *` | **Prompted** | Discards uncommitted changes permanently. |
| `git clean -f *` | **Prompted** | Removes untracked files permanently. |
| `DROP DATABASE *` | **Blocked** | Almost never intentional in an agent context. |
| `DROP SCHEMA *` | **Blocked** | Almost never intentional in an agent context. |
| `TRUNCATE *` | **Blocked** | Irreversible data deletion. |
| `ls`, `dir`, `pwd`, `which`, `where` on their own, inside your project | **Allowed** for `builder`, `plan`, `general` and your own agents | They only list files or say where a program is. `reviewer` asks, and `analyst` and `data-explorer` cannot run shell commands. See [the exact conditions](../configure/permissions.md#commands-that-run-without-a-prompt). |
| All other commands | **Prompted**, except in the `explore` subagent | You approve each command before it runs. `explore` runs shell commands without asking, apart from the blocked ones above. |

**"Prompted"** means you'll see the command and can approve or reject it. **"Blocked"** means the agent cannot run it at all; you must override in config.

To override defaults, add rules in `altimate-code.json`. See [Permissions](../configure/permissions.md) for the full configuration reference.

## Best practices for staying safe

1. **Review before approving.** The permission prompt shows you exactly what will happen, including diffs for file edits and the full command for bash. Take a moment to read it.

2. **Work on a branch.** Let the agent work on a feature branch so you can review changes before merging. Git gives you a full safety net. This is the single most effective protection.

3. **Use per-agent permissions.** Give each agent only what it needs. The `analyst` agent doesn't need write access. See [Permissions](../configure/permissions.md) for examples.

4. **Use read-only database credentials for exploration.** When using the agent for analysis or ad-hoc queries, connect with a read-only database user.

5. **Commit before large operations.** If the agent is about to make sweeping changes, commit your current state first. You can always `git stash` or revert.

6. **Block truly dangerous database operations.** The defaults block `DROP DATABASE`, `DROP SCHEMA`, and `TRUNCATE`. You can extend this:

    ```json
    {
      "permission": {
        "bash": {
          "*": "ask",
          "DROP *": "deny",
          "DELETE FROM *": "deny",
          "TRUNCATE *": "deny"
        }
      }
    }
    ```

7. **Use Docker for sensitive environments.** If you're working with production systems or sensitive data, running Altimate Code in a container provides OS-level isolation on top of the permission system.

## Where should I report security vulnerabilities?

**Do not open public GitHub issues for security vulnerabilities.** Instead, email **security@altimate.ai** with a description, reproduction steps, and your severity assessment. You'll receive acknowledgment within 48 hours. See the full [Security Policy](https://github.com/AltimateAI/altimate-code/blob/main/SECURITY.md) for details.
