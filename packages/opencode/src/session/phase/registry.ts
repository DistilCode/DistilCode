import { Effect, Schema } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SmartModels } from "@opencode-ai/core/smart-models"

export const phasesDisabled = process.env.OPENCODE_DISABLE_PHASES === "1"
// The provider sees summary cards as user messages (cardsAsUserMessages); OPENCODE_PHASE_CARD_ROLE=assistant keeps them as assistant text.
export const phaseCardsAsUser = process.env.OPENCODE_PHASE_CARD_ROLE !== "assistant"
// Jev's summarize_now (or a failed Jev call) reaches the model as a harness user message after that step
// (jevNudgesAsUserMessages) instead of text appended to the tool output; OPENCODE_JEV_USER_NUDGE=0 restores the latter.
export const jevNudgeAsUser = process.env.OPENCODE_JEV_USER_NUDGE !== "0"
/**
 * Pass modeModelID(messages) where history exists, so the mode is fixed per context, not per request.
 * `--dumb-model` (OPENCODE_DUMB_MODEL=1) forces dumb mode and OPENCODE_DUMB_MODEL=0 forces normal mode; otherwise any
 * model whose id lacks every smart-model keyword (SmartModels) is dumb.
 */
export function dumbModelEnabled(modelID: string | undefined) {
  if (process.env.OPENCODE_DUMB_MODEL === "1") return true
  if (process.env.OPENCODE_DUMB_MODEL === "0" || !modelID) return false
  return !SmartModels.smart(modelID)
}
/**
 * Model whose mode the context keeps: the first real user message's, or after a native compaction the compaction's.
 * Switching models mid-session keeps the former tools, descriptions and discipline prompt, so earlier summaries stay
 * usable (phase IDs stay recallable) and the prompt cache survives.
 */
export function modeModelID(messages: readonly SessionV1.WithParts[]) {
  const user = messages.find((m) => m.info.role === "user" && !isDumbExitNudge(m))
  return user?.info.role === "user" ? user.info.model.modelID : undefined
}
export const DUMB_MODEL_TOKEN_THRESHOLD = 20_000
// Growth since the last summary across user messages; past this the next user message is answered only after a summary.
export const DUMB_MODEL_CUMULATIVE_TOKEN_THRESHOLD = 50_000
// ponytail: past this, non-summarize tools are refused (cache-safe stand-in for a forced toolChoice).
export const DUMB_MODEL_HARD_TOKEN_THRESHOLD = 45_000
// Past this Jev's state warns that the hard limit is approaching.
export const DUMB_MODEL_WARN_TOKEN_THRESHOLD = 30_000
export const DUMB_MODEL_THRESHOLD_CHARS = DUMB_MODEL_TOKEN_THRESHOLD * 4
// Reminders, refusals and nudges name the summary's start point (summaryScope) so the model never has to infer it.
const DUMB_REMINDER_PREFIX = "CALL summarize_phase TOOL IMMEDIATELY:"
export function dumbModelReminder(messages: readonly SessionV1.WithParts[]) {
  return `${DUMB_REMINDER_PREFIX} write a handoff summary for a future agent covering only the work since ${summaryScope(messages)}. Do not repeat earlier summaries.${todoHandoff(messages)}`
}
export function dumbOverLimitRejection(messages: readonly SessionV1.WithParts[]) {
  return `REJECTED: this tool did not run. Context since ${summaryScope(messages)} is over the limit. Call summarize_phase now, then continue.${todoHandoff(messages)}`
}
export const DUMB_MODEL_DONE_REJECTION =
  "REJECTED: this tool did not run. You already called summarize_phase with status \"complete\". All work is done. Do not explore, verify or repeat anything. Reply to the user with your final answer now, without tools."
export const DUMB_MODEL_DONE_BANNER =
  "STATUS: COMPLETE. ALL WORK IS DONE. Do not explore, verify or repeat any work. Reply to the user with the final answer now, without calling tools."
/** Synthetic user message the harness inserts to ask for a summary (deferred nudges; older sessions also hold exit nudges); never an anchor. */
export function isDumbExitNudge(message: SessionV1.WithParts) {
  return message.info.role === "user" && message.parts.some((p) => p.type === "text" && p.metadata?.dumbExitNudge === true)
}
function isCompletedSummarize(part: SessionV1.Part) {
  return part.type === "tool" && part.tool === "summarize_phase" && part.state.status === "completed"
}
function lastRealUserIndex(messages: readonly SessionV1.WithParts[]) {
  return messages.findLastIndex((m) => m.info.role === "user" && !isDumbExitNudge(m))
}
/** Completed summarize_phase calls since the last real user message, in order. */
export function summariesSinceUser(messages: readonly SessionV1.WithParts[]) {
  const user = lastRealUserIndex(messages)
  return messages.flatMap((m, messageIndex) =>
    messageIndex <= user
      ? []
      : m.parts.flatMap((p) =>
          p.type === "tool" && isCompletedSummarize(p)
            ? [{ messageIndex, complete: p.state.input.status === "complete" }]
            : [],
        ),
  )
}
export function completedSinceUser(messages: readonly SessionV1.WithParts[]) {
  return summariesSinceUser(messages).at(-1)?.complete === true
}
export const PHASE_MIN_SPAN_CHARS = 5000
export const PHASE_REMINDER = "No phase is open. If this has become multi-step work, follow the system prompt and open a phase for the next todo point; do not repeat completed work."
// Weak models drop empty arrays, so every list decodes to [] when its key is absent.
const StringList = (description: string) =>
  Schema.Array(Schema.String)
    .annotate({ description: `${description} Each item is one plain string, not an object. Omit or use [] when there is nothing.` })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))

