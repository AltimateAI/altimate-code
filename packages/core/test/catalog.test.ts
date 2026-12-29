import { describe, expect } from "bun:test"
import { DateTime, Effect, Fiber, Layer, Option, Stream } from "effect"
import { freeze } from "immer" // altimate_change
import { Catalog } from "@opencode-ai/core/catalog"
import { Integration } from "@opencode-ai/core/integration"
import { Credential } from "@opencode-ai/core/credential"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { ModelV2 } from "@opencode-ai/core/model"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { Policy } from "@opencode-ai/core/policy"
import { Project } from "@opencode-ai/core/project"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("test") })),
)
const it = testEffect(
  Catalog.locationLayer.pipe(
    Layer.provideMerge(EventV2.defaultLayer),
    Layer.provideMerge(locationLayer),
    Layer.provideMerge(
      Layer.mock(Credential.Service)({
        all: () => Effect.succeed([]),
        list: () => Effect.succeed([]),
      }),
    ),
  ),
)

describe("CatalogV2", () => {
  it.effect("publishes an updated event after catalog changes", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const events = yield* EventV2.Service
      const updated = yield* events
        .subscribe(Catalog.Event.Updated)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* (yield* catalog.transform())((editor) => editor.provider.update(ProviderV2.ID.make("test"), () => {}))

      expect((yield* Fiber.join(updated)).length).toBe(1)
    }),
  )

  it.effect("derives availability from active credentials without changing provider state", () => {
    const integrationID = Integration.ID.make("test")
    const first = {
      id: Credential.ID.create(),
      integrationID,
      label: "First",
      value: new Credential.Key({ type: "key", key: "first", metadata: { tenant: "one" } }),
    }
    const second = {
      id: Credential.ID.create(),
      integrationID,
      label: "Second",
      value: new Credential.Key({ type: "key", key: "second", metadata: { tenant: "two" } }),
    }
    let active = first
    const layer = Catalog.locationLayer.pipe(
      Layer.fresh,
      Layer.provideMerge(EventV2.defaultLayer),
      Layer.provideMerge(locationLayer),
      Layer.provideMerge(
        Layer.mock(Credential.Service)({
          all: () => Effect.sync(() => [active]),
          list: () => Effect.sync(() => [active]),
        }),
      ),
    )

    return Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const transform = yield* catalog.transform()
      yield* transform((editor) => editor.provider.update(ProviderV2.ID.make("test"), () => {}))

      expect((yield* catalog.provider.available()).map((provider) => provider.id)).toEqual([ProviderV2.ID.make("test")])
      expect((yield* catalog.provider.get(ProviderV2.ID.make("test"))).request.body).toEqual({})
      active = second
      expect((yield* catalog.provider.available()).map((provider) => provider.id)).toEqual([ProviderV2.ID.make("test")])
      expect((yield* catalog.provider.get(ProviderV2.ID.make("test"))).request.body).toEqual({})
    }).pipe(Effect.provide(layer))
  })

  it.effect("projects environment connections without a catalog plugin", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.env.CATALOG_TEST_API_KEY
        process.env.CATALOG_TEST_API_KEY = "secret"
        return previous
      }),
      () =>
        Effect.gen(function* () {
          const catalog = yield* Catalog.Service
          const integrations = yield* Integration.Service
          const providerID = ProviderV2.ID.make("test")
          yield* integrations.update((editor) =>
            editor.method.update({
              integrationID: Integration.ID.make(providerID),
              method: { type: "env", names: ["CATALOG_TEST_API_KEY"] },
            }),
          )
          yield* (yield* catalog.transform())((editor) => editor.provider.update(providerID, () => {}))

          expect((yield* catalog.provider.available()).map((provider) => provider.id)).toContain(providerID)
        }),
      (previous) =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.CATALOG_TEST_API_KEY
          else process.env.CATALOG_TEST_API_KEY = previous
        }),
    ),
  )

  it.effect("normalizes provider baseURL into api url", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const transform = yield* catalog.transform()

      yield* transform((catalog) =>
        catalog.provider.update(providerID, (provider) => {
          provider.api = {
            type: "aisdk",
            package: "@ai-sdk/openai-compatible",
            url: "https://default.example.com",
          }
          provider.request.body.baseURL = "https://override.example.com"
        }),
      )

      expect((yield* catalog.provider.get(providerID)).api).toEqual({
        type: "aisdk",
        package: "@ai-sdk/openai-compatible",
        url: "https://override.example.com",
      })
    }),
  )

  it.effect("normalizes model baseURL into api url", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("model")
      const transform = yield* catalog.transform()

      yield* transform((catalog) => {
        catalog.provider.update(providerID, (provider) => {
          provider.api = {
            type: "aisdk",
            package: "@ai-sdk/openai-compatible",
            url: "https://provider.example.com",
          }
        })
        catalog.model.update(providerID, modelID, (model) => {
          model.api = {
            id: modelID,
            type: "aisdk",
            package: "@ai-sdk/openai-compatible",
            url: "https://model.example.com",
          }
          model.request.body.baseURL = "https://override.example.com"
        })
      })

      expect((yield* catalog.model.get(providerID, modelID)).api).toEqual({
        id: modelID,
        type: "aisdk",
        package: "@ai-sdk/openai-compatible",
        url: "https://override.example.com",
        settings: {},
      })
    }),
  )

  it.effect("resolves default model api from provider api", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("model")
      const transform = yield* catalog.transform()

      yield* transform((catalog) => {
        catalog.provider.update(providerID, (provider) => {
          provider.api = {
            type: "aisdk",
            package: "@ai-sdk/openai-compatible",
            url: "https://provider.example.com",
          }
        })
        catalog.model.update(providerID, modelID, () => {})
      })

      expect((yield* catalog.model.get(providerID, modelID)).api).toEqual({
        id: modelID,
        type: "aisdk",
        package: "@ai-sdk/openai-compatible",
        url: "https://provider.example.com",
      })
    }),
  )

  it.effect("runs catalog transform hooks after baseURL is normalized", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const providerID = ProviderV2.ID.make("test")
      const seen: unknown[] = []
      const transform = yield* catalog.transform()

      yield* plugin.add({
        id: PluginV2.ID.make("test"),
        effect: Effect.succeed({
          "catalog.transform": (evt) =>
            Effect.sync(() => {
              const item = evt.provider.get(providerID)
              if (!item) return
              seen.push(item.provider.api.type)
              if (item?.provider.api.type === "aisdk") seen.push(item.provider.api.url)
              seen.push(item?.provider.request.body.baseURL)
            }),
        }),
      })
      yield* transform((catalog) =>
        catalog.provider.update(providerID, (provider) => {
          provider.api = { type: "aisdk", package: "@ai-sdk/openai-compatible" }
          provider.request.body.baseURL = "https://provider.example.com"
        }),
      )

      expect(seen).toEqual(["aisdk", "https://provider.example.com", undefined])
    }),
  )

  it.effect("runs catalog transform when a plugin is added", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const providerID = ProviderV2.ID.make("test")
      const transform = yield* catalog.transform()

      yield* transform((catalog) =>
        catalog.provider.update(providerID, (provider) => {
          provider.name = "Before"
        }),
      )
      yield* plugin.add({
        id: PluginV2.ID.make("test-transform"),
        effect: Effect.succeed({
          "catalog.transform": (evt) =>
            Effect.sync(() =>
              evt.provider.update(providerID, (provider) => {
                provider.name = "After"
              }),
            ),
        }),
      })
      yield* Effect.yieldNow

      expect((yield* catalog.provider.get(providerID)).name).toBe("After")
    }),
  )

  it.effect("ignores plugin additions from another location", () =>
    Effect.gen(function* () {
      const events = yield* EventV2.Service
      const plugin = yield* PluginV2.Service
      let invoked = 0

      yield* plugin.add({
        id: PluginV2.ID.make("test-transform"),
        effect: Effect.succeed({
          "catalog.transform": () => Effect.sync(() => invoked++),
        }),
      })
      yield* Effect.yieldNow
      expect(invoked).toBe(1)

      yield* events.publish(
        PluginV2.Event.Added,
        { id: PluginV2.ID.make("test-transform") },
        {
          location: new Location.Info({
            directory: AbsolutePath.make("other"),
            project: { id: Project.ID.global, directory: AbsolutePath.make("other") },
          }),
        },
      )
      yield* Effect.yieldNow

      expect(invoked).toBe(1)
    }),
  )

  it.effect("resolves provider and model request merges", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("model")
      const transform = yield* catalog.transform()

      yield* transform((catalog) => {
        catalog.provider.update(providerID, (provider) => {
          provider.request.headers.provider = "provider"
          provider.request.headers.shared = "provider"
          provider.request.body.provider = true
        })
        catalog.model.update(providerID, modelID, (model) => {
          model.request.headers.model = "model"
          model.request.headers.shared = "model"
          model.request.body.model = true
          model.request.body.request = true
          const options = (model.request.options ??= {})
          options.shared = "model"
          options.model = true
        })
      })

      const model = yield* catalog.model.get(providerID, modelID)
      expect(model.request.headers).toEqual({ provider: "provider", shared: "model", model: "model" })
      expect(model.request.body).toEqual({ provider: true, model: true, request: true })
      expect(model.request.options).toEqual({ shared: "model", model: true })
    }),
  )

  it.effect("falls back to newest available model when no default is configured", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const transform = yield* catalog.transform()

      yield* transform((catalog) => {
        catalog.provider.update(providerID, () => {})
        catalog.model.update(providerID, ModelV2.ID.make("old"), (model) => {
          model.time.released = DateTime.makeUnsafe(1000)
        })
        catalog.model.update(providerID, ModelV2.ID.make("new"), (model) => {
          model.time.released = DateTime.makeUnsafe(2000)
        })
      })

      expect(Option.getOrUndefined(yield* catalog.model.default())?.id).toMatch("new")
    }),
  )

  // altimate_change start — build a catalogue model when it is first read
  it.effect("builds a defined model once, when it is first read", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const built: string[] = []
      yield* (yield* catalog.transform())((editor) => {
        for (const id of ["a", "b"]) {
          editor.model.define(providerID, ModelV2.ID.make(id), (model) => {
            built.push(id)
            model.name = id.toUpperCase()
          })
        }
      })

      expect((yield* catalog.provider.all()).map((provider) => provider.id)).toEqual([providerID])
      expect(built).toEqual([])
      expect((yield* catalog.model.get(providerID, ModelV2.ID.make("b"))).name).toBe("B")
      expect((yield* catalog.model.get(providerID, ModelV2.ID.make("b"))).name).toBe("B")
      expect(built).toEqual(["b"])
      expect((yield* catalog.model.all()).map((model) => model.name).toSorted()).toEqual(["A", "B"])
      expect(built).toEqual(["b", "a"])
    }),
  )

  it.effect("a defined model behaves like an updated one for every way of reading or editing it", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const ids = ["first", "edited", "removed", "last"].map((id) => ModelV2.ID.make(id))
      const read = (method: "define" | "update") =>
        Effect.gen(function* () {
          const providerID = ProviderV2.ID.make(method)
          const seen: unknown[] = []
          yield* (yield* catalog.transform())((editor) => {
            seen.length = 0 // replayed whenever another transform is registered
            for (const id of ids) {
              editor.model[method](providerID, id, (model) => {
                model.name = `name ${id}`
                model.request.body.baseURL = `https://${id}.example.com`
              })
            }
            editor.model.update(providerID, ids[1], (model) => {
              model.name += " (edited)"
            })
            editor.model[method](providerID, ids[1], (model) => {
              model.name += " (twice)"
            })
            editor.model.remove(providerID, ids[2])
            const models = editor.provider.get(providerID)!.models
            seen.push(models.size, [...models.keys()], models.has(ids[2]), models.get(ids[2]))
            models.forEach((model, id) => seen.push([id, model.name, model.api.url]))
            for (const [id, model] of models) seen.push([id, model.name])
            seen.push([...models.values()].map((model) => model.id))
          })
          return { seen, all: (yield* catalog.model.all()).filter((model) => model.providerID === providerID) }
        })

      const defined = yield* read("define")
      const updated = yield* read("update")
      expect(defined.seen).toEqual(updated.seen)
      expect(defined.all.map((model) => ({ ...model, providerID: "" }))).toEqual(
        updated.all.map((model) => ({ ...model, providerID: "" })),
      )
      expect(defined.seen).toContainEqual(["edited", "name edited (edited) (twice)", "https://edited.example.com"])
    }),
  )

  it.effect("builds unread models for every way of reading them, also one defined while reading", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const reads: Record<
        string,
        (models: ReadonlyMap<ModelV2.ID, ModelV2.Info>, visit: (name: string) => void) => void
      > = {
        get: (models, visit) => {
          for (const id of models.keys()) visit(models.get(id)!.name)
        },
        values: (models, visit) => {
          for (const model of models.values()) visit(model.name)
        },
        entries: (models, visit) => {
          for (const [, model] of models.entries()) visit(model.name)
        },
        iterator: (models, visit) => {
          for (const [, model] of models) visit(model.name)
        },
        forEach: (models, visit) => models.forEach((model) => visit(model.name)),
      }
      const seen: Record<string, string[]> = {}
      yield* (yield* catalog.transform())((editor) => {
        for (const [method, read] of Object.entries(reads)) {
          const providerID = ProviderV2.ID.make(method)
          const define = (id: string) =>
            editor.model.define(providerID, ModelV2.ID.make(id), (model) => {
              model.name = `name ${id}`
            })
          define("a")
          define("b")
          seen[method] = []
          read(editor.provider.get(providerID)!.models as ReadonlyMap<ModelV2.ID, ModelV2.Info>, (name) => {
            seen[method].push(name)
            if (name === "name a") define("late")
          })
        }
      })
      for (const method of Object.keys(reads))
        expect([method, seen[method]]).toEqual([method, ["name a", "name b", "name late"]])
    }),
  )

  it.effect("lets a definition read its own model, as an update can", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("model")
      yield* (yield* catalog.transform())((editor) => {
        editor.model.define(providerID, modelID, (model) => {
          model.name = "own"
          model.family = ModelV2.Family.make(`family of ${editor.model.get(providerID, modelID)?.name}`)
        })
        expect(editor.model.get(providerID, modelID)?.family).toBe(ModelV2.Family.make("family of own"))
      })
      expect((yield* catalog.model.get(providerID, modelID)).family).toBe(ModelV2.Family.make("family of own"))
    }),
  )

  it.effect("fails every read of a model whose definition fails", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("model")
      yield* (yield* catalog.transform())((editor) => {
        editor.model.define(providerID, modelID, (model) => {
          model.name = "half"
          throw new Error("broken definition")
        })
        const read = () => editor.model.get(providerID, modelID)
        expect(read).toThrow("broken definition")
        expect(read).toThrow("broken definition")
        editor.model.remove(providerID, modelID)
      })
    }),
  )

  it.effect("reads what is left when a definition replaces or removes its own model", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const replaced = ModelV2.ID.make("replaced")
      const removed = ModelV2.ID.make("removed")
      yield* (yield* catalog.transform())((editor) => {
        editor.model.define(providerID, removed, () => editor.model.remove(providerID, removed))
        editor.model.define(providerID, replaced, () => {
          editor.model.remove(providerID, replaced)
          editor.model.update(providerID, replaced, (model) => {
            model.name = "second"
          })
        })
        const models = editor.provider.get(providerID)!.models
        expect(models.get(replaced)?.name).toBe("second")
        expect([...models.values()].map((model) => model.name)).toEqual(["second"])
      })
    }),
  )

  it.effect("reads a defined model after a transform froze its provider's models", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const modelID = ModelV2.ID.make("model")
      const names: (string | undefined)[] = []
      yield* (yield* catalog.transform())((editor) => {
        names.length = 0
        for (const deep of [false, true]) {
          const providerID = ProviderV2.ID.make(deep ? "deep" : "shallow")
          editor.model.define(providerID, modelID, (model) => {
            model.name = providerID
          })
          names.push(freeze(editor.provider.get(providerID)!.models, deep).get(modelID)?.name)
        }
      })
      expect(names).toEqual(["shallow", "deep"])
      expect((yield* catalog.model.all()).map((model) => model.name).toSorted()).toEqual(["deep", "shallow"])
    }),
  )

  it.effect("rebuilds a defined model from its newest definition", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("model")
      const transform = yield* catalog.transform()
      const define = (name: string) =>
        transform((editor) =>
          editor.model.define(providerID, modelID, (model) => {
            model.name = name
          }),
        )
      yield* define("old")
      expect((yield* catalog.model.get(providerID, modelID)).name).toBe("old")
      yield* define("new")
      expect((yield* catalog.model.get(providerID, modelID)).name).toBe("new")
    }),
  )
  // altimate_change end

  it.effect("uses a transform-provided default model until that transform is replaced", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const old = ModelV2.ID.make("old")
      const newest = ModelV2.ID.make("new")
      const transform = yield* catalog.transform()

      const models = (catalog: Catalog.Editor) => {
        catalog.provider.update(providerID, () => {})
        catalog.model.update(providerID, old, (model) => {
          model.time.released = DateTime.makeUnsafe(1000)
        })
        catalog.model.update(providerID, newest, (model) => {
          model.time.released = DateTime.makeUnsafe(2000)
        })
      }

      yield* transform((catalog) => {
        models(catalog)
        catalog.model.default.set(providerID, old)
      })
      expect(Option.getOrUndefined(yield* catalog.model.default())?.id).toBe(old)

      yield* transform(models)
      expect(Option.getOrUndefined(yield* catalog.model.default())?.id).toBe(newest)
    }),
  )

  it.effect("ignores a configured default on a disabled provider", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const disabledProvider = ProviderV2.ID.make("disabled")
      const enabledProvider = ProviderV2.ID.make("enabled")
      const disabledModel = ModelV2.ID.make("configured")
      const fallbackModel = ModelV2.ID.make("fallback")
      const transform = yield* catalog.transform()

      yield* transform((catalog) => {
        catalog.provider.update(disabledProvider, (provider) => {
          provider.disabled = true
        })
        catalog.model.update(disabledProvider, disabledModel, () => {})
        catalog.provider.update(enabledProvider, () => {})
        catalog.model.update(enabledProvider, fallbackModel, () => {})
        catalog.model.default.set(disabledProvider, disabledModel)
      })

      expect(Option.getOrUndefined(yield* catalog.model.default())).toMatchObject({
        providerID: enabledProvider,
        id: fallbackModel,
      })
    }),
  )

  it.effect("small model prefers small keyword candidates before cost scoring", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.make("test")
      const transform = yield* catalog.transform()

      yield* transform((catalog) => {
        catalog.provider.update(providerID, () => {})
        catalog.model.update(providerID, ModelV2.ID.make("cheap-large"), (model) => {
          model.capabilities.input = ["text"]
          model.capabilities.output = ["text"]
          model.cost = [{ input: 1, output: 1, cache: { read: 0, write: 0 } }]
          model.time.released = DateTime.makeUnsafe(Date.now())
        })
        catalog.model.update(providerID, ModelV2.ID.make("expensive-mini"), (model) => {
          model.capabilities.input = ["text"]
          model.capabilities.output = ["text"]
          model.cost = [{ input: 10, output: 10, cache: { read: 0, write: 0 } }]
          model.time.released = DateTime.makeUnsafe(Date.now())
        })
      })

      expect(Option.getOrUndefined(yield* catalog.model.small(providerID))?.id).toMatch("expensive-mini")
    }),
  )

  it.effect("removes providers denied by policy after loading", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const policy = yield* Policy.Service
      const providerID = ProviderV2.ID.make("blocked")
      const transform = yield* catalog.transform()

      yield* policy.load([new Policy.Info({ effect: "deny", action: "provider.use", resource: "blocked" })])
      yield* transform((catalog) => {
        catalog.provider.update(providerID, () => {})
        catalog.model.update(providerID, ModelV2.ID.make("model"), () => {})
      })

      expect(yield* catalog.provider.all()).toEqual([])
      expect(yield* catalog.model.all()).toEqual([])
      expect(yield* catalog.provider.get(providerID).pipe(Effect.option)).toEqual(Option.none())
    }),
  )
})
