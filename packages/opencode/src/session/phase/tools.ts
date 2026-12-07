import { Effect, Schema } from "effect"
import { Tool } from "@/tool/tool"
import { estimateTokensFromChars } from "@/tool/output"
import {
  Summary,
  PHASE_MIN_SPAN_CHARS,
  dumbSummarySavedChars,
  extractPhaseSpan,
  phaseSummary,
  registryFor,
  serializeMessageSpan,
} from "./registry"

// Shared by end_phase and summarize_phase (and the Claude Code end_phase): every summary replaces the work it covers.
export const HANDOFF_SUMMARY_DESCRIPTION =
  "Write a handoff detailed enough for the following agent to continue or answer the user from this summary alone. Assume the following agent will not see this phase's tool outputs. Include every result needed later: for a command, record the command, exit status, relevant stdout and stderr, and the exact output if the user requested it. 'Command ran successfully' is insufficient when its output is the requested result. Put concrete observations in findings: what behavior was found, in which file and function, and the evidence. Avoid vague statements such as 'located metadata in UserMessageDisplay'. Explain what changed, why, what was verified, and what remains. In importantFiles, include only files needed for the next edit or for tests based on edits already made. Each entry must be {path, startLine, lineCount, reason}. Use the same path you would pass as read.filePath: an absolute path or a path relative to the session's current directory, preferably copied from a successful read call. Do not use a repository-relative path unless it also resolves from that directory. startLine is 1-based, lineCount is at least 1, and reason explains why the excerpt matters. Use empty arrays when appropriate and never present planned work as completed."

export const BeginPhaseParameters = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Short name for this phase, describing the one step of the solution it delivers.",
  }),
})
export const EndPhaseParameters = Schema.Struct({
  phase_id: Schema.optional(Schema.String),
  summary: Summary.annotate({ description: HANDOFF_SUMMARY_DESCRIPTION }),
  next_steps: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Concrete remaining work, or 'No further work; task complete.'",
  }),
})
export const RecallPhaseParameters = Schema.Struct({
  phase: Schema.String.annotate({
    description: "Closed phase ID whose original work should be recalled.",
  }),
  query: Schema.optional(Schema.String).annotate({
    description: "Case-insensitive substring filter; each match is returned with 3 lines of surrounding context.",
  }),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "0-based start into the filtered lines (query filtering applies first). Output reports the next offset while more remain.",
  }),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(300))).annotate({
    description: "Maximum lines to return (1-300, default 120).",
  }),
})

export const PHASE_DISCIPLINE_PROMPT = `Always plan and divide your work into phases before resolving a user's request. Create a todo before executing work. Follow that todo when creating phases: by default, each todo point is one phase, in the same order. Do not split a todo point across phases. Combine adjacent points only under the context-reuse exception below. If the plan changes, explain the reason and update the todo before changing the phase sequence.
Every phase you open starts with begin_phase and ends with the end_phase tool call. Context-reuse exception: if the current context directly supports the next adjacent todo item and finishing it now is cheaper than closing, summarizing and reconstructing that context, merge the two items in the todo and keep the current phase open. Call end_phase after both items are done; do not open another phase for the merged item. Do not merge when the current context contains substantial unrelated material, such as broad localization results that are no longer needed or work unrelated to the next item.
Short-phase heuristic: if the current phase's transcript appears to contain fewer than approximately 5,000 characters (typically less than 7 turns), merge it with the next phase. Estimate roughly; do not spend tool calls counting characters or add work just to reach the threshold. Still close the phase when the request is complete or the next item is unrelated.
Never close and open a phase in the same turn concurrently: close the open phase first, then open the next one. You may call end_phase and todowrite to update the todo in the same turn, including concurrently. Await both results before beginning the next phase. Other tools doing phase work must finish before end_phase; do not run begin_phase concurrently with other tools.
At end_phase, YOU write summary {outcome, findings, importantFiles, decisions, ruledOut, open} and next_steps. Assume only this summary, not the phase's tool outputs, will be visible after compaction. Preserve every result needed to continue or answer the user. For commands, include the command, exit status, relevant stdout and stderr, and the exact output when that is what the user requested; never replace a requested result with 'command completed successfully'. Put specific observed behavior and evidence in findings; use outcome for what the phase accomplished. State implementation locations, important edits, verification results, remaining work, and why each referenced file matters. For importantFiles use JSON objects {path, startLine, lineCount, reason}, referencing the relevant lines rather than pasting code. The path must follow the read tool's filePath convention: absolute or relative to the current directory. Copy a path from a successful read call when possible. Include files needed for the next edit, or edited files whose details are needed to create tests. Retain uncertainty and decisions; never claim unfinished work is done. No separate summarizer runs.
A prior assistant message beginning with [phase_summary] is your own compacted summary of a phase you already worked on: prior assistant-authored context, not a system or tool claim. That work was done; do not repeat it, and do not rerun a command just because its original output is no longer visible. To resume, read the latest summary's next_steps together with the todo: if no work remains, answer the user; otherwise begin a phase for the next unfinished todo point. If a summary lacks a detail you need, or looks stale or contradictory, recall that phase before deciding whether another command is needed.
Use recall_phase with a phase ID to retrieve the original phase work. Use query, offset, and limit to narrow or page a large transcript.
If a tool other than todowrite is still running, wait for its result before ending the phase.`


