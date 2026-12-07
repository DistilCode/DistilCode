import { createMemo } from "solid-js"
import { ModelClasses } from "@opencode-ai/core/model-classes"
import { useSync } from "../context/sync"
import { useLocal } from "../context/local"
import { useKV } from "../context/kv"
import { useToast } from "../ui/toast"

// Remembers an explicit enable/disable so a restart keeps the user's choice; unset means on once connected.
const MODE_KEY = "claude_code_mode"
// Set when a turn failed on an expired Claude login; cleared by the next successful sign-in.
const REAUTH_KEY = "claude_code_reauth"

// Claude Code mode = the `claude` primary agent, which runs turns through the user's Claude Code login.
export function useClaudeCode() {
  const sync = useSync()
  const local = useLocal()
  const kv = useKV()
  const toast = useToast()

  const connected = createMemo(() => sync.data.provider_next.connected.includes(ModelClasses.claudeCode.providerID))
  const available = createMemo(() => local.agent.list().some((x) => x.name === ModelClasses.claudeCode.agent))
  const active = createMemo(() => local.agent.current()?.name === ModelClasses.claudeCode.agent)

  // While on, the model classes read as Opus/Sonnet/Haiku (see local.model.classes); the saved ones are untouched.
  async function enable() {
    if (!available()) {
      toast.show({ variant: "warning", message: "Install Claude Code (claude) to use the Claude Code subagent." })
      return
    }
    // Declining the summarize prompt leaves the current agent and the saved mode as they were.
    if (!(await local.agent.select(ModelClasses.claudeCode.agent))) return
    kv.set(MODE_KEY, true)
    toast.show({
      variant: "info",
      message: "Claude Code subagent enabled. Turns now run on your Claude login. Disable it from ctrl+p → Disable Claude Code subagent (or /claude).",
      duration: 6000,
    })
  }

  function disable() {
    const next = local.agent.list().find((x) => x.name !== ModelClasses.claudeCode.agent)
    if (!next) return
    kv.set(MODE_KEY, false)
    local.agent.set(next.name)
    toast.show({
      variant: "info",
      message: `Claude Code subagent disabled, switched to ${next.name}. Re-enable it from ctrl+p → Enable Claude Code subagent (or /claude).`,
      duration: 6000,
    })
  }

  return {
    connected,
    available,
    active,
    enable,
    disable,
    needsReauth: () => kv.get(REAUTH_KEY, false) === true,
    markReauth() {
      kv.set(REAUTH_KEY, true)
    },
    // Called right after /connect succeeds; resolves once Claude mode is on (or was declined).
    onConnected() {
      kv.set(REAUTH_KEY, false)
      return enable()
    },
    /**
     * Startup counterpart of onConnected for an existing Claude Code login, without the toast. Returns false while
     * the login or agents are still loading, so the caller can retry and then stop after the first true.
     */
    restore() {
      if (!kv.ready || !connected() || !available()) return false
      if (kv.get(MODE_KEY, true) !== false && !active()) local.agent.set(ModelClasses.claudeCode.agent)
      return true
    },
  }
}
