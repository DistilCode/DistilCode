// Smart compress for the Claude Code agent. begin_phase/end_phase are served to Claude Code from an in-process MCP
// server. When end_phase closes a phase, the runner stops the query and forks the Claude Code session at the last
// entry before begin_phase, then sends the summary as a user message: the phase's work leaves the model's context
// (it stays in Distil's own history) without any summarizer model call.
import fs from "fs"
import path from "path"
import { z } from "zod"
import type { HookCallbackMatcher, HookEvent, SessionMessage } from "@anthropic-ai/claude-agent-sdk"
import { phaseSummary } from "@/session/phase/registry"
import { HANDOFF_SUMMARY_DESCRIPTION } from "@/session/phase/tools"
import { Truncate } from "@/tool/truncate"

export const SERVER = "distil"
const BEGIN = `mcp__${SERVER}__begin_phase`
const END = `mcp__${SERVER}__end_phase`
export const TOOLS = [BEGIN, END]

const strings = (description: string) =>
  z.array(z.string()).default([]).describe(`${description} Each item is one plain string. Use [] when there is nothing.`)

const SummaryShape = z.object({
  outcome: z.string().min(1).describe("What this phase accomplished, in one to three sentences."),
  findings: strings("Concrete observations and evidence: what was found, in which file and function, and the evidence."),
  importantFiles: z
    .array(
      z.object({
        path: z.string().min(1).describe("Absolute path, or relative to the working directory."),
        startLine: z.number().int().min(1),
        lineCount: z.number().int().min(1),
        reason: z.string().min(1).describe("Why the next step needs this excerpt."),
      }),
    )
    .default([])
    .describe("Files needed for the next edit or for tests of edits already made. Use [] when there are none."),
  decisions: strings("Choices made during this phase and why."),
  ruledOut: strings("Approaches, causes or files checked and rejected, each with the reason."),
  open: strings("Unresolved questions, risks, and anything not yet verified."),
})

