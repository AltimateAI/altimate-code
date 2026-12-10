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
| mDNS advertising, even if requested | `server/server.ts`, `server/mdns.ts` |
| Model-catalog network fetches and hourly refresh | `provider/models.ts` (bundled/cached model metadata remains usable) |
| Remote account and well-known configuration fetching | `config/config.ts` |
| Automatic config-directory plugin/tool dependency installation | `config/plugin.ts`; provision dependencies in the image |

Explicit `mcp` entries in the supplied Altimate Code configuration still work, including local processes and remote servers. Model requests, agent tools, explicitly configured plugins, and local session/trace persistence remain available. This profile controls automatic services; it is not a sandbox for tools or configured extensions.

The following return **404**, before their handlers run, on both legacy and applicable `/api` routes:

- `/pty*`, including terminal creation and WebSocket connections.
- `PUT /auth*` credential writes.
- `/global/upgrade`.
- `/altimate/base/*` and `/altimate/workspace/*` desktop integration actions.
- The catch-all web UI/upstream web-app proxy; unknown routes no longer reach `app.altimate.ai`.

The API remains available, including health checks, sessions, prompts, permissions, and explicitly configured MCP servers. Keep the listener on localhost when only the runner should reach it; the profile does not change authentication or tool permissions.

### Tool subprocess environment

Hosted agent subprocesses receive only `PATH`, `HOME`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TERM`, and `USER` from the server. This applies to bash, persistent shells, session shell commands, command-template expansion, and subprocess helpers used by tools. Filtering happens after plugin environment overrides are merged, and does not modify the server's environment or provider configuration.

To pass additional non-secret variables, set an exact, comma-separated list before starting the server:

```bash
ALTIMATE_CODE_HOSTED=1 ALTIMATE_CODE_HOSTED_TOOL_ENV=BUILD_REGION,ASSET_HOST altimate-code serve
```

`OPENCODE_*`, `ALTIMATE_CLI_*`, and names containing `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, or `CREDENTIAL` (case-insensitive) are always excluded, even when listed. Unlisted variables, including config paths/content and provider credentials, are excluded. Config-supplied provider API keys remain in server-side provider state; they are not exported to tool processes. Shells may add their own variables such as `PWD` and `SHLVL`.

MCP stdio servers receive the filtered inherited environment plus their explicitly configured `mcp.<name>.environment` entries, which may include credentials needed by that server. Without hosted mode, environment inheritance is unchanged.

This is an environment boundary, not filesystem isolation. Keep server credential/config files outside agent-accessible storage and use container/user permissions to protect them; passing `HOME` does not hide files within it.
