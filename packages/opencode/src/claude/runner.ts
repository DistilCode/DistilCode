// Runs a Distil turn through the Claude Agent SDK. Claude Code owns the agent loop and its tools; this module streams
// what it does into Distil's session parts so the TUI renders it like any other turn, bridges tool approvals to
// Distil's permission prompts, and performs the phase rewinds described in ./phase.ts.
import path from "path"
import { Cause, Effect, Exit } from "effect"
import type {
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
  Options,
  PermissionResult,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { NamedError } from "@opencode-ai/core/util/error"
import { Session } from "@/session/session"
import { Todo } from "@/session/todo"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Permission } from "@/permission"
import { Question } from "@/question"
import type { Agent } from "@/agent/agent"
import { EffectBridge } from "@/effect/bridge"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ClaudeCode } from "./claude"
import { ClaudeHooks } from "./hooks"
import { ClaudePhase } from "./phase"
import { ClaudeTasks } from "./tasks"
import { createTwoFilesPatch } from "diff"
import { trimDiff } from "@/tool/edit"
import { estimateTokensFromChars } from "@/tool/output"
import PROMPT_TITLE from "../agent/prompt/title.txt"

// Distil's TUI renders these tools natively; inputs are camelCased to match its own tools' parameters.
// The task tools render as Distil's todo list: their parts show the whole list (see ./tasks.ts).
const TOOL_NAMES: Record<string, string> = {
  Bash: "bash",
  PowerShell: "bash",
  Read: "read",
  Write: "write",
  Edit: "edit",
  Glob: "glob",
  Grep: "grep",
  WebFetch: "webfetch",
  WebSearch: "websearch",
  TodoWrite: "todowrite",
  TaskCreate: "todowrite",
  TaskUpdate: "todowrite",
  AskUserQuestion: "question",
}
const PHASE_PREFIX = `mcp__${ClaudePhase.SERVER}__`
const toolName = (name: string) => (name.startsWith(PHASE_PREFIX) ? name.slice(PHASE_PREFIX.length) : (TOOL_NAMES[name] ?? name))
const camel = (input: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(input).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value]))

const FINISH: Record<string, string> = {
  end_turn: "stop",
  tool_use: "tool-calls",
  max_tokens: "length",
  stop_sequence: "stop",
  refusal: "content-filter",
  pause_turn: "tool-calls",
}

const AUTH_EXPIRED = /OAuth session expired|could not be refreshed|Failed to authenticate|authentication_failed/i
// Reported as a ProviderAuthError for claude-code: the TUI then flags Claude as needing re-auth and opens /connect.
const RELOGIN = "Claude needs to log in again."
const reloginError = () =>
  new SessionV1.AuthError({ providerID: ClaudeCode.PROVIDER_ID, message: RELOGIN }).toObject()

// The error's message plus its cause chain, which is where Effect.tryPromise keeps the CLI's real failure.
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.cause === undefined ? error.message : `${error.message}\n${errorText(error.cause)}`
}

export function routes(user: SessionV1.User) {
  return user.agent === ClaudeCode.AGENT || user.model.providerID === ClaudeCode.PROVIDER_ID
}

