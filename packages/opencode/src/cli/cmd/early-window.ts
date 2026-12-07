import { Effect } from "effect"
import { Config } from "@/config/config"
import { EarlyWindowFire } from "@/early-window/fire"
import { Scheduler } from "@/early-window/scheduler"
import { effectCmd, fail } from "../effect-cmd"
import { UI } from "../ui"

export const EarlyWindowCommand = effectCmd({
  command: "early-window <action>",
  describe: "send a daily preemptive request to start the 5-hour rolling window early",
  instance: false,
  builder: (yargs) =>
    yargs.positional("action", {
      describe: "action to perform",
      choices: ["fire", "install", "uninstall", "status"] as const,
    }),
  handler: Effect.fn("Cli.earlyWindow")(function* (args) {
    if (args.action === "fire") {
      const report = yield* EarlyWindowFire.fire()
      if (report.length === 0) {
        UI.println("No early-window providers configured.")
        return
      }
      for (const item of report) {
        UI.println(item.ok ? `${item.providerID}/${item.modelID}: ok` : `${item.providerID}: ${item.error}`)
      }
      return
    }

    if (args.action === "install") {
      const config = yield* Config.Service
      const schedule = (yield* config.getGlobal()).early_window
      if (!Scheduler.shouldSchedule(schedule))
        return yield* fail("Configure early_window.enabled, time (HH:mm), and providers first")
      const result = yield* Effect.promise(() => Scheduler.install(schedule.time))
      if (!result.ok) return yield* fail(result.error)
      UI.println(`Scheduled daily early-window request at ${schedule.time}`)
      return
    }

    if (args.action === "uninstall") {
      const result = yield* Effect.promise(() => Scheduler.uninstall())
      if (!result.ok) return yield* fail(result.error)
      UI.println("Removed early-window schedule")
      return
    }

    const state = yield* Effect.promise(() => Scheduler.status())
    UI.println(state.installed ? `Installed${state.output ? `:\n${state.output}` : ""}` : "Not installed")
  }),
})