export const Summary = Schema.Struct({
  outcome: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "What this work accomplished, in one to three sentences. A plain string.",
  }),
  findings: StringList(
    "Concrete observations and evidence discovered in this phase, separate from the outcome: what was found, in which file and function, and the evidence.",
  ),
  importantFiles: Schema.Array(
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Use the same path convention as read.filePath: absolute or relative to the session's current directory.",
      }),
      startLine: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based first line of the relevant excerpt. A number, not a string.",
      }),
      lineCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "Number of lines in the excerpt, at least 1. A number, not a string.",
      }),
      reason: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Why the next step needs this excerpt.",
      }),
    }),
  )
    .annotate({
      description:
        "Files needed for the next edit or for tests of edits already made. Each item is an object {path, startLine, lineCount, reason}, never a bare path string. Omit or use [] when there are none.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  decisions: StringList("Choices made during this work and why."),
  ruledOut: StringList("Approaches, causes or files checked and rejected, each with the reason."),
  open: StringList("Unresolved questions, risks, and anything not yet verified."),
})
export type PhaseSummaryRecord = typeof Summary.Type
const Open = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  beginCallID: Schema.String,
  openedAt: Schema.Number,
})
export type OpenPhase = typeof Open.Type
const ClosedPhaseRecord = Schema.Struct({
  ...Open.fields,
  endCallID: Schema.String,
  closedAt: Schema.Number,
  summary: Summary,
  compact: Schema.Boolean,
})
export type ClosedPhase = typeof ClosedPhaseRecord.Type & { rawSpan: string }
const decodeOpen = Schema.decodeUnknownOption(Open)
const decodeClosedPhase = Schema.decodeUnknownOption(ClosedPhaseRecord)

/** Cache of durable tool metadata, reconstructed from persisted history on continuation. */
export class PhaseRegistry {
  private readonly open = new Map<string, OpenPhase>()
  private readonly closed = new Map<string, ClosedPhase>()
  private readonly running = new Map<string, { phaseID?: string; tool?: string }>()
  private unphasedCalls = 0
  private nextOrdinal = 1

  begin(input: { name?: string; beginCallID: string }): OpenPhase {
    const existing = this.listOpen().find((phase) => phase.beginCallID === input.beginCallID)
    if (existing) return existing
    this.unphasedCalls = 0
    const id = `phase_${this.nextOrdinal++}`
    const phase = { id, name: input.name?.trim() || id, beginCallID: input.beginCallID, openedAt: Date.now() }
    this.open.set(id, phase)
    return phase
  }
  current() {
    return this.listOpen().at(-1)
  }
  recordToolCall() {
    if (this.current()) return false
    this.unphasedCalls++
    return this.unphasedCalls >= 5
  }
  getOpen(id: string) {
    return this.open.get(id)
  }
  getClosed(id: string) {
    return this.closed.get(id)
  }
  listOpen() {
    return [...this.open.values()]
  }
  listClosed() {
    return [...this.closed.values()]
  }
  start(callID: string, phaseID?: string, tool?: string) {
    this.running.set(callID, { phaseID, tool })
  }
  settle(callID: string) {
    this.running.delete(callID)
  }
  hasRunning(phaseID: string) {
    return [...this.running.values()].some((call) => call.phaseID === phaseID && call.tool !== "todowrite")
  }

  close(input: {
    phaseId: string
    endCallID: string
    summary: PhaseSummaryRecord
    rawSpan: string
    compact: boolean
  }): ClosedPhase | undefined {
    const phase = this.open.get(input.phaseId)
    if (!phase) return undefined
    const closed = {
      ...phase,
      endCallID: input.endCallID,
      closedAt: Date.now(),
      summary: input.summary,
      rawSpan: input.rawSpan,
      compact: input.compact,
    }
    this.open.delete(phase.id)
    this.closed.set(phase.id, closed)
    return closed
  }
  collapsibleBatches(batchSize: 1 | 2 = 1) {
    const all = this.listClosed()
    // Pair eligibility is checked against the combined context, including short phases.
    return all.flatMap((phase, index) => {
      if (index % batchSize !== 0 || index + batchSize > all.length) return []
      if (batchSize === 1 && !phase.compact) return []
      return [all.slice(index, index + batchSize)]
    })
  }
  restore(messages: readonly SessionV1.WithParts[], sessionID: string) {
    for (const message of messages) {
      if (message.info.sessionID !== sessionID) continue
      for (const part of message.parts) {
        if (part.type !== "tool" || part.state.status !== "completed") continue
        if (part.tool === "begin_phase") {
          const parsed = decodeOpen(part.state.metadata.phase)
          if (parsed._tag !== "Some" || parsed.value.beginCallID !== part.callID) continue
          const phase = parsed.value
          this.nextOrdinal = Math.max(this.nextOrdinal, Number(phase.id.replace("phase_", "")) + 1 || 1)
          if (!this.closed.has(phase.id)) this.open.set(phase.id, phase)
        }
        if (part.tool === "end_phase") {
          const record = part.state.metadata.phase
          const hasSummary =
            record &&
            typeof record === "object" &&
            "summary" in record &&
            record.summary &&
            typeof record.summary === "object"
          const parsed = decodeClosedPhase(
            hasSummary ? { ...record, summary: { findings: [], importantFiles: [], ...record.summary } } : record,
          )
          if (parsed._tag !== "Some" || parsed.value.endCallID !== part.callID) continue
          const phase = parsed.value
          this.open.delete(phase.id)
          this.closed.set(phase.id, {
            ...phase,
            rawSpan: findToolPart(messages, phase.beginCallID)
              ? serializeMessageSpan(extractPhaseSpan(messages, phase, phase.endCallID))
              : (this.closed.get(phase.id)?.rawSpan ?? ""),
          })
        }
      }
    }
  }
}

const registries = new Map<string, PhaseRegistry>()
export function registryFor(sessionID: string, messages?: readonly SessionV1.WithParts[]): PhaseRegistry {
  const registry = registries.get(sessionID) ?? new PhaseRegistry()
  registries.set(sessionID, registry)
  if (messages) registry.restore(messages, sessionID)
  return registry
}
export function resetRegistriesForTests() {
  registries.clear()
}

