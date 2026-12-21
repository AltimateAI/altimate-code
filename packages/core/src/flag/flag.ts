import { Config, Option } from "effect"

// altimate_change start — every OPENCODE_* variable is documented under its ALTIMATE_CLI_*
// name (docs/docs/usage/cli.md), so the documented spelling is read first and the OPENCODE_
// one is the fallback. This is the one definition of that rule: the opencode `Flag`
// namespace and the Effect `Config`-backed services (`effect/config-service.ts`) import it,
// so every read path — this object, that namespace, `RuntimeFlags` — agrees. #1329 was one
// flag that missed the dual read; a cross-check found the table mostly in that state.
// An empty documented value counts as unset: `ALTIMATE_CLI_CONFIG=""` must not hide a real
// `OPENCODE_CONFIG`.
export function documentedAlias(key: string): string | undefined {
  return key.startsWith("OPENCODE_") ? "ALTIMATE_CLI_" + key.slice("OPENCODE_".length) : undefined
}

/** The variable as the environment has it now, documented name first. For the few sites
 * that must read at call time rather than through the import-time constants below. */
export function env(key: string): string | undefined {
  const alias = documentedAlias(key)
  const documented = alias !== undefined ? process.env[alias] : undefined
  return documented !== undefined && documented !== "" ? documented : process.env[key]
}

export function truthy(key: string) {
  const value = env(key)?.toLowerCase()
  return value === "true" || value === "1"
}

// altimate_change start — the one fail-closed kill-switch parse, shared with readers that take an explicit environment
/** A kill switch fails closed: any value but empty, `0` or `false` turns the feature off, so `yes` or `on` cannot leave
 * it running while the operator believes it is off. */
export function killSwitchSet(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized !== undefined && normalized !== "" && normalized !== "0" && normalized !== "false"
}
// altimate_change end

/** An Effect `Config` boolean with the same documented-name-first rule, for the flags
 * that are resolved through the ambient ConfigProvider rather than `process.env`. The
 * documented value is read as a string and judged by `truthy`'s rule, so a set-but-invalid
 * documented value is `false` — not a fallback to the OPENCODE_ one, which `Config.orElse`
 * (and `Config.option`) would silently do, since both swallow parse failures. */
function bool(key: string) {
  const alias = documentedAlias(key)
  const fallback = Config.boolean(key).pipe(Config.withDefault(false))
  if (alias === undefined) return fallback
  return Config.all({ documented: Config.string(alias).pipe(Config.option), fallback }).pipe(
    Config.map(({ documented, fallback }) => {
      const value = Option.getOrUndefined(documented)
      if (value === undefined || value === "") return fallback
      const lower = value.toLowerCase()
      return lower === "true" || lower === "1"
    }),
  )
}
// altimate_change end

// altimate_change start — dual env var support: ALTIMATE_CLI_* (primary) + OPENCODE_* (fallback).
// Re-homed from packages/opencode/src/flag/flag.ts so the extracted TUI (packages/tui, which
// depends on core not opencode) can read the fork flags it uses. A set documented value wins
// outright — a documented `false` is not overridden by a fallback `true`.
function altTruthy(altKey: string, openKey: string) {
  const documented = process.env[altKey]
  return documented !== undefined && documented !== "" ? truthy(altKey) : truthy(openKey)
}
function numberEnv(key: string) {
  const value = env(key)
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}
// altimate_change end

// altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
const copy = env("OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT")
const fff = env("OPENCODE_DISABLE_FFF")
// altimate_change end

function enabledByExperimental(key: string) {
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  return env(key) === undefined ? truthy("OPENCODE_EXPERIMENTAL") : truthy(key)
  // altimate_change end
}

