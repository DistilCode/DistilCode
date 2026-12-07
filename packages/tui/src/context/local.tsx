import { createStore, reconcile } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { batch, createEffect, createMemo, createSignal } from "solid-js"
import { useSync } from "./sync"
import { useEvent } from "./event"
import path from "path"
import { useTuiPaths } from "./runtime"
import { useArgs } from "./args"
import { useSDK } from "./sdk"
import { RGBA } from "@opentui/core"
import { readJson, writeJsonAtomic } from "../util/persistence"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import { useTheme } from "./theme"
import { useToast } from "../ui/toast"
import { useRoute } from "./route"
import { usePermission } from "./permission"
import { useKV } from "./kv"

// Same key as component/use-claude-code.ts, which restores Claude Code mode on startup.
const CLAUDE_CODE_MODE_KEY = "claude_code_mode"

export type LocalTheme = {
  secondary: RGBA
  accent: RGBA
  success: RGBA
  warning: RGBA
  primary: RGBA
  error: RGBA
  info: RGBA
}

export function parseModel(model: string) {
  const [providerID, ...rest] = model.split("/")
  return {
    providerID: providerID,
    modelID: rest.join("/"),
  }
}

export function recentModels(
  model: { providerID: string; modelID: string },
  recent: { providerID: string; modelID: string }[],
) {
  const seen = new Set<string>()
  return [model, ...recent]
    .filter((item) => {
      const key = `${item.providerID}/${item.modelID}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 10)
    .map((item) => ({ providerID: item.providerID, modelID: item.modelID }))
}

export const { use: useLocal, provider: LocalProvider } = createSimpleContext({
  name: "Local",
  init: () => {
    const sync = useSync()
    const sdk = useSDK()
    const toast = useToast()
    const theme = useTheme().theme
    const route = useRoute()
    const paths = useTuiPaths()
    const args = useArgs()
    const event = useEvent()
    const permission = usePermission()
    const kv = useKV()

    function isModelValid(model: { providerID: string; modelID: string }) {
      const provider = sync.data.provider.find((item) => item.id === model.providerID)
      return !!provider?.models[model.modelID]
    }

    function getFirstValidModel(...modelFns: (() => { providerID: string; modelID: string } | undefined)[]) {
      for (const modelFn of modelFns) {
        const model = modelFn()
        if (!model) continue
        if (isModelValid(model)) return model
      }
    }

    function createAgent() {
      const orchestrationLocked = createMemo(() => {
        const data = route.data
        if (data.type !== "session") return false
        const agent = sync.data.session.find((item) => item.id === data.sessionID)?.agent
        return !!agent && agent !== "orchestration"
      })
      const agents = createMemo(() =>
        sync.data.agent.filter(
          (agent) =>
            agent.mode !== "subagent" && !agent.hidden && !(agent.name === "orchestration" && orchestrationLocked()),
        ),
      )
      const visibleAgents = createMemo(() => sync.data.agent.filter((agent) => !agent.hidden))
      const [agentStore, setAgentStore] = createStore({
        current: undefined as string | undefined,
      })
      // True when the open session has 3rd-party (non-Claude) replies Claude hasn't seen yet: after its last reply, or
      // anywhere if it never replied. The server summarizes those into Claude's next prompt (claude/runner.ts).
      const claudeHandoffPending = createMemo(() => {
        const data = route.data
        if (data.type !== "session") return false
        const messages = sync.data.message[data.sessionID] ?? []
        const lastClaude = messages.findLastIndex(
          (x) => x.role === "assistant" && x.providerID === ModelClasses.claudeCode.providerID,
        )
        return messages
          .slice(lastClaude + 1)
          .some((x) => x.role === "assistant" && x.providerID !== ModelClasses.claudeCode.providerID)
      })
      // Registered from inside DialogProvider (app.tsx); LocalProvider sits above it and can't show dialogs itself.
      let confirmClaudeHandoff: (() => Promise<boolean>) | undefined
      const colors = createMemo(() => [
        theme.secondary,
        theme.accent,
        theme.success,
        theme.warning,
        theme.primary,
        theme.error,
        theme.info,
      ])
      return {
        list() {
          return agents()
        },
        current() {
          return agents().find((x) => x.name === agentStore.current) ?? agents().at(0)
        },
        set(name: string) {
          if (!agents().some((x) => x.name === name))
            return toast.show({
              variant: "warning",
              message: `Agent not found: ${name}`,
              duration: 3000,
            })
          setAgentStore("current", name)
        },
        /**
         * User-initiated switch. Entering Claude Code from a session with unseen 3rd-party turns asks first, since
         * those turns get summarized for Claude. Resolves false when the user declines.
         */
        async select(name: string) {
          const entering =
            name === ModelClasses.claudeCode.agent && this.current()?.name !== ModelClasses.claudeCode.agent
          if (entering && claudeHandoffPending() && confirmClaudeHandoff && !(await confirmClaudeHandoff()))
            return false
          this.set(name)
          return true
        },
        onConfirmClaudeHandoff(fn: () => Promise<boolean>) {
          confirmClaudeHandoff = fn
        },
        move(direction: 1 | -1) {
          batch(() => {
            const current = this.current()
            if (!current) return
            // Claude Code mode and the build/plan/orchestrate agents use different model classes, so cycling stays
            // inside the current group; switching groups happens through /claude or by picking a model class.
            const claude = current.name === ModelClasses.claudeCode.agent
            const group = agents().filter((x) => (x.name === ModelClasses.claudeCode.agent) === claude)
            if (group.length < 2) {
              if (claude)
                toast.show({
                  message: "Claude Code mode has a single agent. Use /claude or pick a non-Claude model to switch back.",
                  variant: "info",
                  duration: 3000,
                })
              return
            }
            const index = group.findIndex((x) => x.name === current.name) + direction
            setAgentStore("current", group[(index + group.length) % group.length].name)
          })
        },
        color(name: string) {
          const index = visibleAgents().findIndex((x) => x.name === name)
          if (index === -1) return colors()[0]
          const agent = visibleAgents()[index]

          if (agent?.color) {
            const color = agent.color
            if (color.startsWith("#")) return RGBA.fromHex(color)
            // already validated by config, just satisfying TS here
            return theme[color as keyof typeof theme] as RGBA
          }
          return colors()[index % colors().length]
        },
      }
    }

    const agent = createAgent()

    function createModel() {
      const [autoJevEnabled, setAutoJev] = useKV().signal("autojev_enabled", false)
      const canUseAutoJev = createMemo(() => {
        const data = route.data
        if (data.type === "home") return true
        if (data.type !== "session") return false
        const messages = sync.data.message[data.sessionID]
        return messages?.length === 0
      })
      const autoJev = createMemo(() => autoJevEnabled() && canUseAutoJev())
      const [modelStore, setModelStore] = createStore<{
        ready: boolean
        model: Record<
          string,
          {
            providerID: string
            modelID: string
          }
        >
        recent: {
          providerID: string
          modelID: string
        }[]
        favorite: {
          providerID: string
          modelID: string
        }[]
        variant: Record<string, string | undefined>
        classes: Partial<Record<ModelClasses.ID, string>>
        classVariant: Partial<Record<ModelClasses.ID, string>>
      }>({
        ready: false,
        model: {},
        recent: [],
        favorite: [],
        variant: {},
        classes: {},
        classVariant: {},
      })

      const filePath = path.join(paths.state, "model.json")
      const state = {
        pending: false,
      }

      function save() {
        if (!modelStore.ready) {
          state.pending = true
          return
        }
        state.pending = false
        void writeJsonAtomic(filePath, {
          recent: modelStore.recent,
          favorite: modelStore.favorite,
          variant: modelStore.variant,
        })
        void ModelClasses.write({ ...modelStore.classes, variants: modelStore.classVariant })
      }

      Promise.all([
        readJson<unknown>(filePath).catch(() => undefined),
        ModelClasses.read().catch((): ModelClasses.Info => ({})),
      ])
        .then(([x, classes]) => {
          if (x && typeof x === "object") {
            const value = x as Record<string, unknown>
            if (Array.isArray(value.recent)) setModelStore("recent", value.recent)
            if (Array.isArray(value.favorite)) setModelStore("favorite", value.favorite)
            if (typeof value.variant === "object" && value.variant !== null)
              setModelStore("variant", value.variant as Record<string, string | undefined>)
          }
          setModelStore(
            "classes",
            Object.fromEntries(ModelClasses.ids.flatMap((id) => (classes[id] ? [[id, classes[id]]] : []))),
          )
          setModelStore("classVariant", classes.variants ?? {})
        })
        .catch(() => {})
        .finally(() => {
          setModelStore("ready", true)
          if (state.pending) save()
        })

      const fallbackModel = createMemo(() => {
        if (args.model) {
          const { providerID, modelID } = parseModel(args.model)
          if (isModelValid({ providerID, modelID })) {
            return {
              providerID,
              modelID,
            }
          }
        }

        const class1 = modelStore.classes.class1
        if (class1) {
          const model = parseModel(class1)
          if (isModelValid(model)) return model
        }

        if (sync.data.config.model) {
          const { providerID, modelID } = parseModel(sync.data.config.model)
          if (isModelValid({ providerID, modelID })) {
            return {
              providerID,
              modelID,
            }
          }
        }

        for (const item of modelStore.recent) {
          if (isModelValid(item)) {
            return item
          }
        }

        const provider = sync.data.provider[0]
        if (!provider) return undefined
        const defaultModel = sync.data.provider_default[provider.id]
        const firstModel = Object.values(provider.models)[0]
        const model = defaultModel ?? firstModel?.id
        if (!model) return undefined
        return {
          providerID: provider.id,
          modelID: model,
        }
      })

      // With AutoJev off the main loop runs on Class 1: Claude Code's Opus in Claude mode, otherwise the saved Class 1.
      // Only an explicit pick for this agent (--model, favorites) overrides it; an agent's built-in default never does.
      const currentModel = createMemo(() => {
        const a = agent.current()
        if (a?.name === ModelClasses.claudeCode.agent)
          return { providerID: ModelClasses.claudeCode.providerID, modelID: ModelClasses.claudeCode.models.class1 }
        const class1 = modelStore.classes.class1 ? parseModel(modelStore.classes.class1) : undefined
        return (
          getFirstValidModel(
            () => a && modelStore.model[a.name],
            () => class1,
            () => a && a.model,
            fallbackModel,
          ) ?? undefined
        )
      })

      return {
        current: currentModel,
        autoJev,
        canUseAutoJev,
        toggleAutoJev() {
          if (!canUseAutoJev()) {
            toast.show({ message: "AutoJev is available only before the first message in a chat.", variant: "warning" })
            return
          }
          setAutoJev((value) => !value)
        },
        enableAutoJev() {
          if (!canUseAutoJev()) return
          setAutoJev(() => true)
        },
        disableAutoJev() {
          setAutoJev(() => false)
        },
        get ready() {
          return modelStore.ready
        },
        recent() {
          return modelStore.recent
        },
        favorite() {
          return modelStore.favorite
        },
        parsed: createMemo(() => {
          const value = currentModel()
          if (!value) {
            return {
              provider: "Connect a provider",
              model: "No provider selected",
              reasoning: false,
            }
          }
          const provider = sync.data.provider.find((item) => item.id === value.providerID)
          const info = provider?.models[value.modelID]
          return {
            provider: provider?.name ?? value.providerID,
            model: info?.name ?? value.modelID,
            reasoning: info?.capabilities?.reasoning ?? false,
          }
        }),
        cycle(direction: 1 | -1) {
          const current = currentModel()
          if (!current) return
          const recent = modelStore.recent
          const index = recent.findIndex((x) => x.providerID === current.providerID && x.modelID === current.modelID)
          if (index === -1) return
          let next = index + direction
          if (next < 0) next = recent.length - 1
          if (next >= recent.length) next = 0
          const val = recent[next]
          if (!val) return
          const a = agent.current()
          if (!a) return
          setModelStore("model", a.name, { ...val })
          setAutoJev(() => false)
        },
        cycleFavorite(direction: 1 | -1) {
          const favorites = modelStore.favorite.filter((item) => isModelValid(item))
          if (!favorites.length) {
            toast.show({
              variant: "info",
              message: "Add a favorite model to use this shortcut",
              duration: 3000,
            })
            return
          }
          const current = currentModel()
          let index = -1
          if (current) {
            index = favorites.findIndex((x) => x.providerID === current.providerID && x.modelID === current.modelID)
          }
          if (index === -1) {
            index = direction === 1 ? 0 : favorites.length - 1
          } else {
            index += direction
            if (index < 0) index = favorites.length - 1
            if (index >= favorites.length) index = 0
          }
          const next = favorites[index]
          if (!next) return
          const a = agent.current()
          if (!a) return
          setModelStore("model", a.name, { ...next })
          setAutoJev(() => false)
          setModelStore("recent", recentModels(next, modelStore.recent))
          save()
        },
        set(model: { providerID: string; modelID: string }, options?: { recent?: boolean }) {
          batch(() => {
            if (!isModelValid(model)) {
              toast.show({
                message: `Model ${model.providerID}/${model.modelID} is not valid`,
                variant: "warning",
                duration: 3000,
              })
              return
            }
            const a = agent.current()
            if (!a) return
            setModelStore("model", a.name, model)
            if (options?.recent) {
              setAutoJev(() => false)
              setModelStore("recent", recentModels(model, modelStore.recent))
              save()
            }
          })
        },
        // Claude mode shows Claude Code's Opus/Sonnet/Haiku in place of the saved classes without overwriting them, so
        // leaving it brings back the classes from the user's other providers.
        classes: {
          current(classID: ModelClasses.ID) {
            if (agent.current()?.name === ModelClasses.claudeCode.agent)
              return { providerID: ModelClasses.claudeCode.providerID, modelID: ModelClasses.claudeCode.models[classID] }
            const value = modelStore.classes[classID]
            if (!value) return undefined
            const model = parseModel(value)
            return isModelValid(model) ? model : undefined
          },
          set(classID: ModelClasses.ID, model: { providerID: string; modelID: string }) {
            batch(() => {
              const claude = ModelClasses.claudeCode
              const claudeMode = agent.current()?.name === claude.agent
              // Claude Code models and other providers never mix across classes: picking one side switches every
              // class (and the agent setup) to that side.
              if (model.providerID === claude.providerID) {
                if (claudeMode) {
                  toast.show({
                    message: "Claude Code mode already uses Opus, Sonnet and Haiku for Class 1, 2 and 3.",
                    variant: "info",
                    duration: 4000,
                  })
                  return
                }
                if (!agent.list().some((x) => x.name === claude.agent)) {
                  toast.show({
                    message: "Connect your Claude subscription (/connect) to use Claude Code models.",
                    variant: "warning",
                    duration: 4000,
                  })
                  return
                }
                void agent.select(claude.agent).then((ok) => {
                  if (!ok) return
                  kv.set(CLAUDE_CODE_MODE_KEY, true)
                  toast.show({
                    message: "Switched to Claude Code: Class 1, 2 and 3 are now Opus, Sonnet and Haiku.",
                    variant: "info",
                    duration: 5000,
                  })
                })
                return
              }
              if (!isModelValid(model)) {
                toast.show({
                  message: `Model ${model.providerID}/${model.modelID} is not valid`,
                  variant: "warning",
                  duration: 3000,
                })
                return
              }
              const cleared = ModelClasses.ids.filter(
                (id) =>
                  id !== classID &&
                  (claudeMode ||
                    (!!modelStore.classes[id] &&
                      parseModel(modelStore.classes[id]!).providerID === claude.providerID)),
              )
              if (claudeMode) {
                const next = agent.list().find((x) => x.name !== claude.agent)
                if (!next) {
                  toast.show({
                    message: "No other agent is available to leave Claude Code mode.",
                    variant: "warning",
                    duration: 4000,
                  })
                  return
                }
                agent.set(next.name)
                kv.set(CLAUDE_CODE_MODE_KEY, false)
              }
              cleared.forEach((id) => {
                setModelStore("classes", id, undefined)
                setModelStore("classVariant", id, undefined)
              })
              if (claudeMode || cleared.length > 0)
                toast.show({
                  message: [
                    claudeMode ? "Left Claude Code mode." : "",
                    cleared.length > 0
                      ? `${cleared.map((id) => ModelClasses.meta[id].title).join(" and ")} cleared — pick them in /models.`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" "),
                  variant: "info",
                  duration: 5000,
                })
              setModelStore("classes", classID, `${model.providerID}/${model.modelID}`)
              setModelStore("classVariant", classID, undefined)
              // A new Class 1 drops every per-agent pick so all agents' main loops follow it.
              if (classID === "class1") setModelStore("model", reconcile({}))
              save()
            })
          },
          variant(classID: ModelClasses.ID) {
            if (agent.current()?.name === ModelClasses.claudeCode.agent) return undefined
            return modelStore.classVariant[classID]
          },
          setVariant(classID: ModelClasses.ID, value: string | undefined) {
            setModelStore("classVariant", classID, value)
            save()
          },
        },
        toggleFavorite(model: { providerID: string; modelID: string }) {
          batch(() => {
            if (!isModelValid(model)) {
              toast.show({
                message: `Model ${model.providerID}/${model.modelID} is not valid`,
                variant: "warning",
                duration: 3000,
              })
              return
            }
            const exists = modelStore.favorite.some(
              (x) => x.providerID === model.providerID && x.modelID === model.modelID,
            )
            const next = exists
              ? modelStore.favorite.filter((x) => x.providerID !== model.providerID || x.modelID !== model.modelID)
              : [model, ...modelStore.favorite]
            setModelStore(
              "favorite",
              next.map((x) => ({ providerID: x.providerID, modelID: x.modelID })),
            )
            save()
          })
        },
        variant: {
          selected(model?: { providerID: string; modelID: string }) {
            const m = model ?? currentModel()
            if (!m) return undefined
            const key = `${m.providerID}/${m.modelID}`
            return modelStore.variant[key]
          },
          current(model?: { providerID: string; modelID: string }) {
            const v = this.selected(model)
            if (!v) return undefined
            if (!this.list(model).includes(v)) return undefined
            return v
          },
          list(model?: { providerID: string; modelID: string }) {
            const m = model ?? currentModel()
            if (!m) return []
            const provider = sync.data.provider.find((item) => item.id === m.providerID)
            const info = provider?.models[m.modelID]
            if (!info?.variants) return []
            return Object.keys(info.variants)
          },
          set(value: string | undefined, model?: { providerID: string; modelID: string }) {
            const m = model ?? currentModel()
            if (!m) return
            const key = `${m.providerID}/${m.modelID}`
            setModelStore("variant", key, value ?? "default")
            save()
          },
          cycle() {
            const variants = this.list()
            if (variants.length === 0) return
            const current = this.current()
            if (!current) {
              this.set(variants[0])
              return
            }
            const index = variants.indexOf(current)
            if (index === -1 || index === variants.length - 1) {
              this.set(undefined)
              return
            }
            this.set(variants[index + 1])
          },
        },
      }
    }

    const model = createModel()

    function createSession() {
      const [sessionStore, setSessionStore] = createStore<{
        ready: boolean
        pinned: string[]
      }>({
        ready: false,
        pinned: [],
      })

      const filePath = path.join(paths.state, "session.json")
      const state = {
        pending: false,
      }

      function save() {
        if (!sessionStore.ready) {
          state.pending = true
          return
        }
        state.pending = false
        void writeJsonAtomic(filePath, {
          pinned: sessionStore.pinned,
        })
      }

      readJson<unknown>(filePath)
        .then((x) => {
          if (!x || typeof x !== "object") return
          const pinned = (x as Record<string, unknown>).pinned
          if (Array.isArray(pinned))
            setSessionStore(
              "pinned",
              pinned.filter((item): item is string => typeof item === "string"),
            )
        })
        .catch(() => {})
        .finally(() => {
          setSessionStore("ready", true)
          if (state.pending) save()
        })

      const slots = createMemo(() => {
        const existing = new Set(sync.data.session.filter((x) => x.parentID === undefined).map((x) => x.id))
        return sessionStore.pinned.filter((id) => existing.has(id)).slice(0, 9)
      })

      function prune(sessionID: string) {
        batch(() => {
          if (sessionStore.pinned.includes(sessionID)) {
            setSessionStore(
              "pinned",
              sessionStore.pinned.filter((x) => x !== sessionID),
            )
          }
          save()
        })
      }

      event.on("session.deleted", (evt) => {
        prune(evt.properties.info.id)
      })

      return {
        get ready() {
          return sessionStore.ready
        },
        pinned() {
          return sessionStore.pinned
        },
        slots,
        isPinned(sessionID: string) {
          return sessionStore.pinned.includes(sessionID)
        },
        togglePin(sessionID: string) {
          batch(() => {
            const exists = sessionStore.pinned.includes(sessionID)
            const next = exists
              ? sessionStore.pinned.filter((x) => x !== sessionID)
              : [...sessionStore.pinned, sessionID]
            setSessionStore("pinned", next)
            save()
          })
        },
        quickSwitch(slot: number) {
          const target = slots()[slot - 1]
          if (!target) return
          if (route.data.type === "session" && route.data.sessionID === target) return
          route.navigate({ type: "session", sessionID: target })
        },
      }
    }

    const session = createSession()

    const mcp = {
      isEnabled(name: string) {
        const status = sync.data.mcp[name]
        return status?.status === "connected"
      },
      async toggle(name: string) {
        const status = sync.data.mcp[name]
        if (status?.status === "connected") {
          // Disable: disconnect the MCP
          await sdk.client.mcp.disconnect({ name })
        } else {
          // Enable/Retry: connect the MCP (handles disabled, failed, and other states)
          await sdk.client.mcp.connect({ name })
        }
      },
    }

    createEffect(() => {
      const value = agent.current()
      if (!value?.model) return
      if (isModelValid(value.model)) return
      toast.show({
        variant: "warning",
        message: `Agent ${value.name}'s configured model ${value.model.providerID}/${value.model.modelID} is not valid`,
        duration: 3000,
      })
    })

    const result = {
      model,
      agent,
      mcp,
      session,
      permission,
    }
    return result
  },
})
