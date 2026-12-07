import { Effect, Schema } from "effect"
import { CodebaseMemory } from "@opencode-ai/core/codebase-memory"
import { repoKey } from "@opencode-ai/core/repo-key"
import { InstanceState } from "@/effect/instance-state"
import { readCodebaseMemoryEnabled } from "@/session/agent-behaviours"
import { define } from "./tool"
import type { Context } from "./tool"

const name = Schema.Struct({ name: Schema.String })
const fields = {
  description: Schema.String,
  entrypoints: Schema.mutable(Schema.Array(Schema.String)),
  files: Schema.mutable(Schema.Array(Schema.String)),
  symbols: Schema.mutable(Schema.Array(Schema.String)),
  notes: Schema.mutable(Schema.Array(Schema.String)),
}

function memoryTool<P extends Schema.Decoder<unknown>>(
  id: string,
  description: string,
  parameters: P,
  run: (repo: string, cwd: string, params: Schema.Schema.Type<P>) => unknown,
) {
  return define(id, Effect.succeed({
    description,
    parameters,
    execute: (params: Schema.Schema.Type<P>, ctx: Context) => Effect.gen(function* () {
      const instance = yield* InstanceState.context
      if (!(yield* Effect.promise(() => readCodebaseMemoryEnabled(instance)))) throw new Error("Codebase memory is disabled for this repository")
      yield* ctx.ask({ permission: id, patterns: ["*"], always: ["*"], metadata: {} })
      const repo = repoKey(instance)
      CodebaseMemory.initialize(repo, instance.worktree === "/" ? instance.directory : instance.worktree)
      const result = run(repo, instance.directory, params)
      const relevantFeatures = id !== "repoOverview" && id !== "listFeatures" && typeof params === "object" && params !== null && "name" in params && typeof params.name === "string"
        ? [CodebaseMemory.normalizeName(params.name)] : []
      return { title: id, output: typeof result === "string" ? result : JSON.stringify(result, null, 2), metadata: { relevantFeatures } }
    }).pipe(Effect.orDie),
  }))
}

export const RepoOverviewTool = memoryTool("repoOverview", "Persist the repository overview. The overview must be non-empty.", Schema.Struct({ overview: Schema.String }), (repo, cwd, params) => {
  CodebaseMemory.repoOverview(repo, params.overview)
  return "Repository overview saved"
})
export const AddFeatureTool = memoryTool("addFeature", "Persist a meaningful feature's navigation information. Paths must refer to repository files relative to your current working directory. Rejects duplicate names.", Schema.Struct({ name: Schema.String, ...fields }), (repo, cwd, params) => CodebaseMemory.addFeature(repo, cwd, params))
export const ModifyFeatureTool = memoryTool("modifyFeature", "Update only supplied feature fields; arrays replace existing arrays. Provide paths relative to your current working directory.", Schema.Struct({
  name: Schema.String,
  description: Schema.optional(fields.description),
  entrypoints: Schema.optional(fields.entrypoints),
  files: Schema.optional(fields.files),
  symbols: Schema.optional(fields.symbols),
  notes: Schema.optional(fields.notes),
}), (repo, cwd, params) => CodebaseMemory.modifyFeature(repo, cwd, params))
export const RemoveFeatureTool = memoryTool("removeFeature", "Remove an invalid, duplicated, or deleted feature. Reports whether it existed.", name, (repo, cwd, params) => CodebaseMemory.removeFeature(repo, params.name))
export const GetFeatureTool = memoryTool("getFeature", "Retrieve a complete feature's navigation information. Returned paths are relative to your current working directory; verify against source before using.", name, (repo, cwd, params) => CodebaseMemory.getFeature(repo, cwd, params.name))
export const ListFeaturesTool = memoryTool("listFeatures", "List known feature names and short descriptions only.", Schema.Struct({}), (repo) => CodebaseMemory.listFeatures(repo).map((feature) => `${feature.name} — ${feature.description}`).join("\n"))
