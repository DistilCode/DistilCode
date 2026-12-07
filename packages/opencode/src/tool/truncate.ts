import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { NodePath } from "@effect/platform-node"
import { Cause, Duration, Effect, Layer, Option, Schedule, Context } from "effect"
import path from "path"
import { randomBytes } from "crypto"
import type { Agent } from "../agent/agent"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { evaluate } from "@/permission/evaluate"
import { Config } from "@/config/config"
import { ToolID } from "./schema"
import { TRUNCATION_DIR } from "./truncation-dir"
import { Headroom } from "./headroom"
import { estimateTokensFromChars } from "./output"

const RETENTION = Duration.days(7)

export const MAX_LINES = 2000
export const MAX_BYTES = 50 * 1024
export const DIR = TRUNCATION_DIR
export const GLOB = path.join(TRUNCATION_DIR, "*")

/** `tokensSaved` is set when headroom compression shrank what the model sees. */
export type Result =
  | { content: string; truncated: false; tokensSaved?: number }
  | { content: string; truncated: true; outputPath: string; tokensSaved?: number }

export interface Options {
  maxLines?: number
  maxBytes?: number
  direction?: "head" | "tail"
  /** Run the headroom compressors first; `context` (usually the user's request) steers relevance. */
  compress?: { context?: string }
}

export type Compressed = { content: string; outputPath?: string; footer?: string }

/** Saved headroom originals; the `tool_` prefix keeps them under the same 7-day cleanup. */
export const rawPath = (id: string) => path.join(TRUNCATION_DIR, `tool_raw_${id}`)

export function viewrawFooter(strategy: string, before: number, after: number, id: string) {
  return `[headroom compressed this output (${strategy}; ${before} -> ${after} chars). The exact original is saved: call viewraw with id "${id}" if you need anything that was cut.]`
}

function hasTaskTool(agent?: Agent.Info) {
  if (!agent?.permission) return false
  return evaluate("task", "*", agent.permission).action !== "deny"
}

export interface Interface {
  readonly cleanup: () => Effect.Effect<void>
  readonly write: (text: string) => Effect.Effect<string>
  /**
   * Routes text through the headroom compressors (JSON, logs, diffs, code, prose). When one applies, the
   * exact original is saved to the truncation directory and the result ends with a viewraw footer.
   */
  readonly compress: (text: string, context?: string, read?: string) => Effect.Effect<Compressed>
  /** Saves text where viewraw can read it back; returns its id, or undefined when saving failed. */
  readonly saveRaw: (text: string) => Effect.Effect<string | undefined>
  /**
   * Returns output unchanged when it fits within the limits, otherwise writes the full text
   * to the truncation directory and returns a preview plus a hint to inspect the saved file.
   */
  readonly output: (text: string, options?: Options, agent?: Agent.Info) => Effect.Effect<Result>
  /**
   * Resolved truncation limits: values from `tool_output` in opencode config, or MAX_LINES / MAX_BYTES if unset.
   */
  readonly limits: () => Effect.Effect<{ maxLines: number; maxBytes: number }>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Truncate") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service

    const cleanup = Effect.fn("Truncate.cleanup")(function* () {
      const cutoff = Date.now() - Duration.toMillis(RETENTION)
      const entries = yield* fs.readDirectory(TRUNCATION_DIR).pipe(
        Effect.map((all) => all.filter((name) => name.startsWith("tool_"))),
        Effect.catch(() => Effect.succeed([])),
      )
      for (const entry of entries) {
        const file = path.join(TRUNCATION_DIR, entry)
        const info = yield* fs.stat(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
        const mtime = info && Option.getOrUndefined(info.mtime)
        if (!mtime || mtime.getTime() >= cutoff) continue
        yield* fs.remove(file).pipe(Effect.catch(() => Effect.void))
      }
    })

    const write = Effect.fn("Truncate.write")(function* (text: string) {
      const file = path.join(TRUNCATION_DIR, ToolID.ascending())
      yield* fs.ensureDir(TRUNCATION_DIR).pipe(Effect.orDie)
      yield* fs.writeFileString(file, text).pipe(Effect.orDie)
      return file
    })

    const saveRaw = Effect.fn("Truncate.saveRaw")(function* (text: string) {
      // 8 hex chars keep the footer short. The directory is shared by every process, so "wx" turns an id
      // clash into a retry instead of an overwrite.
      yield* fs.ensureDir(TRUNCATION_DIR).pipe(Effect.orDie)
      return yield* Effect.suspend(() => {
        const id = randomBytes(4).toString("hex")
        return fs.writeFileString(rawPath(id), text, { flag: "wx" }).pipe(Effect.as(id))
      }).pipe(
        Effect.retry({ times: 3 }),
        Effect.catch(() => Effect.succeed(undefined)),
      )
    })

    const compress = Effect.fn("Truncate.compress")(function* (text: string, context = "", read?: string) {
      if (process.env.DISTILCODE_HEADROOM === "0") return { content: text } as Compressed
      // A compressor bug must never cost the tool output: fall back to the raw text.
      const out = yield* Effect.try({ try: () => Headroom.compress(text, context, read), catch: (error) => error }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("headroom compression failed", { error: String(error) }).pipe(Effect.as(undefined)),
        ),
      )
      if (!out) return { content: text } as Compressed
      // If saving fails, ship the raw text uncompressed.
      const id = yield* saveRaw(text)
      if (!id) return { content: text } as Compressed
      const footer = viewrawFooter(out.strategy, text.length, out.text.length, id)
      return { content: `${out.text}\n\n${footer}`, outputPath: rawPath(id), footer } as Compressed
    })

