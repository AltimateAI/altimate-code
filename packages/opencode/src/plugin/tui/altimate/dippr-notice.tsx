import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "@opencode-ai/tui/builtins"
import { createSignal, Show } from "solid-js"
import open from "open"
import { dismissDipprNotice, loadDipprNotice, type DipprNotice } from "@/altimate/workspace/dippr-notice"

const tui: TuiPlugin = async (api) => {
  const [notice, setNotice] = createSignal<DipprNotice>()
  let generation = 0
  let layer: ReturnType<typeof api.keymap.registerLayer> | undefined
  const clear = () => {
    layer?.()
    layer = undefined
    setNotice(undefined)
  }
  const dismiss = () => {
    const current = notice()
    if (current) dismissDipprNotice(api.kv, current)
    generation++
    clear()
  }
  const visit = () => {
    const action = notice()?.action
    if (action) void open(action.url).catch(() => {})
  }
  const refresh = async () => {
    const current = ++generation
    clear()
    if (!api.kv.ready) return
    const next = await loadDipprNotice(api.kv)
    if (current !== generation || api.lifecycle.signal.aborted || !next) return
    setNotice(next)
    layer = api.keymap.registerLayer({
      commands: [
        ...(next.action
          ? [{ name: "altimate.dippr.open", title: next.action.label, category: "Dippr", run: visit }]
          : []),
        { name: "altimate.dippr.dismiss", title: "Dippr: Not now", category: "Dippr", run: dismiss },
      ],
    })
  }
  const unsubscribe = api.event.on("session.created", () => void refresh().catch(() => clear()))
  api.lifecycle.onDispose(() => {
    generation++
    unsubscribe()
    clear()
  })
  api.slots.register({
    slots: {
      app_bottom: () => (
        <box>
          <Show when={notice()}>
            {(current) => (
              <box paddingX={1}>
                <text fg={api.theme.current.text} wrapMode="word">
                  {current().message}
                </text>
                <box flexDirection="row" gap={2}>
                  <Show when={current().action}>
                    {(action) => (
                      <text fg={api.theme.current.accent} onMouseUp={visit}>
                        {action().label}
                      </text>
                    )}
                  </Show>
                  <text fg={api.theme.current.textMuted} onMouseUp={dismiss}>
                    Not now
                  </text>
                </box>
              </box>
            )}
          </Show>
        </box>
      ),
    },
  })
}

export default { id: "altimate:dippr-notice", tui } satisfies BuiltinTuiPlugin