export function serializeMessageSpan(messages: readonly SessionV1.WithParts[]): string {
  return messages
    .map((message) =>
      [
        `--- ${message.info.role} (${message.info.id}) ---`,
        ...message.parts
          .map((part) => {
            if (part.type === "text") return part.text
            if (part.type !== "tool") return ""
            const output =
              part.state.status === "completed"
                ? part.state.output
                : part.state.status === "error"
                  ? part.state.error
                  : "(in flight)"
            return `[tool ${part.tool} ${part.callID}]\n${JSON.stringify(part.state.input)}\n${output}`
          })
          .filter(Boolean),
      ].join("\n"),
    )
    .join("\n\n")
}
export function findToolPart(messages: readonly SessionV1.WithParts[], callID: string) {
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const partIndex = messages[messageIndex]!.parts.findIndex((part) => part.type === "tool" && part.callID === callID)
    if (partIndex >= 0) return { messageIndex, partIndex }
  }
  return undefined
}
// ponytail: measures the collapsed view so the count actually falls after a summary; ceiling is ~4 chars/token, upgrade to real tokenizer if threshold needs precision.
export function charsSinceSummarizeAnchor(messages: readonly SessionV1.WithParts[], users = true): number {
  const collapsed = collapseDumbSummaries(messages)
  return serializeMessageSpan(collapsed.slice(summarizeAnchorIndex(collapsed, users) + 1)).length
}
// Message index of the later of the last real user message (unless `users` is false) and the last summary (collapsed card or, when the collapse was skipped, the raw tool call).
function summarizeAnchorIndex(messages: readonly SessionV1.WithParts[], users = true): number {
  let anchor = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (users && m.info.role === "user" && !isDumbExitNudge(m)) anchor = i
    if (m.parts.some((p) => (p.type === "text" && p.text.startsWith("[phase_summary]")) || isCompletedSummarize(p)))
      anchor = i
  }
  return anchor
}
const SCOPE_QUOTE_CHARS = 80
/** Where a summary starts, as the model can recognize it: the anchoring user message quoted, or the last summary by its outcome. */
export function summaryScope(messages: readonly SessionV1.WithParts[], users = true) {
  const anchor = messages[summarizeAnchorIndex(messages, users)]
  if (!anchor) return "the start of the conversation"
  if (anchor.info.role === "user") {
    const text = clipQuote(anchor.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])).join(" "))
    return text ? `the user message "${text}"` : "the latest user message"
  }
  const outcome = anchor.parts.map(summaryOutcome).findLast((o) => o !== undefined)
  return outcome ? `your last [phase_summary] (outcome: "${clipQuote(outcome)}")` : "your last [phase_summary]"
}
function summaryOutcome(part: SessionV1.Part) {
  if (part.type === "tool" && part.tool === "summarize_phase" && part.state.status === "completed") {
    const outcome = (part.state.input.summary as { outcome?: unknown } | undefined)?.outcome
    return typeof outcome === "string" ? outcome : undefined
  }
  if (part.type !== "text" || !part.text.startsWith("[phase_summary]")) return undefined
  // The collapsed card is the summary JSON printed by phaseSummary, so its outcome is a well-formed JSON string.
  const match = part.text.match(/"outcome": ("(?:[^"\\]|\\.)*")/)
  return match ? (JSON.parse(match[1]!) as string) : undefined
}
function clipQuote(text: string) {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > SCOPE_QUOTE_CHARS ? `${flat.slice(0, SCOPE_QUOTE_CHARS)}…` : flat
}
function promptTokens(message: SessionV1.WithParts): number {
  if (message.info.role !== "assistant" || message.info.summary) return 0
  const t = message.info.tokens
  return t ? t.input + t.cache.read + t.cache.write : 0
}
/**
 * Provider-measured savings for collapsed phases whose credit is still the chars/4 estimate: the end_phase step's
 * prompt plus its output (what the next request would have carried uncollapsed) minus the next measured step's prompt.
 * Phases with no measured step after them yet are left out, so the estimate stands until one arrives.
 */
export function measuredPhaseCredits(messages: readonly SessionV1.WithParts[]) {
  return messages.flatMap((m, i) =>
    m.parts.flatMap((part) => {
      if (part.type !== "tool" || part.tool !== "end_phase" || part.state.status !== "completed") return []
      const metadata = part.state.metadata as { phase?: { compact?: boolean }; tokensSavedSource?: string } | undefined
      if (!metadata?.phase?.compact || metadata.tokensSavedSource === "api") return []
      const before = promptTokens(m)
      const next = messages.slice(i + 1).find((n) => promptTokens(n) > 0)
      if (before <= 0 || !next || m.info.role !== "assistant") return []
      return [{ part, tokensSaved: Math.max(0, before + m.info.tokens.output - promptTokens(next)) }]
    }),
  )
}
/**
 * Context growth since the anchor, in tokens. Baseline is the provider-reported prompt of the first step after the anchor,
 * so the system prompt, tools and the user message (~10k on turn one) are excluded. Content newer than the latest
 * measured step is estimated at 4 chars/token; with no provider usage at all, falls back to the char estimate.
 * With `users` false only summaries are anchors, so growth accumulates across user messages.
 */
export function tokensSinceSummarizeAnchor(messages: readonly SessionV1.WithParts[], users = true): number {
  const anchor = summarizeAnchorIndex(messages, users)
  const measured = messages.flatMap((m, i) => (i > anchor && promptTokens(m) > 0 ? [i] : []))
  if (!measured.length) return Math.ceil(charsSinceSummarizeAnchor(messages, users) / 4)
  const latest = measured.at(-1)!
  const unmeasured = Math.ceil(serializeMessageSpan(messages.slice(latest)).length / 4)
  return Math.max(0, promptTokens(messages[latest]!) - promptTokens(messages[measured[0]!]!) + unmeasured)
}
// The state keeps every step since Jev's first decision, so it grows with each delay; past this the oldest steps go.
export const JEV_STATE_MAX_CHARS = 48_000
// ~100 tokens at the same 4 chars/token estimate as the growth counter.
const JEV_CLIP_CHARS = 400
const JEV_DELAYS = { delay_1: 1, delay_2: 2 } as const
export type JevChoice = "summarize_now" | keyof typeof JEV_DELAYS
/** Stored as tool metadata `jev` on the step that asked; `fallback` marks a failed or timed-out call. */
export type JevRecord = { decision: JevChoice | "fallback"; delay: number }
export type JevPlan =
  | { action: "skip" }
  | { action: "deny" }
  | { action: "ask"; steps: number; previous?: { decision: JevChoice; stepsAgo: number } }

