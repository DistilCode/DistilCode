import { Jev } from "@opencode-ai/core/jev"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import type { InstanceContext } from "@/project/instance-context"
import type { WorkspaceV2 } from "@opencode-ai/core/workspace"
import type { JevChoice } from "./registry"

export const JEV_TIMEOUT_MS = 8_000
const CHOICES: readonly string[] = ["summarize_now", "delay_1", "delay_2"]

/** The instance a question runs in, so the model is resolved against that project's providers. */
export type Scope = { instance: InstanceContext | undefined; workspace: WorkspaceV2.ID | undefined }

/** Answers a Jev question with a chat model given as "provider/model". Registered by the server once it has an LLM. */
export type ModelDecider = (input: {
  model: string
  prompt: string
  timeout: number
  scope: Scope
}) => Promise<string | undefined>

let modelDecider: ModelDecider | undefined

export function setModelDecider(decider: ModelDecider | undefined) {
  modelDecider = decider
}

/**
 * Answers one Jev question: the user's own endpoint when one is configured, otherwise their Class 3 model.
 * Never rejects; a missing answer comes back with the reason.
 */
export async function decide(input: {
  task: Jev.Task
  question: Jev.Question
  state: string
  timeout: number
  scope: Scope
}): Promise<{ choice: string } | { error: string }> {
  const endpoint = Jev.readEndpoint()
  if (endpoint) {
    const choice = await Jev.askEndpoint({
      endpoint,
      task: input.task,
      question: input.question,
      state: input.state,
      timeout: input.timeout,
    }).catch(() => undefined)
    return choice ? { choice } : { error: "The Jev endpoint did not return a valid choice." }
  }
  const model = (await ModelClasses.read().catch((): ModelClasses.Info => ({}))).class3
  if (!model) return { error: "Jev needs a Class 3 model or a Jev endpoint. Set one and try again." }
  // Claude Code models run only through the Claude Agent SDK, which cannot answer a one-off question here.
  if (model.startsWith(`${ModelClasses.claudeCode.providerID}/`))
    return { error: "In Claude Code mode, Jev needs a Jev endpoint or a Class 3 model from another provider." }
  if (!modelDecider) return { error: "Jev is not available in this process." }
  const text = await modelDecider({
    model,
    prompt: Jev.modelPrompt(input.question, input.state),
    timeout: input.timeout,
    scope: input.scope,
  }).catch(() => undefined)
  const choice = text === undefined ? undefined : Jev.parseChoice(input.question, text)
  return choice ? { choice } : { error: `The Class 3 model (${model}) did not return a valid choice.` }
}

// Parallel tool calls in one step share a single Jev call, keyed by the assistant message.
const pending = new Map<string, Promise<JevChoice | "fallback">>()

/** Asks Jev whether to summarize now. Never rejects: any failure resolves to `fallback`. */
export function askJev(messageID: string, state: string, scope: Scope) {
  const existing = pending.get(messageID)
  if (existing) return existing
  if (pending.size > 50) pending.clear()
  const request = decide({
    task: "summarize_gate",
    question: Jev.SUMMARIZE_GATE_QUESTION,
    state,
    timeout: JEV_TIMEOUT_MS,
    scope,
  }).then((result) => ("choice" in result && CHOICES.includes(result.choice) ? (result.choice as JevChoice) : "fallback"))
  pending.set(messageID, request)
  return request
}

export * as SessionJev from "./jev"