export const run = Effect.fn("ClaudeRunner.run")(function* (input: {
  sessionID: SessionID
  messages: readonly SessionV1.WithParts[]
  agent: Agent.Info
  session: Session.Info
  cwd: string
  root: string
  apiKey?: string
}) {
  const sessions = yield* Session.Service
  const todo = yield* Todo.Service
  const permission = yield* Permission.Service
  const question = yield* Question.Service
  const events = yield* EventV2Bridge.Service
  const bridge = yield* EffectBridge.make()
  const sdk = yield* Effect.promise(() => import("@anthropic-ai/claude-agent-sdk"))

  const last = input.messages.findLast((m) => m.info.role === "user")
  if (!last || last.info.role !== "user") return
  const user = last.info
  const modelID: ClaudeCode.ModelID =
    user.model.providerID === ClaudeCode.PROVIDER_ID && ClaudeCode.isModel(user.model.modelID) ? user.model.modelID : "sonnet"
  // Every user message since Claude last answered: messages sent while a previous turn was running and never reached
  // it are answered together with the newest one.
  const request =
    input.messages
      .slice(input.messages.findLastIndex((m) => m.info.role === "assistant") + 1)
      .filter((m) => m.info.role === "user")
      .map((m) => promptText(m.parts))
      .filter((text) => text.trim())
      .join("\n\n") || promptText(last.parts)
  const stored = yield* Effect.promise(() => ClaudeCode.readState(input.sessionID))
  // Turns the user reverted in Distil are still in Claude Code's own session. Fork it back to where it stood before
  // the earliest reverted turn (or start fresh if that turn began the session) so Claude forgets them too.
  const present = new Set<string>(input.messages.map((m) => m.info.id))
  const turns = Object.fromEntries(Object.entries(stored.turns ?? {}).filter(([id]) => present.has(id) || id === user.id))
  const reverted = Object.keys(stored.turns ?? {})
    .filter((id) => !(id in turns))
    .toSorted()
    .at(0)
  const anchor = reverted ? stored.turns?.[reverted] : undefined
  const start: { resume?: string; forkAt?: string } = !anchor
    ? { resume: stored.claudeSessionID }
    : anchor.session && anchor.at
      ? { resume: anchor.session, forkAt: anchor.at }
      : {}
  if (reverted) yield* Effect.logInfo("claude session rewound after revert", { sessionID: input.sessionID, ...start })
  turns[user.id] ??= start.forkAt
    ? { session: start.resume, at: start.forkAt }
    : start.resume
      ? {
          session: start.resume,
          at: yield* Effect.promise(() =>
            sdk
              .getSessionMessages(start.resume!, { dir: input.cwd })
              .then((entries) => entries.at(-1)?.uuid)
              .catch(() => undefined),
          ),
        }
      : {}
  // Turns another (non-Claude) agent ran in this session never reached Claude's own SDK session. Hand them over as a
  // summary ahead of the request; it is stored on the user message (hidden, ignored by other agents) so a retried
  // turn reuses it instead of summarizing again.
  const handoff = yield* Effect.gen(function* () {
    const existing = last.parts.find((part) => part.type === "text" && isHandoff(part))
    if (existing?.type === "text") return { text: existing.text, resumed: !!start.resume }
    const window = handoffWindow(input.messages.slice(0, input.messages.indexOf(last)), !!start.resume)
    if (!window) return undefined
    const raw = transcript(window.messages)
    const summary = yield* Effect.promise(() =>
      summarize(sdk, raw, input.cwd, { executable: ClaudeCode.executable(), apiKey: input.apiKey }),
    )
    const text = summary.trim() || `(Summary unavailable; transcript excerpt)\n${raw.slice(-20_000)}`
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: user.id,
      sessionID: input.sessionID,
      type: "text",
      text,
      synthetic: true,
      ignored: true,
      metadata: { claudeHandoff: true },
      time: { start: Date.now(), end: Date.now() },
    })
    return { text, resumed: window.resumed }
  })
  const prompt = !handoff
    ? request
    : handoff.resumed
      ? `Since your last message, another agent did some tasks in this session. Summary of what was done:\n\n${handoff.text}\n\nLatest user request:\n${request}`
      : `This conversation was handled by another agent until now. Summary of the conversation so far:\n\n${handoff.text}\n\nLatest user request:\n${request}`
  const phasesOn = process.env.OPENCODE_DISABLE_PHASES !== "1"
  const phases = phasesOn ? ClaudePhase.create({ firstPhase: stored.phases ?? 0, sdk }) : undefined
  const savings: ClaudeHooks.Savings = new Map()
  // Messages the user sends while this turn runs are steered in after the next tool call finishes, the way Claude Code
  // itself delivers them; any still undelivered when the turn ends get a turn of their own (prompt.ts).
  const steered = new Set<string>()
  const steer: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
    PostToolUse: [
      {
        hooks: [
          async (hook): Promise<HookJSONOutput> => {
            if (hook.hook_event_name !== "PostToolUse") return {}
            const exit = await bridge.promise(sessions.messages({ sessionID: input.sessionID }).pipe(Effect.exit))
            if (Exit.isFailure(exit)) return {}
            const fresh = exit.value.filter(
              (m) => m.info.role === "user" && m.info.id > user.id && routes(m.info) && !steered.has(m.info.id),
            )
            const text = fresh
              .map((m) => promptText(m.parts))
              .filter((t) => t.trim())
              .join("\n\n")
            fresh.forEach((m) => steered.add(m.info.id))
            if (!text) return {}
            return {
              hookSpecificOutput: {
                hookEventName: "PostToolUse",
                additionalContext: `The user sent a new message while you were working. Take it into account from here on:\n\n${text}`,
              },
            }
          },
        ],
      },
    ],
  }
  const hooks = mergeHooks(ClaudeHooks.create({ context: () => request, savings }), phases?.hooks ?? {}, steer)
  const ruleset = Permission.merge(input.agent.permission, input.session.permission ?? [])

  // Streaming state, shared across the queries one turn may take when phases rewind.
  const ctx = {
    claudeSessionID: start.resume,
    message: undefined as SessionV1.Assistant | undefined,
    apiMessageID: undefined as string | undefined,
    streamed: new Set<string>(),
    blocks: new Map<number, SessionV1.TextPart | SessionV1.ReasoningPart>(),
    tools: new Map<string, SessionV1.ToolPart>(),
    tasks: ClaudeTasks.restore(input.messages.flatMap((message) => message.parts)),
    // total_cost_usd is cumulative per Claude Code session (resumes continue from the saved total), so only the
    // growth past the last seen total is new spend.
    cost: start.resume ? (stored.cost ?? 0) : 0,
    // A rewound end_phase part awaiting its measured credit: the context the next request would have carried
    // without the rewind (last in-phase prompt + its output), settled against the first post-rewind prompt.
    phaseCredit: undefined as { part: SessionV1.ToolPart; before: number } | undefined,
    // Prompt size of the request that issued each begin_phase: what the context is back to once the phase is rewound.
    phaseBase: new Map<string, number>(),
    // Claude Code reported its login as expired; the turn's failure is shown as a re-login prompt.
    authExpired: false,
  }

  const newMessage = Effect.fnUntraced(function* (apiMessageID: string) {
    yield* finishMessage()
    ctx.apiMessageID = apiMessageID
    ctx.blocks.clear()
    ctx.message = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      parentID: user.id,
      role: "assistant",
      mode: input.agent.name,
      agent: input.agent.name,
      variant: user.model.variant,
      path: { cwd: input.cwd, root: input.root },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ModelV2.ID.make(modelID),
      providerID: ProviderV2.ID.make(ClaudeCode.PROVIDER_ID),
      time: { created: Date.now() },
      sessionID: input.sessionID,
    } satisfies SessionV1.Assistant)
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: ctx.message.id,
      sessionID: input.sessionID,
      type: "step-start",
    })
    return ctx.message
  })

  const ensureMessage = Effect.fnUntraced(function* (apiMessageID: string) {
    if (ctx.message && ctx.apiMessageID === apiMessageID) return ctx.message
    return yield* newMessage(apiMessageID)
  })

  const finishMessage = Effect.fnUntraced(function* () {
    const msg = ctx.message
    if (!msg || msg.time.completed) return
    for (const part of ctx.blocks.values()) yield* sessions.updatePart({ ...part, time: { start: part.time?.start ?? Date.now(), end: Date.now() } })
    ctx.blocks.clear()
    msg.time.completed = Date.now()
    msg.finish ??= "stop"
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID: input.sessionID,
      type: "step-finish",
      reason: msg.finish,
      cost: msg.cost,
      tokens: msg.tokens,
    })
    yield* sessions.updateMessage(msg)
    const credit = ctx.phaseCredit
    const after = promptTokens(msg.tokens)
    // No usage reported (failed request): keep the chars/4 estimate.
    if (!credit || after === 0) return
    ctx.phaseCredit = undefined
    if (credit.part.state.status !== "completed") return
    yield* sessions.updatePart({
      ...credit.part,
      state: {
        ...credit.part.state,
        metadata: {
          ...credit.part.state.metadata,
          tokensSaved: Math.max(0, credit.before - after),
          tokensSavedEstimate: credit.part.state.metadata?.tokensSaved,
          tokensSavedSource: "api",
        },
      },
    })
  })

  const startBlock = Effect.fnUntraced(function* (index: number, block: { type: string; id?: string; name?: string }) {
    const msg = ctx.message
    if (!msg) return
    const base = { id: PartID.ascending(), messageID: msg.id, sessionID: input.sessionID }
    if (block.type === "text") {
      ctx.blocks.set(index, yield* sessions.updatePart({ ...base, type: "text", text: "", time: { start: Date.now() } }))
      return
    }
    if (block.type === "thinking" || block.type === "redacted_thinking") {
      ctx.blocks.set(index, yield* sessions.updatePart({ ...base, type: "reasoning", text: "", time: { start: Date.now() } }))
      return
    }
    if (block.type === "tool_use" && block.id && block.name) yield* ensureTool(block.id, block.name)
  })

  const ensureTool = Effect.fnUntraced(function* (callID: string, name: string) {
    const existing = ctx.tools.get(callID)
    if (existing || !ctx.message) return existing
    const part = yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: ctx.message.id,
      sessionID: input.sessionID,
      type: "tool",
      tool: toolName(name),
      callID,
      state: { status: "pending", input: {}, raw: "" },
      metadata: { claudeTool: name },
    } satisfies SessionV1.ToolPart)
    ctx.tools.set(callID, part)
    return part
  })

  const runTool = Effect.fnUntraced(function* (callID: string, name: string, raw: unknown) {
    const part = yield* ensureTool(callID, name)
    if (!part || part.state.status !== "pending") return
    const next = yield* sessions.updatePart({
      ...part,
      state: { status: "running", input: camel(isRecord(raw) ? raw : { value: raw }), time: { start: Date.now() } },
    })
    ctx.tools.set(callID, next)
    const base = ctx.message ? promptTokens(ctx.message.tokens) : 0
    if (name.endsWith("begin_phase") && base > 0) ctx.phaseBase.set(callID, base)
  })

  const settleTool = Effect.fnUntraced(function* (callID: string, output: string, failed: boolean, result?: unknown) {
    const part = ctx.tools.get(callID)
    if (!part || (part.state.status !== "running" && part.state.status !== "pending")) return
    const start = part.state.status === "running" ? part.state.time.start : Date.now()
    const tokensSaved = savings.get(callID) ?? 0
    savings.delete(callID)
    const claude = part.metadata?.claudeTool
    const tasked = ClaudeTasks.TOOLS.includes(claude)
    const tasks = tasked && !failed ? ClaudeTasks.apply(ctx.tasks, claude, part.state.input, result, output) : undefined
    if (tasks) {
      ctx.tasks = tasks
      yield* todo.update({ sessionID: input.sessionID, todos: ClaudeTasks.todos(tasks) })
    }
    const shown = tasked ? { ...part.state.input, todos: ClaudeTasks.todos(ctx.tasks) } : part.state.input
    const next = yield* sessions.updatePart({
      ...part,
      state: failed
        ? { status: "error", input: part.state.input, error: output || "Tool failed", time: { start, end: Date.now() } }
        : {
            status: "completed",
            input: shown,
            output,
            title: toolTitle(part.state.input) ?? part.tool,
            metadata: {
              output,
              ...rendererMetadata(part.tool, shown, result),
              ...(answered.has(callID) ? { answers: answered.get(callID) } : {}),
              ...(tasked ? { claudeTasks: ctx.tasks } : {}),
              ...(tokensSaved ? { tokensSaved } : {}),
            },
            time: { start, end: Date.now() },
          },
    })
    ctx.tools.set(callID, next)
    if (!tasked || failed) return
    // Claude batches TaskCreate calls; each part carries the whole list, so only the latest one in a message is shown.
    const stale = [...ctx.tools.entries()].filter(
      ([id, other]) =>
        id !== callID &&
        other.messageID === part.messageID &&
        other.state.status === "completed" &&
        ClaudeTasks.TOOLS.includes(other.metadata?.claudeTool) &&
        !other.state.metadata.superseded,
    )
    yield* Effect.forEach(stale, ([id, other]) =>
      other.state.status === "completed"
        ? sessions
            .updatePart({ ...other, state: { ...other.state, metadata: { ...other.state.metadata, superseded: true } } })
            .pipe(Effect.tap((updated) => Effect.sync(() => ctx.tools.set(id, updated))))
        : Effect.void,
    )
  })

  const handle = Effect.fnUntraced(function* (message: SDKMessage) {
    // Subagent traffic stays inside its Agent tool call.
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return
    switch (message.type) {
      case "system":
        if (message.subtype === "init") ctx.claudeSessionID = message.session_id
        return
      case "stream_event": {
        const event = message.event
        if (event.type === "message_start") {
          const msg = yield* newMessage(event.message.id)
          ctx.streamed.add(event.message.id)
          msg.tokens = usageTokens(event.message.usage, msg.tokens)
          return
        }
        if (event.type === "content_block_start") return yield* startBlock(event.index, event.content_block)
        if (event.type === "content_block_delta") {
          const part = ctx.blocks.get(event.index)
          const delta =
            event.delta.type === "text_delta" ? event.delta.text : event.delta.type === "thinking_delta" ? event.delta.thinking : undefined
          if (!part || !delta) return
          part.text += delta
          yield* sessions.updatePartDelta({
            sessionID: input.sessionID,
            messageID: part.messageID,
            partID: part.id,
            field: "text",
            delta,
          })
          return
        }
        if (event.type === "content_block_stop") {
          const part = ctx.blocks.get(event.index)
          if (!part) return
          ctx.blocks.delete(event.index)
          yield* sessions.updatePart({ ...part, time: { start: part.time?.start ?? Date.now(), end: Date.now() } })
          return
        }
        if (event.type === "message_delta" && ctx.message) {
          ctx.message.tokens = usageTokens(event.usage, ctx.message.tokens)
          if (event.delta.stop_reason) ctx.message.finish = FINISH[event.delta.stop_reason] ?? event.delta.stop_reason
          return
        }
        if (event.type === "message_stop") return yield* finishMessage()
        return
      }
      case "assistant": {
        const apiID = message.message.id
        yield* ensureMessage(apiID)
        for (const block of message.message.content) {
          if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
            yield* runTool(block.id, block.name, block.input)
            continue
          }
          // Without partial messages (older CLIs, retries) text arrives whole.
          if (ctx.streamed.has(apiID) || !ctx.message) continue
          if (block.type === "text")
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: ctx.message.id,
              sessionID: input.sessionID,
              type: "text",
              text: block.text,
              time: { start: Date.now(), end: Date.now() },
            })
          if (block.type === "thinking")
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: ctx.message.id,
              sessionID: input.sessionID,
              type: "reasoning",
              text: block.thinking,
              time: { start: Date.now(), end: Date.now() },
            })
        }
        if (message.error === "authentication_failed") ctx.authExpired = true
        if (message.error && ctx.message)
          ctx.message.error = ctx.authExpired ? reloginError() : new NamedError.Unknown({ message: message.error }).toObject()
        return
      }
      case "user": {
        const content = message.message.content
        if (!Array.isArray(content)) return
        const results = content.filter((block) => block.type === "tool_result")
        for (const block of results)
          yield* settleTool(
            block.tool_use_id,
            ClaudePhase.resultText(block.content),
            block.is_error === true,
            // The structured result belongs to the message's only tool result.
            results.length === 1 ? message.tool_use_result : undefined,
          )
        return
      }
      case "result": {
        yield* finishMessage()
        const spent = Math.max(0, message.total_cost_usd - ctx.cost)
        ctx.cost = message.total_cost_usd
        if (ctx.message && spent) {
          ctx.message.cost += spent
          yield* sessions.updateMessage(ctx.message)
        }
        if (message.subtype !== "success" && ctx.message && !ctx.message.error) {
          ctx.message.error = new NamedError.Unknown({
            message: message.errors.join("\n") || `Claude Code stopped: ${message.subtype}`,
          }).toObject()
          yield* sessions.updateMessage(ctx.message)
        }
        return
      }
    }
  })

  // AskUserQuestion is answered through Distil's question prompt; the SDK expects the picks back in the tool input as
  // `answers` (question text -> comma-joined labels). The answers are kept per call so the finished part can show them.
  const answered = new Map<string, string[][]>()
  const askUser = async (toolInput: Record<string, unknown>, callID: string): Promise<PermissionResult> => {
    const questions = claudeQuestions(toolInput.questions)
    const part = ctx.tools.get(callID)
    const exit = await bridge.promise(
      question
        .ask({
          sessionID: input.sessionID,
          questions: questions.map((q) => ({
            question: q.question,
            header: q.header,
            options: q.options,
            multiple: q.multiSelect,
            custom: true,
          })),
          ...(part ? { tool: { messageID: part.messageID, callID } } : {}),
        })
        .pipe(Effect.exit),
    )
    if (Exit.isFailure(exit))
      return { behavior: "deny", message: "The user dismissed the question without answering. Ask them how to proceed." }
    answered.set(callID, exit.value.map((a) => [...a]))
    return {
      behavior: "allow",
      updatedInput: {
        ...toolInput,
        answers: Object.fromEntries(questions.map((q, i) => [q.question, (exit.value[i] ?? []).join(", ")])),
      },
    }
  }

  // Distil's permission prompts stand in for Claude Code's own; anything without a Distil equivalent is allowed.
  const canUseTool = async (
    name: string,
    toolInput: Record<string, unknown>,
    options: { toolUseID: string },
  ): Promise<PermissionResult> => {
    const part = ctx.tools.get(options.toolUseID)
    if (name === "AskUserQuestion") return askUser(toolInput, options.toolUseID)
    const asked = permissionRequest(name, toolInput, input.cwd)
    if (!asked) return { behavior: "allow", updatedInput: toolInput }
    const exit = await bridge.promise(
      permission
        .ask({
          ...asked,
          sessionID: input.sessionID,
          ruleset,
          ...(part ? { tool: { messageID: part.messageID, callID: options.toolUseID } } : {}),
        })
        .pipe(Effect.exit),
    )
    if (Exit.isSuccess(exit)) return { behavior: "allow", updatedInput: toolInput }
    return { behavior: "deny", message: "The user rejected this tool call. Ask them how to proceed." }
  }

  const runQuery = Effect.fnUntraced(function* (next: { prompt: string; resume?: string; forkAt?: string }) {
    const abort = new AbortController()
    if (phases) phases.session.fresh = !next.resume
    // A brand-new Claude Code session starts its cumulative cost at zero.
    if (!next.resume) ctx.cost = 0
    const stream = sdk.query({
      prompt: next.prompt,
      options: {
        ...sessionOptions({ cwd: input.cwd, modelID, sessionID: input.sessionID, apiKey: input.apiKey, phases }),
        abortController: abort,
        ...(next.resume ? { resume: next.resume } : {}),
        ...(next.forkAt ? { resumeSessionAt: next.forkAt, forkSession: true } : {}),
        includePartialMessages: true,
        canUseTool,
        hooks,
      },
    })
    const iterator = stream[Symbol.asyncIterator]()
    yield* Effect.gen(function* () {
      while (true) {
        const item = yield* Effect.tryPromise(() => iterator.next())
        if (item.done) return
        yield* handle(item.value)
      }
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => abort.abort())))
  })

  const recordError = Effect.fnUntraced(function* (error: unknown) {
    const msg = ctx.message ?? (yield* newMessage(`error_${Date.now()}`))
    // An expired login surfaces as a bare "An error occurred in Effect.tryPromise" once the CLI exits; the real
    // reason is in the error's cause or the assistant error seen earlier in the stream.
    if (AUTH_EXPIRED.test(errorText(error))) ctx.authExpired = true
    msg.error = ctx.authExpired
      ? reloginError()
      : MessageV2.fromError(error, { providerID: ProviderV2.ID.make(ClaudeCode.PROVIDER_ID) })
    msg.time.completed = Date.now()
    yield* sessions.updateMessage(msg)
  })

  // Tool calls a stopped query never answered.
  const abandonTools = Effect.fnUntraced(function* () {
    for (const [callID, part] of ctx.tools) {
      ctx.tools.delete(callID)
      if (part.state.status !== "pending" && part.state.status !== "running") continue
      const start = part.state.status === "running" ? part.state.time.start : Date.now()
      yield* sessions.updatePart({
        ...part,
        state: {
          status: "error",
          input: part.state.input,
          error: "Tool execution aborted",
          metadata: { interrupted: true },
          time: { start, end: Date.now() },
        },
      })
    }
  })

  const saveState = () =>
    Effect.promise(() =>
      ClaudeCode.writeState(input.sessionID, {
        claudeSessionID: ctx.claudeSessionID,
        phases: phases?.phases,
        cost: ctx.cost,
        turns,
      }),
    )

  // A session is titled once: only a default title is ever replaced, so neither a later Claude Code title nor a
  // title the user picked in Distil gets overwritten.
  const applyTitle = Effect.fnUntraced(function* (title: string) {
    const current = yield* sessions.get(input.sessionID)
    if (!Session.isDefaultTitle(current.title)) return
    yield* sessions.setTitle({
      sessionID: input.sessionID,
      title: title.length > 100 ? `${title.slice(0, 97)}...` : title,
    })
  })

  // Starts a Haiku title as the turn begins, in parallel with the main query, so the heading updates within seconds
  // instead of after the whole turn. Detached so it outlives the turn's scope; a failed call leaves the default title
  // for the end-of-turn fallback or the next turn.
  const startTitle = Effect.fnUntraced(function* () {
    if (input.session.parentID || !request.trim()) return
    if (!Session.isDefaultTitle((yield* sessions.get(input.sessionID)).title)) return
    yield* Effect.gen(function* () {
      const text = yield* Effect.tryPromise(() =>
        generateTitle(sdk, request, input.cwd, { executable: ClaudeCode.executable(), apiKey: input.apiKey }),
      )
      const line = text
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (line) yield* applyTitle(line)
    }).pipe(Effect.ignore, Effect.forkDetach({ startImmediately: true }))
  })

  // Fallback when the Haiku title failed: use the title Claude Code wrote into its own transcript, if any.
  const syncTitle = Effect.fnUntraced(function* () {
    const claudeSessionID = ctx.claudeSessionID
    if (input.session.parentID || !claudeSessionID) return
    if (!Session.isDefaultTitle((yield* sessions.get(input.sessionID)).title)) return
    const title = yield* Effect.promise(() => ClaudeCode.readTitle(claudeSessionID, input.cwd))
    if (title) yield* applyTitle(title)
  })

  const drive = Effect.fnUntraced(function* () {
    yield* startTitle().pipe(Effect.ignore)
    let next: { prompt: string; resume?: string; forkAt?: string } = { prompt, ...start }
    while (true) {
      const exit = yield* runQuery(next).pipe(Effect.exit)
      yield* finishMessage()
      yield* saveState()
      yield* syncTitle().pipe(Effect.ignore)
      if (Exit.isFailure(exit)) {
        const cause = exit.cause
        if (Exit.hasInterrupts(exit)) return yield* Effect.interrupt
        yield* recordError(Cause.squash(cause))
      }
      // Tells the TUI to flag Claude as needing re-auth and open the connect dialog.
      if (ctx.authExpired)
        return yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: reloginError() })
      if (Exit.isFailure(exit)) return
      const closed = phases?.take()
      const claudeSessionID = ctx.claudeSessionID
      if (!closed || !claudeSessionID) return
      const entries = yield* Effect.promise(() =>
        sdk.getSessionMessages(claudeSessionID, { dir: input.cwd }).catch(() => []),
      )
      const rewind = ClaudePhase.plan(entries, closed)
      if (!rewind) return yield* Effect.logWarning("phase rewind skipped: begin_phase not found", { phase: closed.id })
      // ctx.message is the last in-phase API message here; its usage is final.
      const last = ctx.message?.tokens
      const base = ctx.phaseBase.get(closed.beginCallID)
      ctx.phaseBase.delete(closed.beginCallID)
      // Context the next request would carry without the rewind, vs. the pre-phase prompt plus the summary card.
      const before = last && promptTokens(last) > 0 ? promptTokens(last) + last.output : undefined
      // Tokens the phase added between begin_phase and end_phase, and the summary card that would replace them.
      const phaseSize = before !== undefined && base !== undefined ? Math.max(0, before - base) : undefined
      const summarySize = estimateTokensFromChars(rewind.prompt.length)
      const measured = phaseSize !== undefined ? Math.max(0, phaseSize - summarySize) : undefined
      // Rewind only when the summary is at most MAX_SUMMARY_RATIO of the phase; otherwise keep the conversation.
      const kept = phaseSize !== undefined && summarySize > phaseSize * MAX_SUMMARY_RATIO
      const output = kept
        ? `${closed.id} closed. Context kept: the summary (~${summarySize} tokens) is more than ${MAX_SUMMARY_RATIO * 100}% of the phase (~${phaseSize} tokens). Continue from next_steps: ${closed.nextSteps}`
        : rewind.prompt
      // The model never saw the end_phase result; show the summary it continues from instead.
      for (const [callID, part] of ctx.tools) {
        if (part.tool !== "end_phase") continue
        ctx.tools.delete(callID)
        if (part.state.status === "error") continue
        const updated = yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            output,
            title: `${closed.id} summary`,
            metadata: {
              phaseId: closed.id,
              rewound: !kept,
              ...(kept
                ? { tokensSaved: 0 }
                : measured !== undefined
                  ? {
                      tokensSaved: measured,
                      tokensSavedEstimate: estimateTokensFromChars(rewind.savedChars),
                      tokensSavedSource: "context",
                    }
                  : rewind.savedChars > 0
                    ? { tokensSaved: estimateTokensFromChars(rewind.savedChars) }
                    : {}),
            },
            time: { start: part.state.status === "pending" ? Date.now() : part.state.time.start, end: Date.now() },
          },
        })
        ctx.phaseCredit =
          !kept && last && updated.type === "tool" && promptTokens(last) > 0
            ? { part: updated, before: promptTokens(last) + last.output }
            : undefined
      }
      if (kept) {
        next = { prompt: output, resume: claudeSessionID }
        continue
      }
      next = { prompt: rewind.prompt, resume: rewind.forkAt ? claudeSessionID : undefined, forkAt: rewind.forkAt }
      // Without a fork point the phase opened on the first request: the fresh session reports its own ID.
      if (!rewind.forkAt) ctx.claudeSessionID = undefined
    }
  })

  yield* drive().pipe(Effect.ensuring(Effect.all([finishMessage(), abandonTools()]).pipe(Effect.ignore)))
})

