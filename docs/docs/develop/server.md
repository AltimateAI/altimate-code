---
title: "HTTP Server Mode — Altimate Code"
description: "Run Altimate Code as an HTTP API server for remote access and tool invocation from external applications."
---

# Server

altimate includes an HTTP API server for remote access and integrations.

## Starting the Server

```bash
altimate serve
```

Or use the web UI (which includes the API):

```bash
altimate web
```

## Configuration

```json
{
  "server": {
    "port": 3000,
    "hostname": "localhost",
    "cors": ["https://myapp.example.com"],
    "mdns": true,
    "mdnsDomain": "altimate-code.local"
  }
}
```

## Authentication

Set credentials via environment variables:

```bash
export ALTIMATE_CLI_SERVER_USERNAME=admin
export ALTIMATE_CLI_SERVER_PASSWORD=secret
altimate serve
```

The server uses HTTP Basic Authentication when credentials are set.

## API Endpoints

The server exposes REST endpoints for:

- **Sessions**: Create, list, delete sessions
- **Messages**: Send messages, stream responses
- **Models**: List available models
- **Agents**: List and switch agents
- **Tools**: Execute tools programmatically
- **Export/Import**: Session data management

Use the [SDK](sdk.md) for a typed client, or call the API directly.

## mDNS Discovery

Enable mDNS to discover altimate servers on your local network:

```json
{
  "server": {
    "mdns": true,
    "mdnsDomain": "altimate-code.local"
  }
}
```

## Hosted profile

For a server-side agent whose client is a local runner, set the hosted switch before starting the process:

```bash
ALTIMATE_CODE_HOSTED=1 altimate-code serve --hostname 127.0.0.1 --port 4096
```

`true` also enables it (case-insensitive). Unset, `0`, or `false` preserves ordinary behavior.

**Any other value, an empty one included, stops the server from starting.** A value such as `yes`, `on`, `enabled` or `""` is refused with `Error: ALTIMATE_CODE_HOSTED="yes" is not recognised` and exit code 1, so a typo can never run a server without the protections below. This applies to every command that starts the agent server: `serve`, `web`, `acp`, the TUI and `workspace-serve`. They check it before anything else, before loading the project or its plugins, reading stdin or registering. Other commands print a warning and run without the hosted profile, but still send no traces to HTTP exporters.

On Windows, set the variable without quotes, because `cmd` keeps them in the value (`set ALTIMATE_CODE_HOSTED="1"` stores `"1"`, which is refused):

```bat
:: cmd
set ALTIMATE_CODE_HOSTED=1
altimate-code serve --hostname 127.0.0.1 --port 4096
```

```powershell
# PowerShell
$env:ALTIMATE_CODE_HOSTED = "1"
altimate-code serve --hostname 127.0.0.1 --port 4096
```

The profile applies across the process and overrides conflicting project/global configuration.
Restart the server to change profiles.

| Disabled in hosted mode | Implementation |
| --- | --- |
| External MCP auto-discovery, including `.mcp.json`, `~/.claude.json`, and other clients' configs | `config/config.ts` |
| IDE datamate transport discovery/config rewriting | `altimate/datamate-transport.ts` |
| LSP servers and downloads; automatic formatting | Resolved config, `project/bootstrap.ts` |
| Git snapshots and snapshot cleanup timer | Resolved config, `snapshot/index.ts`, bootstrap |
| Native file watcher and Git HEAD polling | Core `filesystem/watcher.ts`, bootstrap |
| Eager file-list cache scanning (on-demand file tools remain available) | Bootstrap |
| Usage telemetry, including the opt-out event and event-loop monitor; OpenTelemetry export and model-call spans | `altimate/telemetry/index.ts`, core `observability/otlp.ts`, `session/llm.ts` |
| Startup upgrade checks and automatic updates | `cli/cmd/serve-upgrade-check.ts`, `cli/upgrade.ts`, resolved config |
| Altimate Base automatic registration | `altimate/free/client.ts` |
| Workspace engine discovery/registration/overlay and background rules sync, learning capture, and reflection scheduling | `altimate/workspace/engine-seams.ts`, config, bootstrap |
| Session sharing and background share synchronization | Resolved config, `share/share-next.ts` |
| HTTP trace exporters listed in `tracing.exporters`, including in the config returned to attached clients (local trace files are unaffected) | Resolved config, `altimate/observability/tracing.ts` |
| mDNS advertising, even if requested | `server/server.ts`, `server/mdns.ts` |
| Model-catalog network fetches and hourly refresh | `provider/models.ts` (bundled/cached model metadata remains usable) |
| Remote account and well-known configuration fetching | `config/config.ts` |
| Automatic config-directory plugin/tool dependency installation | `config/plugin.ts`; provision dependencies in the image |

