---
title: LLM Providers — Altimate Code
description: "Altimate Code supports 35+ LLM providers. Configure your provider, API key, and base URL in altimate-code.json."
---

# Providers

altimate supports 35+ LLM providers. Configure them in the `provider` section of your config file.

## Provider Configuration

Each provider has a key in the `provider` object:

```json
{
  "provider": {
    "<provider-name>": {
      "apiKey": "{env:API_KEY}",
      "baseURL": "https://custom.endpoint.com/v1",
      "headers": {
        "X-Custom-Header": "value"
      }
    }
  }
}
```

!!! tip
    Use `{env:...}` substitution for API keys so you never commit secrets to version control.

## Altimate LLM Gateway

Managed LLM access with dynamic routing across Sonnet 4.6, Opus 4.6, GPT-5.4, GPT-5.3, and more. No API keys to manage — 1M tokens free to get started.

```json
{
  "provider": {
    "altimate": {}
  },
  "model": "altimate/auto"
}
```

For pricing, security, and data handling details, see the [Altimate LLM Gateway guide](https://help.altimate.ai/datamates/user-guide/components/llm-gateway/).

To sign out, run `altimate providers logout altimate-backend`, or `/logout` in the TUI while a gateway model is selected. This deletes `~/.altimate/altimate.json` (`%USERPROFILE%\.altimate\altimate.json` on Windows), removes the auth-store entry, and removes remote MCP servers whose `Authorization` header carries the saved key, such as those added with `datamate add`. It checks the same config files a session started in the current directory loads: the global config, `~/.altimate-code`, and project config from the current directory up to the git root (every parent directory outside git). New sessions stop using the key; restart any session that is already running, or run `/logout` inside it. MCP servers configured in other projects are not removed. If the saved key can't be read, logout fails and keeps the file so you can fix it and run logout again.

!!! tip "Automatic model selection"
    When Altimate credentials are configured and no model is explicitly chosen, the Altimate LLM Gateway is selected automatically. You can override this by setting `model` in your config or by restricting the `provider` section to specific providers only.

## Altimate Base

Altimate Base is Altimate's own hosted free model. It requires no signup or user-managed API key
and is subject to rate limits and abuse protection.

**Data handling:** Requests and responses are logged and may be used to improve Altimate's products,
including the model. Secrets are automatically masked before storage, but don't rely on it — avoid
sending secrets or confidential code. Altimate Base is pseudonymous, not anonymous: a stable
per-installation identifier links your requests across launches and `altimate providers logout
altimate-base` does not reset it (see the [security FAQ](../reference/security-faq.md)). Usage is
rate limited.

If you need stronger guarantees — no training on your data, metadata-only retention — use the
[Altimate LLM Gateway](https://help.altimate.ai/datamates/user-guide/components/llm-gateway/)
instead.

Choose **Altimate Base** under **Search all providers…** in the first-run picker or `/connect` — or do nothing at all: every
install that is not yet registered registers it automatically at startup, so it works the same way
headlessly (`run`, `serve`, `acp`, `web`). Startup waits up to three seconds for this; a slower
registration finishes in the background and applies from the next launch (a `serve` client can
apply it sooner through the register route). After a network error, rate limit or gateway server error, startup skips
registration for a retry backoff of one hour (longer if the gateway asks, up to 24 hours). This happens whether or not you
also have a model of your own; a registered Base only becomes your default when nothing you
configured is usable. There is no confirmation dialog to accept.
The disclosure above is shown once per install: in the TUI as a toast the first time Base becomes
the active model, and for a headless entrypoint as a one-line notice to stderr the first time it runs
with Base registered (`serve` skips it when
`ALTIMATE_CLI_CLIENT=datamates`, since the VS Code extension shows its own notice). After registration, the model is available as
`altimate-free/altimate-base` and becomes the free fallback when no paid Altimate Gateway or
explicit model is selected. Big Pickle is retired as a new selection — it no longer appears in the
picker or the full model catalog for users choosing a model for the first time. Users already on
Big Pickle are migrated to Altimate Base the same automatic way once it registers, not through a
separate confirmation: `declinedManagedBaseDefault` is still read from `model.json` for backward
compatibility, but no longer changes the outcome — the keyless public Zen tier rejects
unauthenticated traffic outright, so there is no longer a working "stay on public Zen" choice to
honor.

To opt out: set `ALTIMATE_BASE_AUTO_REGISTER=0` before this install first registers Base, run
`altimate providers logout altimate-base` afterward, or keep it out of your own choices with
`enabled_providers` / `disabled_providers`. The env var is the only one of these that stops the
background registration call itself; the other two only control whether Base can be *selected* as
your model on this machine. Logging out un-registers it and also stops automatic registration on
this machine: later launches skip it until you pick Altimate Base again in the picker (or an IDE
calls the registration route), which reconnects it.

Registration is per machine, not per host: once any host on a machine has registered Altimate
Base (auto-registration on any entrypoint, or the HTTP registration route used by IDE
integrations), every other host on that machine treats Base as the default free model too — the
TUI migrates an implicit free default silently, and headless `altimate run`, `altimate serve`, and
ACP sessions resolve to Base ahead of the keyless public Zen tier. Logging out on any host applies
to all hosts on the machine, since the credential is a single shared file. Administrators auditing
a fleet can check for the Altimate Base credential file, `altimate-base.json`, in the data directory
(it is stored separately from the shared provider-auth file).

Official release binaries embed the current gateway endpoint at build time. Operators and local
development can override it without changing code:

```bash
export ALTIMATE_BASE_GATEWAY_URL=https://your-gateway.example
altimate
```

The URL must use HTTPS. Credentials,
query strings, and fragments in the URL are rejected. `ALTIMATE_FREE_GATEWAY_URL` is retained as a
legacy fallback, but `ALTIMATE_BASE_GATEWAY_URL` takes precedence. If the configured gateway host
changes, credentials issued by the previous host are not loaded and the registration
flow must run again.

Altimate Base waits up to **5 minutes** for the gateway to send response headers, because the
backend can queue, cold-start, or reason before the first token arrives (a shorter wait would
abort healthy requests with `Provider response headers timed out`). Override this in the field with
`ALTIMATE_BASE_HEADER_TIMEOUT_MS` — a whole number of milliseconds, minimum `1000`; values below
the floor or non-numeric values are ignored and fall back to the default:

```bash
export ALTIMATE_BASE_HEADER_TIMEOUT_MS=600000  # wait up to 10 minutes for the first byte
```

This bounds only the wait for the first response byte; once the stream starts, a separate
5-minute watchdog guards against mid-stream stalls.

Altimate Base credentials are stored separately from the shared provider-auth file and are never
returned to the TUI. The installation secret is hashed before registration; the gateway receives
the hash, not the local secret.

That hash is stable across launches, so it links this installation's logged requests together —
it is what enforces the free allowance. Running `altimate providers logout altimate-base` clears
the credential but keeps the installation identity on purpose, so logging out is not a way to
reset the allowance. Each inference request additionally carries a session identifier used for
rate limiting. See the security FAQ for what this means for privacy and how to reset the local
identity.

## Anthropic

```json
{
  "provider": {
    "anthropic": {
      "apiKey": "{env:ANTHROPIC_API_KEY}"
    }
  },
  "model": "anthropic/claude-sonnet-4-6"
}
```

Available models: `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`

The Anthropic provider takes an API key. To use a Claude Pro or Max plan, use [Claude Agent](#claude-agent-claude-subscription). A Claude Pro/Max login saved by an earlier version's Anthropic sign-in no longer connects: run `/connect` and pick **Claude subscription**, or add an API key.

## Subscriptions on the first-run picker

The first-run picker and `/connect` suggest up to five providers: the Altimate LLM Gateway, then any subscription login already on this machine (marked "found on this machine"), then the Claude and ChatGPT subscriptions and the Anthropic and OpenAI API keys. Everything else, including Altimate Base, Google and the other providers, is under **Search all providers…**.

A login counts as found even if it has expired. Altimate Code checks that these exist and does not send their contents anywhere:

| Subscription | Found from | When you pick it |
|---|---|---|
| Claude Pro/Max | Claude Code's login (`~/.claude/.credentials.json`, `~/.claude.json`, or the macOS keychain item `Claude Code-credentials`) | Uses that login; nothing to sign in |
| ChatGPT Plus/Pro | The Codex CLI's ChatGPT login (`~/.codex/auth.json`) | You sign in with ChatGPT once in Altimate Code |
| GitHub Copilot | A Copilot editor login (`~/.config/github-copilot/`) | You sign in with GitHub once in Altimate Code |
| Claude subscription already connected | Claude subscription connected earlier in Altimate Code | Checks your Claude Code login again; run `claude auth login` if it has ended |
| ChatGPT, GitHub Copilot, SuperGrok or GitLab Duo | A login saved earlier in Altimate Code | Reconnects, signing in again if it expired |

## Claude Agent (Claude subscription)

Claude Agent runs Claude models through your own Claude Code login, so a Claude Pro or Max subscription covers usage. Altimate Code starts your installed `claude` program through Anthropic's Claude Agent SDK. It never reads or stores your Claude Code token.

1. Install [Claude Code](https://code.claude.com/docs/en/setup) (2.1.296 or later) and run `claude auth login`.
2. In Altimate Code, run `/connect` and pick **Claude subscription**. The dialog checks your Claude Code login and connects once it finds one.
3. Pick a model with `/models`. The list is what your Claude Code reports, such as `claude-agent/opus`, `claude-agent/sonnet` and `claude-agent/haiku`, and each model offers Claude Code's effort levels as variants.

Any Claude Code login works: a subscription, an API key or a cloud account. A subscription shows $0 cost. An API key or cloud login is priced from that provider's catalog.

How it behaves:

- Claude uses Altimate Code's tools, permissions, agents, skills and `AGENTS.md` instructions. Claude Code's own tools, settings files, `CLAUDE.md`, hooks, MCP servers, memory and auto compaction are turned off.
- Chats use Claude Code's system prompt plus the selected agent's prompt as its role. Temperature, top-p and top-k are not supported.
- You can switch between Claude Agent and other models in the same session. Claude is sent the part of the conversation it has not seen.
- Each session keeps one `claude` process, which stops after 5 minutes idle and resumes the saved Claude session on the next message.
- Altimate Code asks Claude Code for each model's context window and compacts the chat near that size. Until it has the answer it assumes 200,000 tokens. A long chat in a large window sends more tokens with each request; to compact sooner, set a [lower limit](#claude-agent-context-limit).
- `claude` must be installed on the same machine. Set `OPENCODE_CLAUDE_PATH` to run a specific `claude` binary instead of the one on `PATH`, for example the full path to `claude.exe` on Windows if the login check does not finish.
- `claude` runs with your environment, as it does when you start it yourself. An `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` set in your shell is therefore used instead of your subscription and billed to that key; unset it to use the subscription. Proxy settings (`HTTPS_PROXY`, and `NODE_EXTRA_CA_CERTS` for a company certificate) reach `claude` the same way.
- The model list comes from Claude Code, so it appears after the first successful connect. If `claude` cannot reach Anthropic, `/connect` keeps checking and then says no login was found.
- Deleting a chat in Altimate Code also deletes Claude Code's copy of that conversation, so it no longer appears in `claude --resume`. If that delete fails, the error is logged and the chat is still removed.

Connection settings in config map to Claude Code variables:

```json
{
  "provider": {
    "claude-agent": {
      "options": {
        "baseURL": "https://gateway.example.com",
        "headers": { "x-team": "data" }
      }
    }
  }
}
```

| Option | Claude Code variable |
|--------|---------------------|
| `baseURL` | `ANTHROPIC_BASE_URL` |
| `apiKey` | `ANTHROPIC_API_KEY` |
| `authToken` | `ANTHROPIC_AUTH_TOKEN` |
| `headers` | `ANTHROPIC_CUSTOM_HEADERS` |
| `body` | `CLAUDE_CODE_EXTRA_BODY` |

### Claude Agent context limit

To compact earlier than the model's own window, set both `context` and `output` for each model you use. Do this when a gateway accepts smaller requests than the model itself does, because Claude Code reports the model's window, not the gateway's limit. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` has no effect here.

```json
{
  "provider": {
    "claude-agent": {
      "models": {
        "opus": { "limit": { "context": 200000, "output": 32000 } }
      }
    }
  }
}
```

## OpenAI

```json
{
  "provider": {
    "openai": {
      "apiKey": "{env:OPENAI_API_KEY}"
    }
  },
  "model": "openai/gpt-4o"
}
```

## Amazon Bedrock

```json
{
  "provider": {
    "amazon-bedrock": {
      "options": {
        "region": "us-east-1"
      }
    }
  },
  "model": "amazon-bedrock/anthropic.claude-sonnet-4-6-v1"
}
```

Uses the standard AWS credential chain: environment variables (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`), named profiles (`AWS_PROFILE`), SSO sessions, IAM roles, and container credentials.

!!! note
    If you have AWS SSO, IAM roles, or environment credentials (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) configured, Bedrock will use your default credential chain automatically.

### Custom Endpoints (API Gateways)

If your organization routes Bedrock traffic through a custom API gateway or proxy, set the `baseURL` in the provider options:

```json
{
  "provider": {
    "amazon-bedrock": {
      "options": {
        "baseURL": "https://your-gateway.example.com/v1",
        "region": "us-east-1"
      }
    }
  },
  "model": "amazon-bedrock/anthropic.claude-sonnet-4-6-v1"
}
```

For a complete walkthrough — including bearer token authentication, cross-region model IDs, and troubleshooting — see the [Amazon Bedrock Custom Endpoints guide](bedrock-custom-endpoints.md).

## Azure OpenAI

```json
{
  "provider": {
    "azure": {
      "apiKey": "{env:AZURE_OPENAI_API_KEY}",
      "baseURL": "https://your-resource.openai.azure.com/openai/deployments/your-deployment"
    }
  },
  "model": "azure/gpt-4o"
}
```

## Google (Gemini)

```json
{
  "provider": {
    "google": {
      "apiKey": "{env:GOOGLE_API_KEY}"
    }
  },
  "model": "google/gemini-2.5-pro"
}
```

## Google Vertex AI

```json
{
  "provider": {
    "google-vertex": {
      "project": "my-gcp-project",
      "location": "us-central1"
    }
  },
  "model": "google-vertex/gemini-2.5-pro"
}
```

Uses Google Cloud Application Default Credentials. Authenticate with:

```bash
gcloud auth application-default login
```

The `project` and `location` fields can also be set via environment variables:

| Field | Environment Variables (checked in order) |
|-------|----------------------------------------|
| `project` | `GOOGLE_CLOUD_PROJECT`, `GCP_PROJECT`, `GCLOUD_PROJECT` |
| `location` | `GOOGLE_VERTEX_LOCATION`, `GOOGLE_CLOUD_LOCATION`, `VERTEX_LOCATION` |

If `location` is not set, it defaults to `us-central1`.

!!! tip
    You can also access Anthropic models through Vertex AI using the `google-vertex` provider (e.g., `google-vertex/claude-sonnet-4-6`).

## Ollama (Local)

```json
{
  "provider": {
    "ollama": {
      "baseURL": "http://localhost:11434"
    }
  },
  "model": "ollama/llama3.1"
}
```

No API key needed. Runs entirely on your local machine.

!!! info
    Make sure Ollama is running before starting altimate. Install it from [ollama.com](https://ollama.com) and pull your desired model with `ollama pull llama3.1`.

## LM Studio (Local)

Run local models through [LM Studio](https://lmstudio.ai)'s OpenAI-compatible server:

```json
{
  "provider": {
    "lmstudio": {
      "name": "LM Studio",
      "npm": "@ai-sdk/openai-compatible",
      "env": ["LMSTUDIO_API_KEY"],
      "options": {
        "apiKey": "lm-studio",
        "baseURL": "http://localhost:1234/v1"
      },
      "models": {
        "qwen2.5-7b-instruct": {
          "name": "Qwen 2.5 7B Instruct",
          "tool_call": true,
          "limit": { "context": 131072, "output": 8192 }
        }
      }
    }
  },
  "model": "lmstudio/qwen2.5-7b-instruct"
}
```

**Setup:**

1. Open LM Studio → **Developer** tab → **Start Server** (default port: 1234)
2. Load a model in LM Studio
3. Find your model ID: `curl http://localhost:1234/v1/models`
4. Add the model ID to the `models` section in your config
5. Use it: `altimate-code run -m lmstudio/<model-id>`

!!! tip
    The model key in your config must match the model ID returned by LM Studio's `/v1/models` endpoint. If you change models in LM Studio, update the config to match.

!!! note
    If you changed LM Studio's default port, update the `baseURL` accordingly. No real API key is needed — the `"lm-studio"` placeholder satisfies the SDK requirement.

## OpenRouter

```json
{
  "provider": {
    "openrouter": {
      "apiKey": "{env:OPENROUTER_API_KEY}"
    }
  },
  "model": "openrouter/anthropic/claude-sonnet-4-6"
}
```

Access 150+ models through a single API key.

## Copilot

```json
{
  "provider": {
    "copilot": {}
  },
  "model": "copilot/gpt-4o"
}
```

Uses your GitHub Copilot subscription. Authenticate with `altimate auth`.

!!! note "Codespaces & GitHub Actions"
    In GitHub Codespaces and GitHub Actions, the machine-scoped `GITHUB_TOKEN` lacks `models:read` permission and cannot be used for GitHub Copilot or GitHub Models inference. altimate automatically skips these providers in machine environments. To use them, authenticate explicitly with `altimate auth` or set a personal access token with `models:read` scope as a Codespace secret.

## Snowflake Cortex

```json
{
  "provider": {
    "snowflake-cortex": {}
  },
  "model": "snowflake-cortex/claude-sonnet-4-6"
}
```

Authenticate with `altimate auth snowflake-cortex` using a Programmatic Access Token (PAT). Enter credentials as `account-identifier::pat-token`.

Create a PAT in Snowsight: **Admin > Security > Programmatic Access Tokens**.

Billing flows through your Snowflake credits — no per-token costs.

Prompt caching is applied automatically for Claude models: cache markers are placed on the system prompt and trailing messages, so repeated context in long sessions is billed at Snowflake's reduced cached-input rate (5-minute TTL; exact cache-read and cache-write rates vary by model — see Snowflake's Cortex pricing). Savings are workload-dependent: long agent sessions with large stable prefixes benefit most, while very short sessions may see little change — monitor `cache_read_input`/`cache_write_input` in Snowflake's `CORTEX_FUNCTIONS_QUERY_USAGE_HISTORY`/`TOKENS_GRANULAR` telemetry after upgrading (these columns were previously always NULL for altimate-code workloads and now populate). OpenAI models are cached automatically by Cortex itself; other model families don't support caching.

**Available models** (catalog verified live against Cortex on 2026-07-20):

| Model | Tool Calling |
|-------|-------------|
| `claude-sonnet-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-sonnet-4-5`, `claude-opus-4-5`, `claude-haiku-4-5`, `claude-4-sonnet` | Yes |
| `openai-gpt-4.1`, `openai-gpt-5`, `openai-gpt-5.1`, `openai-gpt-5.2`, `openai-gpt-5.4`, `openai-gpt-5.4-mini`, `openai-gpt-5.4-nano`, `openai-gpt-5-mini`, `openai-gpt-5-nano` | Yes |
| `llama4-maverick`, `llama3.3-70b`, `llama3.1-70b`, `llama3.1-8b` | No |
| `mistral-large2`, `mistral-7b` | No |

Snowflake deprecated `deepseek-r1`, `mistral-large`, `llama3.1-405b`, and `snowflake-llama-3.3-70b` on July 8, 2026, and has delisted `claude-3-7-sonnet`, `claude-3-5-sonnet`, `openai-gpt-5-chat`, `llama4-scout`, `mixtral-8x7b`, and `gemini-3.1-pro` — requests to these now fail.

!!! note
    Model availability depends on your Snowflake region. Enable cross-region inference with `ALTER ACCOUNT SET CORTEX_ENABLED_CROSS_REGION = 'ANY_REGION'` for full model access.

### Adding a model not in the list

Snowflake Cortex adds models faster than this list can be updated. If a model is available on your Cortex account but not yet listed above, you can register it locally without forking the CLI — add it under `provider["snowflake-cortex"].models` in your `altimate-code.json` (or `.altimate-code/altimate-code.json`):

```json
{
  "provider": {
    "snowflake-cortex": {
      "models": {
        "your-new-model-id": {
          "name": "Your New Model",
          "limit": { "context": 200000, "output": 32000 },
          "tool_call": true
        }
      }
    }
  }
}
```

The entry merges with the built-in list, so the model appears in the picker and can be selected as `snowflake-cortex/your-new-model-id`. Set `"tool_call": false` for models that don't support tools on Cortex (Llama and Mistral today) — otherwise requests with tools will fail.

The `tool_call` field uses snake_case (matching the rest of the `altimate-code.json` schema) and maps to the picker's `capabilities.toolcall`. The request transform reads the same value, so a user-added model marked `tool_call: true` keeps `tools` and `tool_choice` in outgoing requests — and one marked `tool_call: false` has them stripped, the same as the built-in non-tool entries.

## Databricks AI Gateway

Connect to Databricks serving endpoints (Foundation Model APIs) via your workspace PAT. Use Databricks-hosted Llama, Claude, GPT, Gemini, DBRX, or Mixtral for agent reasoning — billing flows through your Databricks account.

```json
{
  "provider": {
    "databricks": {}
  },
  "model": "databricks/databricks-claude-sonnet-4-6"
}
```

Authenticate with `altimate auth databricks` and enter credentials as `workspace-host::pat-token`:

```text
myworkspace.cloud.databricks.com::dapi1234567890abcdef
```

Or set environment variables:

```bash
export DATABRICKS_HOST=myworkspace.cloud.databricks.com
export DATABRICKS_TOKEN=dapi1234567890abcdef
```

Create a PAT in Databricks: **Settings → Developer → Access Tokens → Generate New Token**.

**Supported workspace domains:** `*.cloud.databricks.com` (AWS), `*.azuredatabricks.net` (Azure), `*.gcp.databricks.com` (GCP).

**Available models:**

| Provider | Models |
|----------|--------|
| Meta Llama | `databricks-meta-llama-3-1-405b-instruct`, `databricks-meta-llama-3-1-70b-instruct`, `databricks-meta-llama-3-1-8b-instruct` |
| Anthropic via Databricks | `databricks-claude-sonnet-4-6`, `databricks-claude-opus-4-6` |
| OpenAI via Databricks | `databricks-gpt-5-4`, `databricks-gpt-5-mini` |
| Google via Databricks | `databricks-gemini-3-1-pro` |
| Databricks native | `databricks-dbrx-instruct` |
| Mistral (tool calls unsupported) | `databricks-mixtral-8x7b-instruct` |

!!! note
    Databricks bills directly for these models — altimate-code reports `$0` cost for Databricks-routed requests since pricing depends on your Databricks contract.

## Custom / OpenAI-Compatible

Any OpenAI-compatible endpoint can be used as a provider:

```json
{
  "provider": {
    "my-provider": {
      "api": "openai",
      "baseURL": "https://my-llm-proxy.example.com/v1",
      "apiKey": "{env:MY_API_KEY}"
    }
  },
  "model": "my-provider/my-model"
}
```

!!! tip
    This works with any service that exposes an OpenAI-compatible chat completions API, including vLLM, LiteLLM, and self-hosted inference servers.

## Model Selection

Set your default model and a smaller model for lightweight tasks:

```json
{
  "model": "anthropic/claude-sonnet-4-6",
  "small_model": "anthropic/claude-haiku-4-5-20251001"
}
```

The `small_model` is used for lightweight tasks like summarization and context compaction.

## Signing out of a provider

In the TUI, `/logout` signs out of the provider behind the model you're using. The command names it and how you signed in, for example "Log out of OpenAI (ChatGPT subscription)" or "Log out of OpenAI (API key)". To sign out of a different provider, switch to one of its models first.

After you confirm, the saved login is removed and the provider list reloads. If the provider is gone, the session switches to another connected model; if no provider is left, the connect picker opens.

For the Claude Agent provider, `/logout` shows "Log out of Claude Agent (Claude Code connection)". It disconnects Claude Agent from Altimate Code; your Claude Code sign-in stays as it is.

Some providers have no saved login to remove:

- **Set by an environment variable**, such as `OPENAI_API_KEY`: `/logout` names the variable. Unset it and restart to disconnect.
- **Set in your config**: remove the provider from the config file.
- **Free models on the keyless public Zen tier**: they need no login, so `/logout` says there is nothing to log out of.
- **Connected outside Altimate Code**, by another tool: sign out in that tool.

If a provider has both a saved login and an environment variable or a config entry, `/logout` removes the saved login. The provider stays connected that way, and `/logout` tells you how to remove it.

From a terminal, `altimate providers logout [provider]` removes any saved login. Without a provider it lists the ones you can choose.

## Provider Options Reference

| Field | Type | Description |
|-------|------|-------------|
| `apiKey` | `string` | API key (supports `{env:...}` and `{file:...}`) |
| `baseURL` | `string` | Custom API endpoint URL |
| `api` | `string` | API type (e.g., `"openai"` for compatible endpoints) |
| `headers` | `object` | Custom HTTP headers to include with requests |
| `options.region` | `string` | AWS region (Amazon Bedrock only, default: `us-east-1`) |
| `options.profile` | `string` | AWS named profile (Amazon Bedrock only) |
| `options.baseURL` | `string` | Custom endpoint URL for Bedrock gateway/proxy (Amazon Bedrock only) |
| `project` | `string` | GCP project ID (Google Vertex AI only) |
| `location` | `string` | GCP region (Google Vertex AI only, default: `us-central1`) |
