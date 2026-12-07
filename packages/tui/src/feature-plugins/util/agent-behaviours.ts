import { Global } from "@opencode-ai/core/global"
import { repoKey } from "@opencode-ai/core/repo-key"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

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

export const HEAT_CACHE_LIMITS = {
  maxMessages: { min: 1, max: Number.MAX_SAFE_INTEGER },
  minContext: { min: 1_000, max: 1_000_000 },
  autoAt: { min: 1_000, max: 1_000_000 },
} as const

type AgentBehaviourStore = {
  version: 1
  global: Partial<Record<AgentBehaviourKey | "codebaseMemory" | "sticky" | "smartCompact" | "smartCompress", boolean>>
  repos: Record<string, Partial<Record<AgentBehaviourKey | "codebaseMemory" | "sticky", boolean>>>
  sessions: Record<string, Partial<Record<AgentBehaviourKey, boolean>>>
  pending: Partial<Record<AgentBehaviourKey, boolean>>
  cache?: Record<string, Partial<HeatCacheConfig>>
}

const EMPTY_STORE: AgentBehaviourStore = {
  version: 1,
  global: {},
  repos: {},
  sessions: {},
  pending: {},
  cache: {},
}

function storePath(): string {
  return join(Global.Path.data, "agent-behaviours.json")
}

/** A repo-level entry wins over the global default; Ponytail is on unless explicitly disabled. */
export { repoKey }

function readStore(): AgentBehaviourStore {
  try {
    const path = storePath()
    if (!existsSync(path)) {
      return { ...EMPTY_STORE }
    }
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as AgentBehaviourStore
    if (parsed?.version !== 1) {
      return { ...EMPTY_STORE }
    }
    return {
      version: 1,
      global: parsed.global ?? {},
      repos: parsed.repos ?? {},
      sessions: parsed.sessions ?? {},
      pending: parsed.pending ?? {},
      cache: parsed.cache ?? {},
    }
  } catch {
    return { ...EMPTY_STORE }
  }
}

function writeStore(store: AgentBehaviourStore): void {
  try {
    const path = storePath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(store, null, "\t"))
  } catch {
    // Best-effort only — a failed write means the user re-enables next run.
  }
}

export function readAgentBehaviours(input: {
  worktree: string
  directory: string
  sessionID?: string
}): Record<AgentBehaviourKey, boolean> {
  const store = readStore()
  const session = input.sessionID ? (store.sessions?.[input.sessionID] ?? {}) : {}
  const pending = store.pending ?? {}
  const repo = store.repos[repoKey(input)] ?? {}
  return {
    ponytail: session.ponytail ?? pending.ponytail ?? repo.ponytail ?? store.global.ponytail ?? true,
    caveman: session.caveman ?? pending.caveman ?? repo.caveman ?? store.global.caveman ?? false,
  }
}

/** Global default set during onboarding. Legacy sticky values are preserved for existing users. */
export function readCodebaseMemoryDefault(): boolean {
  const global = readStore().global
  return global.codebaseMemory ?? global.sticky ?? false
}

/** A repo entry wins over the global default. */
export function readCodebaseMemoryEnabled(input: { worktree: string; directory: string }): boolean {
  const store = readStore()
  const repo = store.repos[repoKey(input)] ?? {}
  return repo.codebaseMemory ?? repo.sticky ?? store.global.codebaseMemory ?? store.global.sticky ?? false
}

export function setAgentBehaviour(input: {
  key: AgentBehaviourKey
  scope: AgentBehaviourScope
  workspaceRoot: string
  sessionID?: string
}): void {
  const store = readStore()
  if (input.scope === "once") {
    // Session-only: with no session yet, the next session consumes the choice.
    if (input.sessionID) {
      const session = store.sessions[input.sessionID] ?? {}
      session[input.key] = true
      store.sessions[input.sessionID] = session
    } else {
      store.pending[input.key] = true
    }
    writeStore(store)
    return
  }
  if (input.scope === "repo") {
    const repo = store.repos[input.workspaceRoot] ?? {}
    repo[input.key] = true
    store.repos[input.workspaceRoot] = repo
  } else {
    store.global[input.key] = true
  }
  writeStore(store)
}

