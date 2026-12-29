import { Bus } from "@/bus"
import { Config } from "@/config/config" // altimate_change — whether a rejection ends the turn
import { BusEvent } from "@/bus/bus-event"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { SessionID, MessageID } from "@/session/schema"
import { PermissionID } from "./schema"
import { Instance } from "@/project/instance"
import { Database, eq } from "@/storage/db"
import { PermissionTable } from "./permission.sql"
import { Telemetry } from "@/telemetry"
import { fn } from "@/util/fn"
import { Log } from "@/util/log"
import { ProjectID } from "@/project/schema"
import { Wildcard } from "@/util/wildcard"
import os from "os"
import z from "zod"
// altimate_change start — upstream_fix: share normalized path matching with Effect permissions
import { PermissionEvaluate } from "./evaluate"
// altimate_change end

export namespace PermissionNext {
  const log = Log.create({ service: "permission" })

  function expand(pattern: string): string {
    if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
    if (pattern === "~") return os.homedir()
    if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
    if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
    return pattern
  }

  export const Action = z.enum(["allow", "deny", "ask"]).meta({
    ref: "PermissionAction",
  })
  export type Action = z.infer<typeof Action>

  export const Rule = z
    .object({
      permission: z.string(),
      pattern: z.string(),
      action: Action,
    })
    .meta({
      ref: "PermissionRule",
    })
  export type Rule = z.infer<typeof Rule>

  export const Ruleset = Rule.array().meta({
    ref: "PermissionRuleset",
  })
  export type Ruleset = z.infer<typeof Ruleset>

  export function fromConfig(permission: ConfigPermissionV1.Info) {
    const ruleset: Ruleset = []
    for (const [key, value] of Object.entries(permission)) {
      if (typeof value === "string") {
        ruleset.push({
          permission: key,
          action: value,
          pattern: "*",
        })
        continue
      }
      ruleset.push(
        ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
      )
    }
    return ruleset
  }

  export function merge(...rulesets: Ruleset[]): Ruleset {
    return rulesets.flat()
  }

  export const Request = z
    .object({
      id: PermissionID.zod,
      sessionID: SessionID.zod,
      permission: z.string(),
      patterns: z.string().array(),
      metadata: z.record(z.string(), z.any()),
      always: z.string().array(),
      tool: z
        .object({
          messageID: MessageID.zod,
          callID: z.string(),
        })
        .optional(),
    })
    .meta({
      ref: "PermissionRequest",
    })

  export type Request = z.infer<typeof Request>

  export const Reply = z.enum(["once", "always", "reject"])
  export type Reply = z.infer<typeof Reply>

  export const Approval = z.object({
    projectID: ProjectID.zod,
    patterns: z.string().array(),
  })

  export const Event = {
    Asked: BusEvent.define("permission.asked", Request),
    Replied: BusEvent.define(
      "permission.replied",
      z.object({
        sessionID: SessionID.zod,
        requestID: PermissionID.zod,
        reply: Reply,
      }),
    ),
  }

  interface PendingEntry {
    info: Request
    resolve: () => void
    reject: (e: any) => void
  }

  const state = Instance.state(() => {
    const projectID = Instance.project.id
    const row = Database.use((db) =>
      db.select().from(PermissionTable).where(eq(PermissionTable.project_id, projectID)).get(),
    )
    const stored = row?.data ?? ([] as Ruleset)

    return {
      pending: new Map<PermissionID, PendingEntry>(),
      approved: stored,
    }
  })

  export const ask = fn(
    Request.partial({ id: true }).extend({
      ruleset: Ruleset,
    }),
    async (input) => {
      const s = await state()
      const { ruleset, ...request } = input
      // altimate_change start — upstream_fix: check normalized denies before any approval prompt
      for (const { pattern, rule } of PermissionEvaluate.evaluateRequestPatterns(request, ruleset, s.approved)) {
        // altimate_change end
        log.info("evaluated", { permission: request.permission, pattern, action: rule })
        if (rule.action === "deny") {
          Telemetry.track({
            type: "permission_denied",
            timestamp: Date.now(),
            session_id: request.sessionID,
            tool_name: request.permission,
            tool_category: Telemetry.categorizeToolName(
              request.permission,
              request.permission.startsWith("mcp__") ? "mcp" : "standard",
            ),
            source: "config_rule",
          })
          throw new DeniedError(ruleset.filter((r) => Wildcard.match(request.permission, r.permission)))
        }
        if (rule.action === "ask") {
          const id = input.id ?? PermissionID.ascending()
          return new Promise<void>((resolve, reject) => {
            const info: Request = {
              id,
              ...request,
            }
            s.pending.set(id, {
              info,
              resolve,
              reject,
            })
            Bus.publish(Event.Asked, info)
          })
        }
        if (rule.action === "allow") continue
      }
    },
  )

