/** @jsxImportSource @opentui/solid */
// altimate_change - new file
// The Dippr notice plugin's state (refresh, account changes, dismissal, kv hydration, dispose) and its one-row view.
import { describe, expect, mock, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createDipprNotice, DipprNoticeRow } from "@/plugin/tui/altimate/dippr-notice"
import type { DipprNotice } from "@/altimate/workspace/dippr-notice"
import type { ActAs } from "@/altimate/workspace/api-client"

const ACME: ActAs = { url: "https://api.example.test", instance: "acme", apiKey: "k1" }
const offer: DipprNotice = {
  key: "dippr-notice:offer",
  message: "Your Altimate workspace can move to Dippr.",
  action: { label: "Migrate", url: "https://acme.example.test/settings/migrate-to-dippr" },
}
const moved: DipprNotice = {
  key: "dippr-notice:moved",
  message: "This workspace has moved to Dippr",
  action: { label: "View Dippr workspaces", url: "https://acme.example.test/settings/migrate-to-dippr" },
  once: true,
  seen: false,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function harness(options: { ready?: boolean } = {}) {
  const handlers = new Map<string, Set<(event: unknown) => void>>()
  const disposers: (() => void)[] = []
  const controller = new AbortController()
  const layers: { commands: { name: string; title: string; namespace?: string; run: () => void }[]; live: boolean }[] =
    []
  const values = new Map<string, unknown>()
  const kv = {
    ready: options.ready ?? true,
    get: <T,>(key: string, fallback?: T) => (values.has(key) ? values.get(key) : fallback) as T,
    set: (key: string, value: unknown) => void values.set(key, value),
  }
  const api = {
    kv,
    state: { path: { directory: "/repo" } },
    event: {
      on: (type: string, handler: (event: unknown) => void) => {
        const set = handlers.get(type) ?? new Set()
        set.add(handler)
        handlers.set(type, set)
        return () => set.delete(handler)
      },
    },
    lifecycle: {
      signal: controller.signal,
      onDispose: (fn: () => void) => {
        disposers.push(fn)
        return () => {}
      },
    },
    keymap: {
      registerLayer: (layer: { commands: (typeof layers)[number]["commands"] }) => {
        const record = { commands: layer.commands, live: true }
        layers.push(record)
        return () => {
          record.live = false
        }
      },
    },
  }
  let account: ActAs | null = ACME
  let readCredentials = async () => account
  const loads: ReturnType<typeof deferred<DipprNotice | undefined>>[] = []
  const loadWaiters: (() => void)[] = []
  const load = mock(async () => {
    const next = deferred<DipprNotice | undefined>()
    loads.push(next)
    for (const wake of loadWaiters.splice(0)) wake()
    return next.promise
  })
  const open = mock(async (_url: string) => {})
  const state = createDipprNotice(api as never, {
    credentials: () => readCredentials(),
    load: load as never,
    open,
    kvPollMs: 1,
  })
  const emit = (type: string, properties: unknown) => {
    for (const handler of handlers.get(type) ?? []) handler({ type, properties })
  }
  return {
    state,
    kv,
    values,
    load,
    loads,
    open,
    handlers,
    setAccount: (next: ActAs | null) => (account = next),
    /** The next credential read waits for the returned resolver. */
    holdNextCredentialRead: () => {
      const held = deferred<ActAs | null>()
      const normal = readCredentials
      readCredentials = () => {
        readCredentials = normal
        return held.promise
      }
      return held.resolve
    },
    /** Resolves once `load` has been called. */
    nextLoad: () => new Promise<void>((resolve) => loadWaiters.push(resolve)),
    root: (directory = "/repo") => emit("session.created", { info: { id: "ses_root", directory } }),
    child: () => emit("session.created", { info: { id: "ses_child", parentID: "ses_root", directory: "/repo" } }),
    disposeInstance: (directory = "/repo") => emit("server.instance.disposed", { directory }),
    commands: () => layers.filter((l) => l.live).flatMap((l) => l.commands),
    dispose: () => {
      controller.abort()
      for (const fn of disposers) fn()
    },
  }
}

describe("Dippr notice plugin", () => {
  test("a root session shows the notice with its palette commands", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    expect(h.state.notice()).toEqual(offer)
    expect(h.commands().map((c) => [c.title, c.namespace])).toEqual([
      ["Migrate to Dippr", "palette"],
      ["Hide the Dippr notice", "palette"],
    ])
    h.commands()[0].run()
    expect(h.open).toHaveBeenCalledWith(offer.action!.url)
  })

  test("subagent sessions neither look again nor hide the notice", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.child()
    h.child()
    await flush()
    expect(h.load).toHaveBeenCalledTimes(1)
    expect(h.state.notice()).toEqual(offer)
  })

  test("overlapping root sessions share one lookup, and the notice stays up meanwhile", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.root()
    await flush()
    h.root()
    await flush()
    expect(h.load).toHaveBeenCalledTimes(2)
    expect(h.state.notice()).toEqual(offer)
    h.loads[1].resolve(undefined)
    await flush()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands()).toEqual([])
  })

  test("another account hides the notice at once and drops the old answer", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.root()
    await flush()
    h.setAccount({ ...ACME, apiKey: "k2" })
    h.root()
    await flush()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands()).toEqual([])
    h.loads[1].resolve(offer) // the first account's late answer
    await flush()
    expect(h.state.notice()).toBeUndefined()
    h.loads[2].resolve(moved)
    await flush()
    expect(h.state.notice()?.message).toBe(moved.message)
  })

  test("an account change while the lookup is in flight publishes nothing", async () => {
    const h = harness()
    h.root()
    await flush()
    h.setAccount(null)
    h.loads[0].resolve(offer)
    await flush()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands()).toEqual([])
  })

  test("signing out (instance disposal) hides the notice and cancels the lookup in flight", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.root()
    await flush()
    h.setAccount(null)
    h.disposeInstance()
    await flush()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands()).toEqual([])
    h.loads[1].resolve(offer)
    await flush()
    expect(h.state.notice()).toBeUndefined()
  })

  test("an instance disposal for the same account keeps the notice and looks again", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.disposeInstance()
    await flush()
    expect(h.state.notice()).toEqual(offer)
    expect(h.load).toHaveBeenCalledTimes(2)
    h.loads[1].resolve(moved)
    await flush()
    expect(h.state.notice()?.message).toBe(moved.message)
  })

  test("another directory's sessions and disposals are ignored", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.setAccount(null)
    h.root("/elsewhere")
    h.disposeInstance("/elsewhere")
    await flush()
    expect(h.load).toHaveBeenCalledTimes(1)
    expect(h.state.notice()).toEqual(offer)
    expect(h.commands()).toHaveLength(2)
  })

  test("a stale credential read cannot clear a newer account's notice", async () => {
    const h = harness()
    const finishRead = h.holdNextCredentialRead()
    h.root() // reads account A, slowly
    await flush()
    const B = { ...ACME, apiKey: "k2" }
    h.setAccount(B)
    h.root() // reads B, and publishes B's notice
    await flush()
    h.loads[0].resolve(moved)
    await flush()
    expect(h.state.notice()?.message).toBe(moved.message)
    finishRead(ACME) // A's read lands late
    await flush()
    expect(h.state.notice()?.message).toBe(moved.message)
    expect(h.commands().map((c) => c.title)).toEqual(["View Dippr workspaces", "Hide the Dippr notice"])
    expect(h.load).toHaveBeenCalledTimes(1)
  })

  test("Not now stores the dismissal and removes the notice and its commands", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.state.dismiss()
    expect(typeof h.values.get(offer.key)).toBe("number")
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands()).toEqual([])
  })

  test("the moved notice is marked seen when shown; dismissing it keeps the palette command", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(moved)
    await flush()
    expect(typeof h.values.get(moved.key)).toBe("number")
    h.state.dismiss()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands().map((c) => c.title)).toEqual(["View Dippr workspaces"])
    h.commands()[0].run()
    expect(h.open).toHaveBeenCalledWith(moved.action!.url)
  })

  test("an already-seen moved notice registers only its palette command", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve({ ...moved, seen: true })
    await flush()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands().map((c) => c.title)).toEqual(["View Dippr workspaces"])
  })

  test("a session created before the kv store is ready refreshes once it is", async () => {
    const h = harness({ ready: false })
    h.root()
    h.root()
    await flush()
    expect(h.load).not.toHaveBeenCalled()
    const loaded = h.nextLoad()
    h.kv.ready = true
    await loaded
    await flush()
    expect(h.load).toHaveBeenCalledTimes(1)
    h.loads[0].resolve(offer)
    await flush()
    expect(h.state.notice()).toEqual(offer)
  })

  test("dispose removes the listeners, hides the notice and drops the lookup in flight", async () => {
    const h = harness()
    h.root()
    await flush()
    h.loads[0].resolve(offer)
    await flush()
    h.root()
    await flush()
    h.dispose()
    expect(h.state.notice()).toBeUndefined()
    expect(h.commands()).toEqual([])
    expect([...h.handlers.values()].every((set) => set.size === 0)).toBe(true)
    h.loads[1].resolve(offer)
    await flush()
    expect(h.state.notice()).toBeUndefined()
  })
})

describe("Dippr notice row", () => {
  const theme = () => ({ accent: "#00ff00", text: "#ffffff", textMuted: "#888888" }) as never
  const notice = () => ({ ...offer, message: offer.message + " Ask your Owner to move this workspace to Dippr." })

  test.each([100, 40])("renders as one row with both actions at width %d", async (width) => {
    const app = await testRender(
      () => <DipprNoticeRow notice={notice} theme={theme} onVisit={() => {}} onDismiss={() => {}} />,
      { width, height: 6 },
    )
    try {
      await app.renderOnce()
      const rows = app
        .captureCharFrame()
        .split("\n")
        .filter((line) => line.trim().length > 0)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toContain("Migrate")
      expect(rows[0]).toContain("Not now")
      expect(rows[0]).toContain("Your Altimate")
    } finally {
      app.renderer.destroy()
    }
  })
})
