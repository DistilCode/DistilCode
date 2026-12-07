import { createMemo, createSignal } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useSync } from "../context/sync"
import { useSDK } from "../context/sdk"
import { useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useTheme } from "../context/theme"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

type EarlyWindow = {
  enabled: boolean
  time: string
  providers: string[]
}

const DEFAULT_TIME = "07:00"
const ENABLED_VALUE = "__early_window_enabled__"
const TIME_VALUE = "__early_window_time__"
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

function Status(props: { on: boolean; label?: string }) {
  const { theme } = useTheme()
  if (props.on) {
    return (
      <span style={{ fg: theme.success, attributes: TextAttributes.BOLD }}>
        ✓{props.label ? ` ${props.label}` : ""}
      </span>
    )
  }
  return <span style={{ fg: theme.textMuted }}>○{props.label ? ` ${props.label}` : ""}</span>
}

export function DialogEarlyWindow() {
  const sync = useSync()
  const sdk = useSDK()
  const dialog = useDialog()
  const toast = useToast()

  const schedule = createMemo(() => (sync.data.config as { early_window?: Partial<EarlyWindow> }).early_window)
  const enabled = createMemo(() => schedule()?.enabled ?? false)
  const time = createMemo(() => schedule()?.time ?? DEFAULT_TIME)
  const providers = createMemo(() => schedule()?.providers ?? [])
  const [saving, setSaving] = createSignal(false)

  async function persist(next: EarlyWindow) {
    if (saving()) return
    setSaving(true)
    try {
      const result = await sdk.client.global.config.update({ config: { early_window: next } as never })
      if (result.error) throw result.error
      sync.set("config", { ...sync.data.config, early_window: next } as never)
    } catch (error) {
      toast.show({ variant: "error", message: errorMessage(error) })
    } finally {
      setSaving(false)
    }
  }

  async function toggle(value: string) {
    if (saving()) return
    if (value === ENABLED_VALUE) {
      const next = !enabled()
      await persist({ enabled: next, time: time(), providers: providers() })
      return
    }
    if (value === TIME_VALUE) {
      const value = await DialogPrompt.show(dialog, "Send at (24-hour HH:mm)", {
        value: time(),
        placeholder: DEFAULT_TIME,
      })
      if (value !== null) {
        const trimmed = value.trim()
        if (TIME_RE.test(trimmed)) {
          await persist({ enabled: enabled(), time: trimmed, providers: providers() })
        } else {
          toast.show({ variant: "error", message: "Enter a time in 24-hour HH:mm format, e.g. 07:00" })
        }
      }
      dialog.replace(() => <DialogEarlyWindow />)
      return
    }
    const next = providers().includes(value) ? providers().filter((id) => id !== value) : [...providers(), value]
    await persist({ enabled: enabled(), time: time(), providers: next })
  }

  const options = createMemo<DialogSelectOption<string>[]>(() => [
    {
      value: ENABLED_VALUE,
      title: "Enabled",
      description: "Send the daily preemptive request",
      footer: <Status on={enabled()} />,
      category: "Schedule",
    },
    {
      value: TIME_VALUE,
      title: "Send at",
      description: "24-hour HH:mm, host-local time",
      footer: time(),
      category: "Schedule",
    },
    ...sync.data.provider_next.all.map((provider) => ({
      value: provider.id,
      title: provider.name,
      description: provider.id,
      footer: <Status on={providers().includes(provider.id)} label={providers().includes(provider.id) ? "Send" : ""} />,
      category: "Providers",
    })),
  ])

  const actions = createMemo(() => [
    {
      command: "dialog.early_window.toggle",
      title: saving() ? "saving…" : "toggle",
      onTrigger: (option: DialogSelectOption<string>) => void toggle(option.value),
    },
  ])

  return (
    <DialogSelect
      title="Early rolling window"
      options={options()}
      actions={actions()}
      onSelect={(option) => void toggle(option.value)}
    />
  )
}
