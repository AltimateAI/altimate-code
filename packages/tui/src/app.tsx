import { render, TimeToFirstDraw, useRenderer, useTerminalDimensions } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { Deferred, Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
// altimate_change start — upstream_fix: persist update availability for footer indicator
import { UPGRADE_KV_KEY } from "./component/upgrade-indicator-utils"
// altimate_change end
import { ClipboardProvider, useClipboard } from "./context/clipboard"
import { ExitProvider, useExit } from "./context/exit"
// altimate_change start — onboarding funnel telemetry seam
import {
  OnboardingTelemetryProvider,
  useOnboardingTelemetry,
  type TrackOnboarding,
} from "./context/onboarding-telemetry"
// altimate_change end
import { EpilogueProvider } from "./context/epilogue"
import * as Selection from "./util/selection"
import { createCliRenderer, MouseButton, type CliRenderer } from "@opentui/core"
import { RouteProvider, useRoute } from "./context/route"
import {
  Switch,
  Match,
  createEffect,
  createMemo,
  ErrorBoundary,
  createSignal,
  onMount,
  onCleanup,
  batch,
  Show,
  on,
} from "solid-js"
import { TuiPathsProvider, TuiStartupProvider, TuiTerminalEnvironmentProvider, useTuiStartup } from "./context/runtime"
import { DialogProvider, useDialog } from "./ui/dialog"
// altimate_change start — /auth (gateway sign-in) + /connect (curated welcome picker)
// + /logout commands
import { DialogAltimateAuth } from "./component/dialog-provider"
import {
  DialogModelWelcome,
  useReady,
  useSetupComplete,
  markFirstRunActive,
  resetSetupComplete,
  useFirstRunOpenedThisLaunch,
  useAltimateBaseDisclosureNotice,
  useRetiredAnthropicLoginNotice,
} from "./component/altimate-onboarding"
// altimate_change end
// altimate_change — Part 2 scan gate (fires once when Part 1 first completes)
import { DialogScanGate } from "./component/dialog-scan-gate"
import { ErrorComponent } from "./component/error-component"
import { PluginRouteMissing } from "./component/plugin-route-missing"
import { ProjectProvider, useProject } from "./context/project"
import { EditorContextProvider } from "./context/editor"
import { useEvent } from "./context/event"
import { SDKProvider, useSDK } from "./context/sdk"
import { StartupLoading } from "./component/startup-loading"
import { SyncProvider, useSync } from "./context/sync"
import { DataProvider } from "./context/data"
// altimate_change — fixes #1301 (Codex review, P2): `ALTIMATE_BASE_MIGRATION_DECLINED_KEY` moved
// to local.tsx so `local.model.hasUsableFreeDefault()` can read the same kv key.
import { LocalProvider, useLocal, ALTIMATE_BASE_MIGRATION_DECLINED_KEY, shouldSkipOnboardingAtStartup, shouldFireFirstRunFunnelAtStartup } from "./context/local"
import { DialogModel } from "./component/dialog-model"
import { useConnected } from "./component/use-connected"
import { DialogMcp } from "./component/dialog-mcp"
import { DialogStatus } from "./component/dialog-status"
import { DialogThemeList } from "./component/dialog-theme-list"
import { DialogHelp } from "./ui/dialog-help"
import { DialogAgent } from "./component/dialog-agent"
// altimate_change - yolo mode confirmation gate
import { DialogYoloConfirm } from "./component/dialog-yolo-confirm"
import { DialogSessionList } from "./component/dialog-session-list"
import { DialogWorkspaceList } from "./component/dialog-workspace-list"
import { DialogConsoleOrg } from "./component/dialog-console-org"
import { ThemeProvider, useTheme } from "./context/theme"
import { Home } from "./routes/home"
import { Session } from "./routes/session"
// altimate_change — fixes #1301: `usePromptHistory` also carries a "returning user" signal
// (`hadHistoryAtStartup`) that the startup migration decision below consults.
import { PromptHistoryProvider, usePromptHistory } from "./component/prompt/history"
import { FrecencyProvider } from "./component/prompt/frecency"
import { PromptStashProvider } from "./component/prompt/stash"
import { DialogAlert } from "./ui/dialog-alert"
import { DialogConfirm } from "./ui/dialog-confirm"
import { logoutTarget, logoutTitle } from "./util/logout-target" // altimate_change — /logout
import { ToastProvider, useToast } from "./ui/toast"
import { isDefaultTitle } from "./util/session"
import { KVProvider, useKV } from "./context/kv"
import * as Model from "./util/model"
import { ArgsProvider, useArgs, type Args } from "./context/args"
import open from "open"
import { PromptRefProvider, usePromptRef } from "./context/prompt"
import { TuiConfigProvider, useTuiConfig, type TuiConfig } from "./config"
import { createTuiApiAdapters } from "./plugin/adapters"
import { createTuiApi } from "./plugin/api"
import { createPluginRuntime, PluginRuntimeProvider, usePluginRuntime, type TuiPluginHost } from "./plugin/runtime"
import { CommandPaletteDialog } from "./component/command-palette"
import {
  COMMAND_PALETTE_COMMAND,
  OPENCODE_BASE_MODE,
  OpencodeKeymapProvider,
  registerOpencodeKeymap,
  useBindings,
  useOpencodeKeymap,
} from "./keymap"

import type { EventSource, AltimateBaseRegisterFn } from "./context/sdk"
import { DialogVariant } from "./component/dialog-variant"
import { createTuiAttention } from "./attention"
import * as TuiAudio from "./audio"
import { win32DisableProcessedInput, win32FlushInputBuffer } from "./terminal-win32"
import { destroyRenderer } from "./util/renderer"
// altimate_change start — terminal restore on an unclean exit
import { restoreTerminalOnUncleanExit } from "./util/terminal-restore"
// altimate_change end
import { cliErrorMessage, errorFormat } from "./util/error"
// altimate_change start — fix: pure helper extracted to terminal-detection for test coverage (#704)
import { detectModeFromCOLORFGBG } from "./terminal-detection"
// altimate_change end

const appGlobalBindingCommands = [
  "session.list",
  "session.new",
  "session.quick_switch.1",
  "session.quick_switch.2",
  "session.quick_switch.3",
  "session.quick_switch.4",
  "session.quick_switch.5",
  "session.quick_switch.6",
  "session.quick_switch.7",
  "session.quick_switch.8",
  "session.quick_switch.9",
] as const

const appBindingCommands = [
  "command.palette.show",
  "model.list",
  "model.cycle_recent",
  "model.cycle_recent_reverse",
  "model.cycle_favorite",
  "model.cycle_favorite_reverse",
  "agent.list",
  "mcp.list",
  "agent.cycle",
  "agent.cycle.reverse",
  // altimate_change start — yolo mode toggle (ctrl+y). App-scope rather than session-scope
  // so the shortcut and its hint exist on the welcome screen too, before the first prompt
  // has created a session.
  "session.yolo.toggle",
  // altimate_change end
  "variant.cycle",
  "variant.list",
  "provider.connect",
  "console.org.switch",
  "opencode.status",
  "theme.switch",
  "theme.switch_mode",
  "theme.mode.lock",
  "help.show",
  "docs.open",
  "workspace.list",
  "app.debug",
  "app.console",
  "app.heap_snapshot",
  "terminal.suspend",
  "terminal.title.toggle",
  "app.toggle.animations",
  "app.toggle.file_context",
  "app.toggle.diffwrap",
  "app.toggle.paste_summary",
  "app.toggle.session_directory_filter",
] as const

export type TuiInput = {
  url: string
  args: Args
  config: TuiConfig.Resolved
  onSnapshot?: () => Promise<string[]>
  directory?: string
  fetch?: typeof fetch
  headers?: RequestInit["headers"]
  events?: EventSource
  pluginHost: TuiPluginHost
  // altimate_change start — host-injected Altimate Base registration (no consent gate); see
  // context/sdk.tsx's AltimateBaseRegisterFn. Absent for an attached TUI, which falls back to the
  // HTTP route directly.
  registerAltimateBase?: AltimateBaseRegisterFn
  // altimate_change end
  // altimate_change start — onboarding funnel telemetry, injected by the host (packages/tui cannot
  // reach the Telemetry module). Optional: absent means no tracking, not an error.
  onTelemetry?: TrackOnboarding
  // altimate_change end
}

function errorMessage(error: unknown) {
  if (
    typeof error === "object" &&
    error !== null &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "message" in error.data &&
    typeof error.data.message === "string"
  ) {
    return error.data.message
  }
  return error instanceof Error ? error.message : String(error)
}

function isVersionGreater(left: string, right: string) {
  const parse = (value: string) => {
    const [core, prerelease] = value.replace(/^v/, "").split("-", 2)
    return { core: core.split(".").map((part) => Number.parseInt(part, 10) || 0), prerelease }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < Math.max(a.core.length, b.core.length); index++) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference) return difference > 0
  }
  if (a.prerelease === b.prerelease) return false
  if (!a.prerelease) return true
  if (!b.prerelease) return false
  return a.prerelease.localeCompare(b.prerelease, undefined, { numeric: true }) > 0
}

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  const global = yield* Global.Service
  const exit = { epilogue: undefined as string | undefined, reason: undefined as unknown }
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const renderer = yield* Effect.acquireRelease(
        Effect.tryPromise(() =>
          createCliRenderer({
            externalOutputMode: "passthrough",
            targetFps: 60,
            gatherStats: false,
            exitOnCtrlC: false,
            useKittyKeyboard: {},
            autoFocus: false,
            openConsoleOnError: false,
            useMouse: !Flag.OPENCODE_DISABLE_MOUSE && input.config.mouse,
            consoleOptions: {
              keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
            },
          }),
        ),
        (renderer) =>
          Effect.sync(() => {
            destroyRenderer(renderer)
          }),
      )
      win32DisableProcessedInput()
      // altimate_change start — reset terminal modes if the process exits without the teardown below
      yield* Effect.acquireRelease(
        Effect.sync(() => restoreTerminalOnUncleanExit(renderer, { shutdown: () => destroyRenderer(renderer) })),
        (unregister) => Effect.sync(unregister),
      )
      // altimate_change end
      const keymap = createDefaultOpenTuiKeymap(renderer)
      yield* Effect.acquireRelease(
        Effect.sync(() => registerOpencodeKeymap(keymap, renderer, input.config)),
        (unregister) => Effect.sync(unregister),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          try {
            await input.pluginHost.dispose()
          } catch (error) {
            console.error("Failed to dispose TUI plugins", error)
          }
        }),
      )
      yield* Effect.addFinalizer(() => Effect.sync(TuiAudio.dispose))
      const shutdown = yield* Deferred.make<unknown>()
      const onSighup = () => destroyRenderer(renderer)
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("SIGHUP", onSighup)),
        () => Effect.sync(() => process.off("SIGHUP", onSighup)),
      )
      renderer.once("destroy", () => Deferred.doneUnsafe(shutdown, Effect.void))
      const pluginRuntime = createPluginRuntime()

      yield* Effect.tryPromise(async () => {
        // Prewarm palette before ThemeProvider mounts so `system` theme avoids a first-paint fallback flash.
        void renderer.getPalette({ size: 16 }).catch(() => undefined)
        // altimate_change start — fix: check COLORFGBG eagerly to avoid 1s startup delay on terminals without OSC 11 (#704)
        const envMode = detectModeFromCOLORFGBG(process.env.COLORFGBG)
        const mode = envMode === "light" ? "light" : ((await renderer.waitForThemeMode(1000)) ?? "dark")
        // altimate_change end
        if (renderer.isDestroyed) return

        await render(() => {
          return (
            <ExitProvider
              exit={(reason) => {
                if (renderer.isDestroyed) return
                exit.reason = reason
                destroyRenderer(renderer)
              }}
            >
            {/* altimate_change start — onboarding telemetry seam. Mounted here, above
                DialogProvider, because dialog contents render as a sibling of DialogProvider's
                children and cannot see anything provided inside it. Defaults to a no-op so
                hosts that do not supply a tracker (tests, embedders) work unchanged. */}
            <OnboardingTelemetryProvider track={input.onTelemetry ?? (() => {})}>
              <EpilogueProvider set={(value) => (exit.epilogue = value)}>
                <ErrorBoundary fallback={(error, reset) => <ErrorComponent error={error} reset={reset} mode={mode} />}>
                  <TuiPathsProvider
                    value={{
                      cwd: process.cwd(),
                      home: global.home,
                      state: global.state,
                      worktree: global.data + "/worktree",
                    }}
                  >
                    <TuiTerminalEnvironmentProvider
                      value={{
                        platform: process.platform,
                        multiplexer: process.env.TMUX ? "tmux" : process.env.STY ? "screen" : undefined,
                        displayServer: process.env.WAYLAND_DISPLAY
                          ? "wayland"
                          : process.env.DISPLAY
                            ? "x11"
                            : undefined,
                      }}
                    >
                      <TuiStartupProvider
                        value={{
                          initialRoute: process.env.OPENCODE_ROUTE ? JSON.parse(process.env.OPENCODE_ROUTE) : undefined,
                          skipInitialLoading: Boolean(process.env.OPENCODE_FAST_BOOT),
                        }}
                      >
                        <ClipboardProvider>
                          <OpencodeKeymapProvider keymap={keymap}>
                            <ArgsProvider {...input.args}>
                              <KVProvider>
                                <ToastProvider>
                                  <RouteProvider
                                    initialRoute={
                                      input.args.continue
                                        ? {
                                            type: "session",
                                            sessionID: "dummy",
                                          }
                                        : undefined
                                    }
                                  >
                                    <TuiConfigProvider config={input.config}>
                                      <PluginRuntimeProvider value={pluginRuntime}>
                                        <SDKProvider
                                          url={input.url}
                                          directory={input.directory}
                                          fetch={input.fetch}
                                          headers={input.headers}
                                          events={input.events}
                                          registerAltimateBase={input.registerAltimateBase} // altimate_change — no consent gate; see context/sdk.tsx's AltimateBaseRegisterFn
                                        >
                                          <ProjectProvider>
                                            <SyncProvider>
                                              <DataProvider>
                                                <ThemeProvider mode={mode}>
                                                  <LocalProvider>
                                                    <PromptStashProvider>
                                                      <DialogProvider>
                                                        <FrecencyProvider>
                                                          <PromptHistoryProvider>
                                                            <PromptRefProvider>
                                                              <EditorContextProvider>
                                                                <App
                                                                  onSnapshot={input.onSnapshot}
                                                                  pluginHost={input.pluginHost}
                                                                />
                                                              </EditorContextProvider>
                                                            </PromptRefProvider>
                                                          </PromptHistoryProvider>
                                                        </FrecencyProvider>
                                                      </DialogProvider>
                                                    </PromptStashProvider>
                                                  </LocalProvider>
                                                </ThemeProvider>
                                              </DataProvider>
                                            </SyncProvider>
                                          </ProjectProvider>
                                        </SDKProvider>
                                      </PluginRuntimeProvider>
                                    </TuiConfigProvider>
                                  </RouteProvider>
                                </ToastProvider>
                              </KVProvider>
                            </ArgsProvider>
                          </OpencodeKeymapProvider>
                        </ClipboardProvider>
                      </TuiStartupProvider>
                    </TuiTerminalEnvironmentProvider>
                  </TuiPathsProvider>
                </ErrorBoundary>
              </EpilogueProvider>
            </OnboardingTelemetryProvider>
            {/* altimate_change end */}
            </ExitProvider>
          )
        }, renderer)
      })
      yield* Deferred.await(shutdown)
      return { epilogue: exit.epilogue, reason: exit.reason }
    }),
  )
  yield* Effect.sync(() => {
    win32FlushInputBuffer()
    if (result.reason !== undefined)
      process.stderr.write((cliErrorMessage(result.reason) ?? errorFormat(result.reason)) + "\n")
    if (result.epilogue) process.stdout.write(result.epilogue + "\n")
  })
})

