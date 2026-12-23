// altimate_change - new file
//
// `altimate-code learn`: turn a finished session plus external feedback (CI or
// verifier output, review comments, user corrections) into bounded, linted edits
// to a project lesson store, then optionally publish it to the workspace.
// Reflected edits are staged until `learn promote`; pin/unpin directly updates
// approved lesson metadata.
import type { Argv } from "yargs"
import { EOL } from "os"
import fs from "node:fs/promises"
import path from "node:path"
// altimate_change start — reject symlinks in learning configuration writes
import { constants } from "node:fs"
import * as SafeFS from "../../altimate/learn/safe-fs"
// altimate_change end
// altimate_change start — unique sibling files for atomic project config updates
import { randomUUID } from "node:crypto"
// altimate_change end
import * as prompts from "@clack/prompts"
import { Cause, Effect } from "effect"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { cmd } from "./cmd"
import { effectCmd, fail } from "../effect-cmd"
import { Flag } from "@opencode-ai/core/flag/flag"
import { RulesTelemetry } from "../../altimate/rules/telemetry"
import { printable, printableDeep } from "../../altimate/rules/printable"
import type { Context as RulesSyncContext } from "../../altimate/rules/sync"
import * as Playbook from "../../altimate/learn/playbook"
import * as Store from "../../altimate/learn/store"
import { MAX_TEXT, summarize, describeApplied, describeRejected } from "../../altimate/learn/curator"
import { sourceFromTrajectory, redactSecrets, type DigestSource } from "../../altimate/learn/digest"
import { DEFAULT_TIMEOUT_MS, FEEDBACK_KINDS, providerGenerate, type FeedbackKind, type Generate } from "../../altimate/learn/reflect"
import { analyzeRecurrence, formatRecurrence } from "../../altimate/learn/recurrence"
import * as Signals from "../../altimate/learn/signals"
import { learnMaxStored, learnModel } from "../../altimate/learn/auto"
import { autoReflectEnabled, captureEnabled } from "../../altimate/learn/capture"
// altimate_change start — report the learning kill switch independently of capture
import { learnEnabled } from "../../altimate/learn/config"
// altimate_change end
// altimate_change start — opt-in automatic promotion
import { autoPromoteEnabled, resolveAutoPromoteLimits } from "../../altimate/learn/config"
import { autoPromotedIds, lastCompletedPromotion, readAutoPromoteState, type AutoPromoteState } from "../../altimate/learn/auto-promote"
// altimate_change end
import { fileHookEnabled, resolveLimits } from "../../altimate/learn/select"
import { errText, prepareReflection, reflectCore, reflectSessionSignals, REPAIRED_PREFIX, sourceFromSession } from "../../altimate/learn/session-reflect"
import { bootstrap, DEFAULT_BOOTSTRAP_LIMIT, DEFAULT_MAX_REFLECTIONS, DEFAULT_MAX_SECONDS, type BootstrapModel } from "../../altimate/learn/bootstrap"
import { importReviews } from "../../altimate/learn/import-reviews"
import { formatUsage } from "../../altimate/learn/usage"
// altimate_change start — clear automatic retry backoff after committed manual reflection
import { recordReflection } from "../../altimate/learn/schedule-state"
// altimate_change end
// altimate_change start — log best-effort learning maintenance failures
import { Log } from "../../util/log"

const log = Log.create({ service: "learn.cli" })
// altimate_change end

const out = (text: string) => process.stdout.write(text + EOL)

const nameOption = (yargs: Argv) =>
  yargs.option("name", {
    type: "string",
    default: Playbook.DEFAULT_NAME,
    describe: "rule store name",
  })

/** The project root: where `.altimate-code/` lives and what `skill publish` treats as the boundary. */
async function projectRoot() {
  const { Instance } = await import("@/project/instance")
  return Instance.worktree !== "/" ? Instance.worktree : Instance.directory
}

// altimate_change start — workspace rules: `learn enable` / `learn disable` are the person's newest choice, so they
// replace an earlier `/rules` learning choice (which outranks the project config) instead of being silently overridden.
async function clearPersonalLearning(root: string) {
  const { RulesStore } = await import("../../altimate/rules/store")
  const state = await RulesStore.read(root).catch(() => undefined)
  if (state?.personal_learning === undefined) return
  await RulesStore.update(root, (s) => {
    delete s.personal_learning
  })
}
// altimate_change end

const run = <A>(label: string, f: () => Promise<A>) =>
  Effect.tryPromise({
    try: f,
    catch: (e) => e,
  }).pipe(
    Effect.catch((e) => fail(`${label}${errText(e)}`)),
  )

const START_HINT =
  "Run `altimate-code learn reflect --session <id> --feedback <file>` to start (find a session id with `altimate-code session list`)."

// altimate_change start — explain how to re-enable the learning kill switch
const LEARN_DISABLED_HINT =
  "Learning stays disabled; set learn.enabled=true or ALTIMATE_LEARN=1 to re-enable (ALTIMATE_LEARN overrides config)."
// altimate_change end

/** Match the project locations loaded by Config, never the user's global configuration. */
// altimate_change start — `autoPromote` writes learn.auto_promote; `false` only clears a key the file already sets
async function writeProjectLearning(root: string, enabled: boolean, autoPromote?: boolean): Promise<string> {
// altimate_change end
  // altimate_change start — one discovery for every project-config writer (`learn/project-config.ts`)
  const [{ Instance }, { projectConfigFile }] = await Promise.all([
    import("@/project/instance"), import("../../altimate/learn/project-config"),
  ])
  let { file, text } = await projectConfigFile(root, Instance.directory)
  // altimate_change end
  const errors: ParseError[] = []
  const config = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || !config || typeof config !== "object" || Array.isArray(config))
    throw new Error(`Cannot update ${file}: expected a JSON configuration object.`)
  const indent = /^([ \t]+)"/m.exec(text)?.[1]
  const formattingOptions = {
    insertSpaces: !indent?.includes("\t"),
    tabSize: indent?.length ?? 2,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  }
  // Like the MCP config writer, patch JSONC without expanding variables or rewriting other keys.
  for (const key of ["capture", "auto_reflect"])
    text = applyEdits(text, modify(text, ["learn", key], enabled, { formattingOptions }))
  // altimate_change start — automatic promotion is a separate opt-in; disable turns it off where it is set
  if (autoPromote === true || (autoPromote === false && config.learn?.auto_promote !== undefined))
    text = applyEdits(text, modify(text, ["learn", "auto_promote"], autoPromote, { formattingOptions }))
  // altimate_change end
  // altimate_change start — preserve regular config permissions without following linked targets or ancestors
  await SafeFS.mkdir(root, path.dirname(file), root)
  await SafeFS.assertSafePath(root, file, root)
  const mode = await fs.lstat(file).then((stat) => stat.mode & 0o777).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return 0o600
    throw error
  })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await SafeFS.open(root, temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode, root)
    try {
      await handle.writeFile(text)
      await handle.chmod(mode)
    } finally {
      await handle.close()
    }
    await SafeFS.rename(root, temporary, file, root)
  } finally {
    await SafeFS.remove(root, temporary, root)
  }
  // altimate_change end
  return file
}

// altimate_change start — explain effective capture overrides after project opt-in
async function captureOverrideHint(): Promise<string> {
  const value = process.env.ALTIMATE_LEARN_CAPTURE
  if (value === "0" || value?.toLowerCase() === "false")
    return `ALTIMATE_LEARN_CAPTURE=${value} overrides config. Unset it or set ALTIMATE_LEARN_CAPTURE=1.`
  if (Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
    const source = process.env.ALTIMATE_CLI_DISABLE_PROJECT_CONFIG ? "ALTIMATE_CLI_DISABLE_PROJECT_CONFIG" : "OPENCODE_DISABLE_PROJECT_CONFIG"
    return `Project config loading is disabled by ${source}. Unset it and run \`altimate-code learn enable\` again.`
  }
  const [{ Config }, { ConfigManaged }, { env }] = await Promise.all([
    import("@/config/config"), import("@/config/managed"), import("@opencode-ai/core/flag/flag"),
  ])
  const names = ["altimate-code.json", "altimate-code.jsonc", "opencode.json", "opencode.jsonc"]
  const directories = (await Config.directories()).filter((dir) =>
    dir.endsWith(".altimate-code") || dir.endsWith(".opencode") || dir === Flag.OPENCODE_CONFIG_DIR)
  const sources: { source: string; text?: string }[] = directories.flatMap((dir) => names.map((name) => ({ source: path.join(dir, name) })))
  // Match Config's order: directories, inline config, then managed settings.
  const inline = env("OPENCODE_CONFIG_CONTENT")
  if (inline) sources.push({ source: process.env.ALTIMATE_CLI_CONFIG_CONTENT ? "ALTIMATE_CLI_CONFIG_CONTENT" : "OPENCODE_CONFIG_CONTENT", text: inline })
  sources.push(...names.map((name) => ({ source: path.join(ConfigManaged.managedConfigDir(), name) })))
  const managed = await ConfigManaged.readManagedPreferences()
  if (managed) sources.push(managed)
  for (const { source, text } of sources.reverse()) {
    const content = text ?? await fs.readFile(source, "utf8").catch(() => "")
    const capture = parse(content)?.learn?.capture
    if (capture === false)
      return `learn.capture=false is set in ${source}. Set learn.capture=true there or remove that override.`
    if (capture === true) break
  }
  return "A higher-precedence configuration overrides the project setting. Set learn.capture=true in that configuration, or set ALTIMATE_LEARN_CAPTURE=1 for this process."
}
// altimate_change end

