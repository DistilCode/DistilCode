import { define } from "./internal"
import type { ModelV2Info } from "@opencode-ai/sdk/v2/types"
import { Effect, Stream } from "effect"
import { EventV2 } from "../event"
import { ModelsDev } from "../models-dev"
import { ModelV2 } from "../model"
import { ProviderV2 } from "../provider"

function released(date: string) {
  const time = Date.parse(date)
  return Number.isFinite(time) ? time : 0
}

function cost(input: ModelsDev.Model["cost"]): ModelV2Info["cost"] {
  const base = {
    input: input?.input ?? 0,
    output: input?.output ?? 0,
    cache: {
      read: input?.cache_read ?? 0,
      write: input?.cache_write ?? 0,
    },
  }
  return [
    base,
    ...(input?.tiers?.map((item) => ({
      tier: item.tier,
      input: item.input,
      output: item.output,
      cache: {
        read: item.cache_read ?? 0,
        write: item.cache_write ?? 0,
      },
    })) ?? []),
    ...(input?.context_over_200k
      ? [
          {
            tier: {
              type: "context" as const,
              size: 200_000,
            },
            input: input.context_over_200k.input,
            output: input.context_over_200k.output,
            cache: {
              read: input.context_over_200k.cache_read ?? 0,
              write: input.context_over_200k.cache_write ?? 0,
            },
          },
        ]
      : []),
  ]
}

function mergeCost(base: ModelV2Info["cost"], override: ModelsDev.Model["cost"] | undefined) {
  if (!override) return base
  const next = cost(override)
  const [baseDefault, ...baseTiers] = base
  const [nextDefault, ...nextTiers] = next
  const tierKey = (item: ModelV2Info["cost"][number]) => `${item.tier?.type ?? "base"}:${item.tier?.size ?? 0}`
  const merge = (left: ModelV2Info["cost"][number], right: ModelV2Info["cost"][number]) => ({
    ...left,
    ...right,
    tier: right.tier ?? left.tier,
    cache: { ...left.cache, ...right.cache },
  })
  const tiers = new Map(baseTiers.map((item) => [tierKey(item), item]))
  for (const item of nextTiers) {
    const current = tiers.get(tierKey(item))
    tiers.set(tierKey(item), current ? merge(current, item) : item)
  }
  return [merge(baseDefault ?? { input: 0, output: 0, cache: { read: 0, write: 0 } }, nextDefault), ...tiers.values()]
}

function modeName(model: ModelsDev.Model, mode: string) {
  return `${model.name} ${mode.charAt(0).toUpperCase()}${mode.slice(1)}`
}

function applyModel(
  draft: ModelV2Info,
  model: ModelsDev.Model,
  input: {
    readonly name?: string
    readonly cost?: ModelV2Info["cost"]
    readonly request?: NonNullable<NonNullable<ModelsDev.Model["experimental"]>["modes"]>[string]["provider"]
  } = {},
) {
  draft.name = input.name ?? model.name
  draft.family = model.family
  draft.api = model.provider?.npm
    ? {
        id: model.id,
        type: "aisdk",
        package: model.provider.npm,
        url: model.provider.api,
      }
    : {
        id: model.id,
        type: "native",
        url: model.provider?.api,
        settings: {},
      }
  draft.capabilities = {
    tools: model.tool_call,
    input: [...(model.modalities?.input ?? [])],
    output: [...(model.modalities?.output ?? [])],
  }
  draft.variants = reasoningVariants(model, draft)
  draft.time.released = released(model.release_date)
  draft.cost = input.cost ?? cost(model.cost)
  draft.status = model.status ?? "active"
  draft.enabled = true
  draft.limit = {
    context: model.limit.context,
    input: model.limit.input,
    output: model.limit.output,
  }
  Object.assign(draft.request.headers, input.request?.headers ?? {})
  Object.assign(draft.request.body, input.request?.body ?? {})
}

function reasoningVariants(model: ModelsDev.Model, target: ModelV2.MutableInfo): ModelV2.MutableInfo["variants"] {
  const options = model.reasoning_options
  if (!options) return []

  const effort = options.find((option) => option.type === "effort")
  if (effort)
    return effort.values.map((value) => {
      const id = value ?? "none"
      return { id: ModelV2.VariantID.make(id), headers: {}, body: reasoningEffort(target, id) }
    })

  const toggle = options.some((option) => option.type === "toggle")
  const budget = options.find((option) => option.type === "budget_tokens")
  return [
    ...(toggle ? reasoningToggle(target) : []),
    ...(budget ? reasoningBudget(target, budget.min, budget.max) : []),
  ]
}

