export * as RepoKey from "./repo-key"

import fs from "fs"
import path from "path"

/**
 * Store key for a project. Non-git projects report worktree "/" so the working
 * directory is used instead. Shared by the server and the TUI so both resolve the
 * same entry, and canonicalized (absolute + symlinks resolved) so the same physical
 * directory always maps to the same key.
 */
export function repoKey(input: { worktree: string; directory: string }): string {
  return input.worktree === "/" ? canonical(input.directory) : input.worktree
}

/** The key only once the project path has synced; undefined while worktree or directory is empty. */
export function readyRepoKey(input: { worktree: string; directory: string }): string | undefined {
  if (!input.worktree || !input.directory) return undefined
  return repoKey(input)
}

/** Mirrors FSUtil.resolve without pulling the Effect filesystem stack into the TUI. */
function canonical(directory: string): string {
  const resolved = path.resolve(windowsPath(directory))
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function windowsPath(p: string): string {
  if (process.platform !== "win32") return p
  return p
    .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
    .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
}