const EnableCommand = effectCmd({
  command: "enable",
  describe: "enable learning capture and automatic reflection for this project",
  // altimate_change start — opt-in automatic promotion
  builder: (yargs: Argv) =>
    yargs.option("auto-promote", {
      type: "boolean",
      describe: "also promote automatically reflected candidates without review when every safety gate passes (undo with `learn rollback`)",
    }),
  handler: Effect.fn("Cli.learn.enable")(function* (args) {
    yield* run("", async () => {
      const root = await projectRoot()
      const requested = args["auto-promote"] as boolean | undefined
      const file = await writeProjectLearning(root, true, requested)
      // altimate_change end
      // altimate_change start — explicit capture opt-in checks effective config and preserves the learning kill switch
      try {
        const { dismissNudge } = await import("../../altimate/learn/nudge-state")
        await dismissNudge()
      } catch (error) {
        log.warn("Failed to dismiss learning nudge", { error: errText(error) })
      }
      const { Config } = await import("@/config/config")
      await Config.invalidate()
      const learn = (await Config.get()).learn
      if (!learnEnabled(learn)) {
        out("Project capture settings written: learn.capture=true, learn.auto_reflect=true.")
        out(LEARN_DISABLED_HINT)
      } else if (!captureEnabled(learn)) {
        const hint = await captureOverrideHint().catch((error) => {
          log.warn("Failed to identify learning config override", { error: errText(error) })
          return "Set learn.capture=true in the overriding config, or set ALTIMATE_LEARN_CAPTURE=1 for this process."
        })
        throw new Error(`Wrote project config: ${file}, but capture remains off (effective learn.capture=false). ${hint}`)
      } else {
        // Only once it worked: a failed enable must not also delete the person's `/rules` choice.
        await clearPersonalLearning(root)
        out(`Project learning enabled: learn.capture=true, learn.auto_reflect=${autoReflectEnabled(learn)}.`)
      }
      // altimate_change end
      out(`Project config: ${file}`)
      out(`Local data: ${Store.paths(root, Playbook.DEFAULT_NAME).learnDir}`)
      // altimate_change start — report the effective automatic promotion setting
      if (autoPromoteEnabled(learn)) {
        out("Automatic promotion: on. Candidates that pass every safety gate go live without review; others stay staged.")
        out("Check with `altimate-code learn status`; undo the last promotion with `altimate-code learn rollback`.")
      } else {
        if (requested && learnEnabled(learn))
          out("Automatic promotion stays off: it needs learn.capture and learn.auto_reflect, and ALTIMATE_LEARN_AUTO_PROMOTE overrides config.")
        out("Automatic reflection stages candidates; review with `altimate-code learn show`, then `learn promote`.")
      }
      // altimate_change end
      if (process.stdin.isTTY && process.stdout.isTTY) {
        out("Next steps:")
        out("  altimate-code learn bootstrap")
        out("  altimate-code learn import-reviews")
      }
    })
  }),
})

const DisableCommand = effectCmd({
  command: "disable",
  describe: "disable learning capture and automatic reflection for this project",
  handler: Effect.fn("Cli.learn.disable")(function* () {
    yield* run("", async () => {
      // altimate_change start — disable also turns automatic promotion off
      const root = await projectRoot()
      const file = await writeProjectLearning(root, false, false)
      // altimate_change end
      // altimate_change start — verify effective settings before reporting learning disabled
      const { Config } = await import("@/config/config")
      await Config.invalidate()
      const learn = (await Config.get()).learn
      const capture = captureEnabled(learn)
      const automatic = autoReflectEnabled(learn)
      if (capture || automatic) {
        const overrides = [
          ["ALTIMATE_LEARN_CAPTURE", capture],
          ["ALTIMATE_LEARN_AUTO", automatic],
        ] as const
        const hints = overrides.filter(([key, active]) => active && /^(1|true)$/i.test(process.env[key] ?? ""))
          .map(([key]) => `Unset ${key} or set ${key}=0.`)
        if (!hints.length || !/^(1|true)$/i.test(process.env.ALTIMATE_LEARN_CAPTURE ?? ""))
          hints.push("Set learn.capture=false in the higher-precedence configuration that keeps capture on.")
        throw new Error(`Wrote project config: ${file}, but learning remains active (effective learn.capture=${capture}, learn.auto_reflect=${automatic}). ${hints.join(" ")}`)
      }
      // altimate_change end
      // Only once it worked: a failed disable must not also delete the person's `/rules` choice.
      await clearPersonalLearning(root)
      out("Project learning disabled: learn.capture=false, learn.auto_reflect=false.")
      out(`Project config: ${file}`)
    })
  }),
})

const NudgeCommand = cmd({
  command: "nudge",
  describe: "manage the learning reminder",
  builder: (yargs: Argv) =>
    yargs.command(effectCmd({
      command: "off",
      describe: "don't show the learning reminder again in any project",
      handler: Effect.fn("Cli.learn.nudge.off")(function* () {
        yield* run("", async () => {
          const { dismissNudge } = await import("../../altimate/learn/nudge-state")
          await dismissNudge()
          out("Learning reminders permanently dismissed for all projects.")
        })
      }),
    })).demandCommand(),
  async handler() {},
})

const StatusCommand = effectCmd({
  command: "status",
  describe: "show learning settings, rule counts, signals and reflection status",
  builder: (yargs: Argv) => nameOption(yargs).option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.status")(function* (args) {
    yield* run("", async () => {
      const root = await projectRoot()
      const name = args.name as string
      const { Config } = await import("@/config/config")
      const { readScheduleState, resolveRecoveryLimits } = await import("../../altimate/learn/schedule-state")
      const learn = (await Config.get()).learn
      const status = await Store.transaction(root, async () => {
        const signals = await Signals.listSignals(root, {}, name)
        const state = await readScheduleState(root, name)
        let lastReflection = state.lastReflection
        // Manual reflections and earlier versions record successful results in the history.
        const history = await fs.readFile(Store.paths(root, name).history, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return ""
          throw error
        })
        // altimate_change start — summarize malformed history entries once per status command
        let skipped = 0
        // altimate_change end
        for (const line of history.trim().split("\n").reverse()) {
          if (!line) continue
          // altimate_change start — tolerate interrupted or corrupt history writes
          let entry: Store.HistoryEntry | null
          try {
            entry = JSON.parse(line)
          } catch {
            skipped++
            continue
          }
          if (entry?.action !== "reflect" || !entry.ts) continue
          // altimate_change end
          if (!lastReflection || Date.parse(entry.ts) > Date.parse(lastReflection.at)) lastReflection = {
            at: entry.ts,
            sessionID: entry.session ?? "external",
            result: "success",
            // altimate_change start — a proposal settled by the follow-up call is not a rejection
            summary: `${entry.applied?.length ?? 0} applied, ${Array.isArray(entry.rejected) ? entry.rejected.filter((r) => !r?.reason?.startsWith(REPAIRED_PREFIX)).length : 0} rejected`,
            // altimate_change end
            usage: entry.usage,
          }
          break
        }
        // altimate_change start — avoid flooding logs after a torn history write
        if (skipped) log.warn("Skipping malformed learning history entries", { skipped })
        // altimate_change end
        const sessions = Signals.pendingSessions(signals)
        const approved = await Store.loadApproved(root, name)
        // altimate_change start — automatic promotion state; a malformed file is reported, not fatal
        let autoState: AutoPromoteState | undefined
        let autoStateError: string | undefined
        try {
          autoState = await readAutoPromoteState(root, name)
        } catch (error) {
          autoStateError = errText(error)
        }
        // altimate_change end
        return {
          name,
          // altimate_change start — expose the effective learning kill switch and re-enable guidance
          enabled: learnEnabled(learn),
          ...(!learnEnabled(learn) ? { note: LEARN_DISABLED_HINT } : {}),
          // altimate_change end
          capture: captureEnabled(learn),
          auto_reflect: autoReflectEnabled(learn),
          // altimate_change start — automatic promotion status
          auto_promote: autoPromoteEnabled(learn),
          // Rate-limit reservations whose publish was never confirmed are not promotions.
          last_auto_promotion: (autoState && lastCompletedPromotion(autoState)) ?? null,
          last_held_back: autoState?.lastHeldBack ?? null,
          auto_promoted: autoState ? [...autoPromotedIds(autoState, approved)] : [],
          ...(autoStateError ? { auto_promote_error: autoStateError } : {}),
          // altimate_change end
          file_hook: fileHookEnabled(learn),
          data: Store.paths(root, name).learnDir,
          approved: approved.length,
          pinned: approved.filter((lesson) => lesson.pinned).map((lesson) => lesson.id),
          candidate: (await Store.loadCandidateLessons(root, name))?.length ?? 0,
          retired: (await Store.loadRetired(root, name)).length,
          open_signals: signals.length,
          pending_recoveries: sessions.length,
          pending_replacements: (await Store.readPendingReplacements(root, name)).length,
          backoff_sessions: sessions.filter((session) => (state.recoveries[session]?.retryAt ?? 0) > Date.now()).length,
          last_reflection: lastReflection ?? null,
          // altimate_change start — include automatic promotion limits
          limits: { ...resolveLimits(learn), max_stored: learnMaxStored(learn?.max_stored), ...resolveRecoveryLimits(learn), ...resolveAutoPromoteLimits(learn) },
          // altimate_change end
        }
      }).then(async (base) => ({
        ...base,
        // Read-only and advisory: runs after the lock is released; its failure must not hide the rest of the status.
        ...await analyzeRecurrence(root, { name }).then((recurrence) => ({ recurrence }), (error) => ({ recurrence_error: error instanceof Error ? error.message : String(error) })),
        // altimate_change start — workspace rules (local state only), with the learn config the service enforces
        rules: await Promise.all([import("../../altimate/rules/summary"), import("../../altimate/rules/service")])
          .then(async ([{ RulesSummary }, { RulesService }]) => {
            // The session directory names the workspace link the review notices belong to (a subdirectory may differ
            // from the root).
            const directory = (await import("@/project/instance")).Instance.directory
            return RulesSummary.summary(root, await RulesService.effectiveLearn(learn, root, directory), process.env, directory)
          }),
        // altimate_change end
      }))
      if (args.json) return out(JSON.stringify(status, null, 2))
      out(`Learning enabled: ${status.enabled ? "yes" : "no"}`)
      // altimate_change start — surface the learning kill switch in human-readable status
      if (status.note) out(status.note)
      // altimate_change end
      // One line for learning from sessions, effective value and who decided it (your setting, the linked
      // workspace's "Learn from sessions", or the default); the JSON keeps `capture` (your setting) too.
      const source = { organization: "organization policy", you: "your setting", workspace: "workspace setting", default: "default" }[status.rules.learning_source]
      out(`Learning from sessions: ${status.rules.learning ? "on" : "off"} (${source}); automatic reflection: ${status.auto_reflect ? "on" : "off"}`)
      // altimate_change start — automatic promotion status
      out(`Automatic promotion: ${status.auto_promote ? "on" : "off"}`)
      if (status.auto_promote_error) out(`Automatic promotion state unreadable: ${status.auto_promote_error}`)
      const promotion = status.last_auto_promotion
      out(promotion
        ? `Last auto-promotion: ${promotion.at} - ${[promotion.lessons.join(", "), promotion.removed?.length ? `removed ${promotion.removed.join(", ")}` : ""].filter(Boolean).join("; ") || "no rule ids"}${promotion.archived ? `; previous rules archived as v${promotion.archived}` : ""}`
        : "Last auto-promotion: never")
      if (status.last_held_back) out(`Last held back: ${status.last_held_back.at} - ${status.last_held_back.reason}`)
      // altimate_change end
      out(`File hook: ${status.file_hook ? "on" : "off"}`)
      out(`Local data: ${status.data}`)
      out(`Rules: ${status.approved} approved, ${status.candidate} candidate, ${status.retired} retired`)
      out(`Pinned rules: ${status.pinned.length}${status.pinned.length ? ` (${status.pinned.join(", ")})` : ""}`)
      out(`Open signals: ${status.open_signals}`)
      out("recurrence" in status ? formatRecurrence(status.recurrence) : `Recurrence unavailable: ${status.recurrence_error}`)
      out(`Pending recoveries: ${status.pending_recoveries} session(s); ${status.backoff_sessions} in backoff`)
      out(`Pending replacements: ${status.pending_replacements}`)
      out(status.last_reflection
        ? `Last reflection: ${status.last_reflection.at} - ${status.last_reflection.result}: ${status.last_reflection.summary}`
        : "Last reflection: never")
      out(`Limits: ${Object.entries(status.limits).map(([key, value]) => `${key}=${value}`).join(", ")}`)
      // altimate_change start — workspace rules
      const rules = status.rules
      if (!rules.linked) {
        // Nothing synced yet: the rules gate says why (not linked, linked by path only, signed out, ...).
        const [{ RulesSync }, { Instance }] = await Promise.all([import("../../altimate/rules/sync"), import("@/project/instance")])
        const gate = await RulesSync.context(Instance.directory, learn).catch(() => undefined)
        out(rulesNotSyncedLine(gate))
      } else {
        const { RulesSummary } = await import("../../altimate/rules/summary")
        out(`Workspace rules: ${printable(rules.workspace?.name ?? "workspace")} — ${RulesSummary.sidebarLine(rules)}${rules.pulled_at ? `; last sync ${rules.pulled_at}` : ""}${rules.last_error ? `; last error: ${printable(rules.last_error)}` : ""}`)
        if (rules.last_check) out(`Last proposal check: ${rules.last_check.at} — ${printable(rules.last_check.outcome)}`)
        for (const notice of rules.notices.slice(0, 5)) out(noticeLine(notice))
      }
      // altimate_change end
    })
  }),
})

