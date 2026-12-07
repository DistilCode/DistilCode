import { Agent } from "@/agent/agent"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Provider } from "@/provider/provider"
import { LLM } from "@/session/llm"
import { SessionJev } from "@/session/phase/jev"
import { MessageID, SessionID } from "@/session/schema"
import { Jev } from "@opencode-ai/core/jev"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import { LLMEvent } from "@opencode-ai/llm"
import { Effect, Stream } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"

// Hidden with its own prompt, so Jev questions carry no coding-agent system prompt, behaviours or codebase memory.
const JEV_AGENT: Agent.Info = {
  name: "jev",
  mode: "primary",
  hidden: true,
  permission: [],
  options: {},
  native: true,
  prompt: "You answer multiple-choice questions about a coding agent's work. Reply with exactly one choice id and nothing else.",
}

const AUTOJEV_TIMEOUT_MS = 15_000

export const jevHandlers = HttpApiBuilder.group(InstanceHttpApi, "jev", (handlers) =>
  Effect.gen(function* () {
    const llm = yield* LLM.Service
    const provider = yield* Provider.Service

    // One short, tool-free completion from the given model; the reply text, or undefined on any failure.
    const ask = Effect.fn("Jev.ask")(function* (input: { model: string; prompt: string; timeout: number }) {
      const parsed = Provider.parseModel(input.model)
      const model = yield* provider.getModel(parsed.providerID, parsed.modelID)
      const sessionID = SessionID.descending()
      return yield* llm
        .stream({
          agent: JEV_AGENT,
          user: {
            id: MessageID.ascending(),
            sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: JEV_AGENT.name,
            model: { providerID: model.providerID, modelID: model.id },
          },
          system: [],
          small: true,
          tools: {},
          model,
          sessionID,
          retries: 1,
          messages: [{ role: "user", content: input.prompt }],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((event) => event.text),
          Stream.mkString,
          Effect.timeout(input.timeout),
        )
    })

    // Tools run outside a request, so the smart-compaction gate reaches the model through this registration.
    SessionJev.setModelDecider((input) =>
      Effect.runPromise(
        ask(input).pipe(
          Effect.provideService(InstanceRef, input.scope.instance),
          Effect.provideService(WorkspaceRef, input.scope.workspace),
          Effect.catchCause(() => Effect.succeed(undefined)),
        ),
      ),
    )

    return handlers.handle("autoJev", (ctx) =>
      Effect.gen(function* () {
        const scope = { instance: yield* InstanceRef, workspace: yield* WorkspaceRef }
        const result = yield* Effect.promise(() =>
          SessionJev.decide({
            task: "autojev",
            question: Jev.AUTOJEV_QUESTION,
            state: ctx.payload.prompt.slice(0, 4000),
            timeout: AUTOJEV_TIMEOUT_MS,
            scope,
          }),
        )
        if ("error" in result) return { error: result.error }
        const modelClass = ModelClasses.ids.find((id) => id === result.choice)
        return modelClass ? { modelClass } : { error: "AutoJev returned an unknown model class." }
      }),
    )
  }),
)
