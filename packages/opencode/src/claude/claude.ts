import fs from "fs"
import os from "os"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { ModelClasses } from "@opencode-ai/core/model-classes"

export const PROVIDER_ID = ModelClasses.claudeCode.providerID
export const AGENT = ModelClasses.claudeCode.agent

/** Aliases the Claude Agent SDK resolves to the current Opus, Sonnet and Haiku; values seed the catalog entries. */
export const MODELS = {
  opus: { name: "Opus", family: "opus", fallback: "claude-opus-5-5" },
  sonnet: { name: "Sonnet", family: "sonnet", fallback: "claude-sonnet-5-5" },
  haiku: { name: "Haiku", family: "haiku", fallback: "claude-haiku-5-5" },
} as const
export type ModelID = keyof typeof MODELS

export const isModel = (id: string): id is ModelID => Object.hasOwn(MODELS, id)

/**
 * The user's own Claude Code install. The SDK spawns it, so its login, settings and CLAUDE.md apply.
 * On Windows `claude` on PATH is usually an npm `.cmd` shim, which cannot be spawned without a shell; resolve the
 * native binary it wraps.
 */
export function executable(): string | undefined {
  const explicit = process.env.DISTILCODE_CLAUDE_PATH?.trim()
  if (explicit) return fs.existsSync(explicit) ? explicit : undefined
  const exe = process.platform === "win32" ? "claude.exe" : "claude"
  const found = Bun.which("claude")
  const candidates = [
    ...(found
      ? [
          /\.(cmd|ps1|bat)$/i.test(found) || (process.platform === "win32" && !path.extname(found))
            ? path.join(path.dirname(found), "node_modules", "@anthropic-ai", "claude-code", "bin", exe)
            : fs.realpathSync(found),
        ]
      : []),
    path.join(os.homedir(), ".local", "bin", exe),
    path.join(os.homedir(), ".claude", "local", exe),
  ]
  return candidates.find((item) => fs.existsSync(item))
}

export type Status = {
  loggedIn: boolean
  authMethod?: string
  email?: string
  subscriptionType?: string
}

/** `claude auth status`; logged out when Claude Code is missing or the call fails. */
export async function status(): Promise<Status> {
  const bin = executable()
  if (!bin) return { loggedIn: false }
  const proc = Bun.spawn([bin, "auth", "status", "--json"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" })
  const timer = setTimeout(() => proc.kill(), 10_000)
  const text = await new Response(proc.stdout).text().finally(() => clearTimeout(timer))
  const parsed = (() => {
    try {
      return JSON.parse(text) as Record<string, unknown>
    } catch {
      return undefined
    }
  })()
  if (!parsed) return { loggedIn: false }
  return {
    loggedIn: parsed.loggedIn === true,
    authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : undefined,
    email: typeof parsed.email === "string" ? parsed.email : undefined,
    subscriptionType: typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : undefined,
  }
}

/**
 * Runs the official `claude auth login`, which opens the browser and finishes on its own localhost callback.
 * `url` resolves with the sign-in link it prints, for clients that cannot rely on the browser opening.
 */
export function login(method: "claudeai" | "console") {
  const bin = executable()
  if (!bin) throw new Error("Claude Code is not installed. Install it from https://claude.com/claude-code, then retry.")
  const proc = Bun.spawn([bin, "auth", "login", `--${method}`], { stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const url = Promise.withResolvers<string | undefined>()
  void (async () => {
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      seen += decoder.decode(chunk.value)
      const match = seen.match(/https:\/\/\S+/)
      if (match) url.resolve(match[0])
    }
    url.resolve(undefined)
  })()
  return { url: url.promise, exited: proc.exited, kill: () => proc.kill() }
}

// Each Distil session continues one Claude Code session; phase rewinds fork it, so the latest fork is tracked here.
const stateDir = path.join(Global.Path.data, "claude-code")
const stateFile = (sessionID: string) => path.join(stateDir, `${sessionID.replace(/[^\w-]/g, "_")}.json`)

// cost: the SDK's cumulative total_cost_usd for claudeSessionID; a resumed query's first result already includes it.
// turns: per Distil user message, where the Claude Code session stood before that turn ran (session + last transcript
// entry uuid; empty when the turn started a fresh session). A reverted turn forks Claude back to its anchor.
export type State = {
  claudeSessionID?: string
  phases?: number
  cost?: number
  turns?: Record<string, { session?: string; at?: string }>
}

/**
 * The title Claude Code itself shows for a session: the latest `/rename` (custom-title) or, failing that, its own
 * AI-generated title (ai-title). Both are lines in the session transcript; the Agent SDK does not expose ai-title.
 */
export async function readTitle(claudeSessionID: string, cwd: string) {
  const text = await Bun.file(
    path.join(
      process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"),
      "projects",
      cwd.replace(/[^a-zA-Z0-9]/g, "-"),
      `${claudeSessionID}.jsonl`,
    ),
  )
    .text()
    .catch(() => "")
  const entries = text
    .split("\n")
    .filter((line) => line.includes('"customTitle"') || line.includes('"aiTitle"'))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as { type?: string; customTitle?: unknown; aiTitle?: unknown }]
      } catch {
        return []
      }
    })
  const custom = entries.findLast((entry) => entry.type === "custom-title" && typeof entry.customTitle === "string")
  if (custom) return (custom.customTitle as string).trim()
  const ai = entries.findLast((entry) => entry.type === "ai-title" && typeof entry.aiTitle === "string")
  return ai ? (ai.aiTitle as string).trim() : ""
}

export async function readState(sessionID: string): Promise<State> {
  return Bun.file(stateFile(sessionID))
    .json()
    .catch(() => ({}))
}

export async function writeState(sessionID: string, state: State) {
  await fs.promises.mkdir(stateDir, { recursive: true })
  await Bun.write(stateFile(sessionID), JSON.stringify(state))
}

export * as ClaudeCode from "./claude"
