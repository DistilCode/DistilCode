import type { Argv } from "yargs"
import { cmd } from "./cmd"
import { UI } from "../ui"
import { DEFAULT_METRICS_URL, metricsEmail, metricsEnabled, metricsUrl, setMetricsEnabled } from "../distil/metrics"

export const MetricsCommand = cmd({
  command: "metrics [state]",
  describe: "turn anonymous usage metrics on or off (off by default)",
  builder: (yargs: Argv) =>
    yargs.positional("state", {
      describe: "on or off; omit to show the current setting",
      type: "string",
      choices: ["on", "off"],
    }),
  handler: async (args) => {
    if (args.state === "on" || args.state === "off") setMetricsEnabled(args.state === "on")
    const env = process.env.DISTILCODE_METRICS?.trim() ? " (set by DISTILCODE_METRICS)" : ""
    UI.println(`Usage metrics: ${metricsEnabled() ? "on" : "off"}${env}`)
    UI.println(
      `When on, each session sends the provider and model it used, its token counts and tokens saved` +
        (metricsEmail() ? `, and your email (${metricsEmail()})` : "") +
        ` to ${metricsUrl()}` +
        (metricsUrl() === DEFAULT_METRICS_URL ? "" : " (DISTILCODE_METRICS_URL)") +
        ". Prompts, code, paths and account details are never sent.",
    )
  },
})