    const limits = Effect.fn("Truncate.limits")(function* () {
      const configSvc = yield* Effect.serviceOption(Config.Service)
      if (Option.isNone(configSvc)) return { maxLines: MAX_LINES, maxBytes: MAX_BYTES }
      const cfg = yield* configSvc.value.get().pipe(Effect.catch(() => Effect.succeed(undefined)))
      return {
        maxLines: cfg?.tool_output?.max_lines ?? MAX_LINES,
        maxBytes: cfg?.tool_output?.max_bytes ?? MAX_BYTES,
      }
    })

    const output = Effect.fn("Truncate.output")(function* (input: string, options: Options = {}, agent?: Agent.Info) {
      const squeezed = options.compress ? yield* compress(input, options.compress.context) : undefined
      const text = squeezed?.content ?? input
      const resolved = yield* limits()
      const maxLines = options.maxLines ?? resolved.maxLines
      const maxBytes = options.maxBytes ?? resolved.maxBytes
      const direction = options.direction ?? "head"
      const cut = clip(text, maxLines, maxBytes, direction)
      // Credit only what headroom kept out of view: without it the model would have seen the truncated raw
      // output, not all of it. The token-savings ledger turns this into input once, then cache reads.
      const tokensSaved = squeezed?.outputPath
        ? estimateTokensFromChars(
            (clip(input, maxLines, maxBytes, direction)?.preview ?? input).length - (cut?.preview ?? text).length,
          )
        : 0
      const saved = tokensSaved > 0 ? { tokensSaved } : {}

      if (!cut) return { content: text, truncated: false, ...saved } as const

      const file = yield* write(text)

      const hint = hasTaskTool(agent)
        ? `The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse the task tool to have the explore agent process this file with grep and read (with offset/limit). Do NOT read the full file yourself - delegate to save context.`
        : `The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse grep to search the full content or read with offset/limit to view specific sections.`

      // Truncation can cut the viewraw footer off the compressed text; it has to stay visible.
      const footer = squeezed?.footer ? `\n\n${squeezed.footer}` : ""
      return {
        content:
          direction === "head"
            ? `${cut.preview}\n\n...${cut.removed} ${cut.unit} truncated...\n\n${hint}${footer}`
            : `...${cut.removed} ${cut.unit} truncated...\n\n${hint}${footer}\n\n${cut.preview}`,
        truncated: true,
        outputPath: file,
        ...saved,
      } as const
    })

    yield* cleanup().pipe(
      Effect.catchCause((cause) => Effect.logError("truncation cleanup failed", { cause: Cause.pretty(cause) })),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
      Effect.delay(Duration.minutes(1)),
      Effect.forkScoped,
    )

    return Service.of({ cleanup, write, compress, saveRaw, output, limits })
  }),
)

/** The head/tail of `text` that fits the limits, or undefined when it fits whole. */
function clip(text: string, maxLines: number, maxBytes: number, direction: "head" | "tail") {
  const lines = text.split("\n")
  const totalBytes = Buffer.byteLength(text, "utf-8")
  if (lines.length <= maxLines && totalBytes <= maxBytes) return undefined

  const out: string[] = []
  let bytes = 0
  let hitBytes = false
  if (direction === "head") {
    for (let i = 0; i < lines.length && i < maxLines; i++) {
      const size = Buffer.byteLength(lines[i], "utf-8") + (i > 0 ? 1 : 0)
      if (bytes + size > maxBytes) {
        hitBytes = true
        break
      }
      out.push(lines[i])
      bytes += size
    }
  } else {
    for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
      const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
      if (bytes + size > maxBytes) {
        hitBytes = true
        break
      }
      out.unshift(lines[i])
      bytes += size
    }
  }
  return {
    preview: out.join("\n"),
    removed: hitBytes ? totalBytes - bytes : lines.length - out.length,
    unit: hitBytes ? "bytes" : "lines",
  }
}

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node] })

export * as Truncate from "./truncate"
