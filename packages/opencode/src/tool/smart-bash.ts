import { Effect, Schema } from "effect"
import * as Tool from "@/tool/tool"
import { TaskTool } from "./task"

export const SMART_BASH_PROMPT = `# Shell work

- bash: run a single, simple shell command yourself when delegation would be overkill (eg list a directory). Commands must be non-interactive.
- smart_bash: delegate shell work by describing a natural-language intent, not a raw command. Delegate when several commands must be chained, run in a fixed order, or depend on the output of previous commands (eg git stash, then run a few tests, then pop the stash), or when the work would take more than one turn — the sub-agent performs them all in a single delegation.
- If only a single command has to be run, run it yourself with bash instead of delegating.
- smart_bash is stateless: every intent must include all context needed to execute (paths, flags, cwd, env).
- An intent may chain multiple commands and use conditional commands (eg check whether packages exist and, if they don't, install them). Chaining and conditional chaining are encouraged — combine related commands into one intent instead of sending several calls.
- The sub-agent is smaller and cannot make course-determining judgments — do not ask it to find which file is related to a vague topic.
- The sub-agent also has grep (content search) and glob (filename search) tools, so you may ask it to search for specific patterns or file paths.
- Do not ask it to author or edit files; use edit or write for that. You may ask it to inspect the repo, or run existing tests and commands.`

const Parameters = Schema.Struct({
  intent: Schema.String.annotate({
    description:
      "A natural-language intent for the shell work, including every detail needed to execute it (paths, flags, cwd, env). May describe a chain of commands or conditional commands.",
  }),
})

const DESCRIPTION = [
  "Delegate shell work to the smartbash subagent by describing a natural-language intent instead of a raw command.",
  "Use it when several commands must be chained, run in a fixed order, or depend on the output of previous commands, or when the work would take more than one turn — the subagent performs them all in a single delegation.",
  "Every intent must include all context needed to execute (paths, flags, cwd, env). Do not use it for authoring or editing files.",
].join("\n")

export const SmartBashTool = Tool.define(
  "smart_bash",
  Effect.gen(function* () {
    const task = yield* TaskTool
    const taskDef = yield* Tool.init(task)
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        taskDef.execute(
          {
            description: "smart_bash shell delegation",
            prompt: params.intent,
            subagent_type: "smartbash",
          },
          ctx,
        ),
    }
  }),
)
