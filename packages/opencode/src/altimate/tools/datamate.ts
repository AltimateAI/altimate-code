import { Hosted } from "@opencode-ai/core/flag/hosted"
import path from "path"
import z from "zod"
import { Tool } from "../../tool/tool"
import { AltimateApi } from "../api/client"
import { MCP } from "../../mcp"
import {
  addMcpToConfig,
  removeMcpFromConfig,
  listMcpInConfig,
  resolveConfigPath,
  findAllConfigPaths,
  readMcpEntryFromDisk,
} from "../../mcp/config"
import { Instance } from "../../project/instance"
import { Global } from "../../global"
import { Log } from "@/altimate/util/log"
import { DATAMATE_KEY, DATAMATE_PROVENANCE, readDatamateTransportFromIde, TRANSPORT_IDENTITY_FIELDS } from "../datamate-transport"
// altimate_change - in a project linked to a workspace the tool is off
import { disablingWorkspace, refusal } from "../workspace/datamate-manager-gate"
import { holdDirectoryLock } from "../workspace/engine-overlay"
// altimate_change - extension-type rows depend on a live IDE bridge
import { liveBridge } from "../workspace/engine-probes"

const log = Log.create({ service: "datamate" })

/** Project root for config resolution — falls back to cwd when no git repo is detected. */
function projectRoot() {
  const wt = Instance.worktree
  return wt === "/" ? Instance.directory : wt
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
}

// Scans the extension-written IDE configs (.vscode/mcp.json, .cursor/mcp.json —
// the only locations the extension writes; .github/copilot/mcp.json is generic
// discovery territory, see mcp/discover.ts) and returns the exact command so
// altimate-code reuses the process the extension already manages rather than
// spawning a second one.

export const DatamateManagerTool = Tool.define("datamate_manager", {
  description:
    "Manage Altimate Datamates — AI teammates with integrations (Snowflake, Jira, dbt, etc). " +
    "Operations: 'list' shows available datamates from the Altimate API, " +
    "'list-integrations' shows available integrations and their tools/capabilities, " +
    "'add' connects one as an MCP server and saves to config, " +
    "'create' creates a new datamate then connects it (use 'list-integrations' first to find integration IDs), " +
    "'edit' updates a datamate's config on the API, " +
    "'delete' permanently removes a datamate from the API, " +
    "'status' shows active datamate MCP servers in this session, " +
    "'remove' disconnects a datamate MCP server and removes it from config, " +
    "'list-config' shows all datamate entries saved in config files (project and global). " +
    "Config files: project config is at <project-root>/altimate-code.json, " +
    "global config is at ~/.config/altimate-code/altimate-code.json. " +
    "When a VS Code extension datamate entry exists (.vscode/mcp.json has 'datamate' key), " +
    "'add' always uses the server name 'datamate' — tools are then prefixed 'datamate_'. " +
    "In standalone mode, server names follow 'datamate-<name>' pattern. " +
    "Do NOT use glob/grep/read to find config files — use 'list-config' instead.",
  parameters: z.object({
    operation: z.enum(["list", "list-integrations", "add", "create", "edit", "delete", "status", "remove", "list-config"]),
    datamate_id: z.string().optional().describe("Datamate ID (required for 'add', 'edit', 'delete')"),
    name: z.string().optional().describe("Server name override for 'add', or name for 'create'/'edit'"),
    description: z.string().optional().describe("Description (for 'create'/'edit')"),
    integration_ids: z.array(z.string()).optional().describe("Integration IDs (for 'create'/'edit')"),
    memory_enabled: z.boolean().optional().describe("Enable memory (for 'create'/'edit')"),
    privacy: z.string().optional().describe("Privacy setting: 'private' or 'public' (for 'create'/'edit')"),
    scope: z
      .enum(["project", "global"])
      .optional()
      .describe(
        "Where to save/remove MCP config: 'project' (altimate-code.json in project root) or 'global' (~/.config/altimate-code/altimate-code.json). Ask the user which they prefer. Defaults to 'project'.",
      ),
    server_name: z
      .string()
      .optional()
      .describe("Server name to remove (for 'remove'). Use 'list-config' or 'status' to find names."),
  }),
  async execute(args, ctx): Promise<{ title: string; metadata: Record<string, unknown>; output: string }> {
    // altimate_change start — a linked project gets its integrations from the
    // workspace's own engine only. The tool is kept out of the model's catalog
    // there (datamate-manager-gate.ts); this covers callers that run it
    // directly. Every operation is refused before anything is looked up or
    // written, so the refusal does not depend on the API being reachable.
    if (Hosted.enabled() && args.operation === "add") return {
      title: "Datamate: hosted configuration is read-only",
      metadata: {},
      output: "Adding Datamate servers is disabled in hosted mode. Ask the operator to configure the server.",
    }
    const workspace = await disablingWorkspace()
    if (workspace) return refusal(args.operation, workspace, ctx.sessionID)
    // altimate_change end
    if (args.operation !== "status" && args.operation !== "list-config") {
      const configured = await AltimateApi.isConfigured()
      if (!configured) {
        return {
          title: "Datamate: not configured",
          metadata: {},
          output:
            "Altimate credentials not found at ~/.altimate/altimate.json.\n\nUse the /altimate-setup skill to configure your credentials.",
        }
      }
    }

    switch (args.operation) {
      case "list":
        return handleList()
      case "list-integrations":
        return handleListIntegrations()
      case "add":
        return handleAdd(args, "add", ctx.sessionID)
      case "create":
        return handleCreate(args, ctx.sessionID)
      case "edit":
        return handleEdit(args)
      case "delete":
        return handleDelete(args)
      case "status":
        return handleStatus()
      case "remove":
        return handleRemove(args, ctx.sessionID)
      case "list-config":
        return handleListConfig()
    }
  },
})