// The runner pins Claude Code's task tools on (TASK_TOOLS_ENV), so the prompt can name them.
export const TASK_TOOLS_ENV = { CLAUDE_CODE_ENABLE_TASKS: "1", CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" }

export const PROMPT = `# Phased execution (REQUIRED)

IMPORTANT: You MUST plan and execute every multi-step request in phases. This is how this harness keeps your context small and your work reliable; skipping it degrades every later step of the task. Treat these rules as mandatory, not as suggestions.

## 1. Plan first, always
- Before your first exploratory or editing tool call on any request that needs three or more tool calls, you MUST create a task list with TaskCreate: one task per distinct step of the solution, in the order you will do them.
- Keep the list current with TaskUpdate: mark a task in_progress when its phase begins and completed when its phase ends. Add, split or delete tasks as soon as the plan changes.
- The ONLY exception: straightforward requests that take one or two tool calls in total use no task list and no phases. When in doubt, plan.

## 2. Every task runs inside a phase
- By default each task is exactly one phase, worked in task-list order.
- Start each phase with begin_phase and finish it with end_phase. Do NOT do a task's work outside a phase.
- Call begin_phase ALONE and wait for its result before running any of the phase's work. Never call it in parallel with other tools.
- Call end_phase only after every other tool call in the phase has returned. Never call it in parallel with other tools.
- Never begin a phase while one is open. Exactly one phase may be open at a time.
- Only merge work: if the current phase's work is short (under roughly 5,000 characters of transcript) and the next task reuses its context, keep the phase open and finish both before end_phase.

## 3. The end_phase summary is your ONLY memory
- When end_phase returns, the harness rewinds the conversation: everything from begin_phase onward is deleted and your summary comes back to you as a user message beginning with [phase_summary].
- That summary is ALL you will remember of the phase. Write it as a complete handoff: exact results, command output that matters, files and line ranges you changed or will need, decisions, what is verified and what is not. Anything you leave out is lost.

## 4. After a rewind
- The work a [phase_summary] describes WAS done. Do NOT repeat it, re-read files just to re-check, or rerun commands because their output is gone.
- Continue directly from its next_steps: begin the next phase. If no work remains, answer the user.
- Each summary names a transcript file holding the phase's original work. Read it only when the summary lacks a detail you genuinely need.`

// Injected next to each real user request (like CLAUDE.md), where it carries more weight than the system prompt tail.
export const PLANNING = `Distil harness instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.

# Planning (REQUIRED for this request)
- If this request needs three or more tool calls, your FIRST tool call MUST be TaskCreate: one task per distinct step of the solution, in the order you will do them. Do not search, read or edit anything before the task list exists.
- Then work the list in order, one phase per task: begin_phase (alone, await it) → the task's work → end_phase (alone, after every other result) with a complete handoff summary. Mark each task in_progress when its phase begins and completed when it ends.
- Never do a task's work outside a phase. Never open a phase while one is open.
- Only a request that takes one or two tool calls in total skips the task list and phases. When in doubt, plan.`

type Sdk = typeof import("@anthropic-ai/claude-agent-sdk")

/** Phase state for one Distil turn; `closed` holds the phase whose end_phase asked for a rewind. */
export function create(input: { firstPhase: number; sdk: Sdk }) {
  let count = input.firstPhase
  let pendingBegin: string | undefined
  let open: { id: string; name: string; beginCallID: string } | undefined
  const state: {
    closed?: { id: string; name: string; beginCallID: string; summary: z.infer<typeof SummaryShape>; nextSteps: string }
  } = {}

  // Set by the runner before each query: true when the query starts a new Claude Code session (no resume).
  const session = { fresh: false }

  const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] })

  const server = input.sdk.createSdkMcpServer({
    name: SERVER,
    version: "1.0.0",
    instructions: PROMPT,
    tools: [
      input.sdk.tool(
        "begin_phase",
        "REQUIRED before working on any task from your task list: begin that task as a named phase. Call this tool alone (never in parallel with other tools) and await its result before running any of the phase's work. Fails if a phase is already open.",
        { name: z.string().min(1).describe("Short name for the one step of the solution this phase delivers.") },
        async (args) => {
          if (open) return { ...text(`${open.id} is still open. Call end_phase first.`), isError: true }
          if (!pendingBegin) return { ...text("Missing tool call ID."), isError: true }
          count++
          open = { id: `phase_${count}`, name: args.name, beginCallID: pendingBegin }
          return text(`${open.id} (${open.name}) opened. End it with end_phase and a complete handoff summary.`)
        },
        { alwaysLoad: true },
      ),
      input.sdk.tool(
        "end_phase",
        "REQUIRED to finish every phase: close the open phase with your handoff summary. The conversation is then rewound to before begin_phase and ONLY this summary is returned to you as a user message, so anything you omit is lost. Call it alone, after every other tool result in the phase has returned.",
        // Flat fields: weaker models (Haiku) write a nested summary object as a bare string.
        {
          ...SummaryShape.shape,
          outcome: SummaryShape.shape.outcome.describe(`What this phase accomplished. ${HANDOFF_SUMMARY_DESCRIPTION}`),
          next_steps: z.string().min(1).describe("Concrete remaining work, or 'No further work; task complete.'"),
        },
        async (args) => {
          if (!open) return { ...text("No open phase. Use begin_phase first."), isError: true }
          const { next_steps, ...summary } = args
          state.closed = { ...open, summary, nextSteps: next_steps }
          open = undefined
          return text(`${state.closed.id} closed. The conversation will now be rewound and your summary returned to you.`)
        },
        { alwaysLoad: true },
      ),
    ],
  })

  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
    // First message of a Claude Code session only; resumed and forked sessions already carry it in their history.
    UserPromptSubmit: [
      {
        hooks: [
          async (hook) => {
            if (hook.hook_event_name !== "UserPromptSubmit" || !session.fresh) return {}
            return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: PLANNING } }
          },
        ],
      },
    ],
    PreToolUse: [
      {
        matcher: `^${BEGIN}$`,
        hooks: [
          async (hook) => {
            if (hook.hook_event_name === "PreToolUse") pendingBegin = hook.tool_use_id
            return {}
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: `^${END}$`,
        // Stop before the model sees the end_phase result; the runner resumes from the fork.
        hooks: [async () => (state.closed ? { continue: false, stopReason: "Phase closed; rewinding." } : {})],
      },
    ],
  }

  return {
    server,
    hooks,
    session,
    get phases() {
      return count
    },
    /** Takes the phase awaiting a rewind, if any. */
    take() {
      const closed = state.closed
      state.closed = undefined
      return closed
    },
  }
}

