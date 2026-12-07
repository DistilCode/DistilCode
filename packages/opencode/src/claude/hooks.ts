// In-process Claude Agent SDK hooks that give Claude Code's shell tools the same token savings as Distil's own
// shell tool: rtk rewrites the command before it runs (PreToolUse), headroom compresses what it printed (PostToolUse).
// Grep/Glob results get Distil's compact search format (PostToolUse).
import fs from "fs"
import { randomBytes } from "crypto"
import type { HookCallbackMatcher, HookEvent, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk"
import { collectSavings, isTokenKillerDisabled, primeSavingsBaseline, shapeCommand } from "@/tool/token-killer"
import { Headroom } from "@/tool/headroom"
import { Truncate } from "@/tool/truncate"
import {
  computeGlobSavings,
  computeGrepSavings,
  estimateTokensFromChars,
  formatGlobOutput,
  formatGrepOutput,
  truncateLine,
} from "@/tool/output"

const SHELL_TOOLS = "^(Bash|PowerShell)$"
const SEARCH_TOOLS = "^(Grep|Glob)$"
const RTK_WARNING = /^.*\[rtk\] \/!\\[^\n]*\r?\n?(?:(?:At line:|\s*\+ )[^\n]*\r?\n?)*/gm
const stripRtkWarnings = (text: string) => (text.includes("[rtk] /!\\") ? text.replace(RTK_WARNING, "") : text)

export type Savings = Map<string, number>

export function create(input: {
  /** The latest user request; headroom ranks lines, rows and hunks against it. */
  context: () => string
  /** Tokens saved per tool_use id, read back when the tool part completes. */
  savings: Savings
}): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  // rtk reports cumulative savings, so a command is credited only when it ran through rtk.
  const rtkRuns = new Map<string, string>()
  const credit = (id: string, tokens: number) => {
    if (tokens > 0) input.savings.set(id, (input.savings.get(id) ?? 0) + tokens)
  }

  return {
    PreToolUse: [
      {
        matcher: SHELL_TOOLS,
        hooks: [
          async (hook): Promise<HookJSONOutput> => {
            if (hook.hook_event_name !== "PreToolUse" || isTokenKillerDisabled()) return {}
            const toolInput = isRecord(hook.tool_input) ? hook.tool_input : {}
            if (typeof toolInput.command !== "string" || !toolInput.command.trim()) return {}
            // Claude Code's Bash tool runs in Git Bash on Windows; its PowerShell tool is a separate tool.
            const shaped = await shapeCommand(
              toolInput.command,
              hook.cwd,
              hook.tool_name === "PowerShell" ? "powershell" : "posix",
            )
            if (!shaped.rtkPath || shaped.command === toolInput.command) return {}
            await primeSavingsBaseline(shaped.rtkPath, hook.cwd)
            rtkRuns.set(hook.tool_use_id, shaped.rtkPath)
            // No permissionDecision: the rewritten command still goes through the normal approval flow.
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                updatedInput: { ...toolInput, command: shaped.command },
              },
            }
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: SHELL_TOOLS,
        hooks: [
          async (hook): Promise<HookJSONOutput> => {
            if (hook.hook_event_name !== "PostToolUse") return {}
            const rtk = rtkRuns.get(hook.tool_use_id)
            rtkRuns.delete(hook.tool_use_id)
            if (rtk) credit(hook.tool_use_id, await collectSavings(rtk, hook.cwd))
            const response = hook.tool_response
            if (!isRecord(response) || typeof response.stdout !== "string") return {}
            const command = isRecord(hook.tool_input) && typeof hook.tool_input.command === "string" ? hook.tool_input.command : ""
            const stderr = typeof response.stderr === "string" ? stripRtkWarnings(response.stderr) : response.stderr
            const cleaned = stripRtkWarnings(response.stdout)
            const stdout = compress(cleaned, input.context(), Headroom.isReadCommand(command) ? command : undefined)
            credit(hook.tool_use_id, estimateTokensFromChars(cleaned.length - stdout.length))
            if (stdout === response.stdout && stderr === response.stderr) return {}
            return {
              hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { ...response, stdout, stderr } },
            }
          },
        ],
      },
      {
        matcher: SEARCH_TOOLS,
        hooks: [
          async (hook): Promise<HookJSONOutput> => {
            if (hook.hook_event_name !== "PostToolUse") return {}
            const response = hook.tool_response
            if (!isRecord(response)) return {}
            const shaped = shapeSearch(response, input.context())
            if (!shaped) return {}
            credit(hook.tool_use_id, shaped.tokensSaved)
            return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: shaped.output } }
          },
        ],
      },
    ],
  }
}

/**
 * Claude Code's Grep/Glob results reshaped into Distil's compact search format: file lists grouped under a common
 * base with same-directory names brace-collapsed, grep content grouped by file. Grep content that doesn't parse as
 * `path:line:text` (context lines, -n off) goes through headroom instead.
 */
function shapeSearch(response: Record<string, unknown>, context: string) {
  // Claude Code prints its own truncation/pagination notes from appliedLimit, so ours are left off.
  if (typeof response.content === "string" && response.mode === "content") {
    const lines = response.content.split(/\r?\n/).filter(Boolean)
    const matches = lines.flatMap((line) => {
      const match = /^(.*?):(\d+):(.*)$/.exec(line)
      return match ? [{ path: match[1], line: Number(match[2]), text: truncateLine(match[3]) }] : []
    })
    if (matches.length > 0 && matches.length === lines.length) {
      const content = formatGrepOutput(matches, false)
      const tokensSaved = computeGrepSavings(matches, false, content)?.tokensSaved ?? 0
      return tokensSaved > 0 ? { output: { ...response, content }, tokensSaved } : undefined
    }
    const content = compress(response.content, context, undefined)
    const tokensSaved = estimateTokensFromChars(response.content.length - content.length)
    return tokensSaved > 0 ? { output: { ...response, content }, tokensSaved } : undefined
  }
  if (response.mode === "count" || !Array.isArray(response.filenames)) return undefined
  const files = response.filenames.filter((file): file is string => typeof file === "string")
  if (files.length < 2 || files.length !== response.filenames.length) return undefined
  const compact = formatGlobOutput(files, false)
  const tokensSaved = computeGlobSavings(files, false, compact)?.tokensSaved ?? 0
  // Claude Code renders filenames one per line, so the compact listing goes back in line by line.
  return tokensSaved > 0 ? { output: { ...response, filenames: compact.split("\n") }, tokensSaved } : undefined
}

/** Headroom-compressed text with a footer naming the saved original, or the text itself when nothing applies. */
function compress(text: string, context: string, read: string | undefined) {
  if (process.env.DISTILCODE_HEADROOM === "0") return text
  const out = (() => {
    try {
      return Headroom.compress(text, context, read)
    } catch {
      // A compressor bug must never cost the tool output.
      return undefined
    }
  })()
  if (!out) return text
  const file = Truncate.rawPath(randomBytes(4).toString("hex"))
  try {
    fs.mkdirSync(Truncate.DIR, { recursive: true })
    fs.writeFileSync(file, text, { flag: "wx" })
  } catch {
    return text
  }
  return `${out.text}\n\n[headroom compressed this output (${out.strategy}; ${text.length} -> ${out.text.length} chars). The exact original is saved at ${file}: read it if you need anything that was cut.]`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export * as ClaudeHooks from "./hooks"