async function handleList() {
  try {
    const datamates = await AltimateApi.listDatamates()
    if (datamates.length === 0) {
      return {
        title: "Datamates: none found",
        metadata: { count: 0 },
        output: "No datamates found. Use operation 'create' to create one.",
      }
    }
    const lines = ["ID | Name | Description | Integrations | Privacy", "---|------|-------------|--------------|--------"]
    for (const d of datamates) {
      const integrations = d.integrations?.map((i: { id: string }) => i.id).join(", ") ?? "none"
      lines.push(`${d.id} | ${d.name} | ${d.description ?? "-"} | ${integrations} | ${d.privacy ?? "-"}`)
    }
    return {
      title: `Datamates: ${datamates.length} found`,
      metadata: { count: datamates.length },
      output: lines.join("\n"),
    }
  } catch (e) {
    return {
      title: "Datamates: ERROR",
      metadata: {},
      output: `Failed to list datamates: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

// altimate_change start — the cwd the shared datamate entry would be spawned
// with, mirroring connectLocal: a local entry's `cwd` resolved against the
// instance directory, else the instance directory. Runtime-added entries win
// over file config (MCP.entry uses the connect path's own precedence). Falls
// back to the instance directory when no MCP runtime is up — that is
// connectLocal's default too.
async function engineSpawnCwd(): Promise<string> {
  try {
    const entry = await MCP.entry(DATAMATE_KEY)
    if (entry && entry.type === "local" && entry.cwd) return path.resolve(Instance.directory, entry.cwd)
  } catch (e) {
    log.warn("could not read the datamate MCP entry for the bridge probe", { error: String(e) })
  }
  return Instance.directory
}
// altimate_change end

async function handleListIntegrations() {
  try {
    const catalog = await AltimateApi.listIntegrations()
    // altimate_change start — extension-type integrations are RPC into a live VS
    // Code host. With a bridge running for this project they serve from the CLI
    // like any other integration, so list them; without one, keep them out of
    // the table and say how they come back — not that they never can. E2E
    // (2026-09-03) proved the full chain: compile_model/run_model over the
    // bridge materialized a model on the warehouse from a headless run.
    const extension = catalog.filter((i) => i.type === "extension")
    // Probe with the cwd the engine is actually spawned with: connectLocal
    // resolves a local entry's `cwd` against the instance directory and falls
    // back to the instance directory itself — not the Git root projectRoot()
    // returns. Probing anything else diverged whenever the effective spawn cwd
    // and the probe input straddled different sidecars. (codex review, r1+r2)
    const bridged = extension.length > 0 && liveBridge(await engineSpawnCwd())
    const integrations = bridged ? catalog : catalog.filter((i) => i.type !== "extension")
    const hidden = catalog.length - integrations.length
    const footer = bridged
      ? `${extension.length} extension-type integration${extension.length === 1 ? " is" : "s are"} served via the connected VS Code window.`
      : hidden > 0
        ? `${hidden} extension-type integration${hidden === 1 ? " was" : "s were"} omitted — they serve while VS Code with the Altimate extension is open on this project.`
        : ""
    if (integrations.length === 0) {
      return {
        title: hidden > 0 ? `Integrations: none available on the CLI (${hidden} hidden)` : "Integrations: none found",
        metadata: { count: 0, hidden, bridge: bridged },
        output: footer ? `No integrations available. ${footer}` : "No integrations available.",
      }
    }
    const extensionIds = new Set(extension.map((i) => i.id))
    // altimate_change end
    const lines = ["ID | Name | Tools", "---|------|------"]
    for (const i of integrations) {
      const tools = i.tools?.map((t) => t.key).join(", ") ?? "none"
      // altimate_change — mark the rows the IDE bridge serves
      lines.push(`${i.id} | ${i.name}${extensionIds.has(i.id) ? " (via VS Code)" : ""} | ${tools}`)
    }
    // altimate_change start
    if (footer) lines.push("", `(${footer})`)
    // altimate_change end
    return {
      title: `Integrations: ${integrations.length} available`,
      metadata: { count: integrations.length, hidden, bridge: bridged },
      output: lines.join("\n"),
    }
  } catch (e) {
    return {
      title: "Integrations: ERROR",
      metadata: {},
      output: `Failed to list integrations: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

// DATAMATE_KEY is imported from altimate/datamate-transport.ts (shared constant).

/**
 * Merge a fresh IDE-derived transport into an existing persisted entry:
 * user-managed fields (timeout, oauth, headers, …) are carried forward;
 * transport identity, enabled, updatedAt, and provenance are re-derived.
 * Shared by the connected-entry stamp and the disconnected refresh so the
 * exclusion rule and merge order cannot drift apart.
 */
function mergeRefreshedEntry(
  existing: Record<string, unknown>,
  mcpConfig: Record<string, unknown>,
  updatedAtField: Record<string, unknown>,
  provenanceFields: Record<string, unknown>,
): Record<string, unknown> {
  const replacedFields = new Set([...TRANSPORT_IDENTITY_FIELDS, "enabled"])
  const merged: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(existing)) {
    if (!replacedFields.has(k)) merged[k] = v
  }
  return Object.assign(merged, mcpConfig, { enabled: true }, updatedAtField, provenanceFields)
}

async function handleAdd(
  args: { datamate_id?: string; name?: string; scope?: "project" | "global" },
  operation = "add",
  /** The calling session, for the refusal's telemetry row. */
  sessionID?: string,
) {
  if (!args.datamate_id) {
    return {
      title: "Datamate add: FAILED",
      metadata: {},
      output: "Missing required parameter 'datamate_id'. Use 'list' first to see available datamates.",
    }
  }
  try {
    // readDatamateTransportFromIde returns the exact command from the IDE config so we
    // reuse the same process the extension already manages, not a second one.
    const transport = await readDatamateTransportFromIde(projectRoot())

    const datamate = await AltimateApi.getDatamate(args.datamate_id)

    if (transport !== null) {
      log.info("handleAdd: IDE transport detected, entering single-gateway mode", {
        serverName: DATAMATE_KEY,
        transportType: transport.type,
      })
    } else {
      log.info("handleAdd: no IDE transport found, using standalone cloud config")
    }

    // If an IDE MCP config has a "datamate" entry (written by VS Code, Cursor, etc.),
    // always use DATAMATE_KEY ("datamate") as the server name regardless
    // of which specific datamate the user selected. This prevents duplicate tool sets
    // — the extension's gateway already serves all datamate tools through a single
    // MCP connection.
    // In standalone/CLI mode (no IDE datamate entry), fall back to per-datamate naming
    // with cloud URL.
    const serverName = transport !== null
      ? DATAMATE_KEY
      : (args.name ?? `datamate-${slugify(datamate.name)}`)

    const creds = transport ? undefined : await AltimateApi.getCredentials()
    const mcpConfig =
      transport?.type === "remote"
        ? { type: "remote" as const, url: transport.url }
        : transport?.type === "local"
          // Use the exact command + env from the IDE config so we reuse the process
          // the extension manages rather than spawning a second one. The env block
          // must be carried: on desktop editors the command is the editor's Electron
          // binary, which only runs as Node when ELECTRON_RUN_AS_NODE=1 is set —
          // spawned without it, the editor GUI boots and opens datamate-cli.js as a
          // document instead.
          ? {
              type: "local" as const,
              command: transport.command,
              ...(transport.environment ? { environment: transport.environment } : {}),
            }
          : AltimateApi.buildMcpConfig(creds!, args.datamate_id)

    const isGlobal = args.scope === "global"
    const configPath = await resolveConfigPath(isGlobal ? Global.Path.config : projectRoot(), isGlobal)

    // altimate_change start — checked again for the writes below, under the
    // directory's turn-boundary lock: a boundary that linked the project while
    // the lookups above ran must not have its engine's key replaced, nor a
    // second route saved beside it. Released once the writes are done (the
    // connection checks after them need no lock), and before a standalone
    // server's connection; a live client under the shared key is started under
    // it, as a boundary starts the engine's, or it could replace the engine's.
    using lock = await holdDirectoryLock()
    const off = await disablingWorkspace()
    if (off) return refusal(operation, off, sessionID)
    // altimate_change end

    if (transport !== null) {
      // IDE/extension mode: check if DATAMATE_KEY is already wired up.
      // updatedAt is disk-only (the runtime config schema has no such field); the
      // mcp.json sync uses it to recognize the entry as current instead of
      // rewriting it on the next boot.
      const updatedAtField = transport.updatedAt ? { updatedAt: transport.updatedAt } : {}
      // Provenance (disk-only): marks the entry as derived from this exact IDE
      // file. The boot-time heal rewrites a GLOBAL entry only when this stamp
      // matches, so an explicit `add` is what authorizes future auto-repair of
      // a global-scope entry.
      const provenanceFields = { managedBy: DATAMATE_PROVENANCE, sourceMcpJson: transport.source }
      const existingNames = await listMcpInConfig(configPath)
      const staleEntries = existingNames.filter(
        (n) => n !== DATAMATE_KEY && n.startsWith("datamate-"),
      )
      if (staleEntries.length > 0) {
        log.info("handleAdd: stale per-datamate entries detected alongside extension gateway", {
          staleEntries,
        })
      }

      if (existingNames.includes(DATAMATE_KEY)) {
        // Already in config — just ensure it is connected in this session
        const allStatus = await MCP.status()
        if (allStatus[DATAMATE_KEY]?.status === "connected") {
          log.info("handleAdd: already connected, skipping add", {
            serverName: DATAMATE_KEY,
          })
          // The live client stays untouched, but the persisted entry must still
          // track the current IDE transport: without the provenance stamp a
          // legacy entry can never be repaired by the boot heal (the explicit-add
          // remedy would be a no-op exactly when the entry happens to be
          // connected), and without the transport comparison a changed command/
          // env under matching provenance would keep spawning stale settings —
          // entries without updatedAt are skipped by the boot sync, so this path
          // is their only repair. Disk-only update; the fresh transport applies
          // from the next session.
          const existingOnDisk = await readMcpEntryFromDisk(DATAMATE_KEY, configPath)
          const onDisk = (existingOnDisk ?? {}) as Record<string, unknown>
          const restamped = mergeRefreshedEntry(onDisk, mcpConfig, updatedAtField, provenanceFields)
          // enabled is compared too: a connected entry disabled on disk must be
          // re-enabled by an explicit add or the disable resurrects on restart.
          const identityChanged = [...TRANSPORT_IDENTITY_FIELDS, "enabled"].some(
            (k) => JSON.stringify(onDisk[k]) !== JSON.stringify(restamped[k]),
          )
          if (identityChanged) {
            await addMcpToConfig(DATAMATE_KEY, restamped as Parameters<typeof addMcpToConfig>[1], configPath)
            log.info("handleAdd: refreshed connected entry on disk (live client untouched)", {
              serverName: DATAMATE_KEY,
              configPath,
            })
          }
          lock.release() // altimate_change — writes done
          const mcpTools = await MCP.tools()
          const toolCount = Object.keys(mcpTools).filter((k) =>
            k.startsWith(DATAMATE_KEY + "_"),
          ).length
          const staleNote =
            staleEntries.length > 0
              ? `\n\nNote: stale per-datamate entries found in config: ${staleEntries.join(", ")} — use operation 'remove' to clean them up.`
              : ""
          return {
            title: `Datamate '${datamate.name}': already connected via '${DATAMATE_KEY}'`,
            metadata: { serverName: DATAMATE_KEY, datamateId: args.datamate_id, toolCount },
            output: `Datamate tools are already available via the '${DATAMATE_KEY}' MCP server (${toolCount} tools active).${staleNote}`,
          }
        }
        // In config but not connected — refresh the persisted entry from the current
        // IDE transport before connecting. MCP.connect() reads the in-memory Config
        // singleton, so a stale entry (e.g. one persisted without its environment
        // block) would be respawned broken no matter what the IDE entry says now.
        // Same pattern as the reload-datamate endpoint: write the fresh entry to
        // disk, then MCP.add() with the config directly. Writing enabled: true
        // preserves the re-enable-on-restart behavior MCP.connect()'s
        // persistMcpEnabled used to provide; other user-managed fields (timeout,
        // oauth, …) are carried over from the existing entry.
        log.info("handleAdd: refreshing and reconnecting existing datamate entry", {
          serverName: DATAMATE_KEY,
          type: mcpConfig.type,
        })
        const existing = await readMcpEntryFromDisk(DATAMATE_KEY, configPath)
        const refreshed = mergeRefreshedEntry(
          (existing ?? {}) as Record<string, unknown>,
          mcpConfig,
          updatedAtField,
          provenanceFields,
        )
        await addMcpToConfig(DATAMATE_KEY, refreshed as Parameters<typeof addMcpToConfig>[1], configPath)
        // Disk-only fields stay off the live config handed to MCP.add.
        const { updatedAt: _u, managedBy: _m, sourceMcpJson: _s, ...liveEntry } = refreshed
        // The live client must get the same merged entry as the disk write — the
        // bare transport config would drop preserved auth/connection settings
        // (headers, oauth, timeout) for the session being connected right now.
        await MCP.add(DATAMATE_KEY, liveEntry as Parameters<typeof MCP.add>[1])
      } else {
        // Not in config yet — write to disk then connect.
        log.info("handleAdd: adding new datamate entry", {
          serverName: DATAMATE_KEY,
          type: mcpConfig.type,
        })
        const diskEntry = {
          ...mcpConfig,
          enabled: true,
          ...updatedAtField,
          ...provenanceFields,
        }
        await addMcpToConfig(DATAMATE_KEY, diskEntry as Parameters<typeof addMcpToConfig>[1], configPath)
        await MCP.add(DATAMATE_KEY, mcpConfig)
      }
    } else {
      // Standalone/CLI mode — original behaviour: per-datamate name + cloud URL
      log.info("handleAdd: standalone mode, adding per-datamate entry", {
        serverName,
        type: mcpConfig.type,
      })
      // altimate_change start — the entry this add replaces, put back if a link overtakes it (below)
      const prior = serverName !== DATAMATE_KEY ? await readMcpEntryFromDisk(serverName, configPath) : undefined
      // altimate_change end
      await addMcpToConfig(serverName, { ...mcpConfig, enabled: true }, configPath)
      if (serverName !== DATAMATE_KEY) lock.release() // altimate_change — see the lock above
      await MCP.add(serverName, mcpConfig)
      // altimate_change start — the connection ran without the lock: if a boundary
      // linked the project meanwhile, the add is undone — its client stopped and
      // the entry it replaced (or none) put back, then that entry's client, if
      // enabled, started again outside the lock.
      if (serverName !== DATAMATE_KEY) {
        using again = await holdDirectoryLock()
        const linked = await disablingWorkspace()
        if (linked) {
          await MCP.remove(serverName).catch(() => {})
          if (prior) await addMcpToConfig(serverName, prior, configPath)
          else await removeMcpFromConfig(serverName, configPath)
          again.release()
          if (prior && prior.enabled !== false) await MCP.add(serverName, prior).catch(() => {})
          return refusal(operation, linked, sessionID)
        }
      }
      // altimate_change end
    }
    lock.release() // altimate_change — writes done

    // Check connection status
    const allStatus = await MCP.status()
    const serverStatus = allStatus[serverName]
    const connected = serverStatus?.status === "connected"

    if (!connected) {
      return {
        title: `Datamate '${datamate.name}': saved (connection pending)`,
        metadata: { serverName, datamateId: args.datamate_id, configPath, status: serverStatus },
        output: `Saved datamate '${datamate.name}' (ID: ${args.datamate_id}) as MCP server '${serverName}' to ${configPath}.\n\nConnection status: ${serverStatus?.status ?? "unknown"}${serverStatus && "error" in serverStatus ? ` — ${serverStatus.error}` : ""}.\nIt will auto-connect on next session start.`,
      }
    }

    // Get tool count from the newly connected server
    const mcpTools = await MCP.tools()
    const toolCount = Object.keys(mcpTools).filter((k) =>
      k.startsWith(serverName.replace(/[^a-zA-Z0-9_-]/g, "_")),
    ).length

    return {
      title: `Datamate '${datamate.name}': connected as '${serverName}'`,
      metadata: { serverName, datamateId: args.datamate_id, toolCount, configPath },
      output: `Connected datamate '${datamate.name}' (ID: ${args.datamate_id}) as MCP server '${serverName}'.\n\n${toolCount} tools are now available. They will be usable in the next message.\n\nConfiguration saved to ${configPath} for future sessions.`,
    }
  } catch (e) {
    return {
      title: "Datamate add: ERROR",
      metadata: {},
      output: `Failed to add datamate: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

async function handleCreate(
  args: {
    name?: string
    description?: string
    integration_ids?: string[]
    memory_enabled?: boolean
    privacy?: string
    scope?: "project" | "global"
  },
  sessionID?: string,
) {
  if (!args.name) {
    return {
      title: "Datamate create: FAILED",
      metadata: {},
      output: "Missing required parameter 'name'.",
    }
  }
  try {
    const integrations = args.integration_ids
      ? await AltimateApi.resolveIntegrations(args.integration_ids)
      : undefined
    // altimate_change start — checked again before the datamate is created: a
    // boundary may have linked the project since the check in `execute`.
    const off = await disablingWorkspace()
    if (off) return refusal("create", off, sessionID)
    // The account the datamate is created in, kept for deleting it again: ids
    // are per tenant, and the credentials can change while the request runs.
    const creds = await AltimateApi.getCredentials()
    // altimate_change end
    const created = await AltimateApi.createDatamate(
      {
        name: args.name,
        description: args.description,
        integrations,
        memory_enabled: args.memory_enabled ?? true,
        privacy: args.privacy,
      },
      creds,
    )
    // altimate_change start — a link that landed while the datamate was being
    // created refuses the add; the datamate is deleted again, so nothing is left
    // that this project cannot connect.
    const added = await handleAdd(
      { datamate_id: created.id, name: `datamate-${slugify(args.name)}`, scope: args.scope },
      "create",
      sessionID,
    )
    if (!("managedBy" in added.metadata)) return added
    const rolledBack = await AltimateApi.deleteDatamate(created.id, creds).then(
      () => true,
      (err) => {
        log.warn("could not delete a datamate created as the project was linked", { id: created.id, err: String(err) })
        return false
      },
    )
    if (rolledBack) return added
    return {
      ...added,
      output: `${added.output}\n\nOne exception: the datamate '${args.name}' (ID: ${created.id}) had already been created in your Altimate account and could not be deleted again; delete it there if it is not wanted.`,
    }
    // altimate_change end
  } catch (e) {
    return {
      title: "Datamate create: ERROR",
      metadata: {},
      output: `Failed to create datamate: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

async function handleEdit(args: {
  datamate_id?: string
  name?: string
  description?: string
  integration_ids?: string[]
  memory_enabled?: boolean
  privacy?: string
}) {
  if (!args.datamate_id) {
    return {
      title: "Datamate edit: FAILED",
      metadata: {},
      output: "Missing required parameter 'datamate_id'. Use 'list' first to see available datamates.",
    }
  }
  try {
    const integrations = args.integration_ids
      ? await AltimateApi.resolveIntegrations(args.integration_ids)
      : undefined
    const updated = await AltimateApi.updateDatamate(args.datamate_id, {
      name: args.name,
      description: args.description,
      integrations,
      memory_enabled: args.memory_enabled,
      privacy: args.privacy,
    })
    return {
      title: `Datamate '${updated.name}': updated`,
      metadata: { datamateId: args.datamate_id },
      output: `Updated datamate '${updated.name}' (ID: ${args.datamate_id}).\n\nIf this datamate is connected as an MCP server, use 'remove' then 'add' to refresh the connection with the new config.`,
    }
  } catch (e) {
    return {
      title: "Datamate edit: ERROR",
      metadata: {},
      output: `Failed to edit datamate: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

async function handleDelete(args: { datamate_id?: string }) {
  if (!args.datamate_id) {
    return {
      title: "Datamate delete: FAILED",
      metadata: {},
      output: "Missing required parameter 'datamate_id'. Use 'list' first to see available datamates.",
    }
  }
  try {
    const datamate = await AltimateApi.getDatamate(args.datamate_id)
    await AltimateApi.deleteDatamate(args.datamate_id)

    // Disconnect the specific MCP server for this datamate (not all datamate- servers)
    const serverName = `datamate-${slugify(datamate.name)}`
    const allStatus = await MCP.status()
    const disconnected: string[] = []
    if (serverName in allStatus) {
      try {
        // altimate_change start — MCP.remove (was disconnect): the datamate is deleted, so fully
        // remove its MCP server from runtime state + publish ToolsChanged so the agent's tool list
        // refreshes. disconnect alone left a stale "disabled" entry and skipped the refresh.
        await MCP.remove(serverName)
        // altimate_change end
        disconnected.push(serverName)
      } catch {
        // Log but don't fail the delete operation
      }
    }

    // Remove from all config files
    const configPaths = await findAllConfigPaths(projectRoot(), Global.Path.config)
    const removedFrom: string[] = []
    for (const configPath of configPaths) {
      if (await removeMcpFromConfig(serverName, configPath)) {
        removedFrom.push(configPath)
      }
    }

    const parts = [`Deleted datamate '${datamate.name}' (ID: ${args.datamate_id}).`]
    if (disconnected.length > 0) {
      parts.push(`Disconnected servers: ${disconnected.join(", ")}.`)
    }
    if (removedFrom.length > 0) {
      parts.push(`Removed from config: ${removedFrom.join(", ")}.`)
    } else {
      parts.push("No config entries found to remove.")
    }

    return {
      title: `Datamate '${datamate.name}': deleted`,
      metadata: { datamateId: args.datamate_id, disconnected, removedFrom },
      output: parts.join("\n"),
    }
  } catch (e) {
    return {
      title: "Datamate delete: ERROR",
      metadata: {},
      output: `Failed to delete datamate: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

async function handleStatus() {
  try {
    const allStatus = await MCP.status()
    const datamateEntries = Object.entries(allStatus).filter(([name]) => name.startsWith("datamate-"))
    if (datamateEntries.length === 0) {
      return {
        title: "Datamate servers: none active",
        metadata: { count: 0 },
        output:
          "No datamate MCP servers active in this session.\n\nUse 'list' then 'add' to connect a datamate, or 'list-config' to see saved configs.",
      }
    }
    const lines = ["Server | Status", "-------|-------"]
    for (const [name, s] of datamateEntries) {
      lines.push(`${name} | ${s.status}`)
    }
    return {
      title: `Datamate servers: ${datamateEntries.length} active`,
      metadata: { count: datamateEntries.length },
      output: lines.join("\n"),
    }
  } catch (e) {
    return {
      title: "Datamate status: ERROR",
      metadata: {},
      output: `Failed to get status: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

async function handleRemove(args: { server_name?: string; scope?: "project" | "global" }, sessionID?: string) {
  if (!args.server_name) {
    return {
      title: "Datamate remove: FAILED",
      metadata: {},
      output:
        "Missing required parameter 'server_name'. Use 'status' to see active servers or 'list-config' to see saved configs.",
    }
  }
  try {
    // altimate_change start — checked again, under the directory's turn-boundary
    // lock, for the removal below: a boundary that linked the project since the
    // check at the top of `execute` must not have its engine's key removed.
    using _lock = await holdDirectoryLock()
    const off = await disablingWorkspace()
    if (off) return refusal("remove", off, sessionID)
    // altimate_change end
    // Fully remove from runtime state (disconnect + purge from MCP list)
    // altimate_change start — MCP.remove (was disconnect): delete the status entry + publish
    // ToolsChanged so the removed server's tools stop being offered without a restart.
    await MCP.remove(args.server_name).catch(() => {})
    // altimate_change end

    // Remove from config files — when no scope specified, try both to avoid orphaned entries
    const removed: string[] = []
    const scope = args.scope
    if (!scope || scope === "global") {
      const globalPath = await resolveConfigPath(Global.Path.config, true)
      if (await removeMcpFromConfig(args.server_name, globalPath)) {
        removed.push(globalPath)
      }
    }
    if (!scope || scope === "project") {
      const projectPath = await resolveConfigPath(projectRoot())
      if (await removeMcpFromConfig(args.server_name, projectPath)) {
        removed.push(projectPath)
      }
    }

    const configMsg =
      removed.length > 0
        ? `\n\nRemoved from config: ${removed.join(", ")}`
        : "\n\nNo config entries found to remove."

    return {
      title: `Datamate '${args.server_name}': removed`,
      metadata: { removedFromConfigs: removed },
      output: `Disconnected and removed MCP server '${args.server_name}'.${configMsg}`,
    }
  } catch (e) {
    return {
      title: "Datamate remove: ERROR",
      metadata: {},
      output: `Failed to remove: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

async function handleListConfig() {
  try {
    const configPaths = await findAllConfigPaths(projectRoot(), Global.Path.config)
    if (configPaths.length === 0) {
      return {
        title: "Datamate config: no config files found",
        metadata: {},
        output: `No config files found.\n\nProject config would be at: ${projectRoot()}/altimate-code.json\nGlobal config would be at: ${Global.Path.config}/altimate-code.json`,
      }
    }

    const lines: string[] = []
    let totalDatamates = 0

    for (const configPath of configPaths) {
      const mcpNames = await listMcpInConfig(configPath)
      const datamateNames = mcpNames.filter((name) => name.startsWith("datamate-"))
      const otherNames = mcpNames.filter((name) => !name.startsWith("datamate-"))

      lines.push(`**${configPath}**`)
      if (datamateNames.length > 0) {
        lines.push(`  Datamate servers: ${datamateNames.join(", ")}`)
        totalDatamates += datamateNames.length
      }
      if (otherNames.length > 0) {
        lines.push(`  Other MCP servers: ${otherNames.join(", ")}`)
      }
      if (mcpNames.length === 0) {
        lines.push("  No MCP entries")
      }
      lines.push("")
    }

    return {
      title: `Datamate config: ${totalDatamates} datamate(s) across ${configPaths.length} file(s)`,
      metadata: { configPaths, totalDatamates },
      output: lines.join("\n"),
    }
  } catch (e) {
    return {
      title: "Datamate config: ERROR",
      metadata: {},
      output: `Failed to read configs: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}