/**
 * Between the soft and hard limits Jev decides when to summarize. Once it says summarize_now (or the call failed),
 * later steps are denied every tool but summarize_phase; only the hard limit bounds a run of delays. Steps are
 * assistant messages; the step being executed is not in `messages` yet, so it counts as one more. Decisions live in
 * tool metadata, keeping the gate stateless like the token counter.
 */
export function jevPlan(messages: readonly SessionV1.WithParts[]): JevPlan {
  const anchor = summarizeAnchorIndex(messages)
  const steps = messages.flatMap((m, i) => (i > anchor && m.info.role === "assistant" ? [i] : []))
  const decisions = steps.flatMap((i) => {
    const record = messages[i]!.parts.map(jevRecord).find((r) => r !== undefined)
    return record ? [{ index: i, record }] : []
  })
  if (decisions.some((d) => d.record.decision === "summarize_now" || d.record.decision === "fallback"))
    return { action: "deny" }
  const stepsSince = (index: number) => steps.filter((i) => i > index).length + 1
  const last = decisions.at(-1)
  if (last && stepsSince(last.index) < last.record.delay) return { action: "skip" }
  return {
    action: "ask",
    steps: steps.length + 1,
    ...(last && { previous: { decision: last.record.decision as JevChoice, stepsAgo: stepsSince(last.index) } }),
  }
}

/** `messages` is the history before the user message the summary waits on. */
export function dumbDeferredSummaryNudge(messages: readonly SessionV1.WithParts[]) {
  return `Before the next user message is answered, call summarize_phase with status "in_progress" summarizing the work since ${summaryScope(messages)}.${nudgeTail(messages)}`
}
export function dumbCumulativeSummaryNudge(messages: readonly SessionV1.WithParts[]) {
  return `Before the next user message is answered, call summarize_phase with status "in_progress" summarizing ALL work since ${summaryScope(messages, false)}, across every user message since then, not only the latest turn. Fill summary.userRequests with each of those user messages, quoted, and how it was addressed.${nudgeTail(messages)}`
}
function nudgeTail(messages: readonly SessionV1.WithParts[]) {
  const todo = todoHandoff(messages)
  return todo ? `${todo} Call no other tool.` : " Call no other tool."
}
// Replies to the deferred nudge after which the summary is given up and the user message is answered anyway.
const DEFERRED_SUMMARY_MAX_STEPS = 3

/**
 * Ids of deferred-summary nudges and their replies, mapped to the real user message they belong before. They are
 * stored after that message (it arrived first) but summarize the turn preceding it.
 */
export function deferredSummaryHosts(messages: readonly SessionV1.WithParts[]) {
  const present = new Set<string>(messages.map((m) => m.info.id))
  const hosts = new Map<string, string>(
    messages.flatMap((m) =>
      m.parts.flatMap((p) => {
        const host = p.type === "text" ? p.metadata?.jevDeferredSummary : undefined
        return typeof host === "string" && present.has(host) ? [[m.info.id, host] as const] : []
      }),
    ),
  )
  messages.forEach((m) => {
    const host = m.info.role === "assistant" ? hosts.get(m.info.parentID) : undefined
    if (host) hosts.set(m.info.id, host)
  })
  return hosts
}

/** Moves each deferred summary ahead of its user message, so it closes the earlier turn and the new turn anchors after it. */
export function arrangeDeferredSummaries(messages: SessionV1.WithParts[]) {
  const hosts = deferredSummaryHosts(messages)
  if (!hosts.size) return messages
  return messages.flatMap((m) =>
    hosts.has(m.info.id) ? [] : [...messages.filter((d) => hosts.get(d.info.id) === m.info.id), m],
  )
}

/**
 * A dumb-model turn is never summarized at its end. If it ended past the soft threshold (where Jev is consulted, or
 * the legacy gate reminds), nothing runs until the user writes again; then the model summarizes the earlier turn without seeing the new message,
 * which is answered after. `nudged` says whether the nudge asking for it exists yet. Expects arranged messages; gives
 * up once the model has had its chance. `cumulative` means growth since the last summary, across user messages, passed
 * DUMB_MODEL_CUMULATIVE_TOKEN_THRESHOLD, so the summary must cover every turn since that summary.
 */
export function deferredSummary(messages: readonly SessionV1.WithParts[]) {
  const index = lastRealUserIndex(messages)
  const user = messages[index]?.info
  if (user?.role !== "user") return undefined
  const earlier = messages.slice(0, index)
  const cumulative = tokensSinceSummarizeAnchor(earlier, false) > DUMB_MODEL_CUMULATIVE_TOKEN_THRESHOLD
  // Only a turn where Jev was (or would have been) consulted is summarized; smaller turns are left as they are.
  if (!cumulative && tokensSinceSummarizeAnchor(earlier) <= DUMB_MODEL_TOKEN_THRESHOLD && jevPlan(earlier).action !== "deny")
    return undefined
  const hosts = deferredSummaryHosts(messages)
  const nudge = earlier.findLast((m) => m.info.role === "user" && hosts.get(m.info.id) === user.id)
  if (!nudge) return { user, index, nudged: false, cumulative }
  const replies = earlier.flatMap((m) => (m.info.role === "assistant" && m.info.parentID === nudge.info.id ? [m.info] : []))
  if (
    replies.length >= DEFERRED_SUMMARY_MAX_STEPS ||
    replies.some((r) => r.error || (r.finish && !["tool-calls", "unknown"].includes(r.finish)))
  )
    return undefined
  return { user, index, nudged: true, cumulative }
}