function sessionOptions(input: {
  cwd: string
  modelID: ClaudeCode.ModelID
  sessionID: SessionID
  apiKey?: string
  phases?: ReturnType<typeof ClaudePhase.create>
}) {
  const executable = ClaudeCode.executable()
  return {
    cwd: input.cwd,
    model: input.modelID,
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    // Claude Code omits thinking text by default (signature only), which leaves the reasoning part empty.
    thinking: { type: "adaptive", display: "summarized" },
    permissionMode: "default",
    settingSources: ["user", "project", "local"],
    systemPrompt: input.phases
      ? { type: "preset", preset: "claude_code", append: ClaudePhase.PROMPT }
      : { type: "preset", preset: "claude_code" },
    // The phase tools need no approval: canUseTool allows anything without a Distil permission.
    ...(input.phases ? { mcpServers: { [ClaudePhase.SERVER]: input.phases.server } } : {}),
    env: {
      ...process.env,
      // The distilcode Claude plugin, if installed, would rtk-rewrite a second time.
      DISTILCODE_NO_TOKEN_KILLER: "1",
      // Claude Code otherwise picks TodoWrite, the Task tools or neither depending on model and mode.
      ...(input.phases ? ClaudePhase.TASK_TOOLS_ENV : {}),
      // Claude Code keys the task list on its session ID, which every phase rewind forks; keep one list per Distil session.
      CLAUDE_CODE_TASK_LIST_ID: `distil-${input.sessionID}`,
      ...(input.apiKey ? { ANTHROPIC_API_KEY: input.apiKey } : {}),
    },
  } satisfies Options
}