/** Global default written by onboarding; a repo entry overrides it. */
export function setCodebaseMemoryEnabled(enabled: boolean): void {
  const store = readStore()
  store.global.codebaseMemory = enabled
  writeStore(store)
}

/** Repo-scoped toggle; every session in the repo inherits it. */
export function setRepoCodebaseMemory(enabled: boolean, input: { worktree: string; directory: string }): void {
  const store = readStore()
  const repo = store.repos[repoKey(input)] ?? {}
  repo.codebaseMemory = enabled
  store.repos[repoKey(input)] = repo
  writeStore(store)
}

/** Global toggle; smartCompact (Jev-guided summaries) is on unless explicitly disabled. */
export function readSmartCompactEnabled(): boolean {
  const global = readStore().global
  // smartCompress is the pre-rename key.
  return global.smartCompact ?? global.smartCompress ?? true
}

export function setSmartCompactEnabled(enabled: boolean): void {
  const store = readStore()
  store.global.smartCompact = enabled
  delete store.global.smartCompress
  writeStore(store)
}

export function readHeatCache(sessionID: string, repo?: string): HeatCacheConfig {
  const store = readStore()
  const cache = store.cache ?? {}
  if (sessionID && cache.__pending__) {
    cache[sessionID] = { ...cache.__pending__, ...cache[sessionID] }
    delete cache.__pending__
    store.cache = cache
    writeStore(store)
  }
  const defaults = cache[HEAT_CACHE_DEFAULT_KEY] ?? {}
  const repository = repo ? (cache[`__repo__:${repo}`] ?? {}) : {}
  const entry = sessionID ? (cache[sessionID] ?? {}) : defaults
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
}

export function setHeatCacheScoped(input: {
  sessionID: string
  repo: string
  scope: AgentBehaviourScope
  keepWarmUntilClosed: boolean
  maxMessages: number
}): void {
  const store = readStore()
  const cache = store.cache ?? {}
  const key = input.scope === "always" ? HEAT_CACHE_DEFAULT_KEY : input.scope === "repo" ? `__repo__:${input.repo}` : input.sessionID || "__pending__"
  cache[key] = { ...cache[key], enabled: true, keepWarmUntilClosed: input.keepWarmUntilClosed, maxMessages: input.maxMessages }
  if (input.scope === "always") delete cache[`__repo__:${input.repo}`]
  if (input.sessionID && key !== input.sessionID) {
    const session = cache[input.sessionID]
    if (session) cache[input.sessionID] = { openAt: session.openAt, autoAt: session.autoAt, refreshCount: session.refreshCount }
  }
  store.cache = cache
  writeStore(store)
}

export function setHeatCache(sessionID: string, patch: Partial<HeatCacheConfig>): void {
  const store = readStore()
  const cache = store.cache ?? {}
  const key = sessionID || HEAT_CACHE_DEFAULT_KEY
  cache[key] = { ...cache[key], ...patch }
  store.cache = cache
  writeStore(store)
}

/** Heartbeat so the server only heats a session while its chat is open. */
export function setSessionOpen(sessionID: string, open: boolean): void {
  if (!sessionID) return
  setHeatCache(sessionID, { openAt: open ? Date.now() : 0 })
}

/** Disabling clears the session entry, the repo entry and the global default. */
export function clearAgentBehaviour(input: {
  key: AgentBehaviourKey
  workspaceRoot: string
  sessionID?: string
}): void {
  const store = readStore()
  if (input.sessionID) {
    const session = store.sessions[input.sessionID]
    if (session) {
      delete session[input.key]
      if (Object.keys(session).length === 0) {
        delete store.sessions[input.sessionID]
      } else {
        store.sessions[input.sessionID] = session
      }
    }
  }
  delete store.pending[input.key]
  delete store.global[input.key]
  const repo = store.repos[input.workspaceRoot]
  if (repo) {
    delete repo[input.key]
    if (Object.keys(repo).length === 0) {
      delete store.repos[input.workspaceRoot]
    } else {
      store.repos[input.workspaceRoot] = repo
    }
  }
  if (input.key === "ponytail") store.global.ponytail = false
  writeStore(store)
}
