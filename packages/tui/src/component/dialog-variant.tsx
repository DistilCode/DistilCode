import { createMemo } from "solid-js"
import { useLocal } from "../context/local"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"

export function DialogVariant(props: {
  model?: { providerID: string; modelID: string }
  selected?: () => string | undefined
  onSelect?: (variant: string | undefined) => void
}) {
  const local = useLocal()
  const dialog = useDialog()

  const options = createMemo(() => {
    return [
      {
        value: "default",
        title: "Default",
        onSelect: () => {
          if (props.onSelect) {
            props.onSelect(undefined)
            return
          }
          local.model.variant.set(undefined, props.model)
          dialog.clear()
        },
      },
      ...local.model.variant.list(props.model).map((variant) => ({
        value: variant,
        title: variant,
        onSelect: () => {
          if (props.onSelect) {
            props.onSelect(variant)
            return
          }
          local.model.variant.set(variant, props.model)
          dialog.clear()
        },
      })),
    ]
  })

  return (
    <DialogSelect<string>
      options={options()}
      title={"Select thinking effort"}
      current={props.selected ? props.selected() : local.model.variant.selected(props.model)}
      flat={true}
    />
  )
}