function reasoningEffort(model: ModelV2.MutableInfo, effort: string): Record<string, unknown> {
  if (model.api.type !== "aisdk") return { reasoningEffort: effort }
  switch (model.api.package) {
    case "@openrouter/ai-sdk-provider":
      return { reasoning: { effort } }
    case "@ai-sdk/google":
    case "@ai-sdk/google-vertex":
      return { thinkingConfig: { includeThoughts: true, thinkingLevel: effort } }
    case "@ai-sdk/anthropic":
    case "@ai-sdk/google-vertex/anthropic":
      return { effort }
    case "@ai-sdk/amazon-bedrock":
      return { reasoningConfig: { type: "enabled", maxReasoningEffort: effort } }
    case "@ai-sdk/gateway":
      if (model.id.includes("anthropic")) return { thinking: { type: "adaptive", display: "summarized" }, effort }
      if (model.id.includes("google")) return { thinkingConfig: { includeThoughts: true, thinkingLevel: effort } }
      return { reasoningEffort: effort }
    case "@ai-sdk/openai":
    case "@ai-sdk/azure":
    case "@ai-sdk/github-copilot":
    case "@ai-sdk/amazon-bedrock/mantle":
      return { reasoningEffort: effort, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }
    case "@ai-sdk/openai-compatible":
    case "@ai-sdk/xai":
    case "@ai-sdk/mistral":
    case "@ai-sdk/groq":
    case "@ai-sdk/cerebras":
    case "@ai-sdk/deepinfra":
    case "@ai-sdk/togetherai":
    case "venice-ai-sdk-provider":
    case "ai-gateway-provider":
      return { reasoningEffort: effort }
  }
  return { reasoningEffort: effort }
}

function reasoningToggle(model: ModelV2.MutableInfo): ModelV2.MutableInfo["variants"] {
  if (model.api.type !== "aisdk") return []
  if (model.api.package === "@ai-sdk/alibaba")
    return [
      { id: ModelV2.VariantID.make("none"), headers: {}, body: { enableThinking: false } },
      { id: ModelV2.VariantID.make("high"), headers: {}, body: { enableThinking: true } },
    ]
  if (model.api.package === "@ai-sdk/cohere")
    return [
      { id: ModelV2.VariantID.make("none"), headers: {}, body: { thinking: { type: "disabled" } } },
      { id: ModelV2.VariantID.make("high"), headers: {}, body: { thinking: { type: "enabled" } } },
    ]
  return []
}

function reasoningBudget(
  model: ModelV2.MutableInfo,
  min?: number,
  max?: number,
): ModelV2.MutableInfo["variants"] {
  if (model.api.type !== "aisdk") return []
  const maximum = Math.min(max ?? 99_999, model.limit.output - 1, 99_999)
  if (maximum <= 0) return []
  const high = Math.min(Math.max(min ?? 0, Math.floor((maximum + 1) / 2)), maximum)
  return [
    { id: ModelV2.VariantID.make("high"), budget: high },
    { id: ModelV2.VariantID.make("max"), budget: maximum },
  ].flatMap((item) => {
    const body = (() => {
      switch (model.api.package) {
        case "@openrouter/ai-sdk-provider":
          return { reasoning: { max_tokens: item.budget } }
        case "@ai-sdk/anthropic":
        case "@ai-sdk/google-vertex/anthropic":
          return { thinking: { type: "enabled", budgetTokens: item.budget } }
        case "@ai-sdk/google":
        case "@ai-sdk/google-vertex":
          return { thinkingConfig: { includeThoughts: true, thinkingBudget: item.budget } }
        case "@ai-sdk/amazon-bedrock":
          return { reasoningConfig: { type: "enabled", budgetTokens: item.budget } }
        case "@ai-sdk/cohere":
          return { thinking: { type: "enabled", tokenBudget: item.budget } }
        case "@ai-sdk/alibaba":
          return { enableThinking: true, thinkingBudget: item.budget }
      }
    })()
    return body ? [{ id: item.id, headers: {}, body }] : []
  })
}

export const ModelsDevPlugin = define({
  id: "models-dev",
  effect: Effect.fn(function* (ctx) {
    const modelsDev = yield* ModelsDev.Service
    const events = yield* EventV2.Service
    yield* ctx.integration.transform(
      Effect.fn(function* (integrations) {
        const data = yield* modelsDev.get()
        for (const item of Object.values(data)) {
          if (item.env.length === 0) continue
          const integrationID = item.id
          integrations.update(integrationID, (integration) => (integration.name = item.name))
          integrations.method.update({
            integrationID,
            method: { type: "key" },
          })
          integrations.method.update({
            integrationID,
            method: { type: "env", names: [...item.env] },
          })
        }
      }),
    )
    yield* ctx.catalog.transform(
      Effect.fn(function* (catalog) {
        const data = yield* modelsDev.get()
        for (const item of Object.values(data)) {
          const providerID = ProviderV2.ID.make(item.id)
          catalog.provider.update(providerID, (provider) => {
            provider.name = item.name
            provider.api = item.npm
              ? {
                  type: "aisdk",
                  package: item.npm,
                  url: item.api,
                }
              : {
                  type: "native",
                  url: item.api,
                  settings: {},
                }
          })

          for (const model of Object.values(item.models)) {
            const baseCost = cost(model.cost)
            catalog.model.update(providerID, model.id, (draft) => applyModel(draft, model, { cost: baseCost }))
            for (const [mode, options] of Object.entries(model.experimental?.modes ?? {})) {
              catalog.model.update(providerID, `${model.id}-${mode}`, (draft) =>
                applyModel(draft, model, {
                  name: modeName(model, mode),
                  cost: mergeCost(baseCost, options.cost),
                  request: options.provider,
                }),
              )
            }
          }
        }
      }),
    )
    yield* events.subscribe(ModelsDev.Event.Refreshed).pipe(
      Stream.runForEach(() => ctx.integration.reload().pipe(Effect.andThen(ctx.catalog.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})
