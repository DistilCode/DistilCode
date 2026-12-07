export * as EarlyWindowFire from "./fire"

import { AbsolutePath } from "@opencode-ai/core/schema"
import { Catalog } from "@opencode-ai/core/catalog"
import { Integration } from "@opencode-ai/core/integration"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionRunnerModel } from "@opencode-ai/core/session/runner/model"
import { LLM, LLMClient } from "@opencode-ai/llm"
import { Effect } from "effect"
import { Config } from "@/config/config"
import { errorMessage } from "@/util/error"

/** Cheapest possible request: start the provider's rolling window without any session or tools. */
export const PROMPT = "Reply with the single word: ok"

export type Report = {
  providerID: string
  modelID?: string
  ok: boolean
  error?: string
}

export function fire() {
  return Effect.gen(function* () {
    const config = yield* Config.Service
    const schedule = (yield* config.getGlobal()).early_window
    if (schedule?.enabled !== true) return [] as Report[]
    const providers = [...(schedule.providers ?? [])]
    if (providers.length === 0) return [] as Report[]

    const catalog = yield* Catalog.Service
    const integrations = yield* Integration.Service

    const send = (providerID: string) =>
      Effect.gen(function* () {
        const id = ProviderV2.ID.make(providerID)
        const provider = yield* catalog.provider.get(id)
        if (!provider) return { providerID, ok: false, error: "provider not found" } satisfies Report
        const model = yield* catalog.model.small(id)
        if (!model) return { providerID, ok: false, error: "no small model available" } satisfies Report
        const connection = yield* integrations.connection.active(
          provider.integrationID ?? Integration.ID.make(providerID),
        )
        const credential = connection ? yield* integrations.connection.resolve(connection) : undefined
        const resolved = yield* SessionRunnerModel.fromCatalogModel(model, credential)
        yield* LLMClient.generate(LLM.request({ model: resolved, prompt: PROMPT }))
        return { providerID, modelID: model.id, ok: true } satisfies Report
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({ providerID, ok: false, error: errorMessage(error) } satisfies Report),
        ),
      )

    return yield* Effect.forEach(providers, send, { concurrency: "unbounded" })
  }).pipe(
    Effect.withSpan("EarlyWindow.fire"),
    Effect.provide(
      LocationServiceMap.Service.get(
        Location.Ref.make({
          directory: AbsolutePath.make(process.cwd()),
        }),
      ),
    ),
    Effect.provide(locationServiceMapLayer),
  )
}
