export * as CodebaseMemory from "./codebase-memory"

import fs from "fs"
import path from "path"
import { Global } from "./global"
import { Flag } from "./flag/flag"

export type Content = {
  repositoryOverview: string
  moduleSummaries: string
  featureMapping: string
  commandRecipes: string
}

export type Status = "creating" | "updating" | "ready" | "error"

export type Feature = {
  name: string
  description: string
  entrypoints: string[]
  files: string[]
  symbols: string[]
  notes: string[]
}

export type Entry = {
  root?: string
  features?: Record<string, Feature>
  status: Status
  updatedAt?: number
  content?: Content
}

type Store = {
  version: 1
  repos: Record<string, Entry>
}

function file() {
  return Flag.OPENCODE_CODEBASE_MEMORY_PATH ?? path.join(Global.Path.data, "codebase-memory.json")
}

function readStore(): Store {
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), "utf8")) as Store
    if (parsed?.version !== 1 || !parsed.repos) throw new Error("Invalid codebase memory store")
    return parsed
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, repos: {} }
    throw error
  }
}

function writeStore(store: Store) {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  const temporary = `${file()}.${process.pid}.${crypto.randomUUID()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(store, null, 2) + "\n")
  fs.renameSync(temporary, file())
}

export function read(repo: string): Entry | undefined {
  return readStore().repos[repo]
}

export function write(repo: string, entry: Entry): void {
  const store = readStore()
  store.repos[repo] = entry
  writeStore(store)
}

export function markGenerating(repo: string, updating: boolean): void {
  const previous = read(repo)
  write(repo, { ...previous, status: updating ? "updating" : "creating" })
}

export function markReady(repo: string, content?: Content): void {
  const previous = read(repo)
  write(repo, { ...previous, status: "ready", updatedAt: Date.now(), content: content ?? previous?.content })
}

export function markError(repo: string): void {
  const previous = read(repo)
  write(repo, { ...previous, status: "error" })
}

export function initialize(repo: string, root: string) {
  const previous = read(repo)
  if (previous?.root) return { ...previous, root: previous.root }
  const entry = { ...previous, root: fs.realpathSync(root), features: previous?.features ?? {}, status: previous?.status ?? "creating" }
  write(repo, entry)
  return entry
}

export function normalizeName(name: string): string {
  const normalized = name.trim().replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
  if (!normalized) throw new Error("Feature name must be non-empty")
  return normalized
}

export function repoOverview(repo: string, overview: string): void {
  if (!overview.trim()) throw new Error("Repository overview must be non-empty")
  const entry = requireMemory(repo)
  write(repo, { ...entry, updatedAt: Date.now(), content: { moduleSummaries: "", featureMapping: "", commandRecipes: "", ...entry.content, repositoryOverview: overview.trim() } })
}

export function addFeature(repo: string, cwd: string, feature: Feature): Feature {
  const entry = requireMemory(repo)
  const name = normalizeName(feature.name)
  if (Object.hasOwn(entry.features ?? {}, name)) throw new Error(`Feature already exists: ${name}`)
  if (!feature.description.trim()) throw new Error("Feature description must be non-empty")
  const canonical = { ...feature, name, ...canonicalPaths(entry.root, cwd, feature) }
  write(repo, { ...entry, updatedAt: Date.now(), features: { ...entry.features, [name]: canonical } })
  return getFeature(repo, cwd, name)
}

export function modifyFeature(repo: string, cwd: string, update: Pick<Feature, "name"> & Partial<Omit<Feature, "name">>): Feature {
  const entry = requireMemory(repo)
  const name = normalizeName(update.name)
  const previous = Object.hasOwn(entry.features ?? {}, name) ? entry.features?.[name] : undefined
  if (!previous) throw new Error(`Feature does not exist: ${name}`)
  if (update.description !== undefined && !update.description.trim()) throw new Error("Feature description must be non-empty")
  const supplied = Object.fromEntries(Object.entries(update).filter((item) => item[1] !== undefined))
  const feature = { ...previous, ...supplied, name, ...canonicalPaths(entry.root, cwd, update) }
  write(repo, { ...entry, updatedAt: Date.now(), features: { ...entry.features, [name]: feature } })
  return getFeature(repo, cwd, name)
}

export function removeFeature(repo: string, name: string): { name: string; removed: boolean } {
  const entry = requireMemory(repo)
  const canonical = normalizeName(name)
  if (!Object.hasOwn(entry.features ?? {}, canonical)) return { name: canonical, removed: false }
  write(repo, { ...entry, updatedAt: Date.now(), features: Object.fromEntries(Object.entries(entry.features ?? {}).filter((item) => item[0] !== canonical)) })
  return { name: canonical, removed: true }
}

export function getFeature(repo: string, cwd: string, name: string): Feature {
  const entry = requireMemory(repo)
  const canonical = normalizeName(name)
  const feature = Object.hasOwn(entry.features ?? {}, canonical) ? entry.features?.[canonical] : undefined
  if (!feature) throw new Error(`Feature does not exist: ${canonical}`)
  const translate = (value: string) => {
    const absolute = path.resolve(entry.root, value)
    requireInside(entry.root, absolute)
    return path.relative(cwd, absolute)
  }
  return { ...feature, files: feature.files.map(translate), entrypoints: feature.entrypoints.map(translate) }
}

export function listFeatures(repo: string): Pick<Feature, "name" | "description">[] {
  return Object.values(read(repo)?.features ?? {}).map((feature) => ({ name: feature.name, description: feature.description })).sort((a, b) => a.name.localeCompare(b.name))
}

function requireMemory(repo: string) {
  const entry = read(repo)
  if (!entry?.root) throw new Error("Codebase memory has not been initialized")
  return { ...entry, root: entry.root }
}

function requireInside(root: string, absolute: string) {
  const relative = path.relative(root, absolute)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Feature path is outside the repository: ${absolute}`)
}

function canonicalPaths(root: string, cwd: string, feature: Partial<Feature>) {
  const canonical = (value: string) => {
    if (!value.trim() || value.includes("\0") || path.isAbsolute(value) || path.win32.isAbsolute(value)) throw new Error(`Feature path must be relative: ${value}`)
    const absolute = path.resolve(cwd, value)
    requireInside(root, absolute)
    // Verify the file and its real target, so symlinks cannot escape the memory root.
    requireInside(root, fs.realpathSync(absolute))
    if (!fs.statSync(absolute).isFile()) throw new Error(`Feature path must refer to a file: ${value}`)
    return path.relative(root, absolute).split(path.sep).join("/")
  }
  return {
    ...(feature.files !== undefined ? { files: feature.files.map(canonical) } : {}),
    ...(feature.entrypoints !== undefined ? { entrypoints: feature.entrypoints.map(canonical) } : {}),
  }
}
