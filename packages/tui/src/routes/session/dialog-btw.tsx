import { TextAttributes } from "@opentui/core"
import { useClipboard } from "../../context/clipboard"
import { useTheme } from "../../context/theme"
import { useBindings } from "../../keymap"
import { useDialog } from "../../ui/dialog"

export function DialogBtw(props: { question: string; answer: string }) {
  const dialog = useDialog()
  const clipboard = useClipboard()
  const { theme, syntax } = useTheme()

  useBindings(() => ({
    bindings: [
      {
        key: "c",
        desc: "Copy side question answer",
        group: "Dialog",
        cmd: () => void clipboard.write?.(props.answer),
      },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          /btw
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <text fg={theme.textMuted}>{props.question}</text>
      <scrollbox maxHeight={16}>
        <markdown
          syntaxStyle={syntax()}
          internalBlockMode="top-level"
          content={props.answer}
          tableOptions={{ style: "grid" }}
          fg={theme.markdownText}
          bg={theme.background}
        />
      </scrollbox>
      <text fg={theme.textMuted}>c copy</text>
    </box>
  )
}
