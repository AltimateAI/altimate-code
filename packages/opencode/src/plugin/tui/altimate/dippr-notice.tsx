import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "@opencode-ai/tui/builtins"
import { createSignal, Show } from "solid-js"
import open from "open"
import path from "path"
import { dismissDipprNotice, loadDipprNotice, type DipprNotice } from "@/altimate/workspace/dippr-notice"
import type { ActAs } from "@/altimate/workspace/api-client"

const KV_READY_POLL_MS = 25

type NoticeApi = Pick<TuiPluginApi, "kv" | "event" | "lifecycle" | "keymap" | "state">

const defaults = {
  credentials: async (): Promise<ActAs | null> =>
    (await import("@/altimate/workspace/api-client")).WorkspaceApi.captureCredentials(),
  load: loadDipprNotice,
  open: (url: string): Promise<unknown> => open(url),
  kvPollMs: KV_READY_POLL_MS,
}

const accountOf = (credentials: ActAs | null) =>
  credentials ? JSON.stringify([credentials.url, credentials.instance, credentials.apiKey]) : undefined

/**
 * The notice's state, apart from its view. A root session refreshes it; child sessions do not. A refresh for the
 * signed-in account keeps the notice up until its answer lands, and overlapping refreshes share one lookup. A
 * different account or a sign-out hides it and drops any answer still in flight. Only this directory's sessions and
 * instance disposals count; a disposal looks again, which keeps the notice for the same account.
 */
export function createDipprNotice(api: NoticeApi, overrides: Partial<typeof defaults> = {}) {
  const deps = { ...defaults, ...overrides }
  const [notice, setNotice] = createSignal<DipprNotice>()
  let generation = 0
  let account: string | undefined
  let inflight: Promise<void> | undefined
  let waitingForKv = false
  let layer: (() => void) | undefined

  const aborted = () => api.lifecycle.signal.aborted
  const openUrl = (url: string) => void deps.open(url).catch(() => {})
  const visit = () => {
    const action = notice()?.action
    if (action) openUrl(action.url)
  }
  const commandsFor = (next: DipprNotice, visible: boolean) => [
    ...(next.action
      ? [
          {
            name: "altimate.dippr.open",
            title: next.action.label === "Migrate" ? "Migrate to Dippr" : next.action.label,
            category: "Dippr",
            namespace: "palette",
            run: () => next.action && openUrl(next.action.url),
          },
        ]
      : []),
    ...(visible
      ? [
          {
            name: "altimate.dippr.dismiss",
            title: "Hide the Dippr notice",
            category: "Dippr",
            namespace: "palette",
            run: dismiss,
          },
        ]
      : []),
  ]
  const publish = (next: DipprNotice | undefined) => {
    layer?.()
    layer = undefined
    const visible = next !== undefined && !next.seen
    setNotice(visible ? next : undefined)
    if (!next) return
    // The moved notice shows once; after that only its palette command stays.
    if (next.once && !next.seen) dismissDipprNotice(api.kv, next)
    const commands = commandsFor(next, visible)
    if (commands.length > 0) layer = api.keymap.registerLayer({ commands })
  }
  const reset = () => {
    generation++
    account = undefined
    inflight = undefined
    publish(undefined)
  }
  function dismiss() {
    const current = notice()
    if (!current) return
    dismissDipprNotice(api.kv, current)
    generation++
    inflight = undefined
    publish(current.once ? { ...current, seen: true } : undefined)
  }
  const whenKvReady = async () => {
    if (waitingForKv) return
    waitingForKv = true
    try {
      while (!api.kv.ready) {
        if (aborted()) return
        await new Promise((resolve) => setTimeout(resolve, deps.kvPollMs))
      }
    } finally {
      waitingForKv = false
    }
    await refresh()
  }
  async function refresh(): Promise<void> {
    if (aborted()) return
    // Dismissals live in the kv store, which fills in after launch: hold the refresh until it has.
    if (!api.kv.ready) return whenKvReady()
    const before = generation
    const credentials = await deps.credentials()
    // A newer refresh, dismissal or reset ran meanwhile, so this read may be about an earlier account.
    if (aborted() || before !== generation) return
    const next = accountOf(credentials)
    if (next !== account) {
      reset()
      account = next
    }
    if (!credentials) return
    if (inflight) return inflight
    const current = generation
    const run = (async () => {
      const loaded = await deps.load(api.kv, { credentials: async () => credentials })
      if (current !== generation || aborted()) return
      // The account may have changed while the requests were in flight.
      const now = accountOf(await deps.credentials())
      if (current !== generation || aborted()) return
      if (now !== account) return reset()
      publish(loaded)
    })()
    inflight = run
    try {
      await run
    } finally {
      if (inflight === run) inflight = undefined
    }
  }

  const here = (directory: string | undefined) => {
    const current = api.state.path.directory
    return !current || !directory || path.resolve(current) === path.resolve(directory)
  }
  const offs = [
    api.event.on("session.created", (event) => {
      // Subagent sessions carry a parent; only a session the person started looks again.
      if (event.properties.info.parentID || !here(event.properties.info.directory)) return
      void refresh().catch(() => reset())
    }),
    // Sign-out and account switches dispose the instance, as do config reloads: look again, and the account
    // comparison in refresh() decides whether the notice goes.
    api.event.on("server.instance.disposed", (event) => {
      if (!here(event.properties.directory)) return
      void refresh().catch(() => reset())
    }),
  ]
  api.lifecycle.onDispose(() => {
    for (const off of offs) off()
    reset()
  })

  return { notice, refresh, dismiss, visit }
}

/** One row: the message clips on a narrow terminal so the actions always stay visible. */
export function DipprNoticeRow(props: {
  notice: () => DipprNotice | undefined
  theme: () => Pick<TuiPluginApi["theme"]["current"], "text" | "accent" | "textMuted">
  onVisit: () => void
  onDismiss: () => void
}) {
  return (
    <box>
      <Show when={props.notice()}>
        {(current) => (
          <box flexDirection="row" gap={2} paddingX={1}>
            <box flexShrink={1} flexGrow={1} overflow="hidden">
              <text fg={props.theme().text} wrapMode="none">
                {current().message}
              </text>
            </box>
            <Show when={current().action}>
              {(action) => (
                <text flexShrink={0} fg={props.theme().accent} onMouseUp={props.onVisit}>
                  {action().label}
                </text>
              )}
            </Show>
            <text flexShrink={0} fg={props.theme().textMuted} onMouseUp={props.onDismiss}>
              Not now
            </text>
          </box>
        )}
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  const state = createDipprNotice(api)
  api.slots.register({
    slots: {
      app_bottom: () => (
        <DipprNoticeRow
          notice={state.notice}
          theme={() => api.theme.current}
          onVisit={state.visit}
          onDismiss={state.dismiss}
        />
      ),
    },
  })
}

export default { id: "altimate:dippr-notice", tui } satisfies BuiltinTuiPlugin