/** Delay in steps for a decision; 0 means summarize now. */
export function jevDelay(decision: JevChoice | "fallback") {
  return decision === "summarize_now" || decision === "fallback" ? 0 : JEV_DELAYS[decision]
}

function jevRecord(part: SessionV1.Part): JevRecord | undefined {
  if (part.type !== "tool" || part.state.status !== "completed") return undefined
  const jev = part.state.metadata?.jev
  if (!jev || typeof jev !== "object" || typeof jev.decision !== "string" || typeof jev.delay !== "number") return undefined
  return jev as JevRecord
}

/** What Jev sees: a warning near the hard limit, the todo list, and every step from 2 before its first decision since the summary, with its decisions inline and long parts clipped head and tail. */
export function jevState(input: {
  messages: readonly SessionV1.WithParts[]
  current: SessionV1.WithParts | undefined
  call: { callID?: string; tool: string; args: unknown }
  growth: number
}) {
  const anchor = summarizeAnchorIndex(input.messages)
  const previous = input.messages.filter((m, i) => i > anchor && m.info.role === "assistant")
  // The window opens 2 steps before Jev's first decision since the summary, so each later call repeats what the earlier
  // calls saw, with their decisions, and adds the steps that followed. It only grows until the next summary.
  const first = previous.findIndex((m) => m.parts.some((p) => jevRecord(p)))
  const start = Math.max(0, (first < 0 ? previous.length : first) - 2)
  const currentParts = input.current?.parts ?? []
  const callShown = currentParts.some((p) => p.type === "tool" && p.callID === input.call.callID)
  const current = [
    ...currentParts.map(jevPart).filter(Boolean),
    ...(callShown ? [] : [`[tool ${input.call.tool}] ${jevClip(JSON.stringify(input.call.args ?? {}))}\n-> (running)`]),
  ]
  const steps = [
    ...previous.slice(start).map((m, i) => {
      const record = m.parts.map(jevRecord).find((r) => r !== undefined)
      return {
        title: `Step ${start + i + 1}`,
        parts: [...m.parts.map(jevPart).filter(Boolean), ...(record ? [`>>> Decision at this step: ${record.decision}`] : [])],
      }
    }),
    { title: `Step ${previous.length + 1} (current)`, parts: current },
  ]
  const todos = latestTodos(input.current ? [...input.messages, input.current] : input.messages)
  const header = [
    ...(input.growth > DUMB_MODEL_WARN_TOKEN_THRESHOLD
      ? [
          `BUDGET APPROACHING: context is above ${DUMB_MODEL_WARN_TOKEN_THRESHOLD.toLocaleString("en-US")} tokens; at ${DUMB_MODEL_HARD_TOKEN_THRESHOLD.toLocaleString("en-US")} every tool except the summary is refused. The agent should summarize soon.`,
          "",
        ]
      : []),
    ...(todos?.length
      ? [
          "Agent's todo list:",
          ...todos.map((t) => `- [${t.status}] ${t.content}`),
          `Active todo: ${todos.find((t) => t.status === "in_progress")?.content ?? "none"}`,
          "",
        ]
      : []),
    "Assistant steps, oldest first, from 2 steps before the first decision since the last summary. A step where a decision was made ends with it. Parts over 800 characters show only their first and last 400.",
    "",
  ].join("\n")
  const body = steps.map((s) => [`=== ${s.title} ===`, ...s.parts].join("\n")).join("\n\n")
  const room = JEV_STATE_MAX_CHARS - header.length
  return header + (body.length > room ? `...(earlier content omitted)\n${body.slice(-(room - 30))}` : body)
}

type TodoItem = { content: string; status: string }
/** The todo list as the last todowrite that ran left it; undefined when none ran. */
function latestTodos(messages: readonly SessionV1.WithParts[]): TodoItem[] | undefined {
  const part = messages
    .flatMap((m) => m.parts)
    .findLast(
      (p) => p.type === "tool" && p.tool === "todowrite" && p.state.status === "completed" && p.state.metadata?.rejected !== true,
    )
  const todos = part?.type === "tool" ? part.state.input.todos : undefined
  if (!Array.isArray(todos)) return undefined
  return todos.filter(
    (t): t is TodoItem => !!t && typeof t === "object" && typeof t.content === "string" && typeof t.status === "string",
  )
}

/** Asks the agent to close the active todo and open the next one alongside the summary; empty without an active todo. */
function todoHandoff(messages: readonly SessionV1.WithParts[]) {
  const active = latestTodos(messages)?.find((t) => t.status === "in_progress")
  if (!active) return ""
  return ` First, in the same turn, call todowrite: mark the active todo ${JSON.stringify(active.content)} completed and set the next pending todo in_progress.`
}

function jevPart(part: SessionV1.Part): string {
  if (part.type === "reasoning") return part.text.trim() ? `[thinking]\n${jevClip(part.text)}` : ""
  if (part.type === "text") return part.text.trim() ? `[text]\n${jevClip(part.text)}` : ""
  if (part.type !== "tool") return ""
  const result =
    part.state.status === "completed"
      ? jevClip(part.state.output)
      : part.state.status === "error"
        ? `error: ${jevClip(part.state.error)}`
        : "(running)"
  return `[tool ${part.tool}] ${jevClip(JSON.stringify(part.state.input ?? {}))}\n-> ${result}`
}

export function jevClip(text: string) {
  if (text.length <= JEV_CLIP_CHARS * 2) return text
  const omitted = Math.ceil((text.length - JEV_CLIP_CHARS * 2) / 4)
  return `${text.slice(0, JEV_CLIP_CHARS)}\n... [${omitted.toLocaleString("en-US")} tokens omitted] ...\n${text.slice(-JEV_CLIP_CHARS)}`
}