// altimate_change start — workspace rules: send queued proposals, pull approved rules, report usage
/** The `learn status` rules line before any sync, from the rules gate. Undefined: the gate could not be read. */
export function rulesNotSyncedLine(gate: RulesSyncContext | undefined): string {
  if (!gate) return "Workspace rules: not synced yet (run `altimate-code learn sync`)"
  if (gate.status === "ready") return "Workspace rules: linked, not synced yet (run `altimate-code learn sync`)"
  if (gate.status === "skipped" && gate.code === "not_linked") return "Workspace rules: not linked (run `altimate-code link`)"
  return `Workspace rules: off — ${printable(gate.reason)}`
}

function noticeLine(notice: { status: string; text: string; reviewer?: string; reason?: string }) {
  const status = notice.status === "active" ? "approved" : printable(notice.status)
  return `  ${status}${notice.reviewer ? ` by ${printable(notice.reviewer)}` : ""}: "${printable(notice.text)}"${notice.reason ? ` — ${printable(notice.reason)}` : ""}`
}

const SyncCommand = effectCmd({
  command: "sync",
  describe: "sync workspace rules now: send queued proposals and pull the approved rules",
  builder: (yargs: Argv) => yargs.option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.sync")(function* (args) {
    yield* run("", async () => {
      const root = await projectRoot()
      const { Config } = await import("@/config/config")
      const { RulesSync } = await import("../../altimate/rules/sync")
      const { Instance } = await import("@/project/instance")
      const report = await RulesSync.runFresh(root, Instance.directory, (await Config.get()).learn, "cli")
      if (args.json) {
        out(JSON.stringify(RulesSync.publicReport(report), null, 2))
        // Same exit status as the text mode: a failed pull, or proposals kept back, is a failed sync.
        if (report.context.status === "ready" && (!report.pull?.ok || report.push?.error)) process.exitCode = 1
        return
      }
      if (report.context.status !== "ready") return out(`Rules sync skipped: ${printable(report.context.reason)}.`)
      for (const sent of report.push?.sent ?? []) out(`Sent "${printable(sent.text)}": ${printable(sent.error ?? sent.status)}`)
      if (report.push?.error) {
        out(`Proposals not sent (kept queued): ${printable(report.push.error)}`)
        process.exitCode = 1
      }
      if (report.push?.approval_error) out(`Approve now not done yet: ${printable(report.push.approval_error)}`)
      if (!report.pull?.ok) throw new Error(`Rules pull failed: ${printable(report.pull?.error ?? "unknown error")}`)
      out(`Synced: ${report.pull.rules} team ${report.pull.rules === 1 ? "rule" : "rules"}, ${report.pull.pending} pending review.`)
      for (const notice of report.pull.notices) out(noticeLine(notice))
      if (report.usage?.error) out(`Usage not reported: ${printable(report.usage.error)}`)
    })
  }),
})
// altimate_change end

// altimate_change start — workspace rules outside a client that shows cards: team rules for a host agent's session, its
// corrections, the after-turn check, and the proposals waiting for an answer (the Claude Code and Codex plugins)
/**
 * Run `fn` in this directory's project without the instance bootstrap (plugins, LSP, capture, the scheduler, the rules
 * service's own sync): these commands run from the plugins' hooks on every session start, prompt and turn, and a
 * bootstrap would start a sync the process exits under.
 */
async function inProject<A>(fn: () => Promise<A>): Promise<A> {
  const { Instance } = await import("@/project/instance")
  return Instance.provide({ directory: process.cwd(), fn })
}

/** The project's real root, its directory and the learn config the rules service would use. */
async function rulesProject() {
  const [{ Config }, { Instance }, { RulesService }] = await Promise.all([
    import("@/config/config"), import("@/project/instance"), import("../../altimate/rules/service"),
  ])
  const raw = await projectRoot()
  const root = await fs.realpath(raw).catch(() => raw)
  const learn = await RulesService.effectiveLearn((await Config.get()).learn, root, Instance.directory)
  return { root, directory: Instance.directory, learn: learn as typeof learn & { model?: string } }
}

const RulesCommand = effectCmd({
  instance: false,
  command: "rules",
  describe: "show the workspace's approved team rules for this repository (with --session: record them as shown to a host agent's session)",
  builder: (yargs: Argv) =>
    yargs
      .option("session", { type: "string", describe: "a host agent's session id (claude:<id>, codex:<id>) the rules are given to" })
      .option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.rules")(function* (args) {
    if (args.session !== undefined && !Signals.isHostSession(args.session as string))
      return yield* fail("--session takes a host agent's session id: claude:<id> or codex:<id>.")
    yield* run("", () => inProject(async () => {
      const { RulesHost } = await import("../../altimate/rules/host")
      const start = await RulesHost.start({ ...(await rulesProject()), session: args.session as string | undefined })
      // `context` is printable already, line breaks kept: it is the block a host agent reads.
      if (args.json) return out(JSON.stringify({ ...printableDeep(start), context: RulesHost.context(start) }, null, 2))
      out(RulesHost.context(start) || "No team rules apply here (learning or workspaces are off, signed out, or this project is not linked).")
    }))
  }),
})

const CheckCommand = effectCmd({
  instance: false,
  command: "check",
  describe: "check a host agent's session for corrections that make a proposed rule (one model call per check round)",
  builder: (yargs: Argv) =>
    yargs
      .option("session", { type: "string", demandOption: true, describe: "the session whose new corrections are checked" })
      .option("transcript", { type: "string", describe: "the host's transcript file (JSON lines), read for context" })
      .option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.check")(function* (args) {
    // An altimate-code session is checked after each of its turns by the session server itself.
    if (!Signals.isHostSession(args.session as string))
      return yield* fail("--session takes a host agent's session id: claude:<id> or codex:<id>.")
    yield* run("", () => inProject(async () => {
      const { RulesHost } = await import("../../altimate/rules/host")
      const project = await rulesProject()
      const outcome = await RulesHost.check({ ...project, session: args.session as string, transcript: args.transcript as string | undefined })
      const { RuleProposal } = await import("../../altimate/rules/proposal")
      const waiting = (await RuleProposal.storedFor(project.root)).length
      if (args.json) return out(JSON.stringify(printableDeep({ outcome, proposals: waiting }), null, 2))
      out(`Check: ${printable(outcome)}.`)
      if (waiting) out(`${waiting} proposed ${waiting === 1 ? "rule is" : "rules are"} waiting: \`altimate learn proposals\`.`)
    }))
  }),
})

