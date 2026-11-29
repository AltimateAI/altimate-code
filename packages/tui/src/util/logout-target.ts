// altimate_change start — /logout signs out of the provider behind the current model. This file
// decides what that means for the provider: which login to remove, and what to call it.
import type { Provider } from "@opencode-ai/sdk/v2"

export const GATEWAY_PROVIDER_ID = "altimate-backend"
export const ALTIMATE_BASE_PROVIDER_ID = "altimate-free"
/** Its saved entry only records that the user chose the Claude Code login; the login itself stays with `claude`. */
const CLAUDE_AGENT_PROVIDER_ID = "claude-agent"
/** OpenCode Zen: its free models load with a public key, so there is no login behind them. */
const OPENCODE_PROVIDER_ID = "opencode"

/** Subscription names for OAuth sign-ins that are a paid plan; any other OAuth login is a generic "sign-in". */
const SUBSCRIPTION_NAMES: Record<string, string> = {
  openai: "ChatGPT subscription",
  "github-copilot": "Copilot subscription",
}

export type LogoutProvider = Pick<Provider, "id" | "name" | "source" | "auth" | "env">

export type LogoutTarget =
  /** The Altimate LLM Gateway: its own sign-out also removes the MCP servers that carry its key. */
  | { kind: "gateway"; providerID: string; label: string }
  /** Altimate Base: a managed credential with its own store. */
  | { kind: "base"; providerID: string; label: string }
  /** A login saved by altimate-code (API key or sign-in), removed from the auth store. */
  | { kind: "saved"; providerID: string; label: string }
  /** Connected from outside altimate-code (environment variable, config, another tool): nothing to remove. */
  | { kind: "external"; providerID: string; label: string; hint: string }

export function logoutTarget(
  model: { providerID: string } | undefined,
  providers: readonly LogoutProvider[],
): LogoutTarget | undefined {
  if (!model) return
  const providerID = model.providerID
  if (providerID === GATEWAY_PROVIDER_ID) return { kind: "gateway", providerID, label: "Altimate LLM Gateway" }
  if (providerID === ALTIMATE_BASE_PROVIDER_ID) return { kind: "base", providerID, label: "Altimate Base" }
  const provider = providers.find((item) => item.id === providerID)
  if (!provider) return
  if (provider.auth) return { kind: "saved", providerID, label: `${provider.name} (${loginName(provider)})` }
  if (provider.source === "env") {
    const variable = provider.env.length === 1 ? provider.env[0] : "an environment variable"
    return {
      kind: "external",
      providerID,
      label: `${provider.name} is set by ${variable}`,
      hint: `${provider.name} is set by ${variable}. Unset it and restart to disconnect.`,
    }
  }
  if (provider.source === "config") {
    return {
      kind: "external",
      providerID,
      label: `${provider.name} is set in your config`,
      hint: `${provider.name} is set in your config. Remove it there to disconnect.`,
    }
  }
  if (providerID === OPENCODE_PROVIDER_ID) {
    return {
      kind: "external",
      providerID,
      label: `${provider.name} free models need no login`,
      hint: `${provider.name} free models need no login, so there is nothing to log out of.`,
    }
  }
  return {
    kind: "external",
    providerID,
    label: `${provider.name} is connected outside Altimate Code`,
    hint: `${provider.name} is connected outside Altimate Code, so there is no login here to remove.`,
  }
}

function loginName(provider: LogoutProvider): string {
  if (provider.id === CLAUDE_AGENT_PROVIDER_ID) return "Claude Code connection"
  if (provider.auth === "api") return "API key"
  if (provider.auth === "oauth") return SUBSCRIPTION_NAMES[provider.id] ?? "sign-in"
  return "sign-in"
}

/** The command title: the action for a login we can remove, the explanation for one we can't. */
export function logoutTitle(target: LogoutTarget | undefined): string {
  if (!target) return "Log out"
  if (target.kind === "external") return target.label
  return `Log out of ${target.label}`
}
// altimate_change end
