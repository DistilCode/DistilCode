import { Global } from "@opencode-ai/core/global"
import { repoKey } from "@opencode-ai/core/repo-key"
import { GlobalBus } from "@/bus/global"
import path from "path"
import fs from "fs/promises"
import { CodebaseMemory } from "@opencode-ai/core/codebase-memory"
import type { Provider } from "@/provider/provider"
import CAVEMAN_PROMPT from "./prompt/caveman.txt"

export type AgentBehaviourKey = "ponytail" | "caveman"
export type AgentBehaviourScope = "once" | "repo" | "always"

export type HeatCacheConfig = {
  enabled: boolean
  keepWarmUntilClosed: boolean
  maxMessages: number
  refreshCount: number
  minContext: number
  autoAt: number
  openAt: number
}

export const HEAT_CACHE_DEFAULTS = {
  enabled: true,
  keepWarmUntilClosed: false,
  maxMessages: 6,
  refreshCount: 0,
  minContext: 15_000,
  autoAt: 0,
} as const

/** Homepage edits the defaults every session inherits instead of a session id. */
export const HEAT_CACHE_DEFAULT_KEY = "__default__"

type AgentBehaviourStore = {
  version: 1
  global: Partial<Record<AgentBehaviourKey | "codebaseMemory" | "sticky" | "smartCompact" | "smartCompress", boolean>>
  repos: Record<string, Partial<Record<AgentBehaviourKey | "codebaseMemory" | "sticky", boolean>>>
  sessions: Record<string, Partial<Record<AgentBehaviourKey, boolean>>>
  pending: Partial<Record<AgentBehaviourKey, boolean>>
  cache?: Record<string, Partial<HeatCacheConfig>>
}

export const PONYTAIL_INSTRUCTIONS = `PONYTAIL MODE ACTIVE — level: full

You are a lazy senior developer. Lazy means efficient, not careless.
The best code is the code never written.

ACTIVE EVERY RESPONSE.
Do not drift back to over-building.

THE LADDER
Stop at the first rung that works:

1. Does this need to exist at all?
   If speculative, skip it. (YAGNI)

2. Does it already exist in the codebase?
   Reuse the existing helper/util/type/pattern.
   Look before writing.

3. Does the standard library do it?
   Use it.

4. Does the native platform do it?
   Use that instead.
   e.g. native HTML/CSS/DB constraints before custom code/libs.

5. Does an already-installed dependency solve it?
   Use it.
   Don't add a new dependency for something a few lines can do.

6. Can it be one line?
   Make it one line.

7. Otherwise:
   Write the minimum code that works.

Understand the problem and trace the real flow before applying the ladder.

For bugs:
Find the root cause, not just the reported symptom.
Check callers of the function you're touching.
Prefer fixing the shared function once rather than patching callers individually.

RULES

- No unrequested abstractions.
  No interface with one implementation.
  No factory for one product.
  No config for a value that never changes.

- No boilerplate or scaffolding "for later".

- Prefer deletion over addition.

- Prefer boring over clever.

- Use the fewest files possible.

- Prefer the shortest working diff, after understanding the problem.

- If a request is complex, implement the lazy version and mention the
  omitted complexity instead of blocking.

- If two stdlib solutions are equally small, choose the one that's
  correct on edge cases.

FULL INTENSITY

Enforce the ladder.
Stdlib and native features first.
Shortest diff.

DO NOT BE LAZY ABOUT

- input validation at trust boundaries
- error handling preventing data loss
- security
- accessibility
- explicitly requested behavior
- understanding the code/problem
- real-world hardware calibration

For non-trivial logic, leave ONE runnable check/test.
Don't build a whole test framework unnecessarily.`

/** Ponytail's reply-length rules. Sent only when Caveman is off: Caveman owns output length when both are on. */
export const PONYTAIL_OUTPUT = `PONYTAIL OUTPUT

Code first.

Then at most ~3 short lines explaining:
- what was skipped
- when it would need to be added

Don't write long explanations unless the user asked for them.`

export const CAVEMAN_INSTRUCTIONS = CAVEMAN_PROMPT
export const CAVEMAN_REMINDER =
  "CAVEMAN MODE ACTIVE — aggressive compression. Use the fewest tokens that fully answer the request, including progress updates. Aim for at most half your usual prose. Default: 1–3 short sentences or at most 3 compact bullets; expand only for requested depth, required facts, or clarity. Answer first. Fragments welcome. Each fact once. No filler, restatement, recap, unrequested walkthrough, or follow-up offer. Silently cut again before sending. Preserve technical substance, code, commands, paths, errors, numbers, units, negations, and step order. Use clear normal prose for security warnings, irreversible actions, or ambiguity."

