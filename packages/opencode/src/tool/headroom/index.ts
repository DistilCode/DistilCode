// Headroom-style content router: detect what a tool output is and hand it to the matching compressor.
// Every compressor here is a port of headroom (github.com/chopratejas/headroom, Apache-2.0); the caller
// keeps the exact original so the model can always get it back with the viewraw tool.
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { compressCode } from "./code"
import { detect } from "./detect"
import { compressDiff } from "./diff"
import { crushJson } from "./json"
import { compressLog } from "./log"
import { crushText } from "./text"

/** Outputs shorter than this are left alone: the viewraw footer would eat most of the savings. */
export const MIN_CHARS = 2_000
const MIN_SAVINGS = 0.1

export interface Result {
  text: string
  strategy: string
}

// Data types the agent never byte-patches: the only ones compressed when the output is a file read
// (headroom's _RELEASABLE_READ_TYPES; search/html/tabular have no ported compressor).
const READ_SAFE = new Set(["json", "diff", "build"])

// JSON files the agent edits by hand: config, manifests, lockfiles. A read of one stays exact, because an edit
// against a minified or row-sampled view cannot match. Any other JSON file read is data and is compressed.
// ponytail: matched by name in the command text; extend the list as new config formats show up.
const EDITABLE_JSON =
  /(^|[\s/\\'"=])(package(-lock)?\.json|composer\.(json|lock)|deno\.jsonc?|bun\.lockb?|[\w.-]*config[\w.-]*\.json|[\w.-]*settings[\w.-]*\.json|launch\.json|manifest\.json|\.[\w.-]*rc(\.json)?|[\w.-]+\.(jsonc|json5|lock))(?=$|[\s'"|;&)])/i

// ponytail: TextCrusher samples lines, which only makes sense for prose; a cheap words-per-line gate keeps
// number sequences, file listings and tables out. headroom gates this with Kompress size checks instead.
const isProse = (content: string) => {
  const lines = content.split("\n").filter((l) => l.trim())
  return lines.filter((l) => l.trim().split(/\s+/).length >= 4).length >= lines.length / 2
}

function route(content: string, context: string, read: string | undefined): Result | undefined {
  const detected = detect(content)
  if (read && !READ_SAFE.has(detected.type)) return undefined
  if (read && detected.type === "json" && EDITABLE_JSON.test(read)) return undefined
  switch (detected.type) {
    case "json": {
      const out = crushJson(content, context)
      return out && { text: out.text, strategy: `json ${out.strategy}` }
    }
    case "diff": {
      const out = compressDiff(content, context)
      return out && { text: out.text, strategy: `diff ${out.files} files, ${out.hunksOmitted} hunks omitted` }
    }
    case "build": {
      const out = compressLog(content)
      return out && { text: out.text, strategy: `log ${out.kept}/${out.total} lines` }
    }
    case "source_code": {
      const out = compressCode(content, context, detected.language)
      return out && { text: out.text, strategy: `code ${out.language}, ${out.bodies} bodies elided` }
    }
    case "text": {
      const out = isProse(content) ? crushText(content, context) : undefined
      return out && { text: out.text, strategy: `text ${out.kept}/${out.total} sentences` }
    }
    // search / html / tabular have dedicated headroom compressors that are not ported; pass through.
    default:
      return undefined
  }
}

/** The latest real user request: the relevance query headroom scores rows, hunks and sentences against. */
export function userContext(messages: readonly SessionV1.WithParts[]) {
  const user = messages.findLast((m) => m.info.role === "user")
  return user?.parts.flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : [])).join("\n") ?? ""
}

/**
 * Shell commands that print a file: the agent may patch what it reads, so only data types get compressed.
 * Any segment of a chain or pipeline counts (`cd x && cat a.py`, `git show HEAD:a.py | head`).
 */
export const isReadCommand = (command: string) =>
  command
    .split(/&&|\|\||[;|\n]/)
    .some((part) =>
      /^\s*(?:sudo\s+)?(?:cat|head|tail|sed|awk|nl|bat|less|more|type|get-content|gc|xargs\s+cat|git\s+show|git\s+cat-file|git\s+blame)\b/i.test(
        part,
      ),
    )

/**
 * Compressed form of `content`, or undefined when no compressor applies or it saves under 10%.
 * `read` is the command when the output is a file read: then only JSON (outside editable config files),
 * logs and diffs are compressed.
 */
export function compress(content: string, context = "", read?: string): Result | undefined {
  if (content.length < MIN_CHARS) return undefined
  const out = route(content, context, read)
  if (!out || out.text.length > content.length * (1 - MIN_SAVINGS)) return undefined
  return out
}

export * as Headroom from "."
