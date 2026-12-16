import fs from "fs"
import path from "path"
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { Global } from "@opencode-ai/core/global"
import { DialogPrompt } from "../ui/dialog-prompt"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useSync } from "../context/sync"
import { useLocal } from "../context/local"
import { useBindings } from "../keymap"
import { createDialogProviderOptions, DialogProvider } from "../component/dialog-provider"
import { DialogModel, setHideAutoJev } from "../component/dialog-model"
import { useClaudeCode } from "../component/use-claude-code"
import {
  clearAgentBehaviour,
  readAgentBehaviours,
  readHeatCache,
  readCodebaseMemoryDefault,
  setAgentBehaviour,
  setHeatCache,
  setCodebaseMemoryEnabled,
  type AgentBehaviourKey,
} from "../feature-plugins/util/agent-behaviours"

const GLOBAL_SCOPE = { worktree: "/", directory: "" }
const PAGE = { welcome: 0, harness: 1, models: 2, modes: 3, control: 4, status: 5, telemetry: 6, done: 7 } as const
const TOTAL_PAGES = 8
// Same file the CLI's `distilcode metrics` command and the session metrics reporter read.
const METRICS_FILE = path.join(Global.Path.data, "metrics.json")
const HIGHLIGHT_BG = "#1e3448"
const HIGHLIGHT_FG = "#9ecbff"

const FEATURE_INFO: Record<string, { label: string; description: string }> = {
  ponytail: {
    label: "Ponytail",
    description:
      "Full-intensity efficiency — reuse existing code, standard library, and native features, then write the minimum code that works. On by default for main agents.",
  },
  caveman: {
    label: "Caveman",
    description:
      "Terse answers without losing technical substance. Keeps code, commands, paths, and errors exact. Off by default.",
  },
  codebaseMemory: {
    label: "Codebase memory",
    description:
      "Builds persistent repository knowledge for the main and explore agents and keeps it up to date as they work.",
  },
  heat: {
    label: "Extend cache",
    description: "Refreshes the prompt cache every 4 minutes during a tool, permission, or question wait.",
  },
}

type Row = {
  key: string
  label: string
  detail?: string
  description?: string
  checked?: boolean
  activate: () => void
}