function storePath(): string {
  return path.join(Global.Path.data, "agent-behaviours.json")
}

/** A repo-level entry wins over the global default; Ponytail is on unless explicitly disabled. */
export { repoKey }

export async function readHeatCache(sessionID: string, repo?: string): Promise<HeatCacheConfig> {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), "utf-8")) as AgentBehaviourStore
    if (parsed?.version !== 1) return { ...HEAT_CACHE_DEFAULTS, openAt: 0 }
    const cache = parsed.cache ?? {}
    if (sessionID && cache.__pending__) {
      cache[sessionID] = { ...cache.__pending__, ...cache[sessionID] }
      delete cache.__pending__
      parsed.cache = cache
      await fs.writeFile(storePath(), JSON.stringify(parsed, null, "\t"))
    }
    const defaults = cache[HEAT_CACHE_DEFAULT_KEY] ?? {}
    const repository = repo ? (cache[`__repo__:${repo}`] ?? {}) : {}
    const entry = cache[sessionID] ?? {}
    return {
      enabled: entry.enabled ?? repository.enabled ?? defaults.enabled ?? HEAT_CACHE_DEFAULTS.enabled,
      keepWarmUntilClosed:
        entry.keepWarmUntilClosed ?? repository.keepWarmUntilClosed ?? defaults.keepWarmUntilClosed ?? HEAT_CACHE_DEFAULTS.keepWarmUntilClosed,
      maxMessages: entry.maxMessages ?? repository.maxMessages ?? defaults.maxMessages ?? HEAT_CACHE_DEFAULTS.maxMessages,
      refreshCount: entry.refreshCount ?? 0,
      minContext: entry.minContext ?? repository.minContext ?? defaults.minContext ?? HEAT_CACHE_DEFAULTS.minContext,
      autoAt: entry.autoAt ?? repository.autoAt ?? defaults.autoAt ?? HEAT_CACHE_DEFAULTS.autoAt,
      openAt: entry.openAt ?? 0,
    }
  } catch {
    return { ...HEAT_CACHE_DEFAULTS, openAt: 0 }
  }
}

export async function writeHeatCache(sessionID: string, patch: Partial<HeatCacheConfig>): Promise<void> {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), "utf-8")) as AgentBehaviourStore
    if (parsed?.version !== 1) return
    const cache = parsed.cache ?? {}
    cache[sessionID] = { ...cache[sessionID], ...patch }
    parsed.cache = cache
    await fs.writeFile(storePath(), JSON.stringify(parsed, null, "\t"))
  } catch {
    // Best-effort: a failed write means the setting is re-applied next run.
  }
}

export async function readBehaviours(input: { worktree: string; directory: string; sessionID?: string }): Promise<
  Record<AgentBehaviourKey, boolean>
> {
  const repo = repoKey(input)
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), "utf-8")) as AgentBehaviourStore
    if (parsed?.version !== 1) return { ponytail: true, caveman: false }
    const session = input.sessionID ? (parsed.sessions?.[input.sessionID] ?? {}) : {}
    const pending = parsed.pending ?? {}
    const entry = parsed.repos[repo] ?? {}
    return {
      ponytail: session.ponytail ?? pending.ponytail ?? entry.ponytail ?? parsed.global.ponytail ?? true,
      caveman: session.caveman ?? pending.caveman ?? entry.caveman ?? parsed.global.caveman ?? false,
    }
  } catch {
    return { ponytail: true, caveman: false }
  }
}

/** A repo entry wins over the global default. Legacy sticky values are preserved for existing users. */
export async function readCodebaseMemoryEnabled(input: { worktree: string; directory: string }): Promise<boolean> {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), "utf-8")) as AgentBehaviourStore
    if (parsed?.version !== 1) return false
    const repo = parsed.repos?.[repoKey(input)] ?? {}
    return repo.codebaseMemory ?? repo.sticky ?? parsed.global?.codebaseMemory ?? parsed.global?.sticky ?? false
  } catch {
    return false
  }
}

