import {
  collectSavingsRecords,
  collectTokenSavings,
  inputContextTokens,
  isFirstSession,
  savingsRecord,
  type SavingsChildren,
  type SavingsMessage,
  type SavingsOptions,
  type SavingsRecord,
  type SavingsSplit,
  type TokenUsage,
  type UsageMix,
} from "@opencode-ai/core/token-savings"
import type { AssistantMessage } from "@opencode-ai/sdk/v2"

export { collectSavingsRecords, collectTokenSavings, inputContextTokens, isFirstSession, savingsRecord }
export type { SavingsChildren, SavingsMessage, SavingsOptions, SavingsRecord, SavingsSplit, TokenUsage, UsageMix }

/** Projects session messages into the ledger's transcript shape. */
export function toSavingsMessages(
  messages: readonly {
    id: string
    role: string
    time?: { created?: number; completed?: number }
    tokens?: AssistantMessage["tokens"]
  }[],
  parts: (messageID: string) => readonly unknown[],
): SavingsMessage[] {
  return messages.map((message) => ({
    role: message.role,
    time: message.time,
    tokens: message.tokens,
    parts: parts(message.id),
  }))
}

export function savingsTotal(saved: SavingsSplit): number {
  return saved.input + saved.output + saved.cacheRead + saved.cacheWrite
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

export function formatExpenditureLine(tokens: {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}): string {
  const parts = [
    `${formatTokenCount(tokens.input)} in`,
    `${formatTokenCount(tokens.output)} out`,
    `${formatTokenCount(tokens.cacheRead)} cr`,
  ]
  if (tokens.cacheWrite > 0) parts.push(`${formatTokenCount(tokens.cacheWrite)} cw`)
  return parts.join("  ")
}

export function formatSavingsLine(saved: SavingsSplit): string {
  const input = Math.max(0, saved.input)
  const output = Math.max(0, saved.output)
  const cacheRead = Math.max(0, saved.cacheRead)
  const cacheWrite = Math.max(0, saved.cacheWrite)
  if (input + output + cacheRead + cacheWrite <= 0) return "saved 0 in  0 out  0 cr"
  const parts = [`${formatTokenCount(input)} in`, `${formatTokenCount(output)} out`, `${formatTokenCount(cacheRead)} cr`]
  if (cacheWrite > 0) parts.push(`${formatTokenCount(cacheWrite)} cw`)
  return `saved ${parts.join("  ")}`
}
