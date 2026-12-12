import { Hosted } from "@opencode-ai/core/flag/hosted"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"

export const hostedLayer = HttpRouter.middleware(
  (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const path = new URL(request.url, "http://localhost").pathname
      if (Hosted.blocks(request.method, path)) return HttpServerResponse.empty({ status: 404 })
      return yield* effect
    }),
  { global: true },
)