const REPLY_FLAGS = {
  send: "send",
  approve: "approve",
  "approve-anyway": "approve_anyway",
  dismiss: "dismiss",
  memory: "save_memory",
  local: "save_local",
} as const

const ProposalsReplyCommand = effectCmd({
  instance: false,
  command: "reply <id>",
  describe: "answer a proposed rule",
  builder: (yargs: Argv) =>
    yargs
      .positional("id", { type: "string", demandOption: true })
      .option("send", { type: "boolean", describe: "send it for review by the workspace owner or an admin" })
      .option("approve", { type: "boolean", describe: "approve it now (workspace owner or an admin)" })
      .option("approve-anyway", { type: "boolean", describe: "approve a rule flagged as weakening verification" })
      .option("edit", { type: "string", describe: "change the wording (it stays open)" })
      .option("dismiss", { type: "boolean", describe: "not a rule: don't propose this topic again for 30 days" })
      .option("memory", { type: "boolean", describe: "save it as a memory instead" })
      .option("local", { type: "boolean", describe: "save it as a rule for this project only (not linked)" })
      .option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.proposals.reply")(function* (args) {
    const chosen = (Object.keys(REPLY_FLAGS) as (keyof typeof REPLY_FLAGS)[]).filter((flag) => args[flag] === true)
    const edit = args.edit as string | undefined
    if (chosen.length + (edit === undefined ? 0 : 1) !== 1)
      return yield* fail("Pass exactly one of --send, --approve, --approve-anyway, --edit <text>, --dismiss, --memory or --local.")
    yield* run("", () => inProject(async () => {
      const { RuleProposal } = await import("../../altimate/rules/proposal")
      const project = await rulesProject()
      const result = await RuleProposal.replyStored(
        { ...project, id: args.id as string },
        edit === undefined ? { action: REPLY_FLAGS[chosen[0]] } : { action: "edit", text: edit },
      )
      if (!result.ok) process.exitCode = 1
      if (args.json) return out(JSON.stringify(printableDeep(result), null, 2))
      out(printable(result.ok ? result.message : result.error))
    }))
  }),
})

const ProposalsCommand = effectCmd({
  instance: false,
  command: "proposals",
  describe: "list proposed rules waiting for your answer, the team rules and your proposals' review status",
  builder: (yargs: Argv) =>
    yargs
      .command(ProposalsReplyCommand)
      .option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.proposals")(function* (args) {
    yield* run("", () => inProject(async () => {
      const [{ RuleProposal }, { RulesSummary }, { RulesStore }] = await Promise.all([
        import("../../altimate/rules/proposal"), import("../../altimate/rules/summary"), import("../../altimate/rules/store"),
      ])
      const { root } = await rulesProject()
      const [proposals, rows, state] = await Promise.all([
        RuleProposal.storedFor(root), Promise.all([RulesSummary.rows(root, "active"), RulesSummary.rows(root, "mine")]), RulesStore.read(root),
      ])
      // Team rules and review history only for the account they were pulled for: signed out or signed in as someone
      // else, they stay on disk unshown.
      const verified = await RulesStore.verified(state)
      const [active, mine] = verified ? rows : [[], []]
      if (!verified) state.workspace = undefined
      if (args.json) return out(JSON.stringify(printableDeep({ workspace: state.workspace ?? null, proposals, team_rules: active, mine }), null, 2))
      if (!proposals.length) out("No proposed rules are waiting.")
      for (const card of proposals) {
        out(`${card.id}  ${card.change}${card.choose ? " (memory or team rule?)" : ""}: ${printable(card.text)}`)
        if (card.replaces) out(`  replaces: ${printable(card.replaces.text)}`)
        if (card.why) out(`  why: ${printable(card.why)}`)
        if (card.weakens_verification) out(`  warning: this rule ${printable(card.weakens_verification)}`)
        out(`  answer: ${card.actions.map((action) => answerFlag(card, action)).join(" ")}`)
      }
      if (state.workspace) out(`Team rules in ${printable(state.workspace.name)}: ${active.length}`)
      for (const row of mine.slice(0, 10))
        out(`  yours, ${printable(row.status)}: "${printable(row.text)}"${row.reason ? ` — ${printable(row.reason)}` : ""}`)
    }))
  }),
})

/** The `learn proposals reply` flag for `action` on `card`. A flagged rule is approved with `--approve-anyway`: a plain
 * `--approve` is refused. */
function answerFlag(card: { weakens_verification?: string }, action: string): string {
  if (action === "save_memory") return "--memory"
  if (action === "save_local") return "--local"
  if (action === "edit") return '--edit "<new wording>"'
  if (action === "approve" && card.weakens_verification) return "--approve-anyway"
  return `--${action}`
}

/** The most a hook waits for its input, and the most it reads: a host hands a small JSON object and closes stdin. */
const HOOK_INPUT_MS = 2_000
const HOOK_INPUT_MAX_BYTES = 1024 * 1024

/** The host's hook input, or `{}` when none arrives in time, it is too large, or it is not JSON. */
async function readHookInput(): Promise<import("../../altimate/rules/host").HookInput> {
  const reader = Bun.stdin.stream().getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), HOOK_INPUT_MS)))
  try {
    while (true) {
      const next = await Promise.race([reader.read(), timeout])
      if (next === "timeout" || next.done) break
      size += next.value.byteLength
      if (size > HOOK_INPUT_MAX_BYTES) return {}
      chunks.push(next.value)
    }
  } finally {
    clearTimeout(timer)
    // A read still pending after the timeout is abandoned with the reader.
    await reader.cancel().catch(() => {})
  }
  const parsed = (() => {
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
    } catch {
      return {}
    }
  })()
  return typeof parsed === "object" && parsed !== null ? parsed : {}
}

/** Output for a host hook: only for session start (context for the host agent), in the shape both hosts read. */
const HookCommand = effectCmd({
  instance: false,
  command: "hook <event>",
  describe: "run a Claude Code or Codex plugin hook; reads the host's hook input on stdin and never fails the host",
  builder: (yargs: Argv) =>
    yargs
      .positional("event", { type: "string", choices: ["session-start", "user-prompt-submit", "stop"], demandOption: true })
      .option("host", { type: "string", choices: ["claude", "codex"], default: "claude", describe: "the host agent" }),
  handler: Effect.fn("Cli.learn.hook")(function* (args) {
    yield* Effect.promise(() => inProject(async () => {
      try {
        // The session start deadline counts from here: the hook's timeout includes the wait for its input.
        const began = Date.now()
        const { RulesHost } = await import("../../altimate/rules/host")
        const input = await readHookInput()
        if (typeof input.session_id !== "string" || !input.session_id) return
        const session = RulesHost.hostSession(args.host as "claude" | "codex", input.session_id)
        const project = await rulesProject()
        if (args.event === "session-start") {
          const deadlineMs = Math.max(0, RulesHost.START_DEADLINE_MS - (Date.now() - began))
          const context = RulesHost.context(await RulesHost.start({ ...project, session, deadlineMs }))
          if (context) out(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }))
        } else if (args.event === "user-prompt-submit") {
          if (typeof input.prompt === "string" && input.prompt.trim())
            await RulesHost.recordCorrection({ ...project, session, text: input.prompt })
        } else {
          await RulesHost.check({ ...project, session, ...(typeof input.transcript_path === "string" ? { transcript: input.transcript_path } : {}) })
        }
      } catch (error) {
        // The host's session must never fail because of this hook: logged, nothing printed.
        log.warn("learn hook failed", { event: args.event, error: errText(error) })
      }
    }).catch((error) => log.warn("learn hook failed", { event: args.event, error: errText(error) })))
    // Work past the session start's deadline may still run: no learn lock is left held by the exit, and the telemetry
    // flush is bounded, so the hook ends within the host's timeout.
    yield* Effect.promise(async () => {
      const [{ closeLearnLocks }, { RulesHost }, { Telemetry }] = await Promise.all([
        import("../../altimate/learn/lock"), import("../../altimate/rules/host"), import("../../altimate/telemetry"),
      ])
      await closeLearnLocks(RulesHost.HOOK_EXIT_LOCKS_MS)
      await Telemetry.shutdown({ timeoutMs: RulesHost.HOOK_EXIT_TELEMETRY_MS }).catch(() => {})
      process.exit(0)
    })
  }),
})
// altimate_change end

// altimate_change start — workspace rules: rules staged from history go to the owner's review only with consent
/**
 * In a linked project, list what this run staged and ask before sending it to the named workspace's review queue
 * (default no). Without a terminal it needs `--send-for-review`. Declined or skipped rules stay local candidates.
 */
