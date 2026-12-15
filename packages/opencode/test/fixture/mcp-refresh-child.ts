// One process of the cross-process refresh test (test/mcp/oauth-refresh-lock.test.ts). The parent
// points XDG_* and HOME at a temp folder, so the MCP auth file and its locks live there.
//   seed <serverUrl>            store an expired access token with refresh token r0
//   refresh <serverUrl> <go>    print "ready", wait for the file <go>, call tokens(), print the result
//   read <serverUrl>            print the stored tokens
import { existsSync } from "node:fs"
import { Effect } from "effect"
import { makeRuntime } from "../../src/effect/run-service"
import { McpAuth } from "../../src/mcp/auth"
import { McpOAuthProvider } from "../../src/mcp/oauth-provider"

const [mode, serverUrl, goFile] = process.argv.slice(2)
const NAME = "srv"
const auth = await makeRuntime(McpAuth.Service, McpAuth.defaultLayer).runPromise((svc) => Effect.succeed(svc))

if (mode === "seed") {
  await Effect.runPromise(
    auth.set(
      NAME,
      {
        tokens: { accessToken: "a0", refreshToken: "r0", expiresAt: Date.now() / 1000 - 10 },
        clientInfo: { clientId: "client" },
      },
      serverUrl,
    ),
  )
} else if (mode === "refresh") {
  const provider = new McpOAuthProvider(NAME, serverUrl, {}, { onRedirect: () => {} }, auth)
  process.stdout.write("ready\n")
  while (!existsSync(goFile)) await Bun.sleep(2)
  const tokens = await provider.tokens()
  process.stdout.write(JSON.stringify({ access: tokens?.access_token ?? null }) + "\n")
} else if (mode === "read") {
  const entry = await Effect.runPromise(auth.get(NAME))
  process.stdout.write(JSON.stringify(entry?.tokens ?? null) + "\n")
}
process.exit(0)