/** Part-level boundaries retain tools emitted in the same response as begin/end_phase. */
export function extractPhaseSpan(
  messages: readonly SessionV1.WithParts[],
  phase: OpenPhase,
  endCallID?: string,
): SessionV1.WithParts[] {
  const begin = findToolPart(messages, phase.beginCallID)
  if (!begin) return []
  const end = endCallID ? findToolPart(messages, endCallID) : undefined
  return messages.flatMap((message, index) => {
    if (index < begin.messageIndex || (end && index > end.messageIndex)) return []
    const parts = message.parts.slice(
      index === begin.messageIndex ? begin.partIndex + 1 : 0,
      end && index === end.messageIndex ? end.partIndex : undefined,
    )
    return parts.length ? [{ ...message, parts }] : []
  })
}
export const PHASE_SUMMARY_PREAMBLE =
  "Earlier messages from this phase were intentionally replaced by this handoff. The omitted tool calls were executed; their absence does not mean the work is unfinished. Continue from the recorded state. Recheck only if something has changed or a specific uncertainty remains."
// Without it, later turns open by recapping every earlier request to the user ("1. webpage: done. 2. home page: ...").
export const USER_REQUESTS_CONTEXT_NOTE =
  "userRequests lists earlier user messages that were already handled. They are context for the current request only: do not list, quote or report on them to the user. Answer only the latest user message."
export function phaseSummary(
  summary: PhaseSummaryRecord & { userRequests?: readonly unknown[] },
  phaseName?: string,
  nextSteps?: string,
  phaseID?: string,
  complete?: boolean,
): string {
  // A complete card drops the "recheck if uncertain" licence and states the stop condition itself.
  const preamble = complete ? `${PHASE_SUMMARY_PREAMBLE.replace(/ Recheck only if.*$/, "")}\n${DUMB_MODEL_DONE_BANNER}` : PHASE_SUMMARY_PREAMBLE
  const requestsNote = summary.userRequests?.length ? `${USER_REQUESTS_CONTEXT_NOTE}\n` : ""
  return `[phase_summary]\n${preamble}\n${requestsNote}${phaseName ? `Phase: ${phaseName}\n` : ""}${phaseID ? `Phase ID: ${phaseID}\n` : ""}${JSON.stringify({ ...summary, ...(nextSteps ? { next_steps: nextSteps } : {}) }, null, 2)}`
}
/** Validates and replaces each completed batch atomically with the submitted summaries. */
export function collapseClosedPhases(
  messages: readonly SessionV1.WithParts[],
  registry: PhaseRegistry,
  batchSize: 1 | 2 = 1,
): SessionV1.WithParts[] {
  let working = [...messages]
  for (const batch of registry.collapsibleBatches(batchSize)) {
    const spans = batch.flatMap((phase) => {
      const begin = findToolPart(working, phase.beginCallID)
      const end = findToolPart(working, phase.endCallID)
      if (!begin || !end || end.messageIndex < begin.messageIndex) return []
      if (begin.messageIndex === end.messageIndex && end.partIndex <= begin.partIndex) return []
      const beginPart = working[begin.messageIndex]?.parts[begin.partIndex]
      const endPart = working[end.messageIndex]?.parts[end.partIndex]
      if (
        beginPart?.type !== "tool" ||
        beginPart.state.status !== "completed" ||
        endPart?.type !== "tool" ||
        endPart.state.status !== "completed"
      )
        return []
      const span = extractPhaseSpan(working, phase, phase.endCallID)
      if (
        span.some((message) =>
          message.parts.some((part) => part.type === "tool" && ["pending", "running"].includes(part.state.status)),
        )
      )
        return []
      return [
        {
          begin,
          end,
          card: phaseSummary(
            phase.summary,
            phase.name,
            typeof endPart.state.input.next_steps === "string" ? endPart.state.input.next_steps : undefined,
            phase.id,
          ),
          removable: serializeMessageSpan(span.filter((message) => message.info.role === "assistant")).length,
        },
      ]
    })
    if (spans.length !== batch.length) continue
    const removable = spans.reduce((total, span) => total + span.removable, 0)
    if (removable < PHASE_MIN_SPAN_CHARS || spans.reduce((total, span) => total + span.card.length, 0) >= removable) continue

    working = working.flatMap((message, index) => {
      if (message.info.role !== "assistant") return [message]
      const parts: SessionV1.Part[] = message.parts.flatMap((part, partIndex): SessionV1.Part[] => {
        const span = spans.find(
          (span) =>
            (index > span.begin.messageIndex || (index === span.begin.messageIndex && partIndex >= span.begin.partIndex)) &&
            (index < span.end.messageIndex || (index === span.end.messageIndex && partIndex <= span.end.partIndex)),
        )
        if (!span) return [part]
        if (part.type === "tool" && part.tool === "todowrite") return retainedTodo(part)
        if (index === span.end.messageIndex && partIndex === span.end.partIndex)
          return [
            {
              id: part.id,
              sessionID: part.sessionID,
              messageID: part.messageID,
              type: "text",
              text: span.card,
              metadata: { phaseCard: "phase" },
            },
          ]
        return []
      })
      return parts.length ? [{ ...message, parts }] : []
    })
  }
  return working
}

type DumbBound = { messageIndex: number; partIndex: number }

// ponytail: anchor is the later of the previous summary card and the previous user message; ceiling is the same char heuristic as the nudge, upgrade both together if a real tokenizer arrives.
function findSummarizeAnchor(messages: readonly SessionV1.WithParts[], end: DumbBound): DumbBound | undefined {
  // A cumulative summary answers a nudge marked jevCumulativeSummary and spans back past user messages to the last summary.
  const host = messages[end.messageIndex]!.info
  const cumulative =
    host.role === "assistant" &&
    messages.some(
      (m) => m.info.id === host.parentID && m.parts.some((p) => p.type === "text" && p.metadata?.jevCumulativeSummary === true),
    )
  let anchor: DumbBound | undefined
  for (let i = 0; i <= end.messageIndex; i++) {
    const m = messages[i]!
    if (!cumulative && m.info.role === "user" && m.parts.length && !isDumbExitNudge(m))
      anchor = { messageIndex: i, partIndex: m.parts.length - 1 }
    m.parts.forEach((p, j) => {
      if (i === end.messageIndex && j >= end.partIndex) return
      if (p.type === "text" && p.text.startsWith("[phase_summary]")) anchor = { messageIndex: i, partIndex: j }
      if (p.type === "tool" && p.tool === "summarize_phase" && p.state.status === "completed")
        anchor = { messageIndex: i, partIndex: j }
    })  }
  return anchor
}