async function offerStagedForReview(input: { name: string; origin: "bootstrap" | "import_reviews"; before: Set<string> | undefined; send: boolean }) {
  const [{ Config }, { Instance }, { RulesFromHistory }] = await Promise.all([
    import("@/config/config"),
    import("@/project/instance"),
    import("../../altimate/rules/from-history"),
  ])
  const root = await projectRoot()
  const { RulesService } = await import("../../altimate/rules/service")
  const learn = await RulesService.effectiveLearn((await Config.get()).learn, root, Instance.directory)
  const staged = await RulesFromHistory.stagedRules({ root, name: input.name, origin: input.origin, before: input.before, learn })
  if (!staged) return
  // Model-written rules from past sessions or reviews, and server-supplied names: shown inert.
  for (const invalid of staged.invalid) out(`Kept local (not a valid rule: ${printable(invalid.reason)}): ${printable(invalid.text)}`)
  if (!staged.items.length) return
  const owner = printable(staged.workspace.owner)
  const name = printable(staged.workspace.name)
  out(`Staged ${staged.items.length} ${staged.items.length === 1 ? "rule" : "rules"} that can go for review in ${name} (${owner} or an admin decides):`)
  for (const item of staged.items) out(`  - ${printable(item.text)}`)
  let send = input.send
  if (!send && process.stdin.isTTY && process.stdout.isTTY)
    send = (await prompts.confirm({ message: `Send ${staged.items.length === 1 ? "this rule" : `these ${staged.items.length} rules`} for review in ${name}?`, initialValue: false })) === true
  if (!send) {
    out("Not sent; they stay local candidates for this project only (`learn show`, `learn promote`).")
    return
  }
  const result = await RulesFromHistory.sendStaged({
    root, directory: Instance.directory, learn, name: input.name, staged, before: input.before,
  })
  out(printable(result.message))
}
// altimate_change end

const BootstrapCommand = effectCmd({
  command: "bootstrap",
  describe: "seed candidate rules from this project's past sessions",
  builder: (yargs: Argv) => nameOption(yargs)
    .option("since", { type: "string", default: "30d", describe: "session creation boundary: duration (30d, 24h, 4w) or ISO date" })
    .option("limit", { type: "number", default: DEFAULT_BOOTSTRAP_LIMIT, describe: "maximum root sessions to inspect" })
    .option("model", { type: "string", alias: ["m"], describe: "chosen provider/model (default: learn.model, then the configured default model)" })
    .option("yes", { type: "boolean", default: false, describe: "confirm sending the displayed scope; required outside a TTY" })
    .option("dry-run", { type: "boolean", default: false, describe: "print scope and redacted signals; send nothing and leave bootstrap state unchanged" })
    // altimate_change start — workspace rules
    .option("send-for-review", { type: "boolean", default: false, describe: "in a project linked to a workspace, send the staged rules for review by the workspace owner or an admin without asking (--yes does not imply it)" })
    // altimate_change end
    .option("max-reflections", { type: "number", default: DEFAULT_MAX_REFLECTIONS, describe: "maximum reflection batches; 0 imports signals only" })
    .option("max-seconds", { type: "number", default: DEFAULT_MAX_SECONDS, describe: "total time budget after confirmation, in seconds" })
    .epilog("Bootstrap sends redacted excerpts of past sessions to the chosen model. Review the scope before confirming. Rules are candidates only: learn show, then learn promote; in a project linked to a workspace they can be sent to the workspace workspace owner's or an admin's review (you are asked; --send-for-review skips the question). Rerun to finish pending reflections and continue the history cursor."),
  handler: Effect.fn("Cli.learn.bootstrap")(function* (args) {
    // altimate_change start — workspace rules: the candidate before this run, so only what it stages is sent
    const staged = args["dry-run"] ? undefined : yield* run("", async () =>
      (await import("../../altimate/rules/from-history")).RulesFromHistory.candidateTexts(await projectRoot(), args.name as string))
    // altimate_change end
    const result = yield* run("", async () => {
      const [{ Config }, { Provider }, { Instance }, { InstanceRef }, { AppRuntime }] = await Promise.all([
        import("@/config/config"), import("@/provider/provider"), import("@/project/instance"),
        import("@/effect/instance-ref"), import("@/effect/app-runtime"),
      ])
      const config = await Config.get()
      const context = Instance.current
      const modelArg = args.model || learnModel(config.learn?.model)
      if (modelArg && !/^[^/\s]+\/\S+$/.test(modelArg)) throw new Error("Invalid model (expected provider/model).")
      return bootstrap({
        root: await projectRoot(), projectID: context.project.id, directory: context.directory,
        name: args.name, since: args.since, limit: args.limit, maxReflections: args["max-reflections"],
        maxSeconds: args["max-seconds"], maxStored: learnMaxStored(config.learn?.max_stored),
        yes: args.yes, dryRun: args["dry-run"],
      }, {
        out,
        isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
        confirm: async () => (await prompts.confirm({ message: "Send these redacted past-session excerpts to the displayed model?" })) === true,
        resolveModel: async () => {
          // Freeze one choice for the entire import. Resolving a language/provider client is
          // deferred until after consent and after the Stage 3 signal claim has been acquired.
          const chosen = modelArg ? Provider.parseModel(modelArg) : await Provider.defaultModel()
          const model: BootstrapModel = {
            ...chosen,
            generate: async (abortSignal, onUsage) => {
              const resolved = await Provider.getModel(chosen.providerID, chosen.modelID)
              model.cost = resolved.cost
              return AppRuntime.runPromise(providerGenerate(chosen, DEFAULT_TIMEOUT_MS, abortSignal, onUsage)
                .pipe(Effect.provideService(InstanceRef, context)))
            },
          }
          return model
        },
      })
    })
    // altimate_change start — linked project: offer what was staged (also after a partial failure, or a rerun
    // would treat it as an earlier candidate and never offer it)
    if (!args["dry-run"]) yield* run("", () =>
      offerStagedForReview({ name: args.name as string, origin: "bootstrap", before: staged, send: args["send-for-review"] === true }))
    // altimate_change end
    if (result?.failures) return yield* fail("Bootstrap reflection failed; signals remain queued. Rerun `learn bootstrap` to continue.")
  }),
})

const ImportReviewsCommand = effectCmd({
  command: "import-reviews",
  describe: "seed candidate rules from human reviews of merged GitHub pull requests",
  builder: (yargs: Argv) => nameOption(yargs)
    .option("repo", { type: "string", describe: "owner/name (default: the project's GitHub or GitHub Enterprise remote)" })
    .option("since", { type: "string", default: "30d", describe: "merge boundary: duration (30d, 24h, 4w) or ISO date" })
    .option("limit", { type: "number", default: 50, describe: "maximum merged pull requests to inspect" })
    .option("include-bots", { type: "boolean", default: false, describe: "include bot authors, overriding all bot filters" })
    .option("any-author", { type: "boolean", default: false, describe: "include reviewers who are not owners, members or collaborators of the repository" })
    // altimate_change start — accept repeated bot flags as well as comma lists
    .option("bots", { type: "string", array: true, describe: "additional bot logins to exclude; repeat or comma-separate (also: learn.review_bots)" })
    // altimate_change end
    .option("model", { type: "string", alias: ["m"], describe: "chosen provider/model (default: learn.model, then the configured default model)" })
    .option("yes", { type: "boolean", default: false, describe: "confirm sending the displayed scope; required outside a TTY" })
    .option("dry-run", { type: "boolean", default: false, describe: "fetch and print redacted review comments; send nothing and leave import state unchanged" })
    // altimate_change start — workspace rules
    .option("send-for-review", { type: "boolean", default: false, describe: "in a project linked to a workspace, send the staged rules for review by the workspace owner or an admin without asking (--yes does not imply it)" })
    // altimate_change end
    .option("max-reflections", { type: "number", default: DEFAULT_MAX_REFLECTIONS, describe: "maximum reflection batches; 0 imports signals only" })
    .epilog("Requires gh installed and authenticated for the repository host. Review import sends redacted review comments to the chosen model after confirmation. Rules are candidates only: learn show, then learn promote; in a project linked to a workspace they can be sent to the workspace workspace owner's or an admin's review (you are asked; --send-for-review skips the question). Rerun to resume a checkpoint or finish pending reflections."),
  handler: Effect.fn("Cli.learn.importReviews")(function* (args) {
    // altimate_change start — workspace rules: the candidate before this run, so only what it stages is sent
    const staged = args["dry-run"] ? undefined : yield* run("", async () =>
      (await import("../../altimate/rules/from-history")).RulesFromHistory.candidateTexts(await projectRoot(), args.name as string))
    // altimate_change end
    const result = yield* run("", async () => {
      const [{ Config }, { Provider }, { Instance }, { InstanceRef }, { AppRuntime }] = await Promise.all([
        import("@/config/config"), import("@/provider/provider"), import("@/project/instance"),
        import("@/effect/instance-ref"), import("@/effect/app-runtime"),
      ])
      const config = await Config.get()
      const context = Instance.current
      const modelArg = args.model || learnModel(config.learn?.model)
      if (modelArg && !/^[^/\s]+\/\S+$/.test(modelArg)) throw new Error("Invalid model (expected provider/model).")
      return importReviews({
        root: await projectRoot(), name: args.name, repo: args.repo, since: args.since, limit: args.limit,
        // altimate_change start — normalize every repeated bot flag's comma list
        includeBots: args["include-bots"], anyAuthor: args["any-author"], bots: args.bots?.flatMap((value) => value.split(",")).map((login) => login.trim()).filter(Boolean),
        // altimate_change end
        reviewBots: config.learn?.review_bots, maxReflections: args["max-reflections"],
        maxStored: learnMaxStored(config.learn?.max_stored), yes: args.yes, dryRun: args["dry-run"],
      }, {
        out,
        isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
        confirm: async () => (await prompts.confirm({ message: "Send these redacted review comments to the displayed model?" })) === true,
        resolveModel: async () => {
          // Select once for the displayed scope; defer provider resolution and generation
          // until confirmation and the Stage 3 signal claim have both succeeded.
          const chosen = modelArg ? Provider.parseModel(modelArg) : await Provider.defaultModel()
          const model: BootstrapModel = {
            ...chosen,
            generate: async (abortSignal, onUsage) => {
              const resolved = await Provider.getModel(chosen.providerID, chosen.modelID)
              model.cost = resolved.cost
              return AppRuntime.runPromise(providerGenerate(chosen, DEFAULT_TIMEOUT_MS, abortSignal, onUsage)
                .pipe(Effect.provideService(InstanceRef, context)))
            },
          }
          return model
        },
      })
    })
    // altimate_change start — linked project: offer what was staged (also after a partial failure)
    if (!args["dry-run"]) yield* run("", () =>
      offerStagedForReview({ name: args.name as string, origin: "import_reviews", before: staged, send: args["send-for-review"] === true }))
    // altimate_change end
    if (result?.failures) return yield* fail("Review reflection failed; signals remain queued. Rerun `learn import-reviews` to continue.")
  }),
})