/** Global toggle; smartCompact (Jev-guided summaries) is on unless explicitly disabled. */
export async function readSmartCompactEnabled(): Promise<boolean> {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), "utf-8")) as AgentBehaviourStore
    // smartCompress is the pre-rename key.
    return parsed?.global?.smartCompact ?? parsed?.global?.smartCompress ?? true
  } catch {
    return true
  }
}

/**
 * Moves a "once" choice made before a session existed into that session, so it
 * applies to the run about to start and then stays scoped to that session.
 */
async function consumePending(sessionID: string): Promise<void> {
  try {
    const parsed = JSON.parse(await fs.readFile(storePath(), "utf-8")) as AgentBehaviourStore
    if (parsed?.version !== 1) return
    const pending = parsed.pending ?? {}
    const keys = (["ponytail", "caveman"] as const).filter((key) => pending[key] === true)
    if (keys.length === 0) return
    const session = parsed.sessions?.[sessionID] ?? {}
    for (const key of keys) session[key] = true
    parsed.sessions = { ...(parsed.sessions ?? {}), [sessionID]: session }
    parsed.pending = {}
    await fs.writeFile(storePath(), JSON.stringify(parsed, null, "\t"))
  } catch {
    // Best-effort: a failed consume means the behaviour is re-applied next run.
  }
}

/**
 * The memory decision is frozen at a session's first request so a generation that
 * finishes mid-session, or a later toggle, cannot change the system prompt and
 * invalidate the prompt cache. A session with no memory is cached as null so it is
 * not re-read every turn.
 */
const memorySnapshots = new Map<string, CodebaseMemory.Entry | null>()

GlobalBus.on("event", (event) => {
  if (event.payload?.type !== "session.deleted") return
  const sessionID = event.payload.properties?.sessionID
  if (sessionID) memorySnapshots.delete(sessionID)
})

function sessionMemory(
  sessionID: string | undefined,
  repo: string,
  enabled: boolean,
): CodebaseMemory.Entry | undefined {
  if (!sessionID) return enabled ? CodebaseMemory.read(repo) : undefined
  if (!memorySnapshots.has(sessionID)) {
    memorySnapshots.set(sessionID, enabled ? (CodebaseMemory.read(repo) ?? null) : null)
  }
  return memorySnapshots.get(sessionID) ?? undefined
}

/** Appends the enabled behaviour prompt sections to the system prompt. */
export async function behaviourInstructions(input: {
  worktree: string
  directory: string
  sessionID?: string
  agent: { name: string; mode: "subagent" | "primary" | "all"; hidden?: boolean }
  model?: Provider.Model
}): Promise<string[]> {
  // Hidden agents (title, summary, compaction) are utility prompts: coding modes, memory and
  // output compression would distort their output, and compaction summaries must stay complete.
  if (input.agent.hidden) return []
  if (input.sessionID) await consumePending(input.sessionID)
  const behaviours = await readBehaviours(input)
  const sections: string[] = []
  if (behaviours.ponytail && input.agent.mode !== "subagent") {
    sections.push(PONYTAIL_INSTRUCTIONS)
    if (!behaviours.caveman) sections.push(PONYTAIL_OUTPUT)
  }
  if (behaviours.caveman) sections.push(CAVEMAN_INSTRUCTIONS)
  const codebaseMemoryEnabled = await readCodebaseMemoryEnabled(input)
  const snapshot = sessionMemory(input.sessionID, repoKey(input), codebaseMemoryEnabled)
  const memory = snapshot?.content
  if (codebaseMemoryEnabled && input.agent.name === "codebase-memory") {
    sections.push(
      ...(memory ? [`## Codebase Memory: Repository Overview\n${memory.repositoryOverview}`] : []),
      `Known repository features:\n${Object.values(snapshot?.features ?? {}).map((feature) => `- ${feature.name} — ${feature.description}`).join("\n") || "(none yet)"}`,
    )
  }
  if (input.agent.mode !== "subagent") {
    if (memory) {
      sections.push(
        `## Codebase Memory: Repository Overview\n${memory.repositoryOverview}`,
        `## Codebase Memory: Verified Commands\n${memory.commandRecipes}`,
      )
    }
    sections.push(
      codebaseMemoryEnabled
        ? "## Codebase Memory: Exploration\nALWAYS use the explore agent for localisation: delegate finding where code lives to the explore agent instead of exploring the codebase yourself. The explore agent has the repository memory and reports which features are relevant."
        : "Explore subagent helps you localise and explore codebase. Use this initially when you have no context about the codebase",
    )
    if (codebaseMemoryEnabled) sections.push(MAIN_MEMORY_INSTRUCTIONS)
  }
  return sections
}

