/**
 * Token Killer (rtk) integration.
 *
 * rtk (github.com/rtk-ai/rtk, Apache-2.0) is a single-binary CLI proxy that
 * rewrites common dev commands (`git status` → `rtk git status`, …) and
 * filters their output — grouping, deduplication, failures-only test
 * summaries — cutting the output the agent reads by 60–90%.
 *
 * Binary resolution order:
 *   1. DISTILCODE_RTK_BINARY explicit override (must exist)
 *   2. RTK alongside the packaged executable (or in vendor/rtk for source runs)
 *   3. ~/.distilcode/bin/rtk(.exe), including ~/.distilcode/bin/rtk-<hash>/rtk(.exe)
 *   4. `rtk` on the PATH
 *
 * Every failure path (binary missing, rewrite spawn error/timeout, no rtk
 * equivalent for the command) falls back to executing the original command
 * untouched, which keeps the output truncation as the backstop. Output only
 * ever gets smaller, never wrong.
 */

import { spawn } from "node:child_process"
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** Cap on how long we wait for `rtk rewrite` before falling back. */
const RTK_REWRITE_TIMEOUT_MS = 3_000
/** Cap on rewrite stdout; real rewrites are tiny, this is paranoia. */
const RTK_REWRITE_MAX_STDOUT_CHARS = 8_192
/** Cap on how long we wait for `rtk gain` savings polling. */
const RTK_GAIN_TIMEOUT_MS = 3_000
/** Cap on gain stdout; the JSON document is small, this is paranoia. */
const RTK_GAIN_MAX_STDOUT_CHARS = 65_536

export interface RtkBinaryResolution {
  /** Absolute path to the rtk binary, or null when the Token Killer is off. */
  path: string | null
  /** Where the binary came from (for diagnostics). */
  source: "env" | "package" | "vendor" | "home" | "path" | "disabled" | "unavailable"
}

export function isTokenKillerDisabled(): boolean {
  return process.env.DISTILCODE_NO_TOKEN_KILLER === "1"
}

function explicitRtkBinaryPath(): string | null {
  const explicit = process.env.DISTILCODE_RTK_BINARY
  const trimmed = explicit?.trim()
  return trimmed ? trimmed : null
}