export type Rewind = {
  /** Claude Code transcript entry to resume at; undefined starts a fresh session. */
  forkAt?: string
  /** The user message replacing everything after `forkAt`. */
  prompt: string
  /** Characters of rewound transcript beyond the summary card that replaced them. */
  savedChars: number
}

/**
 * Where to fork and what to send so that `begin_phase` and everything after it disappear from the model's context.
 * The fork lands on the entry before the assistant message holding begin_phase: normally the previous tool result,
 * after which the summary follows as a user message. When the phase opened right after the user's request, the fork
 * goes one further back and the request is resent together with the summary, so it reads as one user turn.
 */
export function plan(
  entries: readonly SessionMessage[],
  closed: NonNullable<ReturnType<ReturnType<typeof create>["take"]>>,
): Rewind | undefined {
  const index = entries.findIndex(
    (entry) =>
      entry.type === "assistant" && blocks(entry).some((block) => block.type === "tool_use" && block.id === closed.beginCallID),
  )
  if (index === -1) return undefined
  // The SDK writes one transcript entry per content block; earlier blocks of the same API message go too.
  const apiID = messageID(entries[index])
  const start = (() => {
    let at = index
    while (at > 0 && entries[at - 1].type === "assistant" && messageID(entries[at - 1]) === apiID) at--
    return at
  })()
  const span = transcript(entries.slice(start))
  const card = summaryCard(closed, saveTranscript(closed.id, span))
  // The rewound span leaves the model's context and the card replaces it, the same credit native end_phase gives.
  const savedChars = Math.max(0, span.length - card.length)
  const before = entries[start - 1]
  if (before && blocks(before).some((block) => block.type === "tool_result"))
    return { forkAt: before.uuid, prompt: card, savedChars }
  const request = before ? userText(before) : ""
  return {
    forkAt: before ? entries[start - 2]?.uuid : undefined,
    prompt: request ? `${request}\n\n${card}` : card,
    savedChars,
  }
}

function summaryCard(closed: NonNullable<ReturnType<ReturnType<typeof create>["take"]>>, transcript: string | undefined) {
  return [
    phaseSummary(closed.summary, closed.name, closed.nextSteps, closed.id),
    ...(transcript ? [`Original transcript of ${closed.id}: ${transcript}`] : []),
    "This summary was written by you and returned by the harness after the phase was rewound. Continue the task from its next_steps.",
  ].join("\n")
}

function transcript(entries: readonly SessionMessage[]) {
  return entries
    .flatMap((entry) =>
      blocks(entry).map((block) => {
        if (block.type === "text") return `[${entry.type}] ${block.text}`
        if (block.type === "tool_use") return `[tool_use ${block.name}] ${JSON.stringify(block.input)}`
        if (block.type === "tool_result") return `[tool_result] ${resultText(block.content)}`
        return ""
      }),
    )
    .filter(Boolean)
    .join("\n\n")
}

function saveTranscript(phaseID: string, body: string) {
  const file = path.join(Truncate.DIR, `tool_claude_${phaseID}_${Date.now().toString(36)}.txt`)
  try {
    fs.mkdirSync(Truncate.DIR, { recursive: true })
    fs.writeFileSync(file, body)
    return file
  } catch {
    return undefined
  }
}

type Block = { type: string; id?: string; name?: string; input?: unknown; text?: string; content?: unknown }

function blocks(entry: SessionMessage): Block[] {
  const message = entry.message as { content?: unknown } | undefined
  if (typeof message?.content === "string") return [{ type: "text", text: message.content }]
  return Array.isArray(message?.content) ? (message.content as Block[]) : []
}

const messageID = (entry: SessionMessage) => (entry.message as { id?: string } | undefined)?.id

function userText(entry: SessionMessage) {
  return blocks(entry)
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("\n")
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((item: { type?: string; text?: string }) => (item.type === "text" ? (item.text ?? "") : `[${item.type}]`))
    .join("\n")
}

export * as ClaudePhase from "./phase"
