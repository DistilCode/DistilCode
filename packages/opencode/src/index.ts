import yargs from "yargs"
import type { Argv, ArgumentsCamelCase, CommandBuilder, CommandModule } from "yargs"
import { hideBin } from "yargs/helpers"
import { UI } from "./cli/ui"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { FormatError } from "./cli/error"
import { EOL } from "os"
import { errorMessage } from "./util/error"
import { Heap } from "./cli/heap"
import { closeSessionMetrics } from "./cli/distil/metrics"

const args = hideBin(process.argv)

function show(out: string) {
  const text = out.trimStart()
  if (!text.startsWith("distilcode ")) {
    process.stderr.write(UI.logo() + EOL + EOL)
    process.stderr.write(text + EOL)
    return
  }
  process.stderr.write(out)
}

function flushStdio() {
  const write = (stream: NodeJS.WriteStream) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000)
      timer.unref()
      stream.write("", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  return Promise.all([write(process.stdout), write(process.stderr)])
}

type LazyCommand = {
  command: string
  describe: string | false
  aliases?: readonly string[]
  load: () => Promise<unknown>
}

const commands: LazyCommand[] = [
  {
    command: "acp",
    describe: "start ACP (Agent Client Protocol) server",
    load: async () => (await import("./cli/cmd/acp")).AcpCommand,
  },
  {
    command: "mcp",
    describe: "manage MCP (Model Context Protocol) servers",
    load: async () => (await import("./cli/cmd/mcp")).McpCommand,
  },
  {
    command: "$0 [project]",
    describe: "start opencode tui",
    load: async () => (await import("./cli/cmd/tui")).TuiThreadCommand,
  },
  {
    command: "attach <url>",
    describe: "attach to a running opencode server",
    load: async () => (await import("./cli/cmd/attach")).AttachCommand,
  },
  {
    command: "run [message..]",
    describe: "run opencode with a message",
    load: async () => (await import("./cli/cmd/run")).RunCommand,
  },
  {
    command: "generate",
    describe: false,
    load: async () => (await import("./cli/cmd/generate")).GenerateCommand,
  },
  {
    command: "debug",
    describe: "debugging and troubleshooting tools",
    load: async () => (await import("./cli/cmd/debug")).DebugCommand,
  },
  {
    command: "console",
    describe: false,
    load: async () => (await import("./cli/cmd/account")).ConsoleCommand,
  },
  {
    command: "providers",
    describe: "manage AI providers and credentials",
    aliases: ["auth"],
    load: async () => (await import("./cli/cmd/providers")).ProvidersCommand,
  },
  {
    command: "agent",
    describe: "manage agents",
    load: async () => (await import("./cli/cmd/agent")).AgentCommand,
  },
  {
    command: "uninstall",
    describe: "uninstall opencode and remove all related files",
    load: async () => (await import("./cli/cmd/uninstall")).UninstallCommand,
  },
  {
    command: "serve",
    describe: "starts a headless opencode server",
    load: async () => (await import("./cli/cmd/serve")).ServeCommand,
  },
  {
    command: "web",
    describe: "start opencode server and open web interface",
    load: async () => (await import("./cli/cmd/web")).WebCommand,
  },
  {
    command: "models [provider]",
    describe: "list all available models",
    load: async () => (await import("./cli/cmd/models")).ModelsCommand,
  },
  {
    command: "early-window <action>",
    describe: "send a daily preemptive request to start the 5-hour rolling window early",
    load: async () => (await import("./cli/cmd/early-window")).EarlyWindowCommand,
  },
  {
    command: "stats",
    describe: "show token usage and cost statistics",
    load: async () => (await import("./cli/cmd/stats")).StatsCommand,
  },
  {
    command: "metrics [state]",
    describe: "turn anonymous usage metrics on or off (off by default)",
    load: async () => (await import("./cli/cmd/metrics")).MetricsCommand,
  },
  {
    command: "export [sessionID]",
    describe: "export session data as JSON",
    load: async () => (await import("./cli/cmd/export")).ExportCommand,
  },
  {
    command: "import <file>",
    describe: "import session data from JSON file or URL",
    load: async () => (await import("./cli/cmd/import")).ImportCommand,
  },
  {
    command: "github",
    describe: "manage GitHub agent",
    load: async () => (await import("./cli/cmd/github")).GithubCommand,
  },
  {
    command: "pr <number>",
    describe: "fetch and checkout a GitHub PR branch, then run opencode",
    load: async () => (await import("./cli/cmd/pr")).PrCommand,
  },
  {
    command: "session",
    describe: "manage sessions",
    load: async () => (await import("./cli/cmd/session")).SessionCommand,
  },
  {
    command: "plugin <module>",
    describe: "install plugin and update config",
    aliases: ["plug"],
    load: async () => (await import("./cli/cmd/plug")).PluginCommand,
  },
  {
    command: "db",
    describe: "database tools",
    load: async () => (await import("./cli/cmd/db")).DbCommand,
  },
]