/** A phase is rewound only when its summary is at most this share of the phase's tokens (begin_phase to end_phase). */
const MAX_SUMMARY_RATIO = 0.25

const isHandoff = (part: SessionV1.TextPart) => part.metadata?.claudeHandoff === true

/**
 * Messages Claude has not seen that another agent took part in. With a resumable Claude session that is everything
 * after Claude's last reply; without one Claude remembers nothing, so it is the whole history. Undefined when no
 * other agent replied in that window (nothing to hand over).
 */
function handoffWindow(messages: readonly SessionV1.WithParts[], resumable: boolean) {
  const lastClaude = messages.findLastIndex(
    (m) => m.info.role === "assistant" && m.info.providerID === ClaudeCode.PROVIDER_ID,
  )
  const resumed = resumable && lastClaude >= 0
  const window = messages.slice(resumed ? lastClaude + 1 : 0)
  const other = window.some((m) => m.info.role === "assistant" && m.info.providerID !== ClaudeCode.PROVIDER_ID)
  return other ? { messages: window, resumed } : undefined
}

function transcript(messages: readonly SessionV1.WithParts[]) {
  const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…[truncated]` : text)
  const text = messages
    .map((m) => {
      const lines = m.parts.flatMap((part) => {
        if (part.type === "text" && !isHandoff(part) && part.text.trim()) return [cap(part.text, 6_000)]
        if (part.type === "file") return [`[file] ${part.filename ?? part.url}`]
        if (part.type !== "tool") return []
        const input = cap(JSON.stringify(part.state.input ?? {}), 600)
        if (part.state.status === "completed")
          return [`[tool ${part.tool}] ${part.state.title || input}\n${cap(part.state.output, 1_500)}`]
        if (part.state.status === "error") return [`[tool ${part.tool}] ${input}\nError: ${cap(part.state.error, 500)}`]
        return [`[tool ${part.tool}] ${input}`]
      })
      return lines.length ? `${m.info.role === "user" ? "User" : "Assistant"}:\n${lines.join("\n")}` : ""
    })
    .filter(Boolean)
    .join("\n\n")
  // Keep the most recent part when the history is huge; the latest work matters most for continuing.
  return text.length > 150_000 ? `…[earlier history truncated]\n${text.slice(-150_000)}` : text
}

const PROMPT_HANDOFF = `You summarize a conversation between a user and a coding agent so that a different coding agent can take over.
Cover: what the user asked for and their goals; what was done (files created or changed, commands run, their results);
decisions and constraints the user stated; the current state; unfinished work and open problems.
Be concise but specific: keep file paths, function names, commands and error messages exact. Output only the summary.`

function summarize(
  sdk: typeof import("@anthropic-ai/claude-agent-sdk"),
  history: string,
  cwd: string,
  options: { executable?: string; apiKey?: string } = {},
) {
  return ask(sdk, cwd, {
    ...options,
    model: "sonnet",
    system: PROMPT_HANDOFF,
    prompt: `Summarize this conversation:\n\n${history}`,
    timeout: 180_000,
  })
}

// One Haiku turn through the user's Claude Code login. No tools, hooks, or project settings, and no transcript kept.
function generateTitle(
  sdk: typeof import("@anthropic-ai/claude-agent-sdk"),
  request: string,
  cwd: string,
  options: { executable?: string; apiKey?: string } = {},
) {
  return ask(sdk, cwd, {
    ...options,
    model: "haiku",
    system: PROMPT_TITLE,
    prompt: `Generate a title for this conversation:\n${request}`,
    timeout: 30_000,
  })
}

// A single tool-less turn; resolves to "" on any failure.
async function ask(
  sdk: typeof import("@anthropic-ai/claude-agent-sdk"),
  cwd: string,
  options: { executable?: string; apiKey?: string; model: string; system: string; prompt: string; timeout: number },
) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), options.timeout)
  try {
    const stream = sdk.query({
      prompt: options.prompt,
      options: {
        abortController: abort,
        cwd,
        model: options.model,
        ...(options.executable ? { pathToClaudeCodeExecutable: options.executable } : {}),
        systemPrompt: options.system,
        tools: [],
        maxTurns: 1,
        settingSources: [],
        persistSession: false,
        env: {
          ...process.env,
          DISTILCODE_NO_TOKEN_KILLER: "1",
          ...(options.apiKey ? { ANTHROPIC_API_KEY: options.apiKey } : {}),
        },
      },
    })
    for await (const message of stream) {
      if (message.type !== "result") continue
      // A turn that ended on an API error (rate limit, auth) reports subtype "success" with is_error set and the
      // error text in result; using it would replace the default title with the error message.
      if (message.is_error) return ""
      if (message.subtype === "success") return message.result
    }
    return ""
  } catch {
    return ""
  } finally {
    clearTimeout(timer)
  }
}

function promptText(parts: readonly SessionV1.Part[]) {
  return parts
    .flatMap((part) => {
      if (part.type === "text" && !part.ignored) return [part.text]
      if (part.type === "file" && part.url.startsWith("file:")) return [`@${part.source && "path" in part.source ? part.source.path : (part.filename ?? part.url)}`]
      if (part.type === "agent") return [`@${part.name}`]
      return []
    })
    .join("\n")
}

/** Everything the request sent: fresh input plus cached prefix (read or written). */
function promptTokens(tokens: SessionV1.Assistant["tokens"]) {
  return tokens.input + tokens.cache.read + tokens.cache.write
}

function usageTokens(
  usage: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | null | undefined,
  previous: SessionV1.Assistant["tokens"],
): SessionV1.Assistant["tokens"] {
  if (!usage) return previous
  return {
    input: usage.input_tokens || previous.input,
    output: usage.output_tokens || previous.output,
    reasoning: previous.reasoning,
    cache: {
      read: usage.cache_read_input_tokens || previous.cache.read,
      write: usage.cache_creation_input_tokens || previous.cache.write,
    },
  }
}

// AskUserQuestion's `questions` input, read defensively since it comes straight from the model.
function claudeQuestions(value: unknown) {
  const text = (v: unknown) => (typeof v === "string" ? v : "")
  return (Array.isArray(value) ? value : [])
    .filter((q): q is Record<string, unknown> => typeof q === "object" && q !== null && typeof q.question === "string")
    .map((q) => ({
      question: text(q.question),
      header: text(q.header),
      multiSelect: q.multiSelect === true,
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null && typeof o.label === "string")
        .map((o) => ({ label: text(o.label), description: text(o.description) })),
    }))
}

function permissionRequest(name: string, toolInput: Record<string, unknown>, cwd: string) {
  const text = (key: string) => (typeof toolInput[key] === "string" ? (toolInput[key] as string) : undefined)
  if (name === "Bash" || name === "PowerShell") {
    const command = text("command")
    if (!command) return undefined
    return { permission: "bash", patterns: [command], always: [`${command.trim().split(/\s+/)[0]} *`], metadata: { command } }
  }
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name)) {
    const file = text("file_path") ?? text("notebook_path")
    if (!file) return undefined
    const relative = path.relative(cwd, path.resolve(cwd, file))
    return { permission: "edit", patterns: [relative], always: ["*"], metadata: { filepath: file } }
  }
  if (name === "WebFetch") {
    const url = text("url")
    return url ? { permission: "webfetch", patterns: [url], always: ["*"], metadata: { url } } : undefined
  }
  return undefined
}

/** Fields Distil's TUI renderers read from its own tools' metadata: the edit diff and the todo list. */
function rendererMetadata(tool: string, input: Record<string, unknown>, result: unknown) {
  if (tool === "todowrite" && Array.isArray(input.todos)) return { todos: input.todos }
  if (tool !== "edit" || typeof input.filePath !== "string") return {}
  const before = isRecord(result) && typeof result.originalFile === "string" ? result.originalFile : undefined
  const oldString = typeof input.oldString === "string" ? input.oldString : ""
  const newString = typeof input.newString === "string" ? input.newString : ""
  // With the original file the diff carries real line numbers; otherwise show the replaced snippet.
  const after =
    before === undefined
      ? newString
      : input.replaceAll
        ? before.split(oldString).join(newString)
        : before.replace(oldString, () => newString)
  return { diff: trimDiff(createTwoFilesPatch(input.filePath, input.filePath, before ?? oldString, after)) }
}

function toolTitle(input: Record<string, unknown>) {
  const value = input.description ?? input.command ?? input.filePath ?? input.pattern ?? input.url ?? input.name
  return typeof value === "string" ? value : undefined
}

function mergeHooks(...all: Partial<Record<HookEvent, HookCallbackMatcher[]>>[]) {
  return all.reduce<Partial<Record<HookEvent, HookCallbackMatcher[]>>>((merged, hooks) => {
    for (const [event, matchers] of Object.entries(hooks) as [HookEvent, HookCallbackMatcher[]][])
      merged[event] = [...(merged[event] ?? []), ...matchers]
    return merged
  }, {})
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export * as ClaudeRunner from "./runner"