  // altimate_change start — a stopped turn settles every approval it was waiting on
  /**
   * Rejects every approval `sessionID` is waiting on. Stopping a turn calls it: a rejection no longer
   * clears the session's other requests while the turn goes on, so the stop must. Not a user denial.
   */
  export async function cancelSession(sessionID: SessionID) {
    const s = await state()
    for (const [id, pending] of s.pending) {
      if (pending.info.sessionID !== sessionID) continue
      s.pending.delete(id)
      Bus.publish(Event.Replied, { sessionID, requestID: pending.info.id, reply: "reject" })
      pending.reject(new RejectedError())
    }
  }
  // altimate_change end

  export const reply = fn(
    z.object({
      requestID: PermissionID.zod,
      reply: Reply,
      message: z.string().optional(),
    }),
    async (input) => {
      // altimate_change start — read before touching the request: a failed read leaves it answerable,
      // and nothing awaits between a rejection and its handler
      const turnStops =
        input.reply === "reject" && (await Config.get()).experimental?.continue_loop_on_deny === false
      // altimate_change end
      const s = await state()
      const existing = s.pending.get(input.requestID)
      if (!existing) return
      s.pending.delete(input.requestID)
      Bus.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })
      if (input.reply === "reject") {
        Telemetry.track({
          type: "permission_denied",
          timestamp: Date.now(),
          session_id: existing.info.sessionID,
          tool_name: existing.info.permission,
          tool_category: Telemetry.categorizeToolName(
            existing.info.permission,
            existing.info.permission.startsWith("mcp__") ? "mcp" : "standard",
          ),
          source: "user",
        })
        existing.reject(input.message ? new CorrectedError(input.message) : new RejectedError())
        // altimate_change start — a rejection that lets the turn go on leaves the session's other requests waiting
        // The turn continues after a rejection unless `continue_loop_on_deny` is false (see the session
        // processor), so the other requests are still the person's to answer; only a turn that stops clears them.
        if (!turnStops) return
        // altimate_change end
        // Reject all other pending permissions for this session
        const sessionID = existing.info.sessionID
        for (const [id, pending] of s.pending) {
          if (pending.info.sessionID === sessionID) {
            s.pending.delete(id)
            Bus.publish(Event.Replied, {
              sessionID: pending.info.sessionID,
              requestID: pending.info.id,
              reply: "reject",
            })
            pending.reject(new RejectedError())
          }
        }
        return
      }
      if (input.reply === "once") {
        existing.resolve()
        return
      }
      if (input.reply === "always") {
        for (const pattern of existing.info.always) {
          s.approved.push({
            permission: existing.info.permission,
            pattern,
            action: "allow",
          })
        }

        existing.resolve()

        const sessionID = existing.info.sessionID
        for (const [id, pending] of s.pending) {
          if (pending.info.sessionID !== sessionID) continue
          const ok = pending.info.patterns.every(
            // altimate_change start — upstream_fix: apply approvals to equivalent path spellings
            (pattern) => PermissionEvaluate.evaluateRequest(pending.info, pattern, s.approved).action === "allow",
            // altimate_change end
          )
          if (!ok) continue
          s.pending.delete(id)
          Bus.publish(Event.Replied, {
            sessionID: pending.info.sessionID,
            requestID: pending.info.id,
            reply: "always",
          })
          pending.resolve()
        }

        // TODO: we don't save the permission ruleset to disk yet until there's
        // UI to manage it
        // db().insert(PermissionTable).values({ projectID: Instance.project.id, data: s.approved })
        //   .onConflictDoUpdate({ target: PermissionTable.projectID, set: { data: s.approved } }).run()
        return
      }
    },
  )

  export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Rule {
    const merged = merge(...rulesets)
    log.info("evaluate", { permission, pattern, ruleset: merged })
    const match = merged.findLast(
      (rule) =>
        Wildcard.match(permission, rule.permission) &&
        (permission === "external_directory" || permission === "sensitive_write"
          ? Wildcard.matchPath(pattern, rule.pattern)
          : Wildcard.match(pattern, rule.pattern)),
    )
    return match ?? { action: "ask", permission, pattern: "*" }
  }

  const EDIT_TOOLS = ["edit", "write", "patch", "multiedit"]

  export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
    const result = new Set<string>()
    for (const tool of tools) {
      const permission = EDIT_TOOLS.includes(tool) ? "edit" : tool

      const rule = ruleset.findLast((r) => Wildcard.match(permission, r.permission))
      if (!rule) continue
      if (rule.pattern === "*" && rule.action === "deny") result.add(tool)
    }
    return result
  }

  /** User rejected without message - halts execution */
  export class RejectedError extends Error {
    constructor() {
      super(`The user rejected permission to use this specific tool call.`)
    }
  }

  /** User rejected with message - continues with guidance */
  export class CorrectedError extends Error {
    constructor(message: string) {
      super(`The user rejected permission to use this specific tool call with the following feedback: ${message}`)
    }
  }

  /** Auto-rejected by config rule - halts execution */
  export class DeniedError extends Error {
    constructor(public readonly ruleset: Ruleset) {
      super(
        `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(ruleset)}`,
      )
    }
  }

  export async function list() {
    const s = await state()
    return Array.from(s.pending.values(), (x) => x.info)
  }
}
