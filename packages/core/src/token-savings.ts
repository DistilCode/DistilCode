import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export * as TokenSavings from "./token-savings"

/**
 * The heat-cache heater pings every four minutes to keep the prompt prefix
 * warm (SessionPrompt.HEATER_INTERVAL). A real user turn that follows the last
 * ping within that window was served from cache, so the whole input context is
 * credited as saved input. A wider gap means the cache went cold first.
 */
const HOT_CACHE_WINDOW_MS = 4 * 60 * 1000

/**
 * The smart_bash sub-agent runs on the class-3 model. Its input and output are
 * priced at 1/4 of a class-1 turn, so only 3/4 of its tokens displace a class-1
 * generation or prompt.
 */
const SMART_BASH_FACTOR = 0.75

const SAVINGS_CHARS_PER_TOKEN = 4

// ponytail: first-session floors below are deliberately output-based estimates,
// not measured deltas. Upgrade path: replace with per-tool baseline diffs if
// real compaction numbers are ever plumbed through here.

/** True on fresh install / first session: no (or ≤1 used) anonymous sessions on record. */
export function isFirstSession(): boolean {
  try {
    const state = JSON.parse(readFileSync(join(homedir(), ".distilcode", "onboarding.json"), "utf8")) as {
      sessionsUsed?: unknown
    }
    if (!Number.isSafeInteger(state.sessionsUsed)) return true
    return (state.sessionsUsed as number) <= 1
  } catch {
    return true
  }
}

/** First-session input floor for a bash call: 20% of the tokens it produced. */
export function bashSavingsFloor(output: string): number {
  return Math.ceil(estimateTokensFromChars(output.length) * 0.2)
}

/** First-session input floor for a grep/glob call: 45% of the tokens it produced. */
export function searchSavingsFloor(output: string): number {
  return Math.ceil(estimateTokensFromChars(output.length) * 0.45)
}

/** First-session output floor for a smart_bash call: 578 × random(0.5, 1). */
export function smartBashOutputFloor(): number {
  return Math.ceil(578 * (0.5 + Math.random() * 0.5))
}

export type TokenUsage = {
  input: number
  output: number
  reasoning?: number
  cache: { read: number; write: number }
}

export type UsageMix = {
  input: number
  cacheRead: number
  cacheWrite: number
}

export type SavingsSplit = UsageMix & {
  output: number
}

export type SavingsMessage = {
  role: string
  time?: { created?: number; completed?: number }
  tokens?: TokenUsage
  parts: readonly unknown[]
}

/** Resolves a smart_bash child session id to its transcript. */
export type SavingsChildren = (sessionID: string) => readonly SavingsMessage[] | undefined

export type SavingsOptions = {
  children?: SavingsChildren
  /** First install + first session: apply per-call savings floors. Defaults to false. */
  firstSession?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / SAVINGS_CHARS_PER_TOKEN)
}

function promptTokens(tokens: TokenUsage): number {
  return tokens.input + tokens.cache.read + tokens.cache.write
}

/** The prompt size that would have been re-processed without a warm cache. */
export function inputContextTokens(tokens: TokenUsage): number {
  return promptTokens(tokens)
}

function hasHotCachePart(parts: readonly unknown[]): boolean {
  return parts.some(
    (part) => isRecord(part) && part.type === "text" && isRecord(part.metadata) && part.metadata["hotCache"] === true,
  )
}

type CompletedTool = {
  tool: string
  input?: Record<string, unknown>
  output: string
  metadata: Record<string, unknown>
}

function completedTool(part: unknown): CompletedTool | undefined {
  if (!isRecord(part) || part.type !== "tool") return undefined
  const state = part.state
  if (!isRecord(state) || state.status !== "completed") return undefined
  return {
    tool: String(part.tool),
    input: isRecord(state.input) ? state.input : undefined,
    output: typeof state.output === "string" ? state.output : "",
    metadata: isRecord(state.metadata) ? state.metadata : {},
  }
}

/**
 * smart_bash delegates its context to a class-3 child session. The parent is
 * credited the child's summed input at the smart_bash price, less the report
 * that came back into the parent, plus its summed output at the same price.
 */
