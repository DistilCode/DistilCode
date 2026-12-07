import { onCleanup, type JSX } from "solid-js"
import { TextAttributes, type RGBA } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import open from "open"

export interface LinkProps {
  href: string
  children?: JSX.Element | string
  fg?: RGBA
  bg?: RGBA
  width?: number | "auto" | `${number}%`
  wrapMode?: "word" | "none"
  underline?: boolean
}

/**
 * Link component that renders clickable hyperlinks.
 * Clicking anywhere on the link text opens the URL in the default browser.
 * Hovering shows a pointer cursor on terminals that support OSC 22 (Kitty, Ghostty, WezTerm, foot); others ignore it.
 */
export function Link(props: LinkProps) {
  const renderer = useRenderer()
  // A link removed while hovered (e.g. one that disappears on click) never sees onMouseOut.
  onCleanup(() => renderer.setMousePointer("default"))
  const displayText = props.children ?? props.href

  return (
    <text
      fg={props.fg}
      bg={props.bg}
      width={props.width}
      wrapMode={props.wrapMode}
      attributes={props.underline ? TextAttributes.UNDERLINE : undefined}
      // A plain left press on selectable text starts a text selection, so only Ctrl+click reached onMouseUp.
      selectable={false}
      onMouseOver={() => renderer.setMousePointer("pointer")}
      onMouseOut={() => renderer.setMousePointer("default")}
      onMouseUp={() => {
        open(props.href).catch(() => {})
      }}
    >
      {displayText}
    </text>
  )
}