function App(props: { onSnapshot?: () => Promise<string[]>; pluginHost: TuiPluginHost }) {
  const startup = useTuiStartup()
  const tuiConfig = useTuiConfig()
  const route = useRoute()
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const dialog = useDialog()
  const local = useLocal()
  const kv = useKV()
  const keymap = useOpencodeKeymap()
  const event = useEvent()
  const sdk = useSDK()
  const toast = useToast()
  // altimate_change start — non-blocking replacement for the old consent dialog's disclosure text
  useAltimateBaseDisclosureNotice()
  // altimate_change — once: an old Claude Pro/Max login from the removed Anthropic sign-in no longer connects
  useRetiredAnthropicLoginNotice()
  // altimate_change end
  const themeState = useTheme()
  const { theme, mode, setMode, locked, lock, unlock } = themeState
  const sync = useSync()
  const project = useProject()
  const exit = useExit()
  const promptRef = usePromptRef()
  const pluginRuntime = usePluginRuntime()
  // altimate_change start — fixes #1301: "returning user" signal for the startup migration
  // decision below; see prompt/history.tsx.
  const promptHistory = usePromptHistory()
  // altimate_change end
  const attention = createTuiAttention({ renderer, config: tuiConfig, kv })
  const clipboard = useClipboard()

  const api = createTuiApi(
    createTuiApiAdapters({
      version: InstallationVersion,
      tuiConfig,
      dialog,
      keymap,
      kv,
      route,
      routes: pluginRuntime.routes,
      event,
      sdk,
      sync,
      theme: themeState,
      toast,
      renderer,
      attention,
      Slot: pluginRuntime.Slot,
      // altimate_change start — expose the active prompt ref to plugins (prompt-enhance)
      promptRef,
      // altimate_change end
    }),
  )
  const [ready, setReady] = createSignal(false)
  props.pluginHost
    .start({
      api,
      config: tuiConfig,
      runtime: pluginRuntime,
      dispose: () => attention.dispose(),
    })
    .catch((error) => {
      console.error("Failed to load TUI plugins", error)
    })
    .finally(() => {
      setReady(true)
    })

  // Let selection copy/dismiss win ahead of normal bindings when explicit copy is required.
  const offSelectionKeys = keymap.intercept(
    "key",
    ({ event }) => {
      if (!Flag.OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT) return
      Selection.handleSelectionKey(renderer, toast, event, clipboard)
    },
    { priority: 1 },
  )
  onCleanup(() => {
    offSelectionKeys()
    attention.dispose()
  })

  // Wire up console copy-to-clipboard via opentui's onCopySelection callback
  renderer.console.onCopySelection = async (text: string) => {
    if (!text || text.length === 0) return

    await clipboard
      .write?.(text)
      .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(toast.error)

    renderer.clearSelection()
  }
  const [terminalTitleEnabled, setTerminalTitleEnabled] = createSignal(kv.get("terminal_title_enabled", true))
  const [pasteSummaryEnabled, setPasteSummaryEnabled] = createSignal(
    kv.get("paste_summary_enabled", !sync.data.config.experimental?.disable_paste_summary),
  )

  // Update terminal window title based on current route and session
  createEffect(() => {
    if (!terminalTitleEnabled() || Flag.OPENCODE_DISABLE_TERMINAL_TITLE) return

    if (route.data.type === "home") {
      renderer.setTerminalTitle("Altimate Code")
      return
    }

    if (route.data.type === "session") {
      const session = sync.session.get(route.data.sessionID)
      if (!session || isDefaultTitle(session.title)) {
        renderer.setTerminalTitle("Altimate Code")
        return
      }

      const title = session.title.length > 40 ? session.title.slice(0, 37) + "..." : session.title
      renderer.setTerminalTitle(`OC | ${title}`)
      return
    }

    if (route.data.type === "plugin") {
      renderer.setTerminalTitle(`OC | ${route.data.id}`)
    }
  })

  const args = useArgs()
  onMount(() => {
    batch(() => {
      if (args.agent) local.agent.set(args.agent)
      if (args.model) {
        const { providerID, modelID } = Model.parse(args.model)
        if (!providerID || !modelID)
          return toast.show({
            variant: "warning",
            message: `Invalid model format: ${args.model}`,
            duration: 3000,
          })
        local.model.set({ providerID, modelID }, { recent: true })
      }
      if (args.sessionID && !args.fork) {
        route.navigate({
          type: "session",
          sessionID: args.sessionID,
        })
      }
    })
  })

  let continued = false
  createEffect(() => {
    // When using -c, session list is loaded in blocking phase, so we can navigate at "partial"
    if (continued || sync.status === "loading" || !args.continue) return
    const match = sync.data.session
      .toSorted((a, b) => b.time.updated - a.time.updated)
      .find((x) => x.parentID === undefined)?.id
    if (match) {
      continued = true
      if (args.fork) {
        void sdk.client.session.fork({ sessionID: match }).then((result) => {
          if (result.data?.id) {
            route.navigate({ type: "session", sessionID: result.data.id })
          } else {
            toast.show({ message: "Failed to fork session", variant: "error" })
          }
        })
      } else {
        route.navigate({ type: "session", sessionID: match })
      }
    }
  })

  // Handle --session with --fork: wait for sync to be fully complete before forking
  // (session list loads in non-blocking phase for --session, so we must wait for "complete"
  // to avoid a race where reconcile overwrites the newly forked session)
  let forked = false
  createEffect(() => {
    if (forked || sync.status !== "complete" || !args.sessionID || !args.fork) return
    forked = true
    void sdk.client.session.fork({ sessionID: args.sessionID }).then((result) => {
      if (result.data?.id) {
        route.navigate({ type: "session", sessionID: result.data.id })
      } else {
        toast.show({ message: "Failed to fork session", variant: "error" })
      }
    })
  })

  // altimate_change start — connection + onboarding readiness. `connected` tracks a
  // paid/BYOK provider; `onboardingReady` also counts a completed first-run setup pick
  // (e.g. Altimate Base) and gates first-run chat/tips (see component/altimate-onboarding.tsx).
  // Distinct from the plugin-host `ready` signal above (line ~408), which tracks TUI
  // plugin startup, not onboarding state.
  const connected = useConnected()
  const onboardingReady = useReady()
  // altimate_change — setup completion alone (no `connected()` term); see the scan-gate effect
  const setupComplete = useSetupComplete()
  // altimate_change — cubic review (3986532221): see `firstRunOpenedThisLaunch`'s declaration in
  // altimate-onboarding.tsx
  const firstRunOpenedThisLaunch = useFirstRunOpenedThisLaunch()
  // altimate_change — onboarding funnel tracker (no-op when the host injected none)
  const trackOnboarding = useOnboardingTelemetry()
  // altimate_change end

  // altimate_change start — fixes #1301: move the retired Big Pickle default — and more broadly
  // any implicit free public Zen default — to Altimate Base. Already-registered users migrate
  // immediately. Returning users who are not yet registered see the existing logging disclosure
  // first; an explicit No is remembered and leaves their model untouched. A brand-new user (no
  // history anywhere) falls straight through to the ordinary first-run picker below: the
  // migration disclosure reads as "your existing default changed," which is meaningless on a
  // first launch.
  //
  // SINGLE DECISION: this used to be two independent `createEffect`s — one deciding migration,
  // one deciding the first-run picker — each guarded only by its own one-shot latch. That missed
  // every path where migration exits WITHOUT showing a dialog (silent migration, a prior
  // decline, no consent operation available), and separately a `dialog.replace()` that loses a
  // race to another dialog and returns `false`: latching "handled" before checking the replace
  // result would suppress the first-run picker without migration ever actually being shown.
  // Merging both into one decision, made once, closes both gaps: there is exactly one launch-time
  // verdict — migrate silently, show the migration disclosure, or fall through to today's
  // first-run logic — and only ONE of those branches is allowed to latch "handled".
  let startupDecisionHandled = false
  // Armed only when THIS launch starts genuinely un-onboarded (so the Part 2 scan
  // gate below fires after the user completes first-run setup — not for a returning
  // user whose onboardingReady merely flips false→true once sync loads providers).
  let armScanGate = false
  createEffect(() => {
    if (startupDecisionHandled) return
    // Decide only once the plugin host has started, sync has finished loading providers, the
    // persisted model selection has loaded, AND prompt history has loaded. `ready()` alone is
    // plugin-host startup, which can settle before sync populates `sync.data.provider` —
    // deciding then would transiently see a returning (connected) user as un-onboarded and
    // re-show the picker + scan gate (see the regression this effect guards against, above).
    // `sync.status` is the provider-load signal (same one used for continue/fork above).
    // `local.model.ready` guards a parallel race: `model.json`'s read is async, and if provider
    // sync finishes first, the legacy/returning checks below would see an empty recent list and
    // misclassify a returning user as fresh. `promptHistory.loaded()` guards the same race for
    // the "returning user" signal immediately below. `kv.ready` guards the SAME race for the
    // decline check immediately below (PR #1302 review, P1): without it, a launch where kv.json's
    // read is still in flight sees an actually-declined user as un-declined and silently migrates
    // to Base before kv hydration can ever re-run this effect.
    if (!ready() || sync.status !== "complete" || !local.model.ready || !promptHistory.loaded() || !kv.ready) return

    // ---- Migration ----
    // A previous decline is checked FIRST, before registration state or eligibility. Registering
    // Altimate Base for one task is not consent to move a free default that the user already
    // refused to move; without this the decline is silently overridden on every later launch.
    // altimate_change — PR #1302 review, P1 (Cursor + cubic): also honor the model.json flag, not
    // only the kv key. `hasUsableFreeDefault()` already ORs both; this gate must too, or a launch
    // where only the model.json flag is set (kv unread, or written from a different code path)
    // can migrate right past a refusal that's actually on record.
    const previouslyDeclined =
      kv.get(ALTIMATE_BASE_MIGRATION_DECLINED_KEY, false) || local.model.declinedManagedBaseDefault()
    if (!previouslyDeclined && local.model.usesLegacyDefault()) {
      const altimateBaseAvailable = sync.data.provider.some(
        (provider) => provider.id === "altimate-free" && Boolean(provider.models?.["altimate-base"]),
      )
      // altimate_change — fixes #1301 (Codex review round 2, P1): an older picker-written Zen
      // recent (predating the `explicitDefault` marker) is still the user's own past pick, not a
      // truly implicit default — silently sweeping it into Base when registered skips the
      // disclosure entirely. Big Pickle keeps today's behavior (always silent when registered);
      // see `hasOwnPickOfImplicitDefault`'s declaration in local.tsx.
      if (altimateBaseAvailable && !local.model.hasOwnPickOfImplicitDefault()) {
        startupDecisionHandled = true
        local.model.migrateLegacyDefault()
        return
      }

      // altimate_change — Base isn't registered yet (autoRegister may still be in flight, or
      // failed/skipped) and the user has an own explicit pick of the legacy default, so there's
      // nothing to silently migrate this launch. There is no more blocking disclosure dialog to
      // fall back to — `returning` and `previouslyDeclined` above are still honored for the
      // silent path, but neither gates a prompt any more. Fall through to first-run logic below.
    }

    // ---- First-run onboarding gate ----
    // On a fresh launch with no usable model, open the curated provider picker as the entry
    // point (chat input stays visible; submit is gated in the prompt until setup completes).
    // A Big Pickle (or other legacy implicit) selection proves this is an existing user, even
    // though that zero-cost provider does not satisfy useConnected(). The migration branch above
    // owns any consent prompt for that case; never overwrite it with the first-run picker.
    // altimate_change — fixes #1301 (Codex review, P2): `hasUsableFreeDefault()` covers the
    // broader case — a free Zen model the user explicitly picked, or already declined migrating
    // away from — the same way `hasExistingLegacySelection()` always covered Big Pickle. It also
    // folds in `hasOwnPickOfImplicitDefault()` (an older picker-written free-Zen recent with no
    // `explicitDefault` marker and no consent operation available) directly now — Codex review
    // round 2, P2/P3: that case needs to be recognized everywhere `hasUsableFreeDefault()` is
    // (in particular `useReady()`/the prompt gate), not only here at startup, or the SAME user
    // hits the picker again on their next submit and loses whatever they typed. See
    // `hasUsableFreeDefault`'s declaration in local.tsx for where the fold now lives.
    // altimate_change start — Kilo review round 6 (3986171188): `shouldSkipOnboardingAtStartup`
    // — see its declaration in local.tsx — added a discriminator for "did first-run genuinely
    // complete THIS launch". Without it, an impatient first-run user who submits before this
    // effect settles — the prompt gate (component/prompt/index.tsx) opens the picker on its own,
    // they pick a free Zen model, `set()` marks it explicit/recent and `markSetupComplete()` runs
    // — made `hasUsableFreeDefault()` true by the time THIS effect finally runs, latching here
    // and returning before the `onboardingReady()` branch below (which exists for exactly this
    // impatient-user case, per its own comment) ever got a chance to fire the funnel telemetry
    // and `openScanGate()`.
    //
    // cubic review (3986532221): a bare `setupComplete()` is NOT that discriminator — it is a
    // global flag `markSetupComplete()` sets for ANY model selection, first-run or not, so a
    // RETURNING user (`hasExistingLegacySelection()` or `hasUsableFreeDefault()` already true)
    // who does an ordinary `/model` switch while this effect is still settling ALSO makes
    // `setupComplete()` true — which used to fall through to the `onboardingReady()` branch and
    // fire onboarding telemetry + open the scan gate for a routine model change, not a first run.
    // `firstRunOpenedThisLaunch()` (see its declaration in altimate-onboarding.tsx) is the fix: a
    // one-way latch set only when the first-run picker itself actually opened THIS launch (this
    // effect's own fallthrough below, or the prompt gate's equivalent) — `setupComplete() &&
    // firstRunOpenedThisLaunch()` is true only for a GENUINE first-run completion. A returning
    // user's routine switch never sets `firstRunOpenedThisLaunch()`, so it correctly reads false
    // and this branch keeps skipping for them, exactly as before this whole discriminator existed.
    // A paid pick is unaffected either way: `hasUsableFreeDefault()` requires a free model, so it
    // was never true for one.
    if (
      shouldSkipOnboardingAtStartup(
        local.model.hasExistingLegacySelection(),
        // `=== true`: `hasUsableFreeDefault()` can also return `"pending"` (see its declaration
        // and `hasUsableFreeDefaultGated` in local.tsx) — but this whole effect already returned
        // early above unless `kv.ready`, so it is always a plain boolean by the time it runs
        // here; the explicit check just satisfies the union type without widening it elsewhere.
        local.model.hasUsableFreeDefault() === true,
        setupComplete() && firstRunOpenedThisLaunch(),
      )
    ) {
      startupDecisionHandled = true
      return
    }
    // altimate_change end
    if (onboardingReady()) {
      // Not necessarily a returning user. The prompt gate (component/prompt/index.tsx) opens the
      // same picker as soon as the user tries to submit, which can happen BEFORE sync finishes
      // hydrating — and completing setup there makes onboardingReady() true by the time this
      // effect finally runs. Bailing out then skipped the funnel and the scan gate entirely for
      // exactly the impatient-user case.
      startupDecisionHandled = true
      // altimate_change — Codex re-review round 9: `setupComplete()` alone is NOT a safe
      // discriminator here either — same class of bug as the `shouldSkipOnboardingAtStartup`
      // branch above (cubic 3986532221), just reached from a different starting condition. A
      // RETURNING user with a configured legacy default (e.g. Big Pickle) whose OWN skip
      // predicates (`hasExistingLegacySelection()`/`hasUsableFreeDefault()`) are both false —
      // because they switched `/model` to a PAID model, which neither predicate covers — still
      // reaches `onboardingReady() === true` via `connected()`. If that `/model` switch raced
      // this same startup effect, `setupComplete()` is true too, even though no first-run picker
      // ever opened this launch. `firstRunOpenedThisLaunch()` (its declaration in
      // altimate-onboarding.tsx) is required alongside it, same as the branch above: true only
      // when the first-run picker itself actually opened THIS launch (this effect's own
      // fallthrough below, or the prompt gate's equivalent).
      if (shouldFireFirstRunFunnelAtStartup(setupComplete(), firstRunOpenedThisLaunch())) {
        // Deliberately NOT markFirstRunActive() again here: it was already latched at the point
        // the picker opened (this branch only reaches telemetry when `firstRunOpenedThisLaunch()`
        // is already true), and `markSetupComplete()` has already run on this branch and will not
        // run again — re-marking here would keep `firstRunActive` (the OTHER, resettable signal)
        // true for the rest of the session and make every later `/model` switch emit funnel
        // events. The three events below are emitted directly and do not consult it.
        scanGateShown = true
        trackOnboarding({ name: "onboarding_started" })
        trackOnboarding({ name: "onboarding_completed" })
        trackOnboarding({ name: "scan_gate_shown" })
        openScanGate()
      }
      // altimate_change end
      return
    }
    // altimate_change start — fixes #1301 (Codex review, P2): latch (and arm the scan gate) only
    // AFTER a successful replacement, not before. `dialog.replace()` can lose a race to another
    // dialog and return `false` without opening anything; latching first left the decision
    // "handled" and the scan gate armed for a picker nobody ever saw. Telemetry and
    // `markFirstRunActive()` move with it — emitting "the first-run flow started" for a picker
    // that never opened would be equally wrong.
    const shown = dialog.replace(() => <DialogModelWelcome trigger="first_run" />)
    if (!shown) return
    armScanGate = true
    markFirstRunActive()
    // altimate_change — funnel: top of the first-run flow. Emitted only on the branch that
    // actually opens the gate, so returning users never enter the funnel.
    trackOnboarding({ name: "onboarding_started" })
    startupDecisionHandled = true
    // altimate_change end
  })

  // altimate_change start — Part 2 scan gate: fire EXACTLY once, when the user has actually
  // finished picking a model during a first run.
  //
  // Two independent guards, because there are two ways this gate goes wrong:
  //
  // 1. `armScanGate` (set above only when this launch started un-onboarded) keeps a RETURNING
  //    user from seeing it — including one who later opens /model and picks a model, which does
  //    set setupComplete.
  // 2. The trigger is setupComplete, NOT useReady(). useReady() also counts `connected()`, which
  //    flips as soon as a provider lands in sync data — and the BYOK confirm handlers do exactly
  //    that inside `await sync.bootstrap()` before going on to open the model picker
  //    (dialog-provider.tsx ApiMethod/CodeMethod). Triggering on readiness mounted this gate
  //    mid-handler, the handler's own `dialog.replace(<DialogModel/>)` destroyed it a moment
  //    later, and the one-shot latch meant it never came back: `/onboard-connect` was never
  //    submitted, so every activation event was unreachable for BYOK users while
  //    `onboarding_completed` and `scan_gate_shown` were still reported for a gate nobody saw.
  //
  // setupComplete is only set once a model is genuinely chosen (dialog-model.tsx, the Altimate Base
  // accept path, and the gateway auto-select), which is what this gate and the spec both mean.
  // `prev === false` still requires a genuine transition. We do NOT auto-scan — the gate asks.
  let scanGateShown = false
  // Single recorder for every way the gate can resolve, latched so the close handler below cannot
  // double-count after a real choice. Hoisted out of the effect because the early-return branch
  // above opens the same gate.
  let scanChoiceRecorded = false
  function recordScanChoice(choice: "scan" | "skip" | "dismissed") {
    if (scanChoiceRecorded) return
    scanChoiceRecorded = true
    trackOnboarding({ name: "scan_gate_choice", choice })
  }
  createEffect(
    on(setupComplete, (isComplete, prev) => {
      if (scanGateShown || !armScanGate) return
      if (isComplete && prev === false) {
        scanGateShown = true
        // altimate_change — funnel: Part 1 finished (a model is ready) and the gate is opening.
        // This false→true transition is exactly the ticket's "onboarding_completed" definition,
        // so both events are emitted from it.
        trackOnboarding({ name: "onboarding_completed" })
        trackOnboarding({ name: "scan_gate_shown" })
        openScanGate()
      }
    }),
  )
  // Function declaration (hoisted) so the pre-completed-setup branch above can open the same gate.
  function openScanGate() {
    dialog.replace(
      () => (
        <DialogScanGate
          onOutcome={(outcome) => recordScanChoice(outcome)}
          onChoose={(arg) => {
              // altimate_change — funnel: emitted here rather than inside the gate because the
              // dialog overlay renders outside the provider tree; `onChoose` is already the
              // established way to hand the gate something it cannot reach itself.
            // Recorded by onOutcome above, which the gate calls before dialog.clear().
            // Yes → /onboard-connect scan; No → /onboard-connect skip.
            // Both branches now have a real follow-up: `scan` runs
            // project_scan and branches into the discovery UX; `skip`
            // asks what the user is working on and offers the activation
            // menu (sample dbt, downstream impact, SQL PR, or free chat).
            // Template lives at packages/opencode/src/command/template/onboard-connect.txt.
            const ref = promptRef.current
            if (!ref) {
              // The prompt should be mounted by the time the gate resolves, but
              // if it isn't, don't silently drop the user's choice — tell them
              // how to continue instead of a dead keypress.
              toast.show({
                message: `Run /onboard-connect ${arg} to continue.`,
                variant: "error",
              })
              return
            }
            ref.set({ input: `/onboard-connect ${arg}`, parts: [] })
            ref.submit()
          }}
        />
      ),
      // altimate_change — funnel: DialogProvider invokes this on EVERY close, including the
      // Escape key and click-away, which never reach the gate's own inline `esc` control. The
      // latch inside recordScanChoice makes it a no-op once a real choice was made.
      () => recordScanChoice("dismissed"),
    )
  }
  // altimate_change end
  const currentWorktreeWorkspace = createMemo(() => {
    const workspaceID = project.workspace.current()
    if (!workspaceID) return
    const workspace = project.workspace.get(workspaceID)
    if (workspace?.type !== "worktree" || !workspace.directory) return
    return workspace
  })
  // altimate_change start — /logout: the provider behind the current model, and how to sign out of it
  const logoutTargetNow = createMemo(() => logoutTarget(local.model.current(), sync.data.provider))

  async function logoutCurrentProvider() {
    const target = logoutTargetNow()
    if (!target) return
    if (target.kind === "external") {
      toast.show({ variant: "warning", message: target.hint, duration: 6000 })
      return
    }
    const confirmed = await DialogConfirm.show(dialog, "Log out", `Log out of ${target.label}?`)
    if (confirmed !== true) return
    const othersConnected = sync.data.provider_next.connected.some((id) => id !== target.providerID)
    if (target.kind === "gateway") {
      // The gateway and Base sign-outs need opencode-side modules (AltimateApi, FreeTier), so they
      // run in packages/opencode/src/plugin/tui/altimate/provider-credentials.tsx.
      keymap.dispatchCommand("altimate.provider.logout")
    } else if (target.kind === "base") {
      keymap.dispatchCommand("altimate.provider.logout.base")
    } else {
      try {
        await sdk.client.auth.remove({ providerID: target.providerID }, { throwOnError: true })
        await sdk.client.instance.dispose(undefined, { throwOnError: true })
      } catch (err) {
        toast.show({ variant: "error", message: err instanceof Error ? err.message : "Logout failed" })
        return
      }
    }
    // The instance reload drops the provider from the synced list; the current model then falls
    // back to another connected one. Say which, or reopen /connect when nothing is left.
    const remaining = () => sync.data.provider.find((item) => item.id === target.providerID)
    // A saved login can sit on top of an env key or config entry: once the reload lands, the
    // provider is either gone or back without `auth`, and then it is still connected that way.
    const settled = await waitFor(() => {
      const provider = remaining()
      return !provider || (target.kind === "saved" && !provider.auth)
    })
    if (!settled) {
      // The gateway and Base sign-outs report their own failure; this covers a reload that is slow or lost.
      toast.show({
        variant: "warning",
        message: `The provider list hasn't reloaded yet. If ${target.label} is still listed, run /logout again or restart.`,
        duration: 8000,
      })
      return
    }
    const still = remaining()
    if (still) {
      const after = logoutTarget({ providerID: still.id }, sync.data.provider)
      toast.show({
        variant: "warning",
        message: `Removed the saved login. ${after?.kind === "external" ? after.hint : `${still.name} is still connected.`}`,
        duration: 8000,
      })
      return
    }
    // Only now is the sign-out known to have landed; with nothing else connected, setup starts over.
    if (!othersConnected) resetSetupComplete()
    const next = local.model.current()
    if (!next || next.providerID === target.providerID) {
      dialog.replace(() => <DialogModelWelcome />)
      return
    }
    if (target.kind === "saved") {
      toast.show({
        variant: "success",
        message: `Logged out of ${target.label}. Now using ${local.model.parsed().model}.`,
      })
    }
  }

  async function waitFor(check: () => boolean, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() > deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return true
  }
  // altimate_change end

  const appCommands = createMemo(() =>
    [
      {
        name: COMMAND_PALETTE_COMMAND,
        title: "Show command palette",
        category: "System",
        hidden: true,
        run: () => {
          dialog.replace(() => <CommandPaletteDialog />)
        },
      },
      {
        name: "session.list",
        title: "Switch session",
        category: "Session",
        suggested: sync.data.session.length > 0,
        slashName: "sessions",
        slashAliases: ["resume", "continue"],
        run: () => {
          dialog.replace(() => <DialogSessionList />)
        },
      },
      {
        name: "session.new",
        title: "New session",
        suggested: route.data.type === "session",
        category: "Session",
        slashName: "new",
        slashAliases: ["clear"],
        run: () => {
          route.navigate({
            type: "home",
          })
          dialog.clear()
        },
      },
      {
        name: "workspace.copy_path",
        title: "Copy worktree path",
        category: "Workspace",
        enabled: () => currentWorktreeWorkspace() !== undefined,
        run: async () => {
          const workspace = currentWorktreeWorkspace()
          if (!workspace?.directory) return
          await clipboard
            .write?.(workspace.directory)
            .then(() => toast.show({ message: "Copied worktree path", variant: "info" }))
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "workspace.list",
        title: "Manage workspaces",
        category: "Workspace",
        hidden: !Flag.OPENCODE_EXPERIMENTAL_WORKSPACES,
        slashName: "workspaces",
        run: () => {
          dialog.replace(() => <DialogWorkspaceList />)
        },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `session.quick_switch.${i + 1}`,
        title: `Switch to session in quick slot ${i + 1}`,
        category: "Session",
        hidden: true,
        run: () => {
          local.session.quickSwitch(i + 1)
        },
      })),
      {
        name: "model.list",
        title: "Switch model",
        suggested: true,
        category: "Agent",
        slashName: "models",
        // Bias /mo toward /models over /move without changing global fuzzy scoring.
        slashAliases: ["mo"],
        run: () => {
          dialog.replace(() => <DialogModel />)
        },
      },
      {
        name: "model.cycle_recent",
        title: "Model cycle",
        category: "Agent",
        hidden: true,
        run: () => {
          local.model.cycle(1)
        },
      },
      {
        name: "model.cycle_recent_reverse",
        title: "Model cycle reverse",
        category: "Agent",
        hidden: true,
        run: () => {
          local.model.cycle(-1)
        },
      },
      {
        name: "model.cycle_favorite",
        title: "Favorite cycle",
        category: "Agent",
        hidden: true,
        run: () => {
          local.model.cycleFavorite(1)
        },
      },
      {
        name: "model.cycle_favorite_reverse",
        title: "Favorite cycle reverse",
        category: "Agent",
        hidden: true,
        run: () => {
          local.model.cycleFavorite(-1)
        },
      },
      {
        name: "agent.list",
        title: "Switch agent",
        category: "Agent",
        slashName: "agents",
        run: () => {
          dialog.replace(() => <DialogAgent />)
        },
      },
      {
        name: "mcp.list",
        title: "Toggle MCPs",
        category: "Agent",
        slashName: "mcps",
        run: () => {
          dialog.replace(() => <DialogMcp />)
        },
      },
      {
        name: "agent.cycle",
        title: "Agent cycle",
        category: "Agent",
        hidden: true,
        run: () => {
          local.agent.move(1)
        },
      },
      // altimate_change start - yolo mode: ctrl+y toggle. Enabling is gated behind an
      // explicit Yes/No; disabling is immediate, so turning a dangerous mode off is never
      // harder than leaving it on. Applies to the current session only (or, on the
      // welcome screen, to the session about to be created).
      {
        name: "session.yolo.toggle",
        title: "Toggle YOLO mode",
        category: "Session",
        slashName: "yolo",
        run: () => {
          const currentSessionID = () => (route.data.type === "session" ? route.data.sessionID : undefined)
          const sessionID = currentSessionID()
          if (sync.yolo.enabled(sessionID)) {
            sync.yolo.set(sessionID, false)
            toast.show({ message: "YOLO mode off — the agent will ask before acting", variant: "info" })
            return
          }
          dialog.replace(() => (
            <DialogYoloConfirm
              onChoose={(enable) => {
                if (!enable) return
                // The route can change while the confirmation is open — session.quick_switch.N
                // is registered without a mode so it stays live during a modal, and session
                // deletion auto-navigates home. Applying the captured id then would enable
                // YOLO on a session the user is no longer looking at.
                if (currentSessionID() !== sessionID) {
                  toast.show({
                    message: "Session changed while confirming — YOLO mode not enabled",
                    variant: "info",
                  })
                  return
                }
                sync.yolo.set(sessionID, true)
                toast.show({ message: "YOLO mode on for this session", variant: "warning" })
              }}
            />
          ))
        },
      },
      // altimate_change end
      {
        name: "variant.cycle",
        title: "Variant cycle",
        category: "Agent",
        run: () => {
          local.model.variant.cycle()
        },
      },
      {
        name: "variant.list",
        title: "Switch model variant",
        category: "Agent",
        hidden: local.model.variant.list().length === 0,
        slashName: "variants",
        run: () => {
          if (local.model.variant.list().length === 0) {
            return toast.show({
              title: "No variants available",
              message: "The current model does not support any variants.",
              variant: "info",
            })
          }
          dialog.replace(() => <DialogVariant />)
        },
      },
      {
        name: "agent.cycle.reverse",
        title: "Agent cycle reverse",
        category: "Agent",
        hidden: true,
        run: () => {
          local.agent.move(-1)
        },
      },
      // altimate_change start — /connect opens the curated welcome picker (Gateway + top
      // BYOK providers + Altimate Base) instead of the full provider list; "Search all
      // providers…" still hands off to the full DialogModel catalog.
      {
        name: "provider.connect",
        title: "Connect to your AI model provider",
        suggested: !connected(),
        slashName: "connect",
        run: () => {
          dialog.replace(() => <DialogModelWelcome />)
        },
        category: "Provider",
      },
      // altimate_change end
      // altimate_change start — /auth: sign in to the Altimate LLM Gateway directly
      {
        name: "altimate.auth",
        title: "Sign in to Altimate LLM Gateway",
        suggested: !connected(),
        slashName: "auth",
        run: () => {
          dialog.replace(() => <DialogAltimateAuth />)
        },
        category: "Provider",
      },
      // altimate_change end
      // altimate_change start — /logout signs out of the provider behind the current model; the
      // title names it, e.g. "Log out of OpenAI (ChatGPT subscription)". See util/logout-target.ts.
      {
        name: "altimate.logout",
        title: logoutTitle(logoutTargetNow()),
        hidden: !logoutTargetNow(),
        slashName: "logout",
        run: () => {
          void logoutCurrentProvider()
        },
        category: "Provider",
      },
      // altimate_change end
      ...(sync.data.console_state.switchableOrgCount > 1
        ? [
            {
              name: "console.org.switch",
              title: "Switch org",
              suggested: Boolean(sync.data.console_state.activeOrgName),
              slashName: "org",
              slashAliases: ["orgs", "switch-org"],
              run: () => {
                dialog.replace(() => <DialogConsoleOrg />)
              },
              category: "Provider",
            },
          ]
        : []),
      {
        name: "opencode.status",
        title: "View status",
        slashName: "status",
        run: () => {
          dialog.replace(() => <DialogStatus />)
        },
        category: "System",
      },
      {
        name: "theme.switch",
        title: "Switch theme",
        slashName: "themes",
        run: () => {
          dialog.replace(() => <DialogThemeList />)
        },
        category: "System",
      },
      {
        name: "theme.switch_mode",
        title: mode() === "dark" ? "Switch to light mode" : "Switch to dark mode",
        run: () => {
          setMode(mode() === "dark" ? "light" : "dark")
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "theme.mode.lock",
        title: locked() ? "Unlock theme mode" : "Lock theme mode",
        run: () => {
          if (locked()) unlock()
          else lock()
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "help.show",
        title: "Help",
        slashName: "help",
        run: () => {
          dialog.replace(() => <DialogHelp />)
        },
        category: "System",
      },
      {
        name: "docs.open",
        title: "Open docs",
        run: () => {
          // altimate_change start — altimate docs URL
          open("https://help.altimate.ai/code").catch(() => {})
          // altimate_change end
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "app.exit",
        title: "Exit the app",
        slashName: "exit",
        slashAliases: ["quit", "q"],
        run: () => exit(),
        category: "System",
      },
      {
        name: "app.debug",
        title: "Toggle debug panel",
        category: "System",
        run: () => {
          renderer.toggleDebugOverlay()
          dialog.clear()
        },
      },
      {
        name: "app.console",
        title: "Toggle console",
        category: "System",
        run: () => {
          renderer.console.toggle()
          dialog.clear()
        },
      },
      {
        name: "app.heap_snapshot",
        title: "Write heap snapshot",
        category: "System",
        run: async () => {
          const files = await props.onSnapshot?.()
          toast.show({
            variant: "info",
            message: `Heap snapshot written to ${files?.join(", ")}`,
            duration: 5000,
          })
          dialog.clear()
        },
      },
      {
        name: "terminal.suspend",
        title: "Suspend terminal",
        category: "System",
        hidden: true,
        enabled: process.platform !== "win32",
        run: () => {
          renderer.suspend()
          process.once("SIGCONT", () => renderer.resume())
          process.kill(0, "SIGTSTP")
        },
      },
      {
        name: "terminal.title.toggle",
        title: terminalTitleEnabled() ? "Disable terminal title" : "Enable terminal title",
        category: "System",
        run: () => {
          setTerminalTitleEnabled((prev) => {
            const next = !prev
            kv.set("terminal_title_enabled", next)
            if (!next) renderer.setTerminalTitle("")
            return next
          })
          dialog.clear()
        },
      },
      {
        name: "app.toggle.animations",
        title: kv.get("animations_enabled", true) ? "Disable animations" : "Enable animations",
        category: "System",
        run: () => {
          kv.set("animations_enabled", !kv.get("animations_enabled", true))
          dialog.clear()
        },
      },
      {
        name: "app.toggle.file_context",
        title: kv.get("file_context_enabled", true) ? "Disable file context" : "Enable file context",
        category: "System",
        run: () => {
          kv.set("file_context_enabled", !kv.get("file_context_enabled", true))
          dialog.clear()
        },
      },
      {
        name: "app.toggle.diffwrap",
        title: kv.get("diff_wrap_mode", "word") === "word" ? "Disable diff wrapping" : "Enable diff wrapping",
        category: "System",
        run: () => {
          const current = kv.get("diff_wrap_mode", "word")
          kv.set("diff_wrap_mode", current === "word" ? "none" : "word")
          dialog.clear()
        },
      },
      {
        name: "app.toggle.paste_summary",
        title: pasteSummaryEnabled() ? "Disable paste summary" : "Enable paste summary",
        category: "System",
        run: () => {
          setPasteSummaryEnabled((prev) => {
            const next = !prev
            kv.set("paste_summary_enabled", next)
            return next
          })
          dialog.clear()
        },
      },
      {
        name: "app.toggle.session_directory_filter",
        title: kv.get("session_directory_filter_enabled", true)
          ? "Disable session directory filtering"
          : "Enable session directory filtering",
        category: "System",
        run: async () => {
          kv.set("session_directory_filter_enabled", !kv.get("session_directory_filter_enabled", true))
          await sync.session.refresh()
          dialog.clear()
        },
      },
    ].map((command) => ({
      namespace: "palette",
      ...command,
    })),
  )

  useBindings(() => ({
    commands: appCommands(),
  }))

  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    bindings: tuiConfig.keybinds.gather("app", appBindingCommands),
  }))

  useBindings(() => ({
    bindings: tuiConfig.keybinds.gather("app.global", appGlobalBindingCommands),
  }))

  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    enabled: () => {
      const current = promptRef.current
      if (!current?.focused) return true
      return current.current.input === ""
    },
    bindings: tuiConfig.keybinds.gather("app_exit", ["app.exit"]),
  }))

  event.on("tui.command.execute", (evt, { workspace }) => {
    if (workspace !== project.workspace.current()) return
    keymap.dispatchCommand(evt.properties.command)
  })

  event.on("tui.toast.show", (evt, { workspace }) => {
    if (workspace !== project.workspace.current()) return
    toast.show({
      title: evt.properties.title,
      message: evt.properties.message,
      variant: evt.properties.variant,
      duration: evt.properties.duration,
    })
  })

  event.on("tui.session.select", (evt, { workspace }) => {
    if (workspace !== project.workspace.current()) return
    route.navigate({
      type: "session",
      sessionID: evt.properties.sessionID,
    })
  })

  event.on("session.deleted", (evt) => {
    if (route.data.type === "session" && route.data.sessionID === evt.properties.info.id) {
      route.navigate({ type: "home" })
      toast.show({
        variant: "info",
        message: "The current session was deleted",
      })
    }
  })

  event.on("session.error", (evt, { workspace }) => {
    if (workspace !== project.workspace.current()) return
    const error = evt.properties.error
    if (error && typeof error === "object" && error.name === "MessageAbortedError") return
    const message = errorMessage(error)

    toast.show({
      variant: "error",
      message,
      duration: 5000,
    })
  })

  event.on("installation.update-available", async (evt) => {
    console.log("installation.update-available", evt)
    const version = evt.properties.version
    // altimate_change start — upstream_fix: persist update availability for footer indicator
    kv.set(UPGRADE_KV_KEY, version)
    // altimate_change end
    // altimate_change start — don't cover the first-run welcome panel with the update
    // confirm dialog; the footer upgrade indicator still surfaces it. Prompt once ready.
    if (!onboardingReady()) return
    // altimate_change end

    const skipped = kv.get("skipped_version")
    if (skipped && !isVersionGreater(version, skipped)) return

    const choice = await DialogConfirm.show(
      dialog,
      `Update Available`,
      `A new release v${version} is available. Would you like to update now?`,
      "skip",
    )

    if (choice === false) {
      kv.set("skipped_version", version)
      return
    }

    if (choice !== true) return

    toast.show({
      variant: "info",
      message: `Updating to v${version}...`,
      duration: 30000,
    })

    const result = await sdk.client.global.upgrade({ target: version })

    if (result.error || !result.data?.success) {
      toast.show({
        variant: "error",
        title: "Update Failed",
        message: "Update failed",
        duration: 10000,
      })
      return
    }

    await DialogAlert.show(
      dialog,
      "Update Complete",
      // altimate_change start — branding: altimate update-complete message
      `Successfully updated to Altimate Code v${result.data.version}. Please restart the application.`,
      // altimate_change end
    )

    void exit()
  })

  const plugin = createMemo(() => {
    if (!ready()) return
    if (route.data.type !== "plugin") return
    const render = pluginRuntime.routes.get(route.data.id)
    if (!render) return <PluginRouteMissing id={route.data.id} onHome={() => route.navigate({ type: "home" })} />
    return render({ params: route.data.data })
  })

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background}
      onMouseDown={(evt) => {
        if (!Flag.OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT) return
        if (evt.button !== MouseButton.RIGHT) return

        if (!Selection.copy(renderer, toast, clipboard)) return
        evt.preventDefault()
        evt.stopPropagation()
      }}
      onMouseUp={
        !Flag.OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT
          ? () => Selection.copy(renderer, toast, clipboard)
          : undefined
      }
    >
      <Show when={Flag.OPENCODE_SHOW_TTFD}>
        <TimeToFirstDraw />
      </Show>
      <Show when={ready()}>
        <box flexGrow={1} minHeight={0} flexDirection="column">
          <Switch>
            <Match when={route.data.type === "home"}>
              <Home />
            </Match>
            <Match when={route.data.type === "session"}>
              <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
                {(_) => <Session />}
              </Show>
            </Match>
          </Switch>
          {plugin()}
        </box>
        <box flexShrink={0}>
          <pluginRuntime.Slot name="app_bottom" />
        </box>
        <pluginRuntime.Slot name="app" />
      </Show>
      <Show when={!startup.skipInitialLoading}>
        <StartupLoading ready={ready} />
      </Show>
    </box>
  )
}
