import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "../builtins"
import type { Renderable } from "@opentui/core"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { CodebaseMemory } from "@opencode-ai/core/codebase-memory"
import { readyRepoKey } from "@opencode-ai/core/repo-key"
import { Jev } from "@opencode-ai/core/jev"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import { useLocal } from "../../context/local"
import { Spinner } from "../../component/spinner"
import { useBindings } from "../../keymap"
import type { AgentBehaviourKey, AgentBehaviourScope } from "../util/agent-behaviours"
import {
  clearAgentBehaviour,
  HEAT_CACHE_LIMITS,
  readAgentBehaviours,
  readHeatCache,
  readCodebaseMemoryEnabled,
  readSmartCompactEnabled,
  repoKey,
  setAgentBehaviour,
  setHeatCache,
  setHeatCacheScoped,
  setSmartCompactEnabled,
  setRepoCodebaseMemory,
} from "../util/agent-behaviours"

const id = "internal:sidebar-control-panel"

type NumericKey = "autoAt" | "maxMessages"
type InfoKey = AgentBehaviourKey | "codebaseMemory" | "smartCompact" | "heat" | NumericKey

const OPTION_INFO: Record<InfoKey | "jevEndpoint", { title: string; info: string }> = {
  ponytail: {
    title: "Ponytail",
    info: "Full-intensity efficiency — reuse existing code, standard library, and native features before writing the minimum code that works. Active by default for main agents; say 'stop ponytail' or 'normal mode' to stop.",
  },
  caveman: {
    title: "Caveman",
    info: "Terse answers without losing technical substance. Removes fluff while keeping code, commands, paths, and errors exact. Off by default.",
  },
  smartCompact: {
    title: "smartCompact",
    info: "Lets Jev pick when non-frontier models write their handoff summary, from 25k tokens of growth up to a 45k hard limit. Off: summarize is demanded at 25k and other tools are refused past 35k. On by default; toggling keeps the cache. Jev runs on your Class 3 model, or on your Jev endpoint when one is set.",
  },
  jevEndpoint: {
    title: "Jev endpoint",
    info: "Your own decision service for AutoJev and smartCompact. When empty, your Class 3 model decides. Leave empty to remove it. DISTILCODE_JEV_URL and DISTILCODE_JEV_API_KEY override it.",
  },
  codebaseMemory: {
    title: "Codebase memory",
    info: "Builds persistent repository, module, feature, and command knowledge for the main and explore agents.",
  },
  heat: {
    title: "Extend cache",
    info: "Refreshes the prompt cache every 4 minutes while waiting for a tool or your answer. You can also keep it warm until the chat closes.",
  },
  maxMessages: {
    title: "Max continuous refreshes",
    info: "Maximum consecutive cache refresh requests. Resets when a normal model turn resumes.",
  },
  autoAt: {
    title: "Auto turn on",
    info: "Automatically enable Extend cache once the context passes this many tokens while the chat is open. Leave empty for 'Not active'.",
  },
}

const TITLES: Record<AgentBehaviourKey, string> = {
  ponytail: "Ponytail",
  caveman: "Caveman",
}

