import { Effect, Schema } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { estimateTokensFromChars } from "./output"
import * as Tool from "./tool"
import * as Truncate from "./truncate"

export const Parameters = Schema.Struct({
  id: Schema.String.annotate({ description: 'The id from a headroom footer, e.g. "3f9a0c1e"' }),
  offset: Schema.optional(Schema.Number).annotate({ description: "1-based line to start from. Defaults to 1." }),
  limit: Schema.optional(Schema.Number).annotate({ description: `Lines to return. Defaults to ${Truncate.MAX_LINES}.` }),
})

export const ViewRawTool = Tool.define(
  "viewraw",
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    return {
      description:
        "Return the exact, uncompressed original of a tool output that headroom compressed. Use it when a compressed " +
        "output (one ending in a headroom footer with an id) dropped rows, lines, hunks or function bodies you need. " +
        "Page through long originals with offset/limit.",
      parameters: Parameters,
      execute: (params: { id: string; offset?: number; limit?: number }) =>
        Effect.gen(function* () {
          // Ids are the 8 hex chars Truncate.compress mints; anything else could escape the directory.
          if (!/^[0-9a-f]{8}$/.test(params.id)) throw new Error(`Invalid viewraw id: ${params.id}`)
          const text = yield* fs.readFileStringSafe(Truncate.rawPath(params.id))
          if (text === undefined) throw new Error(`No saved output for id ${params.id}; saved outputs expire after 7 days.`)
          const lines = text.split("\n")
          const start = Math.max(1, Math.floor(params.offset ?? 1))
          const end = Math.min(lines.length, start - 1 + Math.max(1, Math.floor(params.limit ?? Truncate.MAX_LINES)))
          const more = end < lines.length ? `\n\n(lines ${start}-${end} of ${lines.length}; call again with offset ${end + 1} for more)` : ""
          const output = lines.slice(start - 1, end).join("\n") + more
          return {
            title: params.id,
            output,
            // Pulling raw text back into context spends what compression saved: debit it from the ledger.
            metadata: { lines: lines.length, tokensSaved: -estimateTokensFromChars(output.length) },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
