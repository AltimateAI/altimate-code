import { NodeHttpServer } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerResponse } from "effect/unstable/http"
import { hostedLayer } from "../../src/server/routes/instance/httpapi/middleware/hosted"
import { testEffect } from "../lib/effect"

const routes = HttpRouter.use((router) =>
  router.add("*", "/*", () => Effect.succeed(HttpServerResponse.text("handler reached"))),
).pipe(Layer.provide(hostedLayer))
const it = testEffect(
  HttpRouter.serve(routes, { disableListenLog: true }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
)

for (const hosted of [false, true]) {
  it.live(`HttpApi hosted=${hosted} applies before handler dispatch`, () =>
    Effect.gen(function* () {
      const previous = process.env.ALTIMATE_CODE_HOSTED
      process.env.ALTIMATE_CODE_HOSTED = hosted ? "1" : "0"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.ALTIMATE_CODE_HOSTED
          else process.env.ALTIMATE_CODE_HOSTED = previous
        }),
      )
      for (const path of [
        "/pty",
        "/pty/id/connect",
        "/api/pty",
        "/global/upgrade",
        "/global/upgrade/latest",
        "/api/global/upgrade/latest",
        "/altimate/base/connect",
        "/api/altimate/base/connect",
        "/altimate/workspace/connect",
        "/api/altimate/workspace/connect",
        "/api/global/upgrade",
        "/auth/test",
        "/api/auth/test",
      ]) {
        const response = yield* HttpClientRequest.put(path).pipe(HttpClient.execute)
        expect(response.status).toBe(hosted ? 404 : 200)
      }
      for (const path of ["/global/health", "/auth/test", "/api/auth/test"]) {
        const response = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
        expect(response.status).toBe(200)
      }
    }),
  )
}