export const Flag = {
  OTEL_EXPORTER_OTLP_ENDPOINT: process.env["OTEL_EXPORTER_OTLP_ENDPOINT"],
  OTEL_EXPORTER_OTLP_HEADERS: process.env["OTEL_EXPORTER_OTLP_HEADERS"],

  OPENCODE_AUTO_HEAP_SNAPSHOT: truthy("OPENCODE_AUTO_HEAP_SNAPSHOT"),
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  OPENCODE_GIT_BASH_PATH: env("OPENCODE_GIT_BASH_PATH"),
  OPENCODE_CONFIG: env("OPENCODE_CONFIG"),
  OPENCODE_CONFIG_CONTENT: env("OPENCODE_CONFIG_CONTENT"),
  // altimate_change end
  OPENCODE_DISABLE_AUTOUPDATE: truthy("OPENCODE_DISABLE_AUTOUPDATE"),
  OPENCODE_ALWAYS_NOTIFY_UPDATE: truthy("OPENCODE_ALWAYS_NOTIFY_UPDATE"),
  OPENCODE_DISABLE_PRUNE: truthy("OPENCODE_DISABLE_PRUNE"),
  OPENCODE_DISABLE_TERMINAL_TITLE: truthy("OPENCODE_DISABLE_TERMINAL_TITLE"),
  OPENCODE_SHOW_TTFD: truthy("OPENCODE_SHOW_TTFD"),
  OPENCODE_DISABLE_AUTOCOMPACT: truthy("OPENCODE_DISABLE_AUTOCOMPACT"),
  // altimate_change start — assessment mode: a savings check contacts nothing but the customer's own warehouse
  // Fails closed like the other kill switches: `yes` or `on` must not leave the CLI contacting hosts.
  get ALTIMATE_ASSESSMENT_MODE() {
    return killSwitchSet(process.env["ALTIMATE_ASSESSMENT_MODE"])
  },
  OPENCODE_DISABLE_MODELS_FETCH: truthy("OPENCODE_DISABLE_MODELS_FETCH") || killSwitchSet(process.env["ALTIMATE_ASSESSMENT_MODE"]),
  // altimate_change end
  OPENCODE_DISABLE_MOUSE: truthy("OPENCODE_DISABLE_MOUSE"),
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  OPENCODE_FAKE_VCS: env("OPENCODE_FAKE_VCS"),
  OPENCODE_SERVER_PASSWORD: env("OPENCODE_SERVER_PASSWORD"),
  OPENCODE_SERVER_USERNAME: env("OPENCODE_SERVER_USERNAME"),
  // altimate_change end
  OPENCODE_DISABLE_FFF: fff === undefined ? process.platform === "win32" : truthy("OPENCODE_DISABLE_FFF"),

  // Experimental
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `bool`)
  OPENCODE_EXPERIMENTAL_FILEWATCHER: bool("OPENCODE_EXPERIMENTAL_FILEWATCHER"),
  OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: bool("OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER"),
  // altimate_change end
  OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT:
    copy === undefined ? process.platform === "win32" : truthy("OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"),
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  OPENCODE_MODELS_URL: env("OPENCODE_MODELS_URL"),
  OPENCODE_MODELS_PATH: env("OPENCODE_MODELS_PATH"),
  OPENCODE_DB: env("OPENCODE_DB"),
  // altimate_change end

  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  OPENCODE_WORKSPACE_ID: env("OPENCODE_WORKSPACE_ID"),
  // altimate_change end
  // Unrelated to ALTIMATE_DISABLE_WORKSPACE (SaaS project-binding kill switch) — this gates upstream's multi-instance/worktree control plane.
  OPENCODE_EXPERIMENTAL_WORKSPACES: enabledByExperimental("OPENCODE_EXPERIMENTAL_WORKSPACES"),

  // altimate_change start — kill switch for the Workspaces feature (project linking, skill and
  // memory sync, the workspace engine). Workspaces are on by default; setting this turns every
  // part of the feature off and takes already-synced workspace skills out of service. Read as a getter so tests and the
  // runtime `--` middleware can flip it between plugin activation and command execution.
  // Unrelated to OPENCODE_EXPERIMENTAL_WORKSPACES (multi-instance control plane).
  get ALTIMATE_DISABLE_WORKSPACE() {
    // Assessment mode also turns the SaaS workspace paths off: they send the project path and sign-in to Altimate.
    return killSwitchSet(env("ALTIMATE_DISABLE_WORKSPACE")) || killSwitchSet(process.env["ALTIMATE_ASSESSMENT_MODE"])
  },
  /**
   * Workspace precedence escape hatch, set by `--integrations=local`. When on, the
   * native warehouse tools serve every local connection themselves and nothing is
   * redirected to the bound workspace's integration engine, for the whole session.
   */
  get ALTIMATE_INTEGRATIONS_LOCAL() {
    return process.env["ALTIMATE_INTEGRATIONS"]?.toLowerCase() === "local"
  },
  /**
   * Turns `schema_inspect`'s column value profiles off for every call, whatever the model
   * passes as `values`, so no cell values are sampled or sent to the model provider. Same
   * fail-closed parsing as ALTIMATE_DISABLE_WORKSPACE: only empty, `0` or `false` leave it unset.
   */
  get ALTIMATE_DISABLE_SCHEMA_VALUES() {
    const value = env("ALTIMATE_DISABLE_SCHEMA_VALUES")?.trim().toLowerCase()
    return value !== undefined && value !== "" && value !== "0" && value !== "false"
  },
  /**
   * Skips the background install of `@opencode-ai/plugin` into config dirs (see
   * `ConfigPlugin.shouldInstallDependencies`). The test suite sets it: an install one test
   * starts is not awaited, outlives the test and runs inside the test process. Same
   * fail-closed parsing as ALTIMATE_DISABLE_WORKSPACE.
   */
  get ALTIMATE_DISABLE_DEPENDENCY_INSTALL() {
    return killSwitchSet(env("ALTIMATE_DISABLE_DEPENDENCY_INSTALL"))
  },
  /**
   * Forbids HTTP trace exporters: session traces stay on this machine whatever any config
   * layer, managed config included, lists in `tracing.exporters`. The local trace file is
   * still written. The hosted profile forbids them too (see `traceExportersForbidden` in
   * `altimate/observability/tracing.ts`). Same fail-closed parsing as ALTIMATE_DISABLE_WORKSPACE.
   */
  get ALTIMATE_DISABLE_TRACE_EXPORTERS() {
    return killSwitchSet(env("ALTIMATE_DISABLE_TRACE_EXPORTERS"))
  },
  // altimate_change end

  // Evaluated at access time (not module load) because tests, the CLI, and
  // external tooling set these env vars at runtime.
  get OPENCODE_DISABLE_PROJECT_CONFIG() {
    return truthy("OPENCODE_DISABLE_PROJECT_CONFIG")
  },
  get OPENCODE_EXPERIMENTAL_REFERENCES() {
    return enabledByExperimental("OPENCODE_EXPERIMENTAL_REFERENCES")
  },
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  get OPENCODE_TUI_CONFIG() {
    return env("OPENCODE_TUI_CONFIG")
  },
  get OPENCODE_CONFIG_DIR() {
    return env("OPENCODE_CONFIG_DIR")
  },
  // altimate_change end
  get OPENCODE_PURE() {
    return truthy("OPENCODE_PURE")
  },
  // altimate_change start — documented ALTIMATE_CLI_ name read first (see `env`)
  get OPENCODE_PERMISSION() {
    return env("OPENCODE_PERMISSION")
  },
  get OPENCODE_PLUGIN_META_FILE() {
    return env("OPENCODE_PLUGIN_META_FILE")
  },
  get OPENCODE_CLIENT() {
    return env("OPENCODE_CLIENT") ?? "cli"
  },
  // altimate_change end
  // altimate_change start — fork flags used by the extracted TUI (packages/tui). Getters so the
  // runtime-set yolo flag (set by --yolo middleware after module load) evaluates at access time.
  get ALTIMATE_CALM_MODE() {
    return altTruthy("ALTIMATE_CALM_MODE", "OPENCODE_CALM_MODE")
  },
  get ALTIMATE_SMOOTH_STREAMING() {
    return this.ALTIMATE_CALM_MODE || altTruthy("ALTIMATE_SMOOTH_STREAMING", "OPENCODE_SMOOTH_STREAMING")
  },
  get ALTIMATE_LINE_STREAMING() {
    return this.ALTIMATE_CALM_MODE || altTruthy("ALTIMATE_LINE_STREAMING", "OPENCODE_LINE_STREAMING")
  },
  get ALTIMATE_CONTENT_MAX_WIDTH() {
    return (
      numberEnv("ALTIMATE_CONTENT_MAX_WIDTH") ??
      numberEnv("OPENCODE_CONTENT_MAX_WIDTH") ??
      (this.ALTIMATE_CALM_MODE ? 100 : undefined)
    )
  },
  get ALTIMATE_CLI_YOLO() {
    // Empty counts as unset, as everywhere else in this file.
    const alt = process.env["ALTIMATE_CLI_YOLO"]
    if (alt !== undefined && alt !== "") {
      const v = alt.toLowerCase()
      return v === "true" || v === "1"
    }
    const oc = env("OPENCODE_YOLO")?.toLowerCase()
    return oc === "true" || oc === "1"
  },
  // altimate_change end
}