export function Onboarding(props: { onComplete: () => void }) {
  const { theme } = useTheme()
  const dialog = useDialog()
  const sync = useSync()
  const local = useLocal()
  const dimensions = useTerminalDimensions()
  let scroll: ScrollBoxRenderable | undefined
  setHideAutoJev(true)
  onCleanup(() => setHideAutoJev(false))

  const [page, setPage] = createSignal(0)
  const [cursor, setCursor] = createSignal(0)
  const [revision, setRevision] = createSignal(0)
  const [harness, setHarness] = createSignal<"claude" | "other">()
  const claudeCode = useClaudeCode()
  // Claude harness = signed in to Claude Code and in Claude mode; the models page then shows its fixed classes.
  const claudeHarness = () => harness() === "claude" && claudeCode.active()
  const providerOptions = createDialogProviderOptions({
    onClaudeConnected: () => {
      dialog.clear()
      enterClaudeHarness()
    },
  })

  const enterClaudeHarness = () => {
    if (!claudeCode.active()) return
    setHarness("claude")
    goTo(PAGE.models)
  }

  const chooseClaude = async () => {
    // Not signed in yet: open the Claude Code sign-in directly instead of the full provider list.
    if (!claudeCode.connected()) {
      const option = providerOptions().find((item) => item.value === ModelClasses.claudeCode.providerID)
      if (option) return option.onSelect()
      return dialog.replace(() => <DialogProvider />)
    }
    if (!claudeCode.active()) await claudeCode.enable()
    enterClaudeHarness()
  }

  const connectedNames = createMemo(() => {
    const ids = sync.data.provider_next.connected
    const claudeMode = local.agent.current()?.name === ModelClasses.claudeCode.agent
    return sync.data.provider_next.all
      .filter((provider) => ids.includes(provider.id))
      .map((provider) =>
        provider.id === ModelClasses.claudeCode.providerID && claudeMode ? `${provider.name} (active)` : provider.name,
      )
  })

  const modelsSelected = createMemo(() => ModelClasses.ids.every((id) => local.model.classes.current(id)))

  const modelLabel = (id: ModelClasses.ID) => {
    const model = local.model.classes.current(id)
    if (!model) return "Not set"
    const provider = sync.data.provider.find((item) => item.id === model.providerID)
    const info = provider?.models[model.modelID]
    return `${provider?.name ?? model.providerID} · ${info?.name ?? model.modelID}`
  }

  const toggleBehaviour = (key: AgentBehaviourKey) => {
    if (readAgentBehaviours(GLOBAL_SCOPE)[key]) {
      clearAgentBehaviour({ key, workspaceRoot: "" })
    } else {
      setAgentBehaviour({ key, scope: "always", workspaceRoot: "" })
    }
    setRevision((value) => value + 1)
  }

  const toggleCodebaseMemory = () => {
    setCodebaseMemoryEnabled(!readCodebaseMemoryDefault())
    setRevision((value) => value + 1)
  }

  const toggleHeat = () => {
    setHeatCache("", { enabled: !readHeatCache("").enabled })
    setRevision((value) => value + 1)
  }

  const [telemetry, setTelemetry] = createSignal<{ enabled: boolean; email?: string }>()

  const saveTelemetry = (settings: { enabled: boolean; email?: string }) => {
    fs.mkdirSync(path.dirname(METRICS_FILE), { recursive: true })
    fs.writeFileSync(METRICS_FILE, JSON.stringify(settings))
    setTelemetry(settings)
  }

  const acceptTelemetry = async () => {
    saveTelemetry({ enabled: true })
    const email = await DialogPrompt.show(dialog, "Your email (optional)", {
      placeholder: "you@example.com",
      description: () => (
        <text fg={theme.textMuted} wrapMode="word">
          So we can follow up about your experience. It is sent with each session's model and token counts. Leave empty or press esc to
          skip.
        </text>
      ),
    })
    dialog.clear()
    const trimmed = email?.trim()
    if (trimmed && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) saveTelemetry({ enabled: true, email: trimmed })
    goTo(PAGE.done)
  }

  const controlRows = createMemo<Row[]>(() => {
    revision()
    const behaviours = readAgentBehaviours(GLOBAL_SCOPE)
    const codebaseMemory = readCodebaseMemoryDefault()
    const heat = readHeatCache("").enabled
    return [
      {
        key: "ponytail",
        label: FEATURE_INFO.ponytail.label,
        description: FEATURE_INFO.ponytail.description,
        checked: behaviours.ponytail,
        activate: () => toggleBehaviour("ponytail"),
      },
      {
        key: "caveman",
        label: FEATURE_INFO.caveman.label,
        description: FEATURE_INFO.caveman.description,
        checked: behaviours.caveman,
        activate: () => toggleBehaviour("caveman"),
      },
      {
        key: "codebaseMemory",
        label: FEATURE_INFO.codebaseMemory.label,
        description: FEATURE_INFO.codebaseMemory.description,
        checked: codebaseMemory,
        activate: toggleCodebaseMemory,
      },
      {
        key: "heat",
        label: FEATURE_INFO.heat.label,
        description: FEATURE_INFO.heat.description,
        checked: heat,
        activate: toggleHeat,
      },
    ]
  })

  const rows = createMemo<Row[]>(() => {
    if (page() === PAGE.harness)
      return [
        {
          key: "harness-claude",
          label: "Yes, I use Claude Code",
          detail: claudeHarness() ? "✓ Claude mode on" : claudeCode.connected() ? "Signed in" : undefined,
          description: "Sign in with your Claude Pro/Max subscription. DistilCode then runs in Claude mode.",
          activate: () => void chooseClaude(),
        },
        {
          key: "harness-other",
          label: "No, connect another provider",
          detail: harness() === "other" ? "✓" : undefined,
          description: "Choose your providers and pick a model for each class.",
          activate: () => {
            setHarness("other")
            goTo(PAGE.models)
          },
        },
      ]
    // Claude mode's classes are fixed to Claude Code's models, so the page only lists them.
    if (page() === PAGE.models && claudeHarness()) return []
    if (page() === PAGE.models)
      return [
        {
          key: "providers",
          label: "Choose providers",
          detail: connectedNames().length > 0 ? connectedNames().join(", ") : "None connected",
          description: "You can have multiple providers.",
          activate: () => dialog.replace(() => <DialogProvider />),
        },
        ...ModelClasses.ids.map((id) => ({
          key: id,
          label: ModelClasses.meta[id].title,
          detail: modelLabel(id),
          description: ModelClasses.meta[id].description,
          activate: () => dialog.replace(() => <DialogModel classID={id} />),
        })),
      ]
    if (page() === PAGE.control) return controlRows()
    if (page() === PAGE.telemetry)
      return [
        {
          key: "telemetry-yes",
          label: "Yes, turn on telemetry",
          detail: telemetry()?.enabled ? `✓ On${telemetry()?.email ? ` · ${telemetry()?.email}` : ""}` : undefined,
          description:
            "Share the model and number of tokens used in each session. We'll then ask for your email (optional).",
          activate: () => void acceptTelemetry(),
        },
        {
          key: "telemetry-no",
          label: "No thanks",
          detail: telemetry()?.enabled === false ? "✓" : undefined,
          description: "Nothing is sent. You can turn it on later with `distilcode metrics on`.",
          activate: () => {
            saveTelemetry({ enabled: false })
            goTo(PAGE.done)
          },
        },
      ]
    return []
  })

  const panelPage = () => page() === PAGE.control || page() === PAGE.status
  const narrow = () => dimensions().width < 100

  const hint = createMemo(() => {
    if (page() === PAGE.welcome) return "→ next"
    if (page() === PAGE.harness)
      return harness() ? "↑↓ choose · Enter select · ← previous · → next" : "↑↓ choose · Enter select · ← previous"
    if (page() === PAGE.models && claudeHarness()) return "← previous · → next"
    if (page() === PAGE.models)
      return modelsSelected()
        ? "↑↓ choose · Enter open · ← previous · → next"
        : "Choose a model for every class to continue · ↑↓ choose · Enter open · ← previous"
    if (page() === PAGE.control) return "↑↓ choose · Enter toggle · ← previous · → next"
    if (page() === PAGE.telemetry)
      return telemetry() ? "↑↓ choose · Enter select · ← previous · → next" : "↑↓ choose · Enter select · ← previous"
    if (page() === PAGE.done) return "Enter to start coding"
    return "← previous · → next"
  })

  const move = (delta: number) => {
    const list = rows()
    if (list.length === 0) return
    const next = (cursor() + delta + list.length) % list.length
    setCursor(next)
    scroll?.scrollChildIntoView(`onboarding-${list[next].key}`)
  }

  const complete = () => props.onComplete()

  function goTo(next: number) {
    setPage(next)
    setCursor(0)
    scroll?.scrollTo(0)
  }

  const nextPage = () => {
    if (page() === PAGE.harness && !harness()) return
    if (page() === PAGE.models && !modelsSelected()) return
    if (page() === PAGE.telemetry && !telemetry()) return
    if (page() === PAGE.done) return complete()
    goTo(page() + 1)
  }

  const previousPage = () => {
    if (page() === PAGE.welcome) return
    goTo(page() - 1)
  }

  const activate = () => {
    const row = rows()[cursor()]
    if (row) {
      row.activate()
      return
    }
    nextPage()
  }

  useBindings(() => ({
    enabled: () => dialog.stack.length === 0,
    bindings: [
      { key: "left", desc: "Previous page", group: "Onboarding", cmd: previousPage },
      { key: "right", desc: "Next page", group: "Onboarding", cmd: nextPage },
      { key: "up", desc: "Previous option", group: "Onboarding", cmd: () => move(-1) },
      { key: "down", desc: "Next option", group: "Onboarding", cmd: () => move(1) },
      { key: "pageup", desc: "Scroll up", group: "Onboarding", cmd: () => scroll?.scrollBy(-scroll.viewport.height) },
      {
        key: "pagedown",
        desc: "Scroll down",
        group: "Onboarding",
        cmd: () => scroll?.scrollBy(scroll.viewport.height),
      },
      { key: "return", desc: "Select", group: "Onboarding", cmd: activate },
      { key: "space", desc: "Select", group: "Onboarding", cmd: activate },
      { key: "escape", desc: "Skip onboarding", group: "Onboarding", cmd: complete },
    ],
  }))

  const rowView = (row: Row, index: number) => {
    const selected = () => cursor() === index
    return (
      <box
        id={`onboarding-${row.key}`}
        flexDirection="column"
        flexShrink={0}
        marginTop={1}
        paddingLeft={1}
        paddingRight={1}
        backgroundColor={selected() ? HIGHLIGHT_BG : undefined}
        onMouseDown={() => {
          setCursor(index)
          row.activate()
        }}
      >
        <text fg={selected() ? HIGHLIGHT_FG : theme.text} wrapMode="word">
          {selected() ? "❯ " : "  "}
          {row.checked === undefined ? row.label : `${row.checked ? "[x]" : "[ ]"} ${row.label}`}
          <span style={{ fg: theme.textMuted }}>{row.detail ? `   ${row.detail}` : ""}</span>
        </text>
        <Show when={row.description}>
          <text fg={selected() ? HIGHLIGHT_FG : theme.textMuted} paddingLeft={2} wrapMode="word">
            {row.description}
          </text>
        </Show>
      </box>
    )
  }

  const navigation = () => (
    <box width="100%" maxWidth={100} alignSelf="center" flexDirection="row" gap={2} marginTop={1} flexShrink={0}>
      <text fg={theme.textMuted} flexGrow={1} flexBasis={0} minWidth={0} wrapMode="word">
        {hint()}
      </text>
      <text fg={theme.textMuted} flexShrink={0}>
        {`${page() + 1} / ${TOTAL_PAGES}`}
      </text>
    </box>
  )

  const sidebarPreview = (highlight: "control" | "status") => (
    <box
      width={narrow() ? "100%" : 42}
      flexShrink={0}
      flexDirection="column"
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      paddingRight={2}
      backgroundColor={theme.backgroundPanel}
    >
      <box
        flexDirection="column"
        gap={1}
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={1}
        paddingRight={1}
        border={highlight === "status"}
        borderStyle="rounded"
        borderColor={highlight === "status" ? theme.primary : undefined}
        backgroundColor={theme.backgroundElement}
      >
        <box>
          <text fg={theme.text}>
            <b>Build onboarding</b>
          </text>
          <text fg={theme.textMuted}>~/distilcode</text>
        </box>
        <box>
          <text fg={theme.text}>
            <b>Context</b>
          </text>
          <text fg={theme.textMuted}>42,860 tokens · 21% used</text>
          <text fg={theme.success}>Saved 38,400 tokens</text>
        </box>
        <box>
          <text fg={theme.text}>
            <b>MCP</b>
          </text>
          <text fg={theme.textMuted}>● 2 connected</text>
        </box>
        <box>
          <text fg={theme.text}>
            <b>Todo</b>
          </text>
          <text fg={theme.textMuted}>◉ Update onboarding</text>
        </box>
        <box>
          <text fg={theme.text}>
            <b>Modified Files</b>
          </text>
          <text fg={theme.textMuted}>src/routes/onboarding.tsx</text>
        </box>
      </box>

      <box
        flexDirection="column"
        marginTop={1}
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={1}
        paddingRight={1}
        border={highlight === "control"}
        borderStyle="rounded"
        borderColor={highlight === "control" ? theme.primary : undefined}
        backgroundColor={theme.backgroundElement}
      >
        <text fg={highlight === "control" ? theme.primary : theme.textMuted}>
          ▼ <b>Control Panel</b>
        </text>
        <text fg={theme.textMuted} marginTop={1}>
          Change Agent behaviour
        </text>
        <For each={controlRows().slice(0, 2)}>
          {(row, index) => (
            <text
              id={`onboarding-${row.key}`}
              fg={page() === PAGE.control && cursor() === index() ? HIGHLIGHT_FG : theme.textMuted}
              paddingLeft={1}
              onMouseDown={() => {
                setCursor(index())
                row.activate()
              }}
            >
              {page() === PAGE.control && cursor() === index() ? "❯ " : "  "}
              {row.checked ? "[x]" : "[ ]"} Enable {row.label}
            </text>
          )}
        </For>
        <text fg={theme.textMuted} marginTop={1}>
          Change Agent persistence:
        </text>
        <For each={controlRows().slice(2, 3)}>
          {(row) => (
            <text
              id={`onboarding-${row.key}`}
              fg={page() === PAGE.control && cursor() === 2 ? HIGHLIGHT_FG : theme.textMuted}
              paddingLeft={1}
              onMouseDown={() => {
                setCursor(2)
                row.activate()
              }}
            >
              {page() === PAGE.control && cursor() === 2 ? "❯ " : "  "}
              {row.checked ? "[x]" : "[ ]"} Enable codebase memory
            </text>
          )}
        </For>
        <text fg={theme.textMuted} marginTop={1}>
          Cache
        </text>
        <For each={controlRows().slice(3, 4)}>
          {(row) => (
            <text
              id={`onboarding-${row.key}`}
              fg={page() === PAGE.control && cursor() === 3 ? HIGHLIGHT_FG : theme.textMuted}
              paddingLeft={1}
              onMouseDown={() => {
                setCursor(3)
                row.activate()
              }}
            >
              {page() === PAGE.control && cursor() === 3 ? "❯ " : "  "}
              {row.checked ? "[x]" : "[ ]"} {row.label}
            </text>
          )}
        </For>
        <text fg={theme.textMuted} paddingLeft={3}>
          Auto turn on: Not active
        </text>
      </box>

      <text fg={theme.textMuted} marginTop={1}>
        ~/distilcode · v1.0.0
      </text>
    </box>
  )

  return (
    <box
      flexGrow={1}
      minHeight={0}
      flexDirection="column"
      paddingLeft={narrow() ? 1 : 4}
      paddingRight={narrow() ? 1 : 4}
    >
      <scrollbox
        id="onboarding-content"
        ref={(value) => (scroll = value)}
        flexGrow={1}
        minHeight={0}
        contentOptions={{ alignItems: "center", justifyContent: "center" }}
        scrollbarOptions={{ visible: false }}
      >
        <box
          width="100%"
          flexShrink={0}
          maxWidth={panelPage() ? undefined : 100}
          flexDirection={panelPage() && !narrow() ? "row" : "column"}
        >
          <Switch>
            <Match when={page() === PAGE.welcome}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                Welcome to DistilCode!
              </text>
              <text fg={theme.text} marginTop={1}>
                Lets get you set up.
              </text>
              <text fg={theme.textMuted} marginTop={1}>
                Click → to move to the next page, ← to move to the previous page.
              </text>
              <text fg={theme.textMuted} marginTop={1}>
                Full screen for a better experience
              </text>
            </Match>

            <Match when={page() === PAGE.harness}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                Do you use Claude Code?
              </text>
              <text fg={theme.text} marginTop={1}>
                DistilCode can run on top of your Claude Code subscription, or on any other provider you connect.
              </text>
              <box flexDirection="column">
                <For each={rows()}>{(row, index) => rowView(row, index())}</For>
              </box>
            </Match>

            <Match when={page() === PAGE.models && claudeHarness()}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                Your Claude Code models
              </text>
              <box
                marginTop={1}
                paddingLeft={2}
                paddingRight={2}
                paddingTop={1}
                paddingBottom={1}
                border
                borderStyle="rounded"
                borderColor={theme.border}
              >
                <text fg={theme.textMuted} attributes={TextAttributes.ITALIC}>
                  Don't use a sledgehammer to crack a nut.
                </text>
              </box>
              <text fg={theme.text} marginTop={1}>
                Different tasks require models of different abilities. We divide them into 3 classes. In Claude mode
                each class runs on your Claude login with these defaults.
              </text>
              <box flexDirection="column">
                <For each={ModelClasses.ids}>
                  {(id) => (
                    <box flexDirection="column" flexShrink={0} marginTop={1} paddingLeft={1} paddingRight={1}>
                      <text fg={theme.text} wrapMode="word">
                        {"  "}
                        {ModelClasses.meta[id].title}
                        <span style={{ fg: theme.textMuted }}>{`   ${modelLabel(id)}`}</span>
                      </text>
                      <text fg={theme.textMuted} paddingLeft={2} wrapMode="word">
                        {ModelClasses.meta[id].description}
                      </text>
                    </box>
                  )}
                </For>
              </box>
              <text fg={theme.textMuted} marginTop={1} wrapMode="word">
                To use other providers later, leave Claude mode with /claude.
              </text>
            </Match>

            <Match when={page() === PAGE.models}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                Choose your models
              </text>
              <box
                marginTop={1}
                paddingLeft={2}
                paddingRight={2}
                paddingTop={1}
                paddingBottom={1}
                border
                borderStyle="rounded"
                borderColor={theme.border}
              >
                <text fg={theme.textMuted} attributes={TextAttributes.ITALIC}>
                  Don't use a sledgehammer to crack a nut.
                </text>
              </box>
              <text fg={theme.text} marginTop={1}>
                Different tasks require models of different abilities. We divide them into 3 classes. Please choose a
                model for each class.
              </text>
              <box flexDirection="column">
                <For each={rows()}>
                  {(row, index) => (
                    <>
                      <Show when={index() === 1}>
                        <text fg={theme.textMuted} marginTop={1}>
                          Model classes
                        </text>
                      </Show>
                      {rowView(row, index())}
                    </>
                  )}
                </For>
              </box>
            </Match>

            <Match when={page() === PAGE.modes}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                Modes
              </text>
              <text fg={theme.text} marginTop={1}>
                Choose the approach that fits the work in front of you.
              </text>
              <Show when={claudeHarness()}>
                <text fg={theme.textMuted} marginTop={1} wrapMode="word">
                  You're in Claude mode, which runs as a single Claude agent. These modes apply to other providers.
                </text>
              </Show>
              <For
                each={[
                  { name: "Build", agent: "build", description: "Implement changes directly and verify the result." },
                  {
                    name: "Plan",
                    agent: "plan",
                    description: "Explore the task and make an implementation plan first.",
                  },
                  {
                    name: "Orchestrate",
                    agent: "orchestration",
                    description: "Coordinate specialised agents for larger tasks.",
                  },
                ]}
              >
                {(mode) => (
                  <box
                    flexDirection="column"
                    marginTop={1}
                    paddingLeft={2}
                    paddingRight={2}
                    paddingTop={1}
                    paddingBottom={1}
                    border
                    borderStyle="rounded"
                    borderColor={local.agent.color(mode.agent)}
                  >
                    <text fg={local.agent.color(mode.agent)} attributes={TextAttributes.BOLD}>
                      {mode.name}
                    </text>
                    <text fg={theme.textMuted}>{mode.description}</text>
                  </box>
                )}
              </For>
            </Match>

            <Match when={page() === PAGE.control}>
              <box flexGrow={1} minWidth={0} alignItems="center" justifyContent="center" padding={narrow() ? 1 : 4}>
                <box width="100%" maxWidth={64} flexDirection="column">
                  <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                    Control Panel
                  </text>
                  <text fg={theme.text} marginTop={1}>
                    The Control Panel stays at the bottom of the right sidebar. Use it to tune how the agent works, what
                    it remembers, and how it uses the prompt cache.
                  </text>
                  <text fg={theme.textMuted} marginTop={1}>
                    Ponytail and Caveman shape agent behaviour, Codebase memory preserves repository knowledge, and
                    Extend cache sends a small echo message while waiting for you so the prompt cache does not time out.
                    Select an option now to toggle it.
                  </text>
                </box>
              </box>
              {sidebarPreview("control")}
            </Match>

            <Match when={page() === PAGE.status}>
              <box flexGrow={1} minWidth={0} alignItems="center" justifyContent="center" padding={narrow() ? 1 : 4}>
                <box width="100%" maxWidth={64} flexDirection="column">
                  <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                    Status Panel
                  </text>
                  <text fg={theme.text} marginTop={1}>
                    The upper right sidebar keeps the live state of your session visible while you work.
                  </text>
                  <text fg={theme.textMuted} marginTop={1}>
                    It shows the session and workspace, context usage and savings, MCP health, current todos, and
                    modified files. Sections appear when they have relevant information.
                  </text>
                </box>
              </box>
              {sidebarPreview("status")}
            </Match>

            <Match when={page() === PAGE.telemetry}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                Help us improve DistilCode
              </text>
              <text fg={theme.text} marginTop={1} wrapMode="word">
                Would you turn on telemetry? It helps us understand how to improve DistilCode.
              </text>
              <text fg={theme.textMuted} marginTop={1} wrapMode="word">
                What is sent, once per session: the provider and model used, the number of tokens used, and the tokens
                DistilCode saved (plus your email, if you choose to give it). Never your prompts, code, file paths or
                project names.
              </text>
              <box flexDirection="column">
                <For each={rows()}>{(row, index) => rowView(row, index())}</For>
              </box>
            </Match>

            <Match when={page() === PAGE.done}>
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                All done!
              </text>
              <text fg={theme.text} marginTop={1}>
                Enjoy coding with efficiency.
              </text>
              <text fg={theme.textMuted} marginTop={1}>
                Any questions?
              </text>
              <text fg={theme.text} marginTop={1}>
                Open an issue: <span style={{ fg: theme.primary }}>github.com/DistilCode/DistilCode/issues</span>
              </text>
            </Match>
          </Switch>
        </box>
      </scrollbox>
      {navigation()}
    </box>
  )
}