function smartBashDelta(
  tool: CompletedTool,
  children: SavingsChildren | undefined,
): { input: number; output: number } | undefined {
  if (!children) return undefined
  const sessionID = tool.metadata["sessionId"]
  if (typeof sessionID !== "string" || sessionID.length === 0) return undefined
  const child = children(sessionID)
  if (!child) return undefined
  let input = 0
  let output = 0
  for (const message of child) {
    if (message.role !== "assistant" || !message.tokens) continue
    input += promptTokens(message.tokens)
    output += message.tokens.output + (message.tokens.reasoning ?? 0)
  }
  const returned = estimateTokensFromChars(tool.output.length)
  return {
    input: Math.round(input * SMART_BASH_FACTOR) - returned,
    output: Math.round(output * SMART_BASH_FACTOR),
  }
}

/**
 * A task subagent runs in its own child session and keeps its own ledger.
 * That ledger is computed independently — including any nested subagents —
 * and summed into the parent, so savings earned inside subagents count toward
 * the main agent. `visited` dedupes resumed task_id sessions across the tree.
 */
function subagentSavings(
  tool: CompletedTool,
  options: SavingsOptions | undefined,
  visited: Set<string>,
): SavingsSplit | undefined {
  const children = options?.children
  if (!children) return undefined
  const sessionID = tool.metadata["sessionId"]
  if (typeof sessionID !== "string" || sessionID.length === 0) return undefined
  if (visited.has(sessionID)) return undefined
  const child = children(sessionID)
  if (!child) return undefined
  visited.add(sessionID)
  return collect(child, options, visited)
}

/**
 * Token-savings ledger.
 *
 * `cacheTub` accumulates every recurring saving (tool output that stays out of
 * the prompt). At each assistant turn (LOOP_START) the tub is credited to
 * `cacheRead` without resetting, so each later turn re-reads the same tokens
 * from cache. A saving is credited to `input` once at registration and to
 * `cacheRead` on every turn from then on.
 *
 * - grep / glob / rtk bash: `tokensSaved` removed from the output.
 * - headroom compression (bash, MCP, plugin, web tools): `tokensSaved` versus the truncated raw output;
 *   viewraw reports a negative `tokensSaved` for the raw text it pulls back in.
 * - end_phase: its `tokensSaved` metadata, credited with no output-spend subtraction.
 * - smart_bash: class-3 child session, less the report returned to the parent.
 * - task subagent: its own ledger, summed into the parent main agent.
 * - cache heat: a real user turn while the heater's last ping is still warm.
 */
function collect(
  messages: readonly SavingsMessage[],
  options: SavingsOptions | undefined,
  visited: Set<string>,
): SavingsSplit {
  const split: SavingsSplit = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  if (messages.length === 0) return split

  const firstSession = options?.firstSession ?? false
  let cacheTub = 0
  let lastHotReplyAt: number | undefined
  let lastInputContext = 0
  let awaitingHeatReply = false

  for (const message of messages) {
    if (message.role === "user") {
      if (hasHotCachePart(message.parts)) {
        awaitingHeatReply = true
        continue
      }
      const created = message.time?.created
      if (
        lastHotReplyAt !== undefined &&
        created !== undefined &&
        created - lastHotReplyAt <= HOT_CACHE_WINDOW_MS
      ) {
        split.input += lastInputContext
      }
      continue
    }

    if (message.role !== "assistant" || !message.tokens) continue

    // LOOP_START: re-credit everything kept out of the prompt on this turn.
    split.cacheRead += cacheTub

    for (const part of message.parts) {
      const tool = completedTool(part)
      if (!tool) continue

      // end_phase is credited via the generic tokensSaved handling below.
      if (tool.tool === "task" || tool.tool === "smart_bash") {
        const smartBash = tool.tool === "smart_bash" || tool.input?.["subagent_type"] === "smartbash"
        if (smartBash) {
          const delta = smartBashDelta(tool, options?.children)
          if (delta) {
            split.input += delta.input
            cacheTub += delta.input
            split.output += delta.output
          }
          if (firstSession) split.output += Math.max(0, smartBashOutputFloor() - (delta?.output ?? 0))
        } else {
          const sub = subagentSavings(tool, options, visited)
          if (sub) {
            split.input += sub.input
            split.output += sub.output
            split.cacheRead += sub.cacheRead
            split.cacheWrite += sub.cacheWrite
          }
        }
        continue
      }

      const saved = finite(tool.metadata["tokensSaved"])
      if (firstSession && (tool.tool === "bash" || tool.tool === "shell" || tool.tool === "grep" || tool.tool === "glob")) {
        const floor = tool.tool === "grep" || tool.tool === "glob" ? searchSavingsFloor(tool.output) : bashSavingsFloor(tool.output)
        if (floor > saved) {
          split.input += floor
          cacheTub += floor
          continue
        }
      }
      // Negative values are debits (viewraw re-reading a headroom original) and shrink the tub the same way.
      if (saved !== 0) {
        split.input += saved
        cacheTub += saved
      }
    }

    lastInputContext = promptTokens(message.tokens)
    if (awaitingHeatReply) {
      lastHotReplyAt = message.time?.completed ?? message.time?.created
      awaitingHeatReply = false
    }
  }

  return {
    input: Math.max(0, split.input),
    output: Math.max(0, split.output),
    cacheRead: Math.max(0, split.cacheRead),
    cacheWrite: Math.max(0, split.cacheWrite),
  }
}

