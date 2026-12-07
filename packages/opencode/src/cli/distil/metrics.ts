/**
 * Opt-in usage metrics. Off unless the user runs `distilcode metrics on` or sets DISTILCODE_METRICS=1.
 * When on, each session sends one report when it closes: the model it used, its token counts and the tokens
 * DistilCode saved, plus a random id generated for that one report so the server can drop duplicates. Never prompts,
 * code, file paths, local session ids or account details.
 */
import fs from "fs"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import type { SessionSummary } from "./session-summary"

export const DEFAULT_METRICS_URL = "https://api.distilcode.dev/session-metrics"
const REQUEST_TIMEOUT_MS = 5_000
const settingsFile = () => path.join(Global.Path.data, "metrics.json")

export type MetricsPayload = {
  /** Random per report; not derived from the local session. */
  sessionId: string
  provider?: string
  model?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  savedInputTokens: number
  savedOutputTokens: number
  savedCacheReadTokens: number
  savedCacheWriteTokens: number
}

/** DISTILCODE_METRICS (1/true or 0/false) wins over the saved choice; the default is off. */
export function metricsEnabled() {
  const env = process.env.DISTILCODE_METRICS?.trim().toLowerCase()
  if (env === "1" || env === "true") return true
  if (env === "0" || env === "false") return false
  try {
    return (JSON.parse(fs.readFileSync(settingsFile(), "utf-8")) as { enabled?: unknown }).enabled === true
  } catch {
    return false
  }
}

export function setMetricsEnabled(enabled: boolean) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
  fs.writeFileSync(settingsFile(), JSON.stringify({ enabled }))
}

export function metricsUrl() {
  return process.env.DISTILCODE_METRICS_URL?.trim() || DEFAULT_METRICS_URL
}

export function buildMetricsPayload(summary: SessionSummary): MetricsPayload {
  return {
    sessionId: crypto.randomUUID(),
    ...(summary.provider ? { provider: summary.provider } : {}),
    ...(summary.model ? { model: summary.model } : {}),
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cacheReadTokens: summary.cacheReadTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
    savedInputTokens: summary.savings.input,
    savedOutputTokens: summary.savings.output,
    savedCacheReadTokens: summary.savings.cacheRead,
    savedCacheWriteTokens: summary.savings.cacheWrite,
  }
}

async function send(payload: MetricsPayload) {
  await fetch(metricsUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => undefined)
}

const reporters = new Set<ReturnType<typeof createSessionMetricsReporter>>()

export async function closeSessionMetrics() {
  await Promise.all([...reporters].map((reporter) => reporter.closeAll()))
}

/** Tracks the sessions a run touches and reports each once, when it closes, if metrics are on. */
export function createSessionMetricsReporter(
  input: { collect: (sessionID: string) => Promise<SessionSummary | undefined> },
  deps: { send?: (payload: MetricsPayload) => Promise<void>; enabled?: () => boolean } = {},
) {
  const enabled = deps.enabled ?? metricsEnabled
  const deliver = deps.send ?? send
  const active = new Set<string>()
  const closing = new Map<string, Promise<void>>()
  let all: Promise<void> | undefined

  const reporter = {
    start(sessionID: string) {
      if (all || !enabled()) return
      active.add(sessionID)
    },
    close(sessionID: string): Promise<void> {
      if (!active.delete(sessionID)) return closing.get(sessionID) ?? Promise.resolve()
      const pending = input
        .collect(sessionID)
        .then((summary) => (summary && summary.messageCount > 0 ? deliver(buildMetricsPayload(summary)) : undefined))
        .catch(() => {})
      closing.set(sessionID, pending)
      return pending
    },
    closeAll(): Promise<void> {
      all ??= Promise.all([...active].map((sessionID) => reporter.close(sessionID)))
        .then(() => Promise.all(closing.values()))
        .then(() => {
          reporters.delete(reporter)
        })
      return all
    },
  }
  reporters.add(reporter)
  return reporter
}
