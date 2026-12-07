export * as Jev from "./jev"

import fs from "fs"
import path from "path"
import { Global } from "./global"

// Jev answers small multiple-choice questions for the agent: which model class should take a prompt (AutoJev), and
// when a non-frontier model should write its handoff summary (smartCompact). By default the user's Class 3 model
// answers them. Users who run their own decision service can point DistilCode at it instead; see README "Jev endpoint".

export type Question = { instructions: string; criteria: Record<string, string> }
export type Task = "autojev" | "summarize_gate"
export type Endpoint = { url: string; apiKey?: string }

const file = path.join(Global.Path.data, "jev.json")

/** The user's decision endpoint: DISTILCODE_JEV_URL / DISTILCODE_JEV_API_KEY win over the saved settings. */
export function readEndpoint(): Endpoint | undefined {
  const saved = readSaved()
  const url = process.env.DISTILCODE_JEV_URL?.trim() || saved.url
  if (!url) return undefined
  const apiKey = process.env.DISTILCODE_JEV_API_KEY?.trim() || saved.apiKey
  return apiKey ? { url, apiKey } : { url }
}

/** True when DISTILCODE_JEV_URL is set, which overrides whatever is saved. */
export function endpointFromEnv() {
  return Boolean(process.env.DISTILCODE_JEV_URL?.trim())
}

/** Saves the endpoint with owner-only permissions; an empty URL removes the saved endpoint. */
export function writeEndpoint(input: { url?: string; apiKey?: string }) {
  const url = input.url?.trim()
  if (!url) {
    fs.rmSync(file, { force: true })
    return
  }
  const parsed = new URL(url)
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("Jev endpoint must be an http(s) URL")
  const apiKey = input.apiKey?.trim()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(apiKey ? { url, apiKey } : { url }), { mode: 0o600 })
}

/** Only what is saved in jev.json, never the environment, so saving never copies an env secret to disk. */
export function readSaved(): { url?: string; apiKey?: string } {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { url?: unknown; apiKey?: unknown }
    return {
      url: typeof parsed.url === "string" && parsed.url.trim() ? parsed.url.trim() : undefined,
      apiKey: typeof parsed.apiKey === "string" && parsed.apiKey.trim() ? parsed.apiKey.trim() : undefined,
    }
  } catch {
    return {}
  }
}

/**
 * Asks the user's endpoint. Contract:
 *   POST <url>  { task, state, instructions, choices: { [id]: description } }
 *   200         { choice: "<one of the choice ids>" }
 * Resolves undefined on any failure or on a choice that is not listed.
 */
export async function askEndpoint(input: {
  endpoint: Endpoint
  task: Task
  state: string
  question: Question
  timeout: number
}): Promise<string | undefined> {
  const response = await fetch(input.endpoint.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(input.endpoint.apiKey ? { Authorization: `Bearer ${input.endpoint.apiKey}` } : {}),
    },
    body: JSON.stringify({
      task: input.task,
      state: input.state,
      instructions: input.question.instructions,
      choices: input.question.criteria,
    }),
    signal: AbortSignal.timeout(input.timeout),
  }).catch(() => undefined)
  if (!response?.ok) return undefined
  const result = (await response.json().catch(() => undefined)) as { choice?: unknown } | undefined
  const choice = result?.choice
  return typeof choice === "string" && Object.hasOwn(input.question.criteria, choice) ? choice : undefined
}

/** The prompt that asks a chat model the same question the endpoint receives. */
export function modelPrompt(question: Question, state: string) {
  const choices = Object.entries(question.criteria)
    .map(([id, description]) => `- ${id}: ${description}`)
    .join("\n")
  return [
    question.instructions,
    "",
    "Choices:",
    choices,
    "",
    "<state>",
    state,
    "</state>",
    "",
    `Reply with exactly one choice id (${Object.keys(question.criteria).join(", ")}) and nothing else.`,
  ].join("\n")
}

/** The first listed choice id the model's reply names, preferring an exact reply. */
export function parseChoice(question: Question, text: string) {
  const ids = Object.keys(question.criteria)
  const trimmed = text.trim().replace(/^[`"'*\s]+|[`"'*.\s]+$/g, "")
  if (ids.includes(trimmed)) return trimmed
  const hits = ids
    .map((id) => ({ id, index: text.search(new RegExp(`\\b${id}\\b`)) }))
    .filter((hit) => hit.index >= 0)
    .sort((a, b) => a.index - b.index)
  return hits[0]?.id
}

export const AUTOJEV_QUESTION: Question = {
  instructions:
    "Choose the least expensive model class likely to complete this coding request reliably. If the request involves uncertain implementation or risky edits, choose class1.",
  criteria: {
    class1: "Demanding implementation, complex debugging, architecture, or changes where mistakes are costly.",
    class2: "Moderate analysis, codebase exploration, localization, or summarization.",
    class3: "Simple searches, routine verification, formatting, or mechanical edits.",
  },
}

export const SUMMARIZE_GATE_QUESTION: Question = {
  instructions: `Decide whether this coding agent should write a handoff summary now.

Summarize by default. Summarizing replaces everything since the agent's last summary with a handoff note the agent writes itself, which keeps its context small and focused. Do not summarize only when the agent is in the middle of crucial work, where cutting in now would lose detail its very next step depends on.

It is in the middle of crucial work only when:
- It is partway through a series of file writes for one change: recent steps edited files, and its thinking shows more edits are coming for the same change.
- It is following a chain of investigation: the next file or command was chosen because of what the last one showed, and the chain has not reached its answer.
- It is debugging, and its next action depends on an error or output it just received.

Anything else is a time to summarize, for example: a subtask or todo item has just finished, edits are done and the agent is moving to tests, a build or reporting back, exploration has found its answer, or the agent is only planning its next step.

The state lists the agent's todo list when it has one, and every step from shortly before your first decision since the last summary, with each earlier decision after the step it was made on. If a todo item was completed since your last decision, summarize. Do not keep delaying for the same chain: if the chain you delayed for has finished or moved on, summarize. If the evidence is mixed or unclear, choose summarize_now.`,
  criteria: {
    summarize_now:
      "Default. The agent is not in the middle of crucial work: a subtask or todo item is done, edits are done and testing or reporting is next, exploration has its answer, the agent is planning, or the evidence is mixed.",
    delay_1:
      "The whole task is about to finish. The agent is on its final edit, its final verification, or is writing its final answer, and one more step will likely complete it.",
    delay_2:
      "In the middle of crucial work. The agent is partway through dependent steps (more file writes for the same change, an investigation trail where each read follows from the last, or debugging off output it just received) and summarizing now would lose detail its next step needs.",
  },
}