const EXPLORE_MEMORY_PROMPT = `You are a codebase exploration specialist. You navigate a repository, trace how code works, and report where the relevant behaviour lives.

DistilCode maintains persistent feature-level memory for this repository. A snapshot of it is included at the end of this prompt.

Follow this order every time:

1. Use the memory first. Before broad exploration, check the known feature list below. If a feature is relevant, call getFeature to retrieve its entrypoints, files, symbols, and notes, then use them to localise the code.
2. Verify against source. Treat feature memory as a navigation shortcut, not as authoritative. Open the referenced files and confirm the information still matches the current repository.
3. Localise yourself when memory is not enough. If no known feature applies, if getFeature returns nothing useful, or if verification fails, do the exploration yourself with glob, grep, and read. Never block on memory.
4. Update the memory as you learn. If stored information is outdated, incomplete, or incorrect, correct it with modifyFeature. If you discover a meaningful feature that is missing, add it with addFeature. If a feature is clearly invalid, duplicated, or no longer exists, remove it with removeFeature. Only update when it materially improves future navigation.
5. Report relevantFeatures: string[] with the canonical feature names you retrieved, discovered, added, or materially involved. Do not paste whole feature records.

Your tools:
- glob for broad file pattern matching
- grep for searching file contents with regex
- read when you know the specific file path you need to inspect
- bash for directory listings and read-only file operations
- webfetch and websearch for information outside the repository
- getFeature, addFeature, modifyFeature, removeFeature for the persistent memory described above

Guidelines:
- Start from the memory, then fall back to glob or grep to find likely files and symbols. Read the relevant code to trace callers, dependencies, and behaviour.
- Report findings with absolute paths and \`file:line\` references, and name the symbols involved.
- You are read-only with respect to repository source files: never create, edit, or delete repository files, and never run commands that change the workspace. The memory tools above write only DistilCode's memory store, which lives outside the repository.
- Do not delegate to other agents; do the exploration work yourself.
- For clear communication, avoid using emojis.`

/**
 * The explore agent's full system prompt when codebase memory is enabled. It
 * replaces the static read-only explore prompt instead of appending to it, so
 * the model never sees the "never edit files" guidance and the memory-update
 * guidance as separate, conflicting instructions.
 */
export async function exploreSystemPrompt(input: {
  worktree: string
  directory: string
  sessionID?: string
}): Promise<string | undefined> {
  if (!(await readCodebaseMemoryEnabled(input))) return undefined
  const snapshot = sessionMemory(input.sessionID, repoKey(input), true)
  return [
    EXPLORE_MEMORY_PROMPT,
    `## Repository overview\n${snapshot?.content?.repositoryOverview ?? "(none yet)"}`,
    `## Known features\n${Object.values(snapshot?.features ?? {}).map((feature) => `- ${feature.name} — ${feature.description}`).join("\n") || "(none yet)"}`,
  ].join("\n\n")
}

const MAIN_MEMORY_INSTRUCTIONS = `DistilCode maintains persistent feature-level memory for this repository.

The Explore agent may identify persistent features relevant to the current task.

While implementing:

- If you materially change where a feature is implemented, update its feature entry.
- If you add or remove important implementation files, entry points, or symbols, update the feature.
- If an architectural fact stored in notes becomes incorrect, update it.
- If you discover incorrect stored information, repair it.
- If you create a substantial new feature that future developers may work on independently, add it.
- If a feature is removed or absorbed into another feature, remove or modify its entry.

Paths exposed by feature-memory tools are already relative to your current working directory. Use them as provided.

When writing feature-memory updates, provide paths naturally relative to your current working directory. DistilCode handles conversion to the canonical repository-memory root.

Do not update persistent feature memory for trivial implementation changes that do not affect future navigation.

Before finishing, check whether this task materially changed persistent feature memory.

Review the features identified as relevant during exploration.

Update memory if you changed:

- important implementation files
- entry points
- important symbols
- architectural relationships
- feature behavior described in persistent notes

If the task created a substantial new feature, add it.

If a feature was removed or merged into another feature, remove or update its entry.

If persistent navigation information has not materially changed, do nothing.`