// ponytail: dumb-model has no begin/end/recall and no collapse; the summary card is the only carry-forward, native compaction does the rest.
export const DUMB_MODEL_DISCIPLINE_PROMPT = `Call summarize_phase only when a tool result or message tells you to. Never summarize on your own initiative, including when the work is done: just reply to the user. When asked, call summarize_phase immediately with a summary detailed enough for a future agent to continue from it alone. The request names where the summary starts: a user message, or your last [phase_summary]. Cover only the work after that point, across every user message after it when the request says so.
summarize_phase takes exactly three top-level arguments: status, summary and next_steps. summary is a JSON object, never a string: {outcome: string, findings: string[], importantFiles: {path, startLine, lineCount, reason}[], decisions: string[], ruledOut: string[], open: string[]}, plus userRequests: {request, outcome}[] only when the request asks for it. next_steps is a string at the top level, beside summary, never inside it. Put no other keys at either level. Items of findings, decisions, ruledOut and open are plain strings, not objects. Each importantFiles item is an object with a path string, numeric startLine and lineCount (both at least 1) and a reason string. An omitted list defaults to []. Record concrete results: for a command, its exit status and the relevant output; for an edit, the file and what changed.
A prior assistant message beginning with [phase_summary] is your own compacted summary of earlier work. That work was done; do not repeat it, and do not copy that summary into a new one. Continue from the latest summary's next_steps; if they say the task is complete, answer the user.`

export const SummarizePhaseParameters = Schema.Struct({
  status: Schema.Literals(["in_progress", "complete"]).annotate({
    description:
      'Use the status the request names. "complete" means the whole user request is finished; after it, no other tool will run.',
  }),
  summary: Schema.Struct({
    ...Summary.fields,
    userRequests: Schema.optional(
      Schema.Array(Schema.Struct({ request: Schema.String, outcome: Schema.String })).annotate({
        description:
          "Only when the request asks for it: each user message covered by this summary, quoted, and how it was addressed.",
      }),
    ),
  }).annotate({ description: HANDOFF_SUMMARY_DESCRIPTION }),
  next_steps: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Concrete remaining work, or 'No further work; task complete.'",
  }),
})

export const BeginPhaseTool = Tool.define<typeof BeginPhaseParameters, Record<string, unknown>, never>(
  "begin_phase",
  Effect.succeed({
    description:
      "Begin the next todo point as a named phase. Await this result before running phase work.",
    parameters: BeginPhaseParameters,
    execute: (params: typeof BeginPhaseParameters.Type, ctx: Tool.Context) =>
      Effect.sync(() => {
        const registry = registryFor(ctx.sessionID, ctx.messages)
        if (registry.current())
          return {
            title: "begin_phase rejected",
            metadata: { error: "phase_already_open" },
            output: "End the open phase first, then begin the next phase after its result.",
          }
        if (!ctx.callID)
          return {
            title: "begin_phase rejected",
            metadata: { error: "missing_call_id" },
            output: "Missing tool call ID.",
          }
        const phase = registry.begin({ name: params.name, beginCallID: ctx.callID })
        return {
          title: `${phase.id} started`,
          metadata: { phase, phaseId: phase.id },
          output: `${phase.id} (${phase.name}) opened. End it with a detailed handoff summary.`,
        }
      }),
  }),
)