function homeRtkPath(): string | null {
  const binaryName = process.platform === "win32" ? "rtk.exe" : "rtk"
  const binDir = join(homedir(), ".distilcode", "bin")
  const flat = join(binDir, binaryName)
  if (existsSync(flat)) return flat
  // Also accept binaries extracted by older DistilCode builds.
  try {
    for (const entry of readdirSync(binDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("rtk-")) continue
      const candidate = join(binDir, entry.name, binaryName)
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // bin dir unreadable — fall through to null.
  }
  return null
}

function bundledRtkPath(): RtkBinaryResolution | null {
  const binary = process.platform === "win32" ? "rtk.exe" : "rtk"
  const packaged = join(import.meta.dir, binary)
  // In compiled builds import.meta.dir is in bunfs; the executable lives in the package's bin directory.
  if (existsSync(packaged)) return { path: packaged, source: "package" }
  if (import.meta.dir.includes("bunfs") || import.meta.dir.includes("~BUN")) {
    // Installers expose the CLI through a ~/.local/bin symlink; rtk sits beside the real executable.
    for (const executable of new Set([process.execPath, realExecPath()])) {
      const sibling = join(resolve(executable, ".."), binary)
      if (existsSync(sibling)) return { path: sibling, source: "package" }
    }
  }
  const arch = process.arch === "x64" ? "x86_64" : "aarch64"
  const target = process.platform === "win32"
    ? arch === "x86_64" ? "x86_64-pc-windows-msvc" : null
    : process.platform === "darwin" ? `${arch}-apple-darwin`
    : process.platform === "linux" ? arch === "x86_64" ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-gnu"
    : null
  if (!target) return null
  const vendor = resolve(import.meta.dir, "../../vendor/rtk", target, binary)
  return existsSync(vendor) ? { path: vendor, source: "vendor" } : null
}

function realExecPath(): string {
  try {
    return realpathSync(process.execPath)
  } catch {
    return process.execPath
  }
}

async function resolveRtkBinaryOnce(): Promise<RtkBinaryResolution> {
  if (isTokenKillerDisabled()) {
    return { path: null, source: "disabled" }
  }

  const explicit = explicitRtkBinaryPath()
  if (explicit) {
    return existsSync(explicit)
      ? { path: explicit, source: "env" }
      : { path: null, source: "unavailable" }
  }

  const bundled = bundledRtkPath()
  if (bundled) return bundled

  const home = homeRtkPath()
  if (home) {
    return { path: home, source: "home" }
  }

  if (typeof Bun !== "undefined") {
    const onPath = Bun.which("rtk")
    if (onPath) {
      return { path: onPath, source: "path" }
    }
  }

  return { path: null, source: "unavailable" }
}

let resolutionPromise: Promise<RtkBinaryResolution> | null = null

/** Resolve the rtk binary (memoized). Null path ⇒ Token Killer disabled. */
export function resolveRtkBinary(): Promise<RtkBinaryResolution> {
  resolutionPromise ??= resolveRtkBinaryOnce()
  return resolutionPromise
}

/** @internal Test hook: forget memoized resolution state. */
export function resetTokenKillerResolution(): void {
  resolutionPromise = null
}

/**
 * Rewrite the leading `rtk` invocation(s) of a rewritten command into the
 * absolute binary path, since the extracted binary is not on PATH. rtk can
 * rewrite compound commands (`git add -A && git status`), so every segment
 * start is handled: start of string and after `&&`, `||`, `;`, `|`.
 *
 * The syntax depends on the shell that executes the command, not the OS:
 * PowerShell treats a quoted string in statement position as a literal, so
 * the call operator `&` is required. POSIX shells (including Git Bash on
 * Windows) and cmd.exe invoke a quoted path directly, and `&` would be a
 * syntax error there. Git Bash also gets forward slashes so backslashes are
 * never read as escapes.
 */
export type RtkShellKind = "powershell" | "posix" | "cmd"

export function qualifyRtkInvocations(
  rewritten: string,
  rtkPath: string,
  shell: RtkShellKind = process.platform === "win32" ? "powershell" : "posix",
): string {
  const callOperator = shell === "powershell" ? "& " : ""
  const binary = shell === "posix" ? rtkPath.replaceAll("\\", "/") : rtkPath
  return rewritten.replace(
    /(^|[;&|]\s*)rtk(?=\s|$)/g,
    (_match, prefix: string) => `${prefix}${callOperator}"${binary}"`,
  )
}

function rewriteViaRtk(rtkPath: string, command: string, cwd: string): Promise<string | null> {
  return new Promise((finish) => {
    let settled = false
    let stdout = ""
    let child: ReturnType<typeof spawn> | undefined
    const timer = setTimeout(() => {
      child?.kill()
    }, RTK_REWRITE_TIMEOUT_MS)
    const complete = (result: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish(result)
    }

    try {
      child = spawn(rtkPath, ["rewrite", command], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      })
    } catch {
      complete(null)
      return
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8")
      if (stdout.length > RTK_REWRITE_MAX_STDOUT_CHARS) {
        child?.kill()
      }
    })
    child.on("error", () => complete(null))
    child.on("close", (code) => {
      // rtk exits 1 with no output when a command has no rtk equivalent
      // (passthrough), and 3 with the rewritten command on stdout.
      const rewritten = stdout.trim()
      if (code === 1 || rewritten.length === 0) {
        complete(null)
        return
      }
      complete(rewritten)
    })
  })
}

/**
 * Read rtk's cumulative project-scoped saved-token counter via
 * `rtk gain --project --format json` (`summary.total_saved`). rtk tracks
 * raw-vs-filtered tokens in its own database and only exposes them
 * cumulatively, so savings are measured by diffing against a high-water
 * mark. Null on any failure.
 */
function readRtkSavedTokens(rtkPath: string, cwd: string): Promise<number | null> {
  return new Promise((finish) => {
    let settled = false
    let stdout = ""
    let child: ReturnType<typeof spawn> | undefined
    const timer = setTimeout(() => {
      child?.kill()
    }, RTK_GAIN_TIMEOUT_MS)
    const complete = (result: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish(result)
    }

    try {
      child = spawn(rtkPath, ["gain", "--project", "--format", "json"], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      })
    } catch {
      complete(null)
      return
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8")
      if (stdout.length > RTK_GAIN_MAX_STDOUT_CHARS) {
        child?.kill()
      }
    })
    child.on("error", () => complete(null))
    child.on("close", (code) => {
      if (code !== 0) {
        complete(null)
        return
      }
      try {
        const parsed = JSON.parse(stdout) as {
          summary?: { total_saved?: unknown }
        }
        const totalSaved = parsed.summary?.total_saved
        if (
          typeof totalSaved === "number" &&
          Number.isFinite(totalSaved) &&
          totalSaved >= 0
        ) {
          complete(Math.trunc(totalSaved))
          return
        }
      } catch {
        // Fall through to null below.
      }
      complete(null)
    })
  })
}

