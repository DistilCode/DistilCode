/// <reference path="../markdown.d.ts" />

export * as SkillPlugin from "./skill"

import { define } from "./internal"
import { Effect } from "effect"
import { AbsolutePath } from "../schema"
import { SkillV2 } from "../skill"
import customizeDistilcodeContent from "./skill/customize-distilcode.md" with { type: "text" }

export const CustomizeDistilcodeContent = customizeDistilcodeContent

export const Plugin = define({
  id: "skill",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.skill.transform((draft) => {
      draft.source(
        SkillV2.EmbeddedSource.make({
          type: "embedded",
          skill: SkillV2.Info.make({
            name: "customize-distilcode",
            description:
              "Use ONLY when the user is editing or creating DistilCode configuration: distilcode.json, distilcode.jsonc, files under .distilcode/, or files under ~/.config/distilcode/. Also use when creating or fixing DistilCode agents, subagents, commands, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring DistilCode itself.",
            location: AbsolutePath.make("/builtin/customize-distilcode.md"),
            content: CustomizeDistilcodeContent,
          }),
        }),
      )
    })
  }),
})