const ReflectCommand = effectCmd({
  // yargs reads `--feedback -` as an option with no value plus a stray `-` positional; a hidden
  // optional positional absorbs the `-` so `.strict()` still rejects genuinely unknown arguments.
  command: "reflect [stdin]",
  describe: "stage rule edits from a session and external feedback",
  builder: (yargs: Argv) =>
    nameOption(yargs)
      .positional("stdin", { type: "string", hidden: true })
      .option("session", { type: "string", describe: "session id to learn from (without --feedback: from its captured signals)" })
      .option("pending", { type: "boolean", default: false, describe: "reflect on every session that has open captured signals" })
      .option("trajectory", {
        type: "string",
        describe: "trajectory JSON file (`trajectory export`), for a session recorded in another project",
      })
      .option("feedback", { type: "string", describe: "feedback file, or - for stdin" })
      .option("feedback-kind", {
        type: "string",
        choices: FEEDBACK_KINDS,
        default: "user" as FeedbackKind,
        describe: "where the feedback comes from",
      })
      .option("apply-paths", {
        type: "array",
        string: true,
        describe: "path triggers for rules in a new store (no default)",
      })
      .option("model", { type: "string", alias: ["m"], describe: "model to use in the format of provider/model" })
      .option("timeout", {
        type: "number",
        default: DEFAULT_TIMEOUT_MS / 1000,
        describe: "seconds to wait for the model before giving up",
      })
      .option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.reflect")(function* (args) {
    const name = args.name as string
    const feedbackFrom = Store.feedbackSource(args.feedback, [args.stdin])
    const pending = args.pending as boolean
    // Without feedback, a session's own captured signals are the feedback.
    const fromSignals = pending || (!!args.session && !args.trajectory && !feedbackFrom)
    if (pending) {
      if (args.session || args.trajectory || feedbackFrom)
        return yield* fail("--pending reflects on captured signals; do not combine it with --session, --trajectory or --feedback.")
    } else if (!args.session === !args.trajectory) return yield* fail("Pass exactly one of --session or --trajectory.")
    const root = yield* run("", async () => {
      Playbook.validateName(name)
      return projectRoot()
    })
    const timeoutSeconds = args.timeout as number
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return yield* fail("--timeout must be a positive number of seconds.")
    const applyPaths = args["apply-paths"] as string[] | undefined
    const { Config } = yield* Effect.promise(() => import("@/config/config"))
    const config = yield* Effect.promise(() => Config.get())
    const maxStored = yield* run("", async () => learnMaxStored(config.learn?.max_stored))
    const modelArg = (args.model as string | undefined) || learnModel(config.learn?.model)
    const overrideLabel = modelArg ? `${args.model ? "--model" : "model"} ${modelArg}` : undefined

    const resolveGenerate = Effect.fn("Cli.learn.generate")(function* (source: DigestSource) {
      yield* run("", () => prepareReflection(root, name, applyPaths))
      const { Provider } = yield* Effect.promise(() => import("@/provider/provider"))
      const model = yield* run("Invalid model (expected provider/model): ", async () =>
        modelArg ? Provider.parseModel(modelArg) : source.model,
      )
      if (!model) {
        const { FreeTier } = yield* Effect.promise(() => import("../../altimate/free/client"))
        yield* Effect.promise(() => FreeTier.autoRegisterWithin(undefined, () => {}))
      }
      const modelLabel = overrideLabel ?? (model ? `model ${model.providerID}/${model.modelID}` : "the default model")
      const generate = yield* providerGenerate(model, timeoutSeconds * 1000).pipe(
        Effect.catchCause((cause) => fail(`Cannot resolve ${modelLabel}: ${errText(Cause.squash(cause))}`)),
      )
      return { generate: generate as Generate, modelLabel }
    })

    // Prints the human report, or returns the JSON object for the caller to emit.
    const report = (result: Awaited<ReturnType<typeof reflectCore>>, extra: Record<string, unknown> = {}) => {
      const { curated, proposed, flagged } = result
      const summary = summarize(curated)
      if (args.json) {
        return {
          name,
          ...extra,
          summary,
          proposed,
          ...result.usage,
          feedbackFlagged: flagged !== undefined,
          applied: curated.applied,
          rejected: curated.rejected,
          bullets: curated.next.length,
          candidate: curated.applied.length > 0 ? Store.paths(root, name).candidate : null,
        }
      }
      out(summary)
      out(formatUsage(result.usage))
      if (flagged) out(flagged)
      for (const a of curated.applied) out(`  ${describeApplied(a, redactSecrets)}`)
      for (const r of curated.rejected) out(`  ${describeRejected(r, redactSecrets)}`)
      if (curated.applied.length > 0)
        out(`Candidate: ${Store.paths(root, name).candidate}\nReview with \`altimate-code learn show\`, then \`learn promote\`.`)
      return undefined
    }

    if (fromSignals) {
      const all = yield* run("", () => Signals.listSignals(root, { session: args.session as string | undefined }, name))
      const sessions = args.session ? [args.session as string] : Signals.pendingSessions(all)
      if (all.length === 0 || sessions.length === 0) {
        if (args.json) out(JSON.stringify({ name, sessions: [], message: "nothing to learn" }, null, 2))
        else out("No open learning signals; nothing to learn.")
        return
      }
      const { AppRuntime } = yield* Effect.promise(() => import("@/effect/app-runtime"))
      const reports: unknown[] = []
      let failures = 0
      for (const sessionID of sessions) {
        const attempt = yield* Effect.tryPromise({
          try: () =>
            reflectSessionSignals({
              root, name, sessionID, applyPaths, maxStored, modelLabel: overrideLabel,
              getGenerate: async (source) => (await AppRuntime.runPromise(resolveGenerate(source))).generate,
            }),
          catch: (e) => e,
        }).pipe(
          Effect.map((r) => ({ ok: true as const, r })),
          Effect.catch((e) => Effect.succeed({ ok: false as const, e })),
        )
        if (!attempt.ok) {
          failures++
          const message = `Reflection failed for session ${sessionID}: ${errText(attempt.e)}`
          if (args.json) reports.push({ session: sessionID, error: message })
          else process.stderr.write(message + EOL)
          continue
        }
        if (attempt.r.status === "none") continue
        const { result, signals, kind } = attempt.r
        // altimate_change start — committed manual success clears backoff for this named store
        yield* run("Cannot record reflection status: ", () => recordReflection(root, sessionID, "success", summarize(result.curated), name, undefined, result.usage)
          .catch((error) => {
            if (error instanceof SafeFS.UnsafeLearnPathError) throw error
            log.warn("manual reflection status update failed", { error: redactSecrets(errText(error)) })
          }))
        // altimate_change end
        if (!args.json)
          out(`Session ${sessionID}: learned from ${signals.length} signal${signals.length === 1 ? "" : "s"} (feedback kind: ${kind}).`)
        const json = report(result, { session: sessionID, signals: signals.length, feedbackKind: kind })
        if (json) reports.push(json)
      }
      if (args.json) out(JSON.stringify(pending ? reports : (reports[0] ?? null), null, 2))
      if (failures > 0) return yield* fail(`${failures} of ${sessions.length} session(s) failed; their signals stay open.`)
      return
    }

    const feedbackKind = args["feedback-kind"] as FeedbackKind
    if (!feedbackFrom) return yield* fail("Pass --feedback <file> (or `--feedback -` to read stdin).")
    if (feedbackFrom === "stdin") {
      const problem = Store.stdinFeedbackProblem(process.stdin.isTTY)
      if (problem) return yield* fail(problem)
    }
    const feedback = yield* run("Cannot read feedback: ", async () =>
      feedbackFrom === "stdin" ? await Bun.stdin.text() : await fs.readFile(feedbackFrom.file, "utf8"),
    )
    if (!feedback.trim()) return yield* fail("Feedback is empty; nothing to learn from.")

    const source = yield* run("", async (): Promise<DigestSource> => {
      if (args.trajectory) {
        const file = args.trajectory
        const raw = await fs.readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
          throw new Error(`Cannot read trajectory ${file}: ${e.code === "ENOENT" ? "no such file" : e.message}`)
        })
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          throw new Error(`Cannot read trajectory ${file}: not valid JSON (expected the output of \`trajectory export\`).`)
        }
        return sourceFromTrajectory(parsed as Parameters<typeof sourceFromTrajectory>[0])
      }
      return sourceFromSession(args.session as string)
    })

    const { generate, modelLabel } = yield* resolveGenerate(source)
    const result = yield* run("Reflection failed: ", () =>
      reflectCore({
        root,
        name,
        source,
        feedback,
        kind: feedbackKind,
        origin: (args.session as string | undefined) ?? path.resolve(args.trajectory as string),
        session: args.session as string | undefined,
        generate,
        applyPaths,
        maxStored,
        modelLabel,
      }),
    )
    // altimate_change start — direct session feedback also clears committed reflection backoff
    if (args.session)
      yield* run("Cannot record reflection status: ", () => recordReflection(root, args.session as string, "success", summarize(result.curated), name, undefined, result.usage)
        .catch((error) => {
          if (error instanceof SafeFS.UnsafeLearnPathError) throw error
          log.warn("manual reflection status update failed", { error: redactSecrets(errText(error)) })
        }))
    // altimate_change end
    const json = report(result)
    if (json) out(JSON.stringify(json, null, 2))
  }),
})