type LoadedCommand = {
  builder?: CommandBuilder<{}, {}>
  handler?: (args: ArgumentsCamelCase<{}>) => void | Promise<void>
}

// Static metadata keeps help/completion instant; the module graph loads only for the matched command.
function lazyCommand(input: LazyCommand): CommandModule {
  return {
    command: input.command,
    describe: input.describe,
    ...(input.aliases ? { aliases: input.aliases } : {}),
    async builder(yargs: Argv) {
      const source = (await input.load()) as LoadedCommand
      if (!source.builder) return yargs
      if (typeof source.builder !== "function") return yargs.options(source.builder)
      return ((await source.builder(yargs)) as Argv | undefined) ?? yargs
    },
    async handler(args) {
      const source = (await input.load()) as LoadedCommand
      await source.handler?.(args)
    },
  }
}

const terminationSignals = { SIGTERM: 15, SIGHUP: 1 }
let terminating = false
for (const signal of ["SIGTERM", "SIGHUP"] as const) {
  process.on(signal, async () => {
    const code = 128 + terminationSignals[signal]
    if (terminating) {
      process.exit(code)
    }
    terminating = true
    await closeSessionMetrics()
    await flushStdio()
    process.exit(code)
  })
}

const base = yargs(args)
  .parserConfiguration({ "populate--": true })
  .scriptName("distilcode")
  .wrap(100)
  .help("help", "show help")
  .alias("help", "h")
  .version("version", "show version number", InstallationVersion)
  .alias("version", "v")
  .option("print-logs", {
    describe: "print logs to stderr",
    type: "boolean",
  })
  .option("log-level", {
    describe: "log level",
    type: "string",
    choices: ["DEBUG", "INFO", "WARN", "ERROR"],
  })
  .option("pure", {
    describe: "run without external plugins",
    type: "boolean",
  })
  .option("dumb-model", {
    describe: "force summarize_phase mode for every model (default: chosen per model from the smart-model list)",
    type: "boolean",
  })
  .middleware(async (opts) => {
    if (opts.printLogs) process.env.OPENCODE_PRINT_LOGS = "1"
    if (opts.logLevel) process.env.OPENCODE_LOG_LEVEL = opts.logLevel
    if (opts.pure) {
      process.env.OPENCODE_PURE = "1"
    }
    if ((opts as { dumbModel?: boolean }).dumbModel) process.env.OPENCODE_DUMB_MODEL = "1"

    Heap.start()

    process.env.AGENT = "1"
    process.env.OPENCODE = "1"
    process.env.OPENCODE_PID = String(process.pid)
  })
  .usage("")
  .completion("completion", "generate shell completion script")

const cli = commands
  .reduce((instance, command) => instance.command(lazyCommand(command)), base)
  .fail((msg, err) => {
    if (
      msg?.startsWith("Unknown argument") ||
      msg?.startsWith("Not enough non-option arguments") ||
      msg?.startsWith("Invalid values:")
    ) {
      if (err) throw err
      cli.showHelp(show)
    }
    if (err) throw err
    process.exit(1)
  })
  .strict()

try {
  if (args.includes("-h") || args.includes("--help")) {
    // Lazily registered builders make yargs' own help emission asynchronous, so request the
    // text explicitly instead of relying on the parse callback.
    show(await cli.getHelp())
  } else {
    await cli.parse()
  }
} catch (e) {
  const formatted = FormatError(e)
  if (formatted) UI.error(formatted)
  if (formatted === undefined) {
    UI.error("Unexpected error" + EOL)
    process.stderr.write(errorMessage(e) + EOL)
  }
  process.exitCode = 1
} finally {
  await closeSessionMetrics()
  // Some subprocesses don't react properly to SIGTERM and similar signals.
  // Most notably, some docker-container-based MCP servers don't handle such signals unless
  // run using `docker run --init`.
  // Flush stdio before exiting so piped output isn't discarded, then explicitly
  // exit to avoid any hanging subprocesses.
  await flushStdio()
  process.exit(process.exitCode ?? 0)
}