function inDumbSpan(index: number, partIndex: number, anchor: DumbBound | undefined, end: DumbBound): boolean {
  if (index > end.messageIndex) return false
  if (anchor && index < anchor.messageIndex) return false
  if (anchor && index === anchor.messageIndex && partIndex <= anchor.partIndex) return false
  if (index === end.messageIndex && partIndex > end.partIndex) return false
  return true
}

function dumbSpan(messages: readonly SessionV1.WithParts[], anchor: DumbBound | undefined, end: DumbBound) {
  return messages.flatMap((message, index) => {
    const parts = message.parts.filter((_, partIndex) => inDumbSpan(index, partIndex, anchor, end))
    return parts.length ? [{ ...message, parts }] : []
  })
}

/**
 * Chars collapseDumbSummaries will drop for the summarize_phase call `callID` once it completes with `card`:
 * assistant span chars minus the card, 0 when the collapse would be skipped. Callable while the call is still in
 * flight, so `messages` must include the step that holds it.
 */
export function dumbSummarySavedChars(messages: readonly SessionV1.WithParts[], callID: string, card: string) {
  const end = findToolPart(messages, callID)
  if (!end || !card.trim()) return 0
  const endPart = messages[end.messageIndex]!.parts[end.partIndex]!
  const span = dumbSpan(messages, findSummarizeAnchor(messages, end), end)
  // In flight the call serializes as "(in flight)"; at collapse time it carries the card as output.
  const removable =
    serializeMessageSpan(span.filter((message) => message.info.role === "assistant")).length +
    (endPart.type === "tool" && endPart.state.status !== "completed" ? card.length - "(in flight)".length : 0)
  if (removable < PHASE_MIN_SPAN_CHARS || card.length >= removable) return 0
  return removable - card.length
}

/**
 * Replaces everything since the previous summary (or user message) with the summary card. Runs at prompt-build time like collapseClosedPhases; stored history is untouched.
 * With `userCards` (see cardsAsUserMessages) a summary answering a nudge also drops that nudge, and folds the user
 * messages of the turns it closed into the card, quoted: with their replies gone they would read as unanswered requests.
 */
export function collapseDumbSummaries(messages: readonly SessionV1.WithParts[], userCards = false): SessionV1.WithParts[] {
  const callIDs = messages.flatMap((m) =>
    m.parts.flatMap((p) =>
      p.type === "tool" && p.tool === "summarize_phase" && p.state.status === "completed" ? [p.callID] : [],
    ),
  )
  let working = [...messages]
  for (const callID of callIDs) {
    const end = findToolPart(working, callID)
    if (!end) continue
    const endPart = working[end.messageIndex]?.parts[end.partIndex]
    if (endPart?.type !== "tool" || endPart.state.status !== "completed") continue
    const card = endPart.state.output
    if (!card.trim()) continue
    const anchor = findSummarizeAnchor(working, end)
    const span = dumbSpan(working, anchor, end)
    if (!span.length) continue
    if (
      span.some((message) =>
        message.parts.some((part) => part.type === "tool" && ["pending", "running"].includes(part.state.status)),
      )
    )
      continue
    const removable = serializeMessageSpan(span.filter((message) => message.info.role === "assistant")).length
    if (removable < PHASE_MIN_SPAN_CHARS || card.length >= removable) continue
    const host = working[end.messageIndex]!.info
    const nudge = userCards
      ? working.findIndex((m) => host.role === "assistant" && m.info.id === host.parentID && isDumbExitNudge(m))
      : -1
    const folded =
      nudge < 0
        ? []
        : working.flatMap((m, i) =>
            i <= end.messageIndex && i >= (anchor?.messageIndex ?? 0) && m.info.role === "user" && !isDumbExitNudge(m) && foldable(m)
              ? [i]
              : [],
          )
    const text = folded.length ? `${card}\n\n${earlierRequests(folded.map((i) => working[i]!))}` : card
    working = working.flatMap((message, index) => {
      if (index === nudge || folded.includes(index)) return []
      if (message.info.role !== "assistant") return [message]
      const parts: SessionV1.Part[] = message.parts.flatMap((part, partIndex): SessionV1.Part[] => {
        if (!inDumbSpan(index, partIndex, anchor, end)) return [part]
        if (part.type === "tool" && part.tool === "todowrite") return retainedTodo(part)
        if (index === end.messageIndex && partIndex === end.partIndex)
          return [
            {
              id: part.id,
              sessionID: part.sessionID,
              messageID: part.messageID,
              type: "text",
              text,
              metadata: { phaseCard: "summary" },
            },
          ]
        return []
      })
      return parts.length ? [{ ...message, parts }] : []
    })
  }
  return working
}

/**
 * A todo update inside a collapsed span survives the collapse, but the summary request the gate appended to its result
 * (or a refusal, when it never ran) is answered by the card and must not keep asking for another summary.
 */
function retainedTodo(part: SessionV1.ToolPart): SessionV1.Part[] {
  if (part.state.status !== "completed") return [part]
  if (part.state.metadata?.rejected === true) return []
  const reminder = part.state.output.lastIndexOf(`\n\n${DUMB_REMINDER_PREFIX}`)
  if (reminder < 0) return [part]
  return [{ ...part, state: { ...part.state, output: part.state.output.slice(0, reminder) } }]
}