const SignalsCommand = effectCmd({
  command: "signals",
  describe: "list captured learning signals (open ones; --all includes consumed)",
  builder: (yargs: Argv) =>
    nameOption(yargs)
      .option("session", { type: "string", describe: "only this session" })
      .option("all", { type: "boolean", default: false, describe: "include consumed signals" })
      .option("json", { type: "boolean", default: false, describe: "machine-readable output" }),
  handler: Effect.fn("Cli.learn.signals")(function* (args) {
    yield* run("", async () => {
      const root = await projectRoot()
      const list = await Signals.listSignals(root, { session: args.session as string | undefined, all: args.all as boolean }, args.name as string)
      if (args.json) return out(JSON.stringify(list, null, 2))
      if (list.length === 0) return out(args.all ? "No learning signals." : "No open learning signals.")
      for (const s of list) {
        const text = s.text.replace(/\s+/g, " ").slice(0, 100)
        out(`${s.id}  ${s.status}${s.consumedBy ? `(${s.consumedBy})` : ""}  ${s.kind}  ${s.sessionID}  ${s.at}\n  ${text}`)
      }
    })
  }),
})

const SIGNAL_ADD_KINDS = ["review", "ci", "user"] as const

const SignalAddCommand = effectCmd({
  command: "add",
  describe: "record a learning signal from an integration (PR review comment, CI log, ...)",
  builder: (yargs: Argv) =>
    nameOption(yargs)
      .option("kind", { type: "string", choices: SIGNAL_ADD_KINDS, demandOption: true, describe: "where the signal comes from" })
      .option("text", { type: "string", describe: "the signal text" })
      .option("file", { type: "string", describe: "read the signal text from this file" })
      .option("session", { type: "string", default: Signals.EXTERNAL_SESSION, describe: "session the signal belongs to" })
      // altimate_change start — workspace rules: a host agent's messages, recorded only when they read as a correction
      .option("detect", {
        type: "boolean",
        default: false,
        describe: "with --kind user: record only text that reads as a correction, and only in a linked project with learning on",
      }),
      // altimate_change end
  handler: Effect.fn("Cli.learn.signal.add")(function* (args) {
    if (!args.text === !args.file) return yield* fail("Pass exactly one of --text or --file.")
    // altimate_change start — workspace rules: --detect
    if (args.detect && args.kind !== "user") return yield* fail("--detect applies to --kind user.")
    // The host check reads only a host session's corrections, from the default store.
    if (args.detect && !Signals.isHostSession(args.session as string))
      return yield* fail("--detect takes a host agent's session id: --session claude:<id> or codex:<id>.")
    if (args.detect && args.name !== Playbook.DEFAULT_NAME) return yield* fail("--detect records to the default store: drop --name.")
    // altimate_change end
    yield* run("", async () => {
      const root = await projectRoot()
      const text =
        args.text ??
        (await fs.readFile(args.file as string, "utf8").catch((e: NodeJS.ErrnoException) => {
          throw new Error(`Cannot read ${args.file}: ${e.code === "ENOENT" ? "no such file" : e.message}`)
        }))
      if (!text.trim()) throw new Error("Signal text is empty.")
      // altimate_change start — workspace rules: --detect
      if (args.detect) {
        const [{ RulesHost }, { RulesStore }] = await Promise.all([import("../../altimate/rules/host"), import("../../altimate/rules/store")])
        const project = await rulesProject()
        const result = await RulesHost.recordCorrection({ ...project, session: args.session as string, text })
        return out({
          proposed: "Proposed as a team rule: it waits in `altimate learn proposals`.",
          not_stored: `Not proposed: it is not a one-line rule, or ${RulesStore.MAX_REQUESTED_PROPOSALS} proposals are already stored for this project (some may belong to another Altimate account or workspace). The next session start says which.`,
          recorded: `Recorded a correction for session ${args.session}.`,
          duplicate: "Already recorded; nothing added.",
          not_correction: "Not a correction; nothing recorded.",
          off: "Not recorded: learning or workspaces are off, signed out, or this project is not linked.",
        }[result])
      }
      // altimate_change end
      const kind = args.kind === "user" ? "user_correction" : (args.kind as "review" | "ci")
      const signal = await Signals.appendSignal(root, {
        kind,
        sessionID: args.session as string,
        text,
        reason: `recorded via \`learn signal add\` (${args.kind})`,
      }, args.name as string)
      out(signal ? `Recorded ${signal.id} (${signal.kind}) for session ${signal.sessionID}.` : "Already recorded; nothing added.")
    })
  }),
})

const SignalCommand = cmd({
  command: "signal",
  describe: "record learning signals from integrations",
  builder: (yargs: Argv) => yargs.command(SignalAddCommand).demandCommand(),
  async handler() {},
})

const ShowCommand = effectCmd({
  command: "show",
  describe: "show approved rules, the candidate, flags and their diff",
  builder: (yargs: Argv) => nameOption(yargs),
  handler: Effect.fn("Cli.learn.show")(function* (args) {
    const name = args.name as string
    yield* run("", async () => {
      const root = await projectRoot()
      // altimate_change start — mark lessons that went live through automatic promotion
      const { approved, candidate, diff, pending, hasApproved, auto } = await Store.transaction(root, async () => {
        const approved = await Store.loadApproved(root, name)
        return {
          approved,
          candidate: await Store.loadCandidateLessons(root, name),
          diff: await Store.diff(root, name),
          pending: await Store.readPendingReplacements(root, name),
          hasApproved: (await Store.readPromoted(root, name)) !== undefined,
          auto: await readAutoPromoteState(root, name).then((state) => autoPromotedIds(state, approved)).catch(() => new Set<string>()),
        }
      })
      const show = (lessons: typeof approved, marked = new Set<string>()) => {
        for (const lesson of lessons) {
          const labels = [lesson.pinned ? "pinned" : "", marked.has(lesson.id) ? "auto-promoted" : "", lesson.text.length > MAX_TEXT ? "long (shorten when next edited)" : ""].filter(Boolean)
      // altimate_change end
          out(`[${lesson.id}] ${lesson.text}${labels.length ? ` (${labels.join("; ")})` : ""}`)
          out(`  helpful: ${lesson.helpful}; harmful: ${lesson.harmful}; applied: ${lesson.applied}${lesson.tags.length ? `; tags: ${lesson.tags.join(", ")}` : ""}`)
        }
        Store.verificationWarnings(JSON.stringify(lessons)).forEach(out)
      }
      out(`# Approved${hasApproved ? "" : " (none)"}`)
      // altimate_change start — mark lessons that went live through automatic promotion
      show(approved, auto)
      // altimate_change end
      out(`\n# Candidate${candidate === undefined ? " (none)" : ""}`)
      if (candidate !== undefined) show(candidate)
      out(`\n# Diff${diff ? "" : " (none)"}`)
      if (diff) out(diff.trimEnd())
      out(`\nPending recoveries: ${pending.length}`)
      for (const recovery of pending) out(`  [${recovery.id}] ${recovery.text} (attempts: ${recovery.attempts})`)
      if (!hasApproved && candidate === undefined) out(`\nNo rule store "${name}" yet. ${START_HINT}`)
      else if (diff) out("\nRun `altimate-code learn promote` to make the candidate live, or `learn reject` to discard it.")
    })
  }),
})

const SearchCommand = effectCmd({
  command: "search <query>",
  describe: "search approved and retired rules by text or tags",
  builder: (yargs: Argv) => nameOption(yargs).positional("query", { type: "string", demandOption: true }),
  handler: Effect.fn("Cli.learn.search")(function* (args) {
    yield* run("", async () => {
      const root = await projectRoot()
      const name = args.name as string
      const matches = await Store.search(root, name, args.query as string)
      if (!matches.length) return out("No matching rules.")
      for (const { lesson, state } of matches) out(`[${lesson.id}] ${state}: ${lesson.text}`)
    })
  }),
})

function pinCommand(pinned: boolean) {
  const action = pinned ? "pin" : "unpin"
  return effectCmd({
    command: `${action} <id>`,
    describe: pinned ? "pin an approved rule to the core tier and protect it from eviction" : "unpin an approved rule",
    builder: (yargs: Argv) => nameOption(yargs).positional("id", { type: "string", demandOption: true }),
    handler: Effect.fn(`Cli.learn.${action}`)(function* (args) {
      yield* run("", async () => {
        const lesson = await Store.setPinned(await projectRoot(), args.name as string, args.id as string, pinned)
        out(`${pinned ? "Pinned" : "Unpinned"} [${lesson.id}] ${lesson.text}`)
      })
    }),
  })
}

