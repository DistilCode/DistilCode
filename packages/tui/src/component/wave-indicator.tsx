import { createSignal, onCleanup, onMount } from "solid-js"
import type { RGBA } from "@opentui/core"

const WIDTH = 12
const LEVELS = "▁▂▃▄▅▆▇█"

function renderFrame(t: number): string {
  const center = (WIDTH - 1) / 2
  let row = ""
  for (let i = 0; i < WIDTH; i++) {
    const dist = Math.abs(i - center)
    const phase = (dist / center) * (Math.PI / 2)
    const val = Math.sin(t * 0.15 + phase)
    row += LEVELS[Math.floor(((val + 1) / 2) * (LEVELS.length - 1))]
  }
  return row
}

export function WaveIndicator(props: { fg?: RGBA | string }) {
  const [t, setT] = createSignal(0)

  onMount(() => {
    const interval = setInterval(() => {
      setT((current) => current + 1)
    }, 50)
    onCleanup(() => clearInterval(interval))
  })

  return <text fg={props.fg}>{renderFrame(t())}</text>
}
