import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Effect, Schema, type SchemaAST } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { JSONSchema7 } from "@ai-sdk/provider"
import type { MessageV2 } from "../session/message-v2"
import { Permission } from "@/permission"
import type { SessionID, MessageID } from "../session/schema"
import * as Truncate from "./truncate"
import { Headroom } from "./headroom"
import { Agent } from "@/agent/agent"
import {
  DUMB_MODEL_DONE_REJECTION,
  DUMB_MODEL_HARD_TOKEN_THRESHOLD,
  DUMB_MODEL_TOKEN_THRESHOLD,
  DUMB_MODEL_CUMULATIVE_TOKEN_THRESHOLD,
  PHASE_REMINDER,
  completedSinceUser,
  dumbModelReminder,
  dumbOverLimitRejection,
  jevDelay,
  jevNudgeAsUser,
  jevPlan,
  jevState,
  tokensSinceSummarizeAnchor,
  dumbModelEnabled,
  modeModelID,
  phasesDisabled,
  registryFor,
} from "@/session/phase/registry"
import { SessionJev } from "@/session/phase/jev"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { readSmartCompactEnabled } from "@/session/agent-behaviours"

interface Metadata {
  [key: string]: any
}

// TODO: remove this hack
export type DynamicDescription = (agent: Agent.Info) => Effect.Effect<string>

/**
 * Raised when the LLM calls a tool with arguments that fail the parameter
 * schema. This is the canonical "rewrite the input" tool error: the typed
 * error class makes it matchable upstream, and its `message` getter produces
 * the model-facing prose that the AI SDK feeds back as the tool result.
 */
export class InvalidArgumentsError extends Schema.TaggedErrorClass<InvalidArgumentsError>()(
  "ToolInvalidArgumentsError",
  {
    tool: Schema.String,
    detail: Schema.String,
  },
) {
  override get message() {
    return `The ${this.tool} tool was called with invalid arguments: ${this.detail}.\nPlease rewrite the input so it satisfies the expected schema.`
  }
}

