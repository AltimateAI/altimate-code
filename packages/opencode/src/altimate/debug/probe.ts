// altimate_change start — `altimate debug probe`: one tiny live request to the chat model and the title model
/**
 * Resolves the chat model and the small model the way a session does (the small one exactly as the
 * title request resolves it), sends each one short request with tools off, and reports the model,
 * the HTTP status, the latency and the error class. The reply text is never kept or printed.
 * Runs inside a project instance, so unlike `debug bundle` it can hang on what it tests; that is
 * why it is a separate command.
 */
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { LLM } from "@/session/llm"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, SessionID } from "@/session/schema"
import { Telemetry } from "@/altimate/telemetry"
import { errorKind, errorShape } from "./small-model-log"
import { modelRef, redact, type RedactContext } from "./report"

export const PROBE_TIMEOUT_MS = 60_000

export interface ProbeResult {
  role: "chat model" | "small model (titles)"
  /** `provider/model`, or what was asked for when it could not be resolved. */
  model?: string
  /** Where the model came from. */
  source: string
  ok: boolean
  /** `resolve`: the model could not be found; `request`: the request failed. */
  failedAt?: "resolve" | "request"
  status?: number
  ms?: number
  errorType?: string
  errorClass?: string
}

/** Agent for the chat probe: no tools, a one-word answer. */
const PROBE_AGENT: Agent.Info = {
  name: "probe",
  mode: "primary",
  hidden: true,
  options: {},
  permission: [],
  prompt: "Reply with the single word: ok",
}

function describe(err: unknown): Pick<ProbeResult, "status" | "errorType" | "errorClass"> {
  const { errorType, status } = errorShape(err)
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  return {
    errorType,
    ...(status !== undefined ? { status } : {}),
    errorClass: errorKind(status, Telemetry.classifyError(message)),
  }
}

/** One request; resolves once the stream ends, fails or times out. The text is only checked for being non-empty. */
async function send(
  model: Provider.Model,
  agent: Agent.Info,
  small: boolean,
): Promise<Pick<ProbeResult, "ok" | "ms" | "failedAt" | "status" | "errorType" | "errorClass">> {
  const controller = new AbortController()
  // The timer also settles the probe when the request hangs before its stream starts (plugin hooks, sign-in).
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve("timeout")
    }, PROBE_TIMEOUT_MS)
  })
  const started = Date.now()
  let failure: unknown
  let gotText = false
  const request = async () => {
    const user: MessageV2.User = {
      id: MessageID.ascending(),
      sessionID: SessionID.descending(),
      role: "user",
      time: { created: started },
      agent: agent.name,
      model: { providerID: model.providerID, modelID: model.id },
    }
    const result = await LLM.stream({
      agent,
      user,
      system: [],
      small,
      tools: {},
      toolChoice: "none",
      model,
      abort: controller.signal,
      sessionID: user.sessionID,
      retries: 0,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
    })
    for await (const part of result.fullStream) {
      if (part.type === "text-delta" && part.text) gotText = true
      else if (part.type === "error") failure = part.error
    }
  }
  try {
    await Promise.race([request(), timedOut])
  } catch (err) {
    failure = err
  } finally {
    clearTimeout(timer)
  }
  const ms = Date.now() - started
  if (controller.signal.aborted) return { ok: false, failedAt: "request", ms, errorType: "timeout" }
  if (failure !== undefined) return { ok: false, failedAt: "request", ms, ...describe(failure) }
  if (!gotText) return { ok: false, failedAt: "request", ms, errorType: "empty response" }
  return { ok: true, ms }
}

const label = (m: { providerID: string; id: string }) => `${m.providerID}/${m.id}`

export async function probe(): Promise<ProbeResult[]> {
  const out: ProbeResult[] = []
  let chat: Provider.Model | undefined
  // A new session's model: the default agent's own model when it has one, else the default model.
  let source = "default model"
  let asked: string | undefined
  try {
    const name = await Agent.defaultAgent()
    const own = (await Agent.get(name))?.model
    const ref = own
      ? { providerID: ProviderID.make(own.providerID), modelID: ModelID.make(own.modelID) }
      : await Provider.defaultModel()
    if (own) source = `${name} agent`
    asked = modelRef(`${ref.providerID}/${ref.modelID}`)
    chat = await Provider.getModel(ref.providerID, ref.modelID)
    out.push({ role: "chat model", model: label(chat), source, ...(await send(chat, PROBE_AGENT, false)) })
  } catch (err) {
    out.push({ role: "chat model", model: asked, source, ok: false, failedAt: "resolve", ...describe(err) })
  }

  // The small model as the title request resolves it (session/prompt.ts): the title agent's own model, else
  // `small_model`, else one picked from the chat model's provider, else the chat model itself.
  const role = "small model (titles)" as const
  let title: Agent.Info | undefined
  try {
    title = await Agent.get("title")
  } catch (err) {
    return [...out, { role, source: "title agent", ok: false, failedAt: "resolve", ...describe(err) }]
  }
  if (!title)
    return [...out, { role, source: "title agent", ok: false, failedAt: "resolve", errorType: "no title agent" }]
  source = "picked from the chat model's provider"
  asked = undefined
  let small: Provider.Model | undefined
  try {
    if (title.model) {
      source = "title agent"
      asked = modelRef(`${title.model.providerID}/${title.model.modelID}`)
      small = await Provider.getModel(ProviderID.make(title.model.providerID), ModelID.make(title.model.modelID))
    } else {
      const configured = (await Config.get()).small_model
      if (configured) {
        source = "small_model"
        asked = modelRef(configured)
      }
      // `getSmallModel` reads `small_model` itself; the provider only matters when it is not set.
      const providerID = chat?.providerID ?? (configured ? Provider.parseModel(configured).providerID : undefined)
      const picked = providerID ? await Provider.getSmallModel(providerID) : undefined
      small = picked ?? chat
      if (!configured && !picked && small) source = "chat model (no small model found for the provider)"
    }
  } catch (err) {
    return [...out, { role, model: asked, source, ok: false, failedAt: "resolve", ...describe(err) }]
  }
  if (!small) return [...out, { role, model: asked, source, ok: false, failedAt: "resolve", errorType: "no model" }]
  out.push({ role, model: label(small), source, ...(await send(small, title, true)) })
  return out
}

export function renderProbe(results: ProbeResult[]): string {
  const lines = results.map((r) => {
    const head = `${r.role}: ${r.model ?? "?"} (${r.source})`
    if (r.ok) return `${head}\n  ok in ${r.ms} ms`
    const where = r.failedAt === "resolve" ? "could not be resolved" : "request FAILED"
    const status = r.status !== undefined ? `, HTTP ${r.status}` : ""
    const cls = r.errorClass ? `, class ${r.errorClass}` : ""
    const time = r.ms !== undefined ? ` after ${r.ms} ms` : ""
    return `${head}\n  ${where}: ${r.errorType ?? "error"}${status}${cls}${time}`
  })
  return lines.join("\n") + "\n"
}

/** What `debug probe` prints: the rendered results through the bundle's redaction. */
export function printProbe(results: ProbeResult[], ctx: RedactContext): string {
  return redact(renderProbe(results), ctx)
}
// altimate_change end