Hosted mode reads only operator-supplied configuration (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, image global configuration and administrator-managed configuration). Project configuration, project plugins/tools, home dot-directory discovery, and `OPENCODE_CONFIG_DIR` discovery are skipped, including project `{env:}` substitution. Keep operator configuration and its referenced extensions outside agent-writable storage. Explicit `mcp` entries in the supplied Altimate Code configuration still work, including local processes and remote servers. Model requests, agent tools, explicitly configured plugins, and local session/trace persistence remain available. This profile controls automatic services; it is not a sandbox for tools or configured extensions.

The following return **404**, before their handlers run, on both legacy and applicable `/api` routes:

- `/pty*`, including terminal creation and WebSocket connections.
- Every non-GET `/auth*` request, provider OAuth authorize/callback routes, and all MCP auth routes (no OAuth exception).
- Non-GET `/mcp`, which would add and start an MCP server at runtime, and non-GET `/mcp/<name>/connect` and `/mcp/<name>/disconnect` requests.
- `POST /altimate/mcp/reload-datamate`, which rewrites MCP configuration from IDE files.
- Non-GET `/api/credential/*` and `/api/integration/*`, which store, change, delete and sign in credentials.
- `POST /experimental/console/switch`, which changes the active account.
- Non-GET `/experimental/workspace*` and `/experimental/control-plane/*`: workspace adapters receive the stored credentials, and moving a session can take it out of the project. Non-GET `/sync/*`, which syncs workspaces.
- `DELETE /experimental/worktree`, which removes any directory it is given, not only the project's registered worktrees.
- `POST /rule-proposal/<id>/reply`, which pushes or approves rules in the team queue with the signed-in account.
- `/global/upgrade` and non-GET `/config` and `/global/config` requests.
- `/altimate/base/*` and `/altimate/workspace/*` desktop integration actions, and non-GET `/altimate/rules/*` and `/altimate/skill/*` actions.
- The catch-all web UI/upstream web-app proxy; unknown routes no longer reach `app.altimate.ai`.

`HEAD` and CORS preflight (`OPTIONS`) requests are not writes: they still reach routes whose `GET` is allowed. Route names are matched segment by segment, so an encoded `/` (`%2F`) in a name such as an MCP server's cannot step around a block.

The API remains available, including health checks, sessions, prompts, permissions, and explicitly configured MCP servers. Keep the listener on localhost when only the runner should reach it; the profile does not change authentication or tool permissions.

