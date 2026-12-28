/** @jsxImportSource @opentui/solid */
// altimate_change — a rejected tool call no longer ends the turn, so esc and ctrl+c at an approval must.
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onCleanup, onMount } from "solid-js"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { TuiConfigProvider } from "../src/config"
import { ArgsProvider } from "../src/context/args"
import { ExitProvider } from "../src/context/exit"
import { KVProvider } from "../src/context/kv"
import { PathFormatterProvider } from "../src/context/path-format"
import { ProjectProvider } from "../src/context/project"
import { SDKProvider } from "../src/context/sdk"
import { SyncProvider, useSync } from "../src/context/sync"
import { ThemeProvider } from "../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../src/keymap"
import { PermissionPrompt } from "../src/routes/session/permission"
import { tmpdir } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"
import { wait } from "./cli/cmd/tui/sync-fixture"

const row = (id: string, parentID?: string) => ({
  id,
  slug: id,
  projectID: "proj_test",
  directory,
  title: "t",
  version: "1",
  parentID,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
})

async function setup(sessionID: string) {
  const tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const sent: string[] = []
  const calls = createFetch((url) => {
    if (url.pathname === "/session") return json([row("ses_root"), row("ses_child", "ses_root")])
    if (/\/(abort|reply)$/.test(url.pathname)) {
      sent.push(url.pathname)
      return json(true)
    }
    return undefined
  })
  const request = {
    id: "per_1",
    sessionID,
    permission: "bash",
    patterns: ["dbt --version"],
    metadata: {},
    always: [],
  } as unknown as PermissionRequest
  let sync!: ReturnType<typeof useSync>

  function Probe() {
    const value = useSync()
    onMount(() => (sync = value))
    return <PermissionPrompt request={request} />
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig({})
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts paths={{ state: tmp.path }}>
        <OpencodeKeymapProvider keymap={keymap}>
          <TuiConfigProvider config={config}>
            <ArgsProvider>
              <ExitProvider exit={() => {}}>
                <KVProvider>
                  <ThemeProvider mode="dark">
                    <SDKProvider
                      url="http://test"
                      directory={directory}
                      fetch={calls.fetch}
                      events={createEventSource().source}
                    >
                      <ProjectProvider>
                        <SyncProvider>
                          <PathFormatterProvider path={directory}>
                            <Probe />
                          </PathFormatterProvider>
                        </SyncProvider>
                      </ProjectProvider>
                    </SDKProvider>
                  </ThemeProvider>
                </KVProvider>
              </ExitProvider>
            </ArgsProvider>
          </TuiConfigProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, { kittyKeyboard: true, width: 120, height: 30 })
  await wait(() => sync?.status === "complete")
  await app.renderOnce()
  return {
    app,
    sent,
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
      await tmp[Symbol.asyncDispose]()
    },
  }
}

const STOPPED = ["/session/ses_root/abort", "/permission/per_1/reply"]

for (const key of ["escape", "ctrl+c"] as const) {
  test(`${key} at an approval ends the turn, then rejects`, async () => {
    await using prompt = await setup("ses_root")
    expect(prompt.app.captureCharFrame()).toContain("esc stop")
    if (key === "escape") prompt.app.mockInput.pressEscape()
    else prompt.app.mockInput.pressCtrlC()
    await wait(() => prompt.sent.length === 2)
    expect(prompt.sent).toEqual(STOPPED)
  })
}

test("choosing Reject only rejects, so the agent continues", async () => {
  await using prompt = await setup("ses_root")
  prompt.app.mockInput.pressArrow("left")
  prompt.app.mockInput.pressEnter()
  await wait(() => prompt.sent.length === 1)
  await Bun.sleep(50)
  expect(prompt.sent).toEqual(["/permission/per_1/reply"])
})

test("in a subagent, esc still asks what to do differently", async () => {
  await using prompt = await setup("ses_child")
  expect(prompt.app.captureCharFrame()).not.toContain("esc stop")
  prompt.app.mockInput.pressEscape()
  await prompt.app.renderOnce()
  await Bun.sleep(50)
  await prompt.app.renderOnce()
  expect(prompt.app.captureCharFrame()).toContain("Tell Altimate Code what to do differently")
  expect(prompt.sent).toEqual([])
})