/**
 * rtk's `gain --project` counter is scoped to the exact working directory, so
 * the high-water mark must be keyed the same way. A single global mark let a
 * command in one directory be credited the entire lifetime savings of another
 * directory's counter.
 */
const savedTokensHighWater = new Map<string, number>()

export interface ShapedCommand {
  /** Command to execute; identical to the input when no rewrite applies. */
  command: string
  /** Absolute rtk path when the command runs through rtk, else null. */
  rtkPath: string | null
}

/**
 * Shape a shell command for the Token Killer: when rtk is available and has
 * an output-compressing equivalent, the rewritten invocation is returned.
 * Never throws; any failure passes the original command through.
 */
/**
 * PowerShell built-in aliases that shadow Unix tool names. `rtk ls` execs an
 * `ls` binary, which usually does not exist on Windows, so the command would
 * fail where the unwrapped alias works. `cat` is safe: rtk rewrites it to its
 * own `rtk read`.
 */
const POWERSHELL_ALIASES = new Set([
  "ls", "dir", "cat", "type", "cp", "copy", "mv", "move", "rm", "del", "rmdir", "pwd", "echo",
  "sort", "diff", "sleep", "kill", "ps", "curl", "wget", "where", "tee", "cd", "man", "gc", "gci", "sls",
])

/** Aliases rtk implements itself, so no same-named binary is needed. */
const RTK_NATIVE = new Set(["diff"])

/**
 * True when any segment of the rewritten command makes rtk exec a PowerShell
 * alias name that has no real binary on PATH (`ls`, `ps` on stock Windows).
 * Aliases backed by a binary (`curl` → curl.exe, Git's ls.exe) still run through rtk.
 */
export function wrapsPowerShellAlias(rewritten: string, which: (name: string) => string | null = Bun.which): boolean {
  return [...rewritten.matchAll(/(?:^|[;&|]\s*)rtk\s+(\S+)/g)].some((match) => {
    const name = match[1].toLowerCase()
    return POWERSHELL_ALIASES.has(name) && !RTK_NATIVE.has(name) && !which(name)
  })
}

export async function shapeCommand(command: string, cwd: string, shell?: RtkShellKind): Promise<ShapedCommand> {
  try {
    const { path: rtkPath } = await resolveRtkBinary()
    if (!rtkPath) return { command, rtkPath: null }
    const rewritten = await rewriteViaRtk(rtkPath, command, cwd)
    if (!rewritten) return { command, rtkPath: null }
    if (shell === "powershell" && wrapsPowerShellAlias(rewritten)) return { command, rtkPath: null }
    const qualified = qualifyRtkInvocations(rewritten, rtkPath, shell)
    if (qualified === command) return { command, rtkPath: null }
    return { command: qualified, rtkPath }
  } catch {
    return { command, rtkPath: null }
  }
}

/**
 * Report the tokens rtk filtered out since the previous invocation.
 * Establishes the high-water baseline before the first delta so
 * pre-existing rtk history is never credited. 0 on any failure.
 */
export async function collectSavings(rtkPath: string, cwd: string): Promise<number> {
  try {
    const current = await readRtkSavedTokens(rtkPath, cwd)
    if (current === null) return 0
    return savingsDelta(resolve(cwd), current)
  } catch {
    return 0
  }
}

/**
 * Advance one directory's high-water mark and return the growth since the last
 * reading. The first reading only establishes the baseline. A lower reading is
 * ignored rather than adopted: a transient low/empty rtk report would otherwise
 * drop the mark and credit the directory's entire lifetime total on the next call.
 */
export function savingsDelta(key: string, current: number): number {
  const previous = savedTokensHighWater.get(key)
  if (previous === undefined) {
    savedTokensHighWater.set(key, current)
    return 0
  }
  if (current <= previous) return 0
  savedTokensHighWater.set(key, current)
  return current - previous
}

/**
 * Baseline hook: capture rtk's cumulative counter before the first rewritten
 * command runs so pre-existing history is not credited to this session.
 */
export async function primeSavingsBaseline(rtkPath: string, cwd: string): Promise<void> {
  const key = resolve(cwd)
  if (savedTokensHighWater.has(key)) return
  try {
    const baseline = await readRtkSavedTokens(rtkPath, cwd)
    if (baseline !== null) savedTokensHighWater.set(key, baseline)
  } catch {
    // Best-effort.
  }
}