function checkbox(enabled: boolean): string {
  return enabled ? "[x]" : "[ ]"
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${value / 1_000_000}M`
  if (value >= 1_000) return `${value / 1_000}k`
  return String(value)
}

function promptJevSetting(
  api: TuiPluginApi,
  input: { title: string; placeholder: string; value: string },
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let done = false
    const finish = (value: string | undefined) => {
      if (done) return
      done = true
      resolve(value)
    }
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogPrompt
          title={input.title}
          placeholder={input.placeholder}
          value={input.value}
          onConfirm={(text) => {
            finish(text.trim())
            api.ui.dialog.clear()
          }}
          onCancel={() => {
            finish(undefined)
            api.ui.dialog.clear()
          }}
        />
      ),
      () => finish(undefined),
    )
  })
}

function promptNumber(api: TuiPluginApi, key: NumericKey, current: number): Promise<number | undefined> {
  const limits = HEAT_CACHE_LIMITS[key]
  const allowInactive = key === "autoAt"
  return new Promise((resolve) => {
    let done = false
    const finish = (value: number | undefined) => {
      if (done) return
      done = true
      resolve(value)
    }
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogPrompt
          title={OPTION_INFO[key].title}
          placeholder={key === "maxMessages" ? "Positive number" : `${limits.min} - ${limits.max}`}
          value={allowInactive && current === 0 ? "" : String(current)}
          onConfirm={(text) => {
            const trimmed = text.trim().replace(/[,_ ]/g, "")
            if (allowInactive && (trimmed === "" || trimmed.toLowerCase() === "not active")) {
              finish(0)
              api.ui.dialog.clear()
              return
            }
            const parsed = Number(trimmed)
            if (!Number.isFinite(parsed) || parsed <= 0) {
              api.ui.toast({ message: "Enter a number", variant: "error" })
              return
            }
            finish(Math.min(limits.max, Math.max(limits.min, Math.round(parsed))))
            api.ui.dialog.clear()
          }}
          onCancel={() => {
            finish(undefined)
            api.ui.dialog.clear()
          }}
        />
      ),
      () => finish(undefined),
    )
  })
}

const HIGHLIGHT_BG = "#1e3448"
const HIGHLIGHT_FG = "#9ecbff"

const [focused, setFocused] = createSignal(false)
const [mounted, setMounted] = createSignal(false)
const [revision, setRevision] = createSignal(0)
const [maximized, setMaximized] = createSignal(true)

let savedFocus: Renderable | null = null
let popMode: (() => void) | undefined

const memoryJobs = new Map<string, Promise<void>>()
function generateMemory(api: TuiPluginApi, updating: boolean): Promise<void> {
  const path = { worktree: api.state.path.worktree, directory: api.state.path.directory }
  const repo = readyRepoKey(path)
  if (!repo) return Promise.resolve()
  const running = memoryJobs.get(repo)
  if (running) return running
  const job = (async () => {
    const memory = CodebaseMemory.initialize(repo, path.worktree === "/" ? path.directory : path.worktree)
    const directory = memory.root
    CodebaseMemory.markGenerating(repo, updating)
    setRevision((value) => value + 1)
    const created = await api.client.session.create({
      directory,
      title: updating ? "Update codebase memory" : "Create codebase memory",
      agent: "codebase-memory",
      metadata: { codebaseMemory: true },
    })
    if (!created.data) throw new Error("Unable to create the codebase memory session")
    const result = await api.client.session
      .prompt({
        sessionID: created.data.id,
        directory,
        agent: "codebase-memory",
        parts: [
          {
            type: "text",
            text: `${updating ? "Refresh" : "Create"} persistent repository overview and feature memory. Follow your repository exploration instructions and persist memory using repoOverview and the feature tools. For existing features, retrieve and verify them before modifying or removing them. Do not return the memory in your response.`,
          },
        ],
      })
      .finally(() =>
        api.client.session.delete({ sessionID: created.data!.id, directory }).catch(() => undefined),
      )
    if (!result.data || result.data.info.error) throw new Error("The codebase memory agent failed")
    const saved = CodebaseMemory.read(repo)
    if (!saved?.content?.repositoryOverview.trim() || !Object.keys(saved.features ?? {}).length) throw new Error("The codebase memory agent did not persist an overview and features")
    CodebaseMemory.markReady(repo)
    api.ui.toast({ message: updating ? "Codebase memory updated" : "Codebase memory ready", variant: "success" })
  })()
    .catch((error) => {
      CodebaseMemory.markError(repo)
      if (!updating) {
        setRepoCodebaseMemory(false, path)
        setRevision((value) => value + 1)
      }
      api.ui.toast({ message: error instanceof Error ? error.message : "Codebase memory failed", variant: "error" })
    })
    .finally(() => {
      memoryJobs.delete(repo)
      setRevision((value) => value + 1)
    })
  memoryJobs.set(repo, job)
  return job
}

function focusPanel(api: TuiPluginApi) {
  if (focused() || !mounted()) return
  savedFocus = api.renderer.currentFocusedRenderable ?? null
  savedFocus?.blur()
  popMode = api.mode.push("control_panel")
  setFocused(true)
  setMaximized(true)
}

function blurPanel(api?: TuiPluginApi) {
  if (!focused()) return
  popMode?.()
  popMode = undefined
  setFocused(false)
  if (api?.route.current.name === "session") setMaximized(false)
  const restore = savedFocus
  savedFocus = null
  if (restore && !restore.isDestroyed) {
    setTimeout(() => restore.focus(), 1)
  }
}

function confirmCacheBreak(api: TuiPluginApi): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogConfirm
          title="Changing behaviour mid run will break cache"
          message="Are you sure you want to continue?"
          onConfirm={() => resolve(true)}
          onCancel={() => resolve(false)}
        />
      ),
      () => resolve(undefined),
    )
  })
}

function pickScope(api: TuiPluginApi, title: string): Promise<AgentBehaviourScope | undefined> {
  return new Promise((resolve) => {
    let done = false
    const finish = (value: AgentBehaviourScope | undefined) => {
      if (done) return
      done = true
      resolve(value)
    }
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogSelect
          title={`Enable ${title}`}
          flat
          skipFilter
          options={[
            { title: "Enable once", value: "once" as const, description: "Applies to this session only." },
            {
              title: "Enable for this repo",
              value: "repo" as const,
              description: "Remembered for this repository across sessions.",
            },
            {
              title: "Keep default enabled always",
              value: "always" as const,
              description: "Remembered as the default for every repository.",
            },
          ]}
          onSelect={(option) => {
            finish(option?.value)
            api.ui.dialog.clear()
          }}
        />
      ),
      () => finish(undefined),
    )
  })
}

function pickKeepWarm(api: TuiPluginApi, current: boolean): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    let done = false
    const finish = (value: boolean | undefined) => {
      if (done) return
      done = true
      resolve(value)
    }
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogSelect
          title="Keep the extended cache warm until this chat closes?"
          flat
          skipFilter
          current={current}
          options={[
            { title: "No — stop warming after the refresh limit", value: false },
            { title: "Yes — keep warming until this chat closes", value: true },
          ]}
          onSelect={(option) => {
            finish(option.value)
            api.ui.dialog.clear()
          }}
        />
      ),
      () => finish(undefined),
    )
  })
}

function pickHeatAction(api: TuiPluginApi): Promise<"disable" | "configure" | undefined> {
  return new Promise((resolve) => {
    let done = false
    const finish = (value: "disable" | "configure" | undefined) => {
      if (done) return
      done = true
      resolve(value)
    }
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogSelect
          title="Extend cache is enabled"
          flat
          skipFilter
          options={[
            { title: "Disable extend cache", value: "disable" as const },
            { title: "Configure extend cache", value: "configure" as const },
          ]}
          onSelect={(option) => {
            finish(option.value)
            api.ui.dialog.clear()
          }}
        />
      ),
      () => finish(undefined),
    )
  })
}

function confirmHeat(api: TuiPluginApi, keepWarm: boolean, maxMessages: number, scope: AgentBehaviourScope): Promise<boolean> {
  return new Promise((resolve) => {
    api.ui.dialog.replace(
      () => (
        <api.ui.DialogConfirm
          title="Press Enter to continue"
          message={`Keep warm until closed: ${keepWarm ? "Yes" : "No"} · Max continuous refreshes: ${maxMessages} · ${scope === "once" ? "Enable once" : scope === "repo" ? "Enable for current repo" : "Enable always"}`}
          onConfirm={() => resolve(true)}
          onCancel={() => resolve(false)}
        />
      ),
      () => resolve(false),
    )
  })
}

function View(props: { api: TuiPluginApi; session_id: string }) {
  const theme = () => props.api.theme.current
  const [section, setSection] = createSignal(0)
  const [index, setIndex] = createSignal(0)
  const [infoKey, setInfoKey] = createSignal<InfoKey>("ponytail")
  const focusShortcut = createMemo(() =>
    props.api.tuiConfig.keybinds
      .get("control_panel.focus")
      .map((binding) => props.api.keys.formatSequence(Array.from(props.api.keymap.parseKeySequence(binding.key))))
      .filter(Boolean)
      .join(", "),
  )

  onMount(() => {
    setMounted(true)
    setMaximized(props.session_id === "")
  })
  // Paths sync after mount; wait for a resolved key before generating.
  createEffect(() => {
    revision()
    const repo = readyRepoKey(props.api.state.path)
    if (!repo || memoryJobs.has(repo)) return
    if (!readCodebaseMemoryEnabled(props.api.state.path)) return
    const memory = CodebaseMemory.read(repo)
    if (memory?.root && memory.content && Object.keys(memory.features ?? {}).length) return
    void generateMemory(props.api, false)
  })
  onCleanup(() => {
    setMounted(false)
    blurPanel()
  })

  const local = useLocal()
  const root = createMemo(() => repoKey(props.api.state.path))
  const behaviours = createMemo(() => {
    revision()
    return readAgentBehaviours({ ...props.api.state.path, sessionID: props.session_id })
  })
  const codebaseMemory = createMemo(() => {
    revision()
    return readCodebaseMemoryEnabled(props.api.state.path)
  })
  const smartCompact = createMemo(() => {
    revision()
    return readSmartCompactEnabled()
  })
  const memory = createMemo(() => {
    revision()
    return CodebaseMemory.read(root())
  })
  const heat = createMemo(() => {
    revision()
    return readHeatCache(props.session_id, root())
  })

  type Row = {
    key: InfoKey
    section: number
    label: string
    enabled: boolean
    numeric?: boolean
    value?: string
  }

  const rows = createMemo<Row[]>(() => {
    const list: Row[] = [
      { key: "ponytail", section: 0, label: "Enable Ponytail", enabled: behaviours().ponytail },
      { key: "caveman", section: 0, label: "Enable Caveman", enabled: behaviours().caveman },
      // Claude mode runs Claude Code's own context management, so smartCompact has nothing to gate there.
      ...(local.agent.current()?.name === ModelClasses.claudeCode.agent
        ? []
        : [{ key: "smartCompact" as const, section: 2, label: "Enable smartCompact", enabled: smartCompact() }]),
      { key: "codebaseMemory", section: 1, label: "Enable codebase memory", enabled: codebaseMemory() },
      { key: "heat", section: 2, label: "Extend cache", enabled: heat().enabled },
    ]
    if (heat().enabled || props.session_id === "") {
      const config = heat()
      list.push({
        key: "autoAt",
        section: 2,
        label: "Auto turn on",
        enabled: false,
        numeric: true,
        value: config.autoAt > 0 ? formatTokens(config.autoAt) : "Not active",
      })
    }
    return list
  })
  const sectionRows = createMemo(() => rows().filter((row) => row.section === section()))

  const move = (delta: number) => {
    const list = sectionRows()
    if (list.length === 0) return
    const next = (index() + delta + list.length) % list.length
    setIndex(next)
    setInfoKey(list[next].key)
  }

  const switchSection = () => {
    const next = (section() + 1) % 3
    setSection(next)
    setIndex(0)
    setInfoKey(rows().find((row) => row.section === next)!.key)
  }

  const editNumber = async (key: NumericKey) => {
    const api = props.api
    const value = await promptNumber(api, key, readHeatCache(props.session_id, root())[key])
    if (value === undefined) return
    if (focused()) api.renderer.currentFocusedRenderable?.blur()
    setHeatCache(props.session_id, { [key]: value })
    setRevision((current) => current + 1)
    api.ui.toast({
      message: `${OPTION_INFO[key].title} set to ${value === 0 ? "Not active" : formatTokens(value)}`,
      variant: "success",
    })
  }

  const toggle = async (key: InfoKey) => {
    const api = props.api
    if (key === "autoAt" || key === "maxMessages") {
      await editNumber(key)
      return
    }
    if (key === "smartCompact") {
      // Only changes tool outputs, so no cache-break confirmation.
      const enabled = !smartCompact()
      setSmartCompactEnabled(enabled)
      setRevision((value) => value + 1)
      api.ui.toast({ message: enabled ? "smartCompact enabled" : "smartCompact disabled", variant: "success" })
      return
    }
    if (key === "codebaseMemory") {
      if (!readyRepoKey(props.api.state.path)) {
        api.ui.toast({ message: "Paths are still syncing. Try again in a moment.", variant: "error" })
        return
      }
      const enabled = !codebaseMemory()
      setRepoCodebaseMemory(enabled, props.api.state.path)
      setRevision((value) => value + 1)
      api.ui.toast({
        message: enabled ? "Codebase memory enabled" : "Codebase memory disabled",
        variant: "success",
      })
      if (enabled && !memory()?.content) void generateMemory(api, false)
      return
    }
    if (key === "heat") {
      if (!heat().enabled) {
        setHeatCache(props.session_id, { enabled: true })
        setRevision((value) => value + 1)
        api.ui.toast({ message: "Extend cache enabled", variant: "success" })
        return
      }
      const action = await pickHeatAction(api)
      if (action === "disable") {
        setHeatCache(props.session_id, { enabled: false })
        setRevision((value) => value + 1)
        api.ui.toast({ message: "Extend cache disabled", variant: "success" })
        return
      }
      if (action !== "configure") return
      const keepWarm = await pickKeepWarm(api, heat().keepWarmUntilClosed)
      if (keepWarm === undefined) return
      const maxMessages = await promptNumber(api, "maxMessages", heat().maxMessages)
      if (maxMessages === undefined) return
      const scope = await pickScope(api, "Extend cache")
      if (!scope) return
      if (scope === "repo" && !readyRepoKey(api.state.path)) {
        api.ui.toast({ message: "Paths are still syncing. Try again in a moment.", variant: "error" })
        return
      }
      if (!(await confirmHeat(api, keepWarm, maxMessages, scope))) return
      setHeatCacheScoped({ sessionID: props.session_id, repo: root(), scope, keepWarmUntilClosed: keepWarm, maxMessages })
      setRevision((value) => value + 1)
      api.ui.toast({ message: "Extend cache settings saved", variant: "success" })
      return
    }
    const enabled = !behaviours()[key]
    if (api.state.session.messages(props.session_id).length > 0) {
      const confirmed = await confirmCacheBreak(api)
      if (!confirmed) return
      if (focused()) api.renderer.currentFocusedRenderable?.blur()
    }
    let scope: AgentBehaviourScope = "once"
    if (enabled) {
      const picked = await pickScope(api, TITLES[key])
      if (!picked) return
      scope = picked
      if (focused()) api.renderer.currentFocusedRenderable?.blur()
    }
    if (enabled) {
      setAgentBehaviour({ key, scope, workspaceRoot: root(), sessionID: props.session_id })
    } else {
      clearAgentBehaviour({ key, workspaceRoot: root(), sessionID: props.session_id })
    }
    setRevision((value) => value + 1)
    api.ui.toast({ message: `${TITLES[key]} ${enabled ? "enabled" : "disabled"}`, variant: "success" })
  }

  const toggleSelected = () => {
    const row = sectionRows()[index()]
    if (row) void toggle(row.key)
  }

  const toggleMaximized = () => {
    const next = !maximized()
    setMaximized(next)
    if (!next) blurPanel(props.api)
  }

  useBindings(() => ({
    enabled: focused() && !props.api.ui.dialog.open,
    bindings: [
      { key: "up", desc: "Previous option", group: "Control Panel", cmd: () => move(-1) },
      { key: "down", desc: "Next option", group: "Control Panel", cmd: () => move(1) },
      { key: "tab", desc: "Next section", group: "Control Panel", cmd: switchSection },
      { key: "return", desc: "Toggle option", group: "Control Panel", cmd: toggleSelected },
      { key: "space", desc: "Toggle option", group: "Control Panel", cmd: toggleSelected },
      { key: "escape", desc: "Back", group: "Control Panel", cmd: () => blurPanel(props.api) },
    ],
  }))

  const info = () => OPTION_INFO[infoKey()]
  const active = (rowSection: number) => focused() && section() === rowSection

  const rowView = (row: Row, selected: () => boolean) => (
    <box
      flexDirection="row"
      gap={1}
      paddingLeft={1}
      backgroundColor={selected() ? HIGHLIGHT_BG : undefined}
      onMouseUp={() => {
        setInfoKey(row.key)
        void toggle(row.key)
      }}
    >
      <text fg={selected() ? HIGHLIGHT_FG : theme().textMuted} wrapMode="none">
        {selected() ? "❯ " : "  "}
        {row.numeric ? `${row.label}: ${row.value}` : `${checkbox(row.enabled)} ${row.label}`}
      </text>
    </box>
  )

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      minHeight={0}
      marginTop={props.session_id ? 1 : 0}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={theme().backgroundElement}
    >
      <box flexDirection="row" gap={1} onMouseUp={toggleMaximized}>
        <text fg={theme().textMuted}>{maximized() ? "▼" : "▶"}</text>
        <text fg={active(0) ? theme().text : theme().textMuted}>
          <b>Control Panel</b>
        </text>
      </box>
      <Show when={!focused() && focusShortcut()}>
        <text fg={theme().textMuted}>Press {focusShortcut()} to switch here</text>
      </Show>
      <Show when={focused()}>
        <text fg={theme().textMuted}>[Tab] next section · [Esc] back</text>
      </Show>

      <Show when={maximized()}>
        <box marginTop={1} flexDirection="column">
          <box paddingLeft={1} backgroundColor={active(0) ? HIGHLIGHT_BG : undefined}>
            <text fg={active(0) ? HIGHLIGHT_FG : theme().textMuted}>Change Agent behaviour</text>
          </box>
          <For each={rows().filter((row) => row.section === 0)}>
            {(row, i) => rowView(row, () => focused() && section() === 0 && i() === index())}
          </For>
        </box>

        <box marginTop={1} flexDirection="column">
          <box paddingLeft={1} backgroundColor={active(1) ? HIGHLIGHT_BG : undefined}>
            <text fg={active(1) ? HIGHLIGHT_FG : theme().textMuted}>Change Agent persistence:</text>
          </box>
          <For each={rows().filter((row) => row.section === 1)}>
            {(row, i) => rowView(row, () => focused() && section() === 1 && i() === index())}
          </For>
          <Show when={codebaseMemory() && (memory()?.status === "creating" || memory()?.status === "updating")}>
            <box paddingLeft={3}>
              <Spinner color={theme().accent}>{memory()?.status === "updating" ? "Updating..." : "Creating..."}</Spinner>
            </box>
          </Show>
        </box>

        <box marginTop={1} flexDirection="column">
          <box paddingLeft={1} backgroundColor={active(2) ? HIGHLIGHT_BG : undefined}>
            <text fg={active(2) ? HIGHLIGHT_FG : theme().textMuted}>Others</text>
          </box>
          <For each={rows().filter((row) => row.section === 2)}>
            {(row, i) => rowView(row, () => focused() && section() === 2 && i() === index())}
          </For>
        </box>

        <Show when={focused()}>
          <box marginTop={1} flexDirection="column" flexShrink={1}>
            <text fg={theme().text}>
              <b>{info().title}</b>
            </text>
            <text fg={theme().textMuted} wrapMode="word">
              {info().info}
            </text>
          </box>
        </Show>
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.keymap.registerLayer({
    commands: [
      {
        name: "control_panel.focus",
        title: "Focus control panel",
        category: "System",
        namespace: "palette",
        run() {
          if (api.route.current.name !== "session" && api.route.current.name !== "home") return
          focusPanel(api)
        },
      },
      {
        name: "jev.setEndpoint",
        title: "Set Jev endpoint",
        category: "System",
        namespace: "palette",
        async run() {
          const saved = Jev.readSaved()
          const value = await promptJevSetting(api, {
            title: OPTION_INFO.jevEndpoint.title,
            placeholder: "https://… (empty: use your Class 3 model)",
            value: saved.url ?? "",
          })
          if (value === undefined) return
          const apiKey = value
            ? await promptJevSetting(api, {
                title: "Jev endpoint API key",
                placeholder: "Sent as a Bearer token (empty: none)",
                value: saved.apiKey ?? "",
              })
            : undefined
          if (value && apiKey === undefined) return
          try {
            Jev.writeEndpoint({ url: value, apiKey })
          } catch (error) {
            api.ui.toast({
              message: error instanceof Error ? error.message : "Could not save the Jev endpoint",
              variant: "error",
            })
            return
          }
          setRevision((current) => current + 1)
          api.ui.toast({
            message: Jev.endpointFromEnv()
              ? "Saved, but DISTILCODE_JEV_URL is set and takes precedence"
              : value
                ? "Jev endpoint saved"
                : "Jev endpoint removed; your Class 3 model decides",
            variant: "success",
          })
        },
      },
    ],
    bindings: api.tuiConfig.keybinds.gather("control_panel", ["control_panel.focus"]),
  })

  api.slots.register({
    order: 300,
    slots: {
      sidebar_control(_ctx, props) {
        return <View api={api} session_id={props.session_id} />
      },
      home_sidebar() {
        return <View api={api} session_id="" />
      },
    },
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