Hosted mode adds no authentication. If anything other than the runner can reach the listener, for example with `--hostname 0.0.0.0`, set a server password (see [Authentication](#authentication)). A server warns on startup when hosted mode listens on an address other than `localhost` or a loopback address without `OPENCODE_SERVER_PASSWORD`. `workspace-serve` enforces the same password and the same hosted blocks as `serve`.

Every write route either router registers (the legacy routes and the HttpApi that `/api/*` is forwarded to) is either blocked above or on a reviewed list; a test fails when a new write route is neither. A reviewed route reaches nothing the agent's own shell cannot already reach as the same user, and holds no stored credential. Most act only inside the agent's sessions and project; two do not: `POST /global/dispose` disposes every cached instance in the process, and `PATCH /project/<id>` accepts any project id.

Hosted configuration is read-only through the API and configuration services; supply changes through operator-owned files or environment and restart the server. This prevents config round trips from copying operator credentials into the agent workspace. Disabling snapshots means revert/undo has no snapshots to restore; disabling LSP removes post-edit diagnostics. Well-known provider tokens are not exported.

### Tool subprocess environment

Hosted agent subprocesses receive only `PATH`, `HOME`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TERM`, and `USER` plus `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (and their lowercase forms), `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, and `REQUESTS_CA_BUNDLE` from the server. On Windows, `Path`, `SystemRoot`, `SystemDrive`, `WINDIR`, `COMSPEC`, `PATHEXT`, `USERPROFILE`, `USERNAME`, `APPDATA`, `LOCALAPPDATA`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramData`, `TEMP`, and `TMP` are also preserved; standard names are matched case-insensitively. Children always receive `ALTIMATE_CODE_HOSTED=1`. This applies to bash, persistent shells, session shell commands, command-template expansion, and subprocess helpers used by tools. Shell filtering happens after plugin environment overrides are merged. Internal subprocess helpers filter the inherited base before adding trusted caller-supplied settings such as `BUN_BE_BUN` and git control variables. Claude connection credentials are added explicitly after filtering. Filtering does not modify the server's environment or provider configuration.

Proxy settings reach tools without the credentials embedded in the URL: `https://user:pass@proxy:3128` is passed on as `https://proxy:3128`. This covers `HTTPS_PROXY`, `HTTP_PROXY` and any other `*_PROXY` variable opted in below, but not `NO_PROXY`; a password containing `@` is removed whole. A value with an `@` after the host, such as a password containing an unencoded `/`, cannot be cleaned safely and is not passed on. A tool behind a proxy that needs those credentials must be given them through operator configuration, such as an MCP server's `environment`.

Other variables are not passed, including CA and proxy settings other than those listed, such as `GIT_SSL_CAINFO`, `SSL_CERT_DIR`, `CURL_CA_BUNDLE` and `ALL_PROXY`. A tool or MCP server that needs one of them must be given it through `ALTIMATE_CODE_HOSTED_TOOL_ENV` below.

To pass additional non-secret variables, set an exact, comma-separated list before starting the server:

```bash
ALTIMATE_CODE_HOSTED=1 ALTIMATE_CODE_HOSTED_TOOL_ENV=BUILD_REGION,ASSET_HOST altimate-code serve
```

`OPENCODE_*`, `ALTIMATE_CLI_*`, and names containing `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, or `CREDENTIAL` (case-insensitive) are always excluded, even when listed. This substring rule also excludes names such as `KEYCLOAK_URL`, `DBT_ENV_SECRET_*`, and `SNOWFLAKE_PASSWORD`. Unlisted variables, including config paths/content and provider credentials, are excluded. Config-supplied provider API keys remain in server-side provider state; they are not exported to tool processes. Shells may add their own variables such as `PWD` and `SHLVL`.

For tool credentials, use operator-configured MCP `environment` entries rather than the inherited-variable opt-in list. MCP stdio servers receive the filtered inherited environment plus their explicitly configured `mcp.<name>.environment` entries, which may include credentials needed by that server. Without hosted mode, environment inheritance is unchanged.

This is an environment boundary, not filesystem isolation. Keep server credential/config files outside agent-accessible storage and use container/user permissions to protect them; passing `HOME` does not hide files within it.

On Linux, children running under the server UID may read the server environment through `/proc/$PPID/environ` or `/proc/*/environ`. Filtering child environments does not prevent this. Keep secrets out of the server environment (for example, inject model credentials in a separate proxy). Consider setting `prctl(PR_SET_DUMPABLE, 0)` on the server and mounting `/proc` with `hidepid=2`; `hidepid=2` alone does not isolate processes sharing a UID. Files readable by the server UID are also readable by tools sharing that UID, so use a separate identity or service for secrets that tools must not access.
