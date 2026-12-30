import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"

const decode = Schema.decodeUnknownSync(ModelV2.Ref)

describe("ModelV2.Ref", () => {
  test("accepts a model selection without a variant", () => {
    expect(decode({ id: "claude-sonnet", providerID: "anthropic" })).toEqual({
      id: ModelV2.ID.make("claude-sonnet"),
      providerID: ProviderV2.ID.make("anthropic"),
    })
  })

  test("preserves an explicit model variant", () => {
    expect(decode({ id: "claude-sonnet", providerID: "anthropic", variant: "high" })).toEqual({
      id: ModelV2.ID.make("claude-sonnet"),
      providerID: ProviderV2.ID.make("anthropic"),
      variant: ModelV2.VariantID.make("high"),
    })
  })
})

// altimate_change start
describe("ModelV2.Info.empty", () => {
  // It skips the constructor's validation, so this is what notices a field that is missing or no longer valid.
  test("is the model the validating constructor makes", () => {
    const empty = ModelV2.Info.empty(ProviderV2.ID.make("provider"), ModelV2.ID.make("model"))
    expect(empty).toBeInstanceOf(ModelV2.Info)
    expect(new ModelV2.Info({ ...empty })).toStrictEqual(empty)
  })

  test("shares nothing between models, which are edited in place", () => {
    const nested = (value: unknown): object[] =>
      typeof value === "object" && value !== null ? [value, ...Object.values(value).flatMap(nested)] : []
    const make = () => nested(ModelV2.Info.empty(ProviderV2.ID.make("provider"), ModelV2.ID.make("model")))
    const [first, second] = [make(), make()]
    expect(first.length).toBeGreaterThan(10)
    expect(first.filter((item) => second.includes(item))).toEqual([])
  })
})
// altimate_change end