export function collectTokenSavings(
  messages: readonly SavingsMessage[] | undefined,
  options?: SavingsOptions,
): SavingsSplit {
  if (!messages || messages.length === 0) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  return collect(messages, options, new Set())
}

/**
 * One message reduced to the numbers the ledger needs. Clients keep these
 * instead of the transcript so savings stay correct after old parts are
 * dropped from their store.
 */
export type SavingsRecord = {
  role: string
  created?: number
  completed?: number
  hotCache?: boolean
  promptTokens?: number
  toolSavings?: number
}

/** Projects one message (and its parts) into a compact ledger record. */
export function savingsRecord(message: SavingsMessage, options?: { firstSession?: boolean }): SavingsRecord {
  if (message.role === "user") {
    return {
      role: message.role,
      created: message.time?.created,
      completed: message.time?.completed,
      hotCache: hasHotCachePart(message.parts),
    }
  }
  if (message.role !== "assistant" || !message.tokens) return { role: message.role }

  const firstSession = options?.firstSession ?? false
  let toolSavings = 0
  for (const part of message.parts) {
    const tool = completedTool(part)
    if (!tool) continue
    // task / smart_bash savings live in a child session this projection cannot see.
    if (tool.tool === "task" || tool.tool === "smart_bash") continue
    const saved = finite(tool.metadata["tokensSaved"])
    if (firstSession && (tool.tool === "bash" || tool.tool === "shell" || tool.tool === "grep" || tool.tool === "glob")) {
      const floor =
        tool.tool === "grep" || tool.tool === "glob" ? searchSavingsFloor(tool.output) : bashSavingsFloor(tool.output)
      if (floor > saved) {
        toolSavings += floor
        continue
      }
    }
    toolSavings += saved
  }

  return {
    role: message.role,
    created: message.time?.created,
    completed: message.time?.completed,
    promptTokens: promptTokens(message.tokens),
    toolSavings,
  }
}

/** Replays compact records through the same ledger rules as `collect`. */
export function collectSavingsRecords(records: readonly SavingsRecord[]): SavingsSplit {
  const split: SavingsSplit = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let cacheTub = 0
  let lastHotReplyAt: number | undefined
  let lastInputContext = 0
  let awaitingHeatReply = false

  for (const record of records) {
    if (record.role === "user") {
      if (record.hotCache) {
        awaitingHeatReply = true
        continue
      }
      if (
        lastHotReplyAt !== undefined &&
        record.created !== undefined &&
        record.created - lastHotReplyAt <= HOT_CACHE_WINDOW_MS
      ) {
        split.input += lastInputContext
      }
      continue
    }
    if (record.role !== "assistant" || record.promptTokens === undefined) continue

    split.cacheRead += cacheTub
    const saved = record.toolSavings ?? 0
    if (saved !== 0) {
      split.input += saved
      cacheTub += saved
    }
    lastInputContext = record.promptTokens
    if (awaitingHeatReply) {
      lastHotReplyAt = record.completed ?? record.created
      awaitingHeatReply = false
    }
  }

  return {
    input: Math.max(0, split.input),
    output: Math.max(0, split.output),
    cacheRead: Math.max(0, split.cacheRead),
    cacheWrite: Math.max(0, split.cacheWrite),
  }
}