export type Context<M extends Metadata = Metadata> = {
  sessionID: SessionID
  messageID: MessageID
  agent: string
  abort: AbortSignal
  callID?: string
  extra?: { [key: string]: unknown }
  messages: SessionV1.WithParts[]
  /** The in-flight assistant message with its parts so far; `messages` only holds completed steps. */
  currentStep?: () => Effect.Effect<SessionV1.WithParts | undefined>
  metadata(input: { title?: string; metadata?: M }): Effect.Effect<void>
  ask(input: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">): Effect.Effect<void>
}

export interface ExecuteResult<M extends Metadata = Metadata> {
  title: string
  metadata: M
  output: string
  attachments?: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[]
}

export interface Def<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> {
  id: string
  description: string
  parameters: Parameters
  jsonSchema?: JSONSchema7
  /** Extra decode options for this tool's arguments; every issue is always reported. */
  parseOptions?: SchemaAST.ParseOptions
  execute(args: Schema.Schema.Type<Parameters>, ctx: Context): Effect.Effect<ExecuteResult<M>>
  formatValidationError?(error: unknown): string
}
export type DefWithoutID<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> = Omit<Def<Parameters, M>, "id">

export interface Info<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> {
  id: string
  init: () => Effect.Effect<DefWithoutID<Parameters, M>>
}

type Init<Parameters extends Schema.Decoder<unknown>, M extends Metadata> =
  | DefWithoutID<Parameters, M>
  | (() => Effect.Effect<DefWithoutID<Parameters, M>>)

export type InferParameters<T> =
  T extends Info<infer P, any>
    ? Schema.Schema.Type<P>
    : T extends Effect.Effect<Info<infer P, any>, any, any>
      ? Schema.Schema.Type<P>
      : never
export type InferMetadata<T> =
  T extends Info<any, infer M> ? M : T extends Effect.Effect<Info<any, infer M>, any, any> ? M : never

export type InferDef<T> =
  T extends Info<infer P, infer M>
    ? Def<P, M>
    : T extends Effect.Effect<Info<infer P, infer M>, any, any>
      ? Def<P, M>
      : never

// Built-in tools whose outputs are third-party content worth compressing. Shell compresses inside its own
// run; read/edit/write and friends must stay exact because the model edits against them.
const HEADROOM_TOOLS = new Set(["webfetch", "websearch", "lsp", "execute"])

function wrap<Parameters extends Schema.Decoder<unknown>, Result extends Metadata>(
  id: string,
  init: Init<Parameters, Result>,
  truncate: Truncate.Interface,
  agents: Agent.Interface,
) {
  return () =>
    Effect.gen(function* () {
      const toolInfo = typeof init === "function" ? { ...(yield* init()) } : { ...init }
      // Compile the parser closure once per tool init; `decodeUnknownEffect`
      // allocates a new closure per call, so hoisting avoids re-closing it for
      // every LLM tool invocation. Report every issue so the model can fix a bad call in one retry.
      const decode = Schema.decodeUnknownEffect(toolInfo.parameters, { errors: "all", ...toolInfo.parseOptions })
      const execute = toolInfo.execute
      const phaseTool = ["begin_phase", "end_phase", "recall_phase"].includes(id)
      toolInfo.execute = (args, ctx) => {
        const attrs = {
          "tool.name": id,
          "session.id": ctx.sessionID,
          "message.id": ctx.messageID,
          ...(ctx.callID ? { "tool.call_id": ctx.callID } : {}),
        }
        return Effect.gen(function* () {
          const decoded = yield* decode(args).pipe(
            Effect.mapError(
              (error) =>
                new InvalidArgumentsError({
                  tool: id,
                  detail: toolInfo.formatValidationError ? toolInfo.formatValidationError(error) : String(error),
                }),
            ),
          )
          const agent = yield* agents.get(ctx.agent)
          const dumb = dumbModelEnabled(modeModelID(ctx.messages))
          const phasesEnabled =
            !phasesDisabled &&
            !dumb &&
            ctx.extra?.phasesEnabled !== false &&
            Permission.disabled(["begin_phase", "end_phase", "recall_phase"], agent?.permission ?? []).size === 0
          const registry = registryFor(ctx.sessionID, ctx.messages)
          const phaseID = registry.current()?.id
          const remind = phasesEnabled && !phaseTool && Boolean(ctx.callID) && registry.recordToolCall()
          // ponytail: stateless check against last summary/user anchor; no registry writes, so no cross-talk with phase mode.
          // Refusing a call keeps tools and toolChoice fixed, so the prompt cache survives where forcing the tool would not.
          const dumbGrowth = dumb && id !== "summarize_phase" ? tokensSinceSummarizeAnchor(ctx.messages) : 0
          // Between the soft and hard limits Jev picks when to summarize. With smartCompact off (control panel, or
          // OPENCODE_JEV_GATE=0) context grows naturally: no reminders, no refusals.
          // Only tool outputs change either way, so toggling mid-session keeps the prompt cache.
          const jevOn =
            dumbGrowth > DUMB_MODEL_TOKEN_THRESHOLD &&
            process.env.OPENCODE_JEV_GATE !== "0" &&
            (yield* Effect.promise(() => readSmartCompactEnabled()))
          // Past 50k since the last summary (across user messages) the turn runs ungated: no Jev, no reminders, no
          // refusals. The next user message then gets one summary of every turn since the last summary (deferredSummary).
          const cumulative =
            jevOn && tokensSinceSummarizeAnchor(ctx.messages, false) > DUMB_MODEL_CUMULATIVE_TOKEN_THRESHOLD
          const plan = !jevOn || cumulative ? { action: "skip" as const } : jevPlan(ctx.messages)
          const dumbRejection = !dumb || id === "summarize_phase"
            ? undefined
            : completedSinceUser(ctx.messages)
              ? DUMB_MODEL_DONE_REJECTION
              : // todowrite stays open: summary requests ask for the active todo to be closed alongside the summary.
                id !== "todowrite" &&
                  jevOn &&
                  ((dumbGrowth > DUMB_MODEL_HARD_TOKEN_THRESHOLD && !cumulative) || plan.action === "deny")
                ? dumbOverLimitRejection(ctx.messages)
                : undefined
          if (dumbRejection)
            return { title: `${id} rejected`, metadata: { rejected: true } as unknown as Result, output: dumbRejection }
          const current = plan.action === "ask" && ctx.currentStep ? yield* ctx.currentStep() : undefined
          const jevScope = plan.action === "ask" ? { instance: yield* InstanceRef, workspace: yield* WorkspaceRef } : undefined
          // Started before execute so the Jev round trip overlaps the tool's own runtime.
          const asking =
            plan.action === "ask"
              ? SessionJev.askJev(
                  ctx.messageID,
                  jevState({ messages: ctx.messages, current, call: { callID: ctx.callID, tool: id, args }, growth: dumbGrowth }),
                  jevScope!,
                )
              : undefined
          const track = phasesEnabled && !phaseTool && Boolean(ctx.callID)
          if (track) registry.start(ctx.callID!, phaseID, id)
          const executed = yield* execute(decoded as Schema.Schema.Type<Parameters>, ctx).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (track) registry.settle(ctx.callID!)
              }),
            ),
          )
          const decision = asking ? yield* Effect.promise(() => asking) : undefined
          const jev = decision && plan.action === "ask" ? { decision, delay: jevDelay(decision) } : undefined
          // With jevNudgeAsUser, Jev's summarize_now reaches the model as a user message after this step instead.
          const dumbRemind = jev?.delay === 0 && !jevNudgeAsUser
          const result = jev ? { ...executed, metadata: { ...executed.metadata, jev } } : executed
          if (result.metadata.truncated !== undefined) {
            if (dumbRemind) return { ...result, output: `${result.output}\n\n${dumbModelReminder(ctx.messages)}` }
            return {
              ...result,
              output: remind && !registry.current() ? `${result.output}\n\n${PHASE_REMINDER}` : result.output,
            }
          }
          const truncated = yield* truncate.output(
            result.output,
            HEADROOM_TOOLS.has(id) ? { compress: { context: Headroom.userContext(ctx.messages) } } : {},
            agent,
          )
          const metadata = {
            ...result.metadata,
            truncated: truncated.truncated,
            ...(truncated.truncated && { outputPath: truncated.outputPath }),
            ...(truncated.tokensSaved && { tokensSaved: truncated.tokensSaved + (Number(result.metadata.tokensSaved) || 0) }),
          }
          if (dumbRemind)
            return { ...result, output: `${truncated.content}\n\n${dumbModelReminder(ctx.messages)}`, metadata }
          return {
            ...result,
            output: remind && !registry.current() ? `${truncated.content}\n\n${PHASE_REMINDER}` : truncated.content,
            metadata,
          }
        }).pipe(Effect.orDie, Effect.withSpan("Tool.execute", { attributes: attrs }))
      }
      return toolInfo
    })
}

export function define<
  Parameters extends Schema.Decoder<unknown>,
  Result extends Metadata,
  R,
  ID extends string = string,
>(
  id: ID,
  init: Effect.Effect<Init<Parameters, Result>, never, R>,
): Effect.Effect<Info<Parameters, Result>, never, R | Truncate.Service | Agent.Service> & { id: ID } {
  return Object.assign(
    Effect.gen(function* () {
      const resolved = yield* init
      const truncate = yield* Truncate.Service
      const agents = yield* Agent.Service
      return { id, init: wrap(id, resolved, truncate, agents) }
    }),
    { id },
  )
}

export function init<P extends Schema.Decoder<unknown>, M extends Metadata>(
  info: Info<P, M>,
): Effect.Effect<Def<P, M>> {
  return Effect.gen(function* () {
    const init = yield* info.init()
    return {
      ...init,
      id: info.id,
    }
  })
}

export * as Tool from "./tool"