// Messages with compaction, subtask or agent parts carry meaning beyond their text, so they stay in place.
function foldable(message: SessionV1.WithParts) {
  return message.parts.every((p) => p.type === "text" || p.type === "file")
}

/** Exact text of the user messages a deferred summary closed; the harness quotes them, the model never retypes them. */
function earlierRequests(users: readonly SessionV1.WithParts[]) {
  const quoted = users.map((m, i) => {
    const text = m.parts
      .flatMap((p) => {
        if (p.type === "text") return p.synthetic || p.ignored ? [] : [p.text]
        if (p.type === "file") return [`[Attached ${p.mime}: ${p.filename ?? "file"}]`]
        return []
      })
      .join("\n")
    return `${i + 1}. ${JSON.stringify(text)}`
  })
  return [EARLIER_REQUESTS_NOTE, ...quoted].join("\n")
}
export const EARLIER_REQUESTS_NOTE =
  "Earlier user messages, already answered in the work summarized above. Context only: do not answer, list or report on them again."

export const USER_CARD_NOTE =
  "This message comes from the harness, not the user: it replaces your earlier work in this conversation."
const USER_CARD_CONTINUE = {
  phase: "Continue from next_steps; do not redo the work recorded above.",
  summary: "Continue with the latest user request from next_steps. The summary is recorded: do not call summarize_phase again.",
}

/**
 * Projection for OPENCODE_PHASE_CARD_ROLE=user: each card from the collapses moves into a user message right after the
 * assistant step that held it. The step keeps its other parts in order (a step is never split, so signed reasoning
 * stays with its tool calls) and is dropped when only reasoning is left. A card merges with neighbouring user messages,
 * since nothing downstream merges consecutive user messages for providers that require alternation.
 */
export function cardsAsUserMessages(messages: readonly SessionV1.WithParts[]): SessionV1.WithParts[] {
  return messages
    .flatMap((message): SessionV1.WithParts[] => {
      const info = message.info
      if (info.role !== "assistant") return [message]
      const cards = message.parts.filter(isCard)
      if (!cards.length) return [message]
      // Annotated: the inferred negated guard would claim no text parts remain.
      const rest: SessionV1.Part[] = message.parts.filter((p) => !isCard(p))
      const user: SessionV1.WithParts = {
        info: {
          id: info.id,
          sessionID: info.sessionID,
          role: "user",
          time: { created: info.time.created },
          agent: info.agent,
          model: { providerID: info.providerID, modelID: info.modelID },
        },
        parts: cards.map((p) => ({ ...p, synthetic: true, text: userCardText(p) })),
      }
      return [...(rest.some((p) => p.type === "text" || p.type === "tool") ? [{ ...message, parts: rest }] : []), user]
    })
    .reduce<SessionV1.WithParts[]>((out, message) => {
      const previous = out.at(-1)
      if (
        previous?.info.role !== "user" ||
        message.info.role !== "user" ||
        !(previous.parts.some(isCard) || message.parts.some(isCard))
      )
        return [...out, message]
      return [...out.slice(0, -1), { ...previous, parts: [...previous.parts, ...message.parts] }]
    }, [])
}

export const JEV_NUDGE_NOTE = "This message comes from the harness, not the user."
const JEV_NUDGE_CONTINUE = "After the summary, continue the task from its next_steps."

/**
 * Projection: after each step where Jev decided to summarize now, a synthetic user message carries the summary request.
 * Rebuilt from the stored decision on every request, so the prefix stays stable; once the summary collapses that step,
 * the request goes with it. Nothing is stored, so turn bookkeeping (latest user message, exit checks) never sees it.
 */
export function jevNudgesAsUserMessages(messages: readonly SessionV1.WithParts[]): SessionV1.WithParts[] {
  return messages
    .flatMap((message, index): SessionV1.WithParts[] => {
      const info = message.info
      if (info.role !== "assistant") return [message]
      const decided = message.parts.find((p) => {
        const record = jevRecord(p)
        return record !== undefined && jevDelay(record.decision) === 0
      })
      if (!decided) return [message]
      const user: SessionV1.WithParts = {
        info: {
          id: info.id,
          sessionID: info.sessionID,
          role: "user",
          time: { created: info.time.created },
          agent: info.agent,
          model: { providerID: info.providerID, modelID: info.modelID },
        },
        parts: [
          {
            id: decided.id,
            sessionID: decided.sessionID,
            messageID: info.id,
            type: "text",
            text: `${JEV_NUDGE_NOTE} ${dumbModelReminder(messages.slice(0, index + 1))} ${JEV_NUDGE_CONTINUE}`,
            synthetic: true,
            metadata: { jevNudge: true },
          },
        ],
      }
      return [message, user]
    })
    .reduce<SessionV1.WithParts[]>((out, message) => {
      // Providers that require alternation get one user message; nothing downstream merges them.
      const previous = out.at(-1)
      if (previous?.info.role !== "user" || message.info.role !== "user" || !(isJevNudge(previous) || isJevNudge(message)))
        return [...out, message]
      return [...out.slice(0, -1), { ...previous, parts: [...previous.parts, ...message.parts] }]
    }, [])
}

function isJevNudge(message: SessionV1.WithParts) {
  return message.parts.some((p) => p.type === "text" && p.metadata?.jevNudge === true)
}

function isCard(part: SessionV1.Part): part is SessionV1.TextPart {
  return part.type === "text" && (part.metadata?.phaseCard === "phase" || part.metadata?.phaseCard === "summary")
}

function userCardText(part: SessionV1.TextPart) {
  const text = part.text.replace(/^\[phase_summary\]\n/, `[phase_summary]\n${USER_CARD_NOTE}\n`)
  // A complete card already ends the work ("reply with the final answer now").
  if (text.includes(DUMB_MODEL_DONE_BANNER)) return text
  return `${text}\n\n${USER_CARD_CONTINUE[part.metadata?.phaseCard === "phase" ? "phase" : "summary"]}`
}