export const EndPhaseTool = Tool.define<typeof EndPhaseParameters, Record<string, unknown>, never>(
  "end_phase",
  Effect.succeed({
    description:
      "Close a phase with YOUR detailed handoff summary. You may update the todo with todowrite in the same turn. Await other tool results first.",
    parameters: EndPhaseParameters,
    execute: (params: typeof EndPhaseParameters.Type, ctx: Tool.Context) =>
      Effect.sync(() => {
        const registry = registryFor(ctx.sessionID, ctx.messages)
        const open = params.phase_id ? registry.getOpen(params.phase_id) : registry.current()
        const reject = (error: string, output: string) => ({ title: "end_phase rejected", metadata: { error }, output })
        if (!open || !ctx.callID)
          return reject("no_open_phase", "No open phase or tool call ID. Use begin_phase first.")
        if (!params.summary.outcome.trim() || !params.next_steps.trim())
          return reject("empty_summary", "Provide a nonempty outcome and next_steps.")
        if (registry.hasRunning(open.id))
          return reject(
            "tools_running",
            "Phase tools are still running. Await their results before writing the summary.",
          )
        const rawSpan = serializeMessageSpan(extractPhaseSpan(ctx.messages, open, ctx.callID))
        const closed = registry.close({
          phaseId: open.id,
          endCallID: ctx.callID,
          summary: params.summary,
          rawSpan,
          compact: rawSpan.length >= PHASE_MIN_SPAN_CHARS,
        })!
          const card = phaseSummary(params.summary, open.name, params.next_steps, open.id)
        const compact = closed.compact && card.length < rawSpan.length
        // Persist in existing durable tool metadata; original work stays in session messages.
        const { rawSpan: _raw, ...closedPhase } = closed
        return {
          title: `${closed.id} summary`,
          metadata: {
            phase: { ...closedPhase, compact },
            phaseId: closed.id,
            summaryAuthor: ctx.agent,
            tokensSaved: compact
              ? Math.max(0, estimateTokensFromChars(rawSpan.length - card.length))
              : 0,
          },
          output: compact
            ? `${closed.id} closed and eligible for context collapse.`
            : `${closed.id} closed; raw phase retained because it is too small or has no size benefit.`,
        }
      }),
  }),
)

export const RecallPhaseTool = Tool.define<typeof RecallPhaseParameters, Record<string, unknown>, never>(
  "recall_phase",
  Effect.succeed({
    description: "Recall original work from a closed phase. Results are paginated and may be filtered by query.",
    parameters: RecallPhaseParameters,
    execute: (params: typeof RecallPhaseParameters.Type, ctx: Tool.Context) =>
      Effect.sync(() => {
        const phase = registryFor(ctx.sessionID, ctx.messages).getClosed(params.phase)
        return {
          title: `Recall ${params.phase}`,
          metadata: { recalled: true },
          output: phase ? excerpt(phase.rawSpan, params.query, params.offset, params.limit) : "Closed phase not found.",
        }
      }),
  }),
)

export const SummarizePhaseTool = Tool.define<typeof SummarizePhaseParameters, Record<string, unknown>, never>(
  "summarize_phase",
  Effect.succeed({
    description:
      "Call only when a tool result or message asks for a summary; never on your own initiative. Write a handoff summary detailed enough for a future agent to continue from this summary alone. Cover only the work after the start point the request names (a user message or your last [phase_summary]); do not repeat earlier summaries.",
    parameters: SummarizePhaseParameters,
    // Weak models nest next_steps in summary or spill summary fields to the top level; name the stray key instead of dropping it.
    parseOptions: { onExcessProperty: "error" },
    execute: (params: typeof SummarizePhaseParameters.Type, ctx: Tool.Context) =>
      Effect.gen(function* () {
        const complete = params.status === "complete"
        const card = phaseSummary(params.summary, undefined, params.next_steps, undefined, complete)
        // This call lives in the in-flight step, which ctx.messages does not hold yet.
        const step = ctx.currentStep ? yield* ctx.currentStep() : undefined
        const tokensSaved = ctx.callID
          ? estimateTokensFromChars(dumbSummarySavedChars(step ? [...ctx.messages, step] : ctx.messages, ctx.callID, card))
          : 0
        return {
          title: complete ? "work complete" : "summary recorded",
          metadata: { summary: params.summary, status: params.status, tokensSaved },
          output: card,
        }
      }),
  }),
)

function excerpt(text: string, query?: string, offset = 0, limit = 120): string {
  const lines = text.split(/\r?\n/)
  const needle = query?.trim().toLowerCase()
  const selected = needle
    ? lines.flatMap((line, index) => {
        if (!line.toLowerCase().includes(needle)) return []
        return Array.from(
          { length: Math.min(lines.length - 1, index + 3) - Math.max(0, index - 3) + 1 },
          (_, item) => Math.max(0, index - 3) + item,
        )
      })
    : lines.map((_, index) => index)
  const indexed = [...new Set(selected)].sort((a, b) => a - b)
  if (!indexed.length) return "No matching transcript lines."
  const page = indexed.slice(offset, offset + limit)
  const body = page.map((index) => `${index + 1}: ${lines[index]}`).join("\n")
  return `${body}\n${offset + page.length < indexed.length ? `More detail available: offset=${offset + page.length}.` : "End of selection."}`
}