const PromoteCommand = effectCmd({
  command: "promote",
  describe: "make the candidate the approved rule set",
  builder: (yargs: Argv) =>
    nameOption(yargs)
      .option("yes", { type: "boolean", default: false, describe: "skip the confirmation prompt" })
      .option("allow-flagged", {
        type: "boolean",
        default: false,
        describe: "with --yes: approve rules flagged for mentioning skipping or disabling verification",
      })
      .option("publish", { type: "boolean", default: false, describe: "publish to the bound workspace afterwards" })
      .option("replace", {
        type: "boolean",
        default: false,
        describe: "with --publish: update your own same-name playbook even if it was published from another checkout",
      }),
  handler: Effect.fn("Cli.learn.promote")(function* (args) {
    const name = args.name as string
    if (args.publish && Flag.ALTIMATE_DISABLE_WORKSPACE)
      return yield* fail("`--publish` needs workspaces, which ALTIMATE_DISABLE_WORKSPACE turns off. Unset it to publish.")
    const root = yield* run("", async () => {
      Playbook.validateName(name)
      return projectRoot()
    })
    const { diff, candidateHash } = yield* run("", () => Store.reviewCandidate(root, name))
    if (!diff) {
      const hasCandidate = yield* run("", async () => (await Store.readCandidate(root, name)) !== undefined)
      return yield* fail(
        (hasCandidate
          ? `Nothing to promote: the candidate does not differ from the approved "${name}".`
          : `Nothing to promote: there is no candidate for "${name}". ${START_HINT}`) +
          (args.publish ? " Publishing through `learn promote --publish` requires a changed candidate." : ""),
      )
    }
    out("Review the rules below before making this candidate the approved set (and sharing it with your team if you publish).")
    out(diff.trimEnd())
    if (!args.yes) {
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        return yield* fail("Refusing to promote without confirmation in a non-interactive session; pass --yes.")
      const ok = yield* Effect.promise(() =>
        prompts.confirm({
          message: args.publish ? "Promote and publish to the workspace?" : "Promote this candidate?",
        }),
      )
      if (ok !== true) return yield* fail("Cancelled.", 130)
    }
    const { archived } = yield* run("", () => Store.promote(root, name, {
      expectedCandidateHash: candidateHash,
      allowFlagged: !args.yes || args["allow-flagged"] === true,
    }))
    out(`Promoted "${name}"${archived ? ` (previous version archived as v${archived})` : ""}.`)
    if (!args.publish) return
    // altimate_change start — identify name conflicts for a direct publish retry
    const { publishSkill, describePublish, explainPublishError, SkillNameConflictError } = yield* Effect.promise(
      () => import("../../altimate/workspace/skill-publish"),
    )
    // altimate_change end
    const { Instance } = yield* Effect.promise(() => import("@/project/instance"))
    const report = yield* Effect.tryPromise({
      try: async () => {
        await Store.exportSkill(root, name)
        return publishSkill({
          projectDirectory: Instance.directory,
          projectRoot: root,
          skillDirectory: Store.paths(root, name).skillDir,
          name,
          description: Playbook.PLAYBOOK_DESCRIPTION,
          replace: args.replace === true,
        })
      },
      catch: (e) => e,
    }).pipe(
      Effect.catch((e) =>
        // altimate_change start — retry the exported skill after its candidate was promoted
        fail(`Promoted locally, but publish failed: ${explainPublishError(e) ?? (e instanceof Error ? e.message : String(e))}\n` +
          `Retry with \`altimate-code skill publish ${name}${args.replace || e instanceof SkillNameConflictError ? " --replace" : ""}\`.`),
        // altimate_change end
      ),
    )
    out(describePublish(report))
    yield* run("", () => Store.appendHistory(root, name, { action: "promote", published: true }))
  }),
})

const RollbackCommand = effectCmd({
  command: "rollback",
  describe: "restore the previously promoted version",
  builder: (yargs: Argv) => nameOption(yargs),
  handler: Effect.fn("Cli.learn.rollback")(function* (args) {
    const name = args.name as string
    yield* run("", async () => {
      const root = await projectRoot()
      const { restored } = await Store.rollback(root, name).catch((e) => {
        if (e instanceof Store.StoreError)
          throw new Error(`${e.message} \`learn promote\` archives the previous version each time, so there is nothing to restore yet. ${START_HINT}`)
        throw e
      })
      out(
        `Restored "${name}" from archived v${restored}.` +
          (!Flag.ALTIMATE_DISABLE_WORKSPACE ? ` Run \`altimate-code skill publish ${name}\` to share it.` : ""),
      )
    })
  }),
})

const RejectCommand = effectCmd({
  command: "reject",
  describe: "discard the staged candidate",
  builder: (yargs: Argv) => nameOption(yargs),
  handler: Effect.fn("Cli.learn.reject")(function* (args) {
    const name = args.name as string
    yield* run("", async () => {
      const root = await projectRoot()
      out((await Store.reject(root, name)) ? `Discarded the candidate for "${name}".` : `No candidate for "${name}".`)
    })
  }),
})

const LEARN_HELP = [
  "Concepts:",
  "  approved   the live rule set in .altimate-code/learn/<name>/approved.json",
  "  candidate  staged rules from `reflect` in candidate.json; review before approval",
  "  promote    make the candidate the approved set (the previous set is archived)",
  "  publish    export approved rules as a skill and share with the workspace (`promote --publish`)",
  "",
  "Workflow: reflect on a session with feedback, review with show, promote.",
  "  altimate-code learn reflect --session <id> --feedback ci.log --feedback-kind ci",
  "  altimate-code learn show",
  "  altimate-code learn search 'timestamp'   # approved and retired rules",
  "  altimate-code learn promote",
  "  altimate-code learn rollback   # undo the last promote",
  "  altimate-code learn pin <id>    # keep an approved rule in the core tier and protect it from eviction",
  "  altimate-code learn unpin <id>  # clear the pin on an approved rule",
  "Find session ids with `altimate-code session list`. Pipe feedback with `--feedback -`.",
  "",
  "Automatic capture (local only, opt-in): `altimate-code learn enable` (disable with `learn disable`).",
  "  altimate-code learn status                   settings, counts, recoveries and limits",
  "  altimate-code learn nudge off                don't show the learning reminder again (all projects)",
  "  or set ALTIMATE_LEARN_CAPTURE=1 or config learn.capture=true",
  "  user corrections and repeated tool failures are recorded in .altimate-code/learn/team-playbook/signals.jsonl",
  "  altimate-code learn signals [--all]            list them",
  "  altimate-code learn reflect --session <id>     learn from a session's signals (no --feedback)",
  "  altimate-code learn reflect --pending          learn from every session with open signals",
  "  altimate-code learn bootstrap --dry-run        preview redacted signals from past project sessions",
  "  altimate-code learn bootstrap                  confirm sending redacted past-session excerpts to the chosen model",
  "  altimate-code learn import-reviews --dry-run    preview redacted human reviews from merged GitHub pull requests",
  "  altimate-code learn import-reviews              confirm sending reviews to the chosen model",
  "  altimate-code learn signal add --kind review --text '...'   record a review comment or CI log",
  "Auto-reflect after turns and at the end of `run`: ALTIMATE_LEARN_AUTO=1 or learn.auto_reflect=true (model: ALTIMATE_LEARN_MODEL or learn.model).",
  // altimate_change start — opt-in automatic promotion
  "Auto-promote safe candidates without review: `learn enable --auto-promote` (sets capture, auto_reflect and auto_promote).",
  "  ALTIMATE_LEARN_AUTO_PROMOTE=1 or learn.auto_promote=true work only with capture and automatic reflection also on.",
  "  Gated: a correction, review or CI signal, validation, no flagged rules, learn.auto_promote_max_changes changes",
  "  (default 3) and learn.auto_promote_daily promotions per 24 hours (default 5); `learn status` shows the limits in effect.",
  "  Undo with `learn rollback`.",
  // altimate_change end
  "Stored rule cap: learn.max_stored or ALTIMATE_LEARN_MAX_STORED (default: 1000; pinned rules are retained).",
  // altimate_change start — distinguish capture opt-out from disabling automatic learning and delivery
  "Disable all automatic learning and rule delivery: learn.enabled=false or ALTIMATE_LEARN=0 (explicit learn commands still run).",
  "With capture off, the TUI reminder counts corrections in memory only; its only write is global learn-nudge.json",
  "(shown project hashes, total count, dismissed flag). Delivering already-approved rules still writes session state.",
  // altimate_change end
].join(EOL)

const LEARN_SUBCOMMANDS = new Set([
  "enable", "disable", "nudge", "status", "sync", "bootstrap", "import-reviews", "reflect", "signals", "signal",
  "show", "search", "pin", "unpin", "promote", "rollback", "reject",
  // altimate_change start — workspace rules outside a card client
  "rules", "check", "proposals",
  // altimate_change end
])

export const LearnCommand = cmd({
  command: "learn",
  describe: "learn team conventions from sessions and feedback into a rule store",
  builder: (yargs: Argv) =>
    yargs
      .epilog(LEARN_HELP)
      // The subcommand's name only (`learn status`, `learn sync`, …), and only a known one: a mistyped
      // subcommand is the person's text.
      .middleware((argv) => {
        const sub = String(argv._[1] ?? "")
        // `learn hook` runs on every prompt and turn of a host session: not a command the person ran.
        if (sub === "hook") return
        RulesTelemetry.command(LEARN_SUBCOMMANDS.has(sub) ? `learn ${sub}` : sub ? "learn other" : "learn")
      })
      // Bad options get one line, not the whole help screen.
      .fail((msg, err) => {
        if (err) throw err
        process.stderr.write(`Error: ${msg.replace(/\s*\n\s*/g, " ")} (see \`altimate-code learn --help\`)${EOL}`)
        process.exit(1)
      })
      .command(EnableCommand)
      .command(DisableCommand)
      .command(NudgeCommand)
      .command(StatusCommand)
      .command(SyncCommand)
      // altimate_change start — workspace rules outside a card client
      .command(RulesCommand)
      .command(CheckCommand)
      .command(ProposalsCommand)
      .command(HookCommand)
      // altimate_change end
      .command(BootstrapCommand)
      .command(ImportReviewsCommand)
      .command(ReflectCommand)
      .command(SignalsCommand)
      .command(SignalCommand)
      .command(ShowCommand)
      .command(SearchCommand)
      .command(pinCommand(true))
      .command(pinCommand(false))
      .command(PromoteCommand)
      .command(RollbackCommand)
      .command(RejectCommand)
      .demandCommand(),
  async handler() {},
})
