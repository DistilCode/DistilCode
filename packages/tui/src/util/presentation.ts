const creature = [
  "       ▄▄▄▄▄▄▄▄▄▄       ",
  "       █        █       ",
  "       █ █  █   █       ",
  "       █  ▄▄▄   █       ",
  "       █▄▄▄▄▄▄▄▄█       ",
  "           ██           ",
  "    ▄██▀▀▀▀▀▀▀▀▀▀██▄    ",
  "  ▄█▀ █          █ ▀█▄  ",
  "▄█▀   █    ▐█    █   ▀█▄",
  "▀▀▀▀▀▀█▀▀▀▀▀▀▀▀▀▀█▀▀▀▀▀▀",
  "     ▄█          █▄     ",
  "  ▄████▄▄▄▄▄▄▄▄▄▄████▄  ",
  " ██▀  ▀██▄    ▄██▀  ▀██ ",
  " ██     ▀██▄▄██▀     ██ ",
  " ▀██▄▄▄▄▄██▀▀██▄▄▄▄▄██▀ ",
  "    ▀▀▀▀▀      ▀▀▀▀▀    ",
] as const

const reset = "\x1b[0m"
const bold = "\x1b[1m"
const dim = "\x1b[90m"

const AQUA = [145, 243, 235]
const BLUE = [32, 157, 242]
const SEGMENT_WIDTH = 4
const CREATURE_WIDTH = creature[0].length

function segmentColor(row: number, column: number) {
  const x = column / (CREATURE_WIDTH - 1)
  const y = row / (creature.length - 1)
  const amount = Math.min(1, Math.max(0, x * 0.62 + (1 - y) * 0.38))
  const channels = AQUA.map((start, index) =>
    Math.round(start + ((BLUE[index] ?? start) - start) * amount),
  )
  return `\x1b[38;2;${channels.join(";")}m`
}

function portrait(pad = "") {
  return creature.map((line, row) => {
    const characters = Array.from(line)
    const segments: string[] = []
    for (let column = 0; column < CREATURE_WIDTH; column += SEGMENT_WIDTH) {
      const text = characters.slice(column, column + SEGMENT_WIDTH).join("")
      segments.push(`${segmentColor(row, column + SEGMENT_WIDTH / 2)}${text}${reset}`)
    }
    return `${pad}${segments.join("")}`
  })
}

export function sessionEpilogue(input: { title: string; sessionID?: string }) {
  const weak = (text: string) => `${dim}${text.padEnd(10, " ")}${reset}`
  return [
    ...portrait("  "),
    "",
    `  ${weak("Session")}${bold}${input.title}${reset}`,
      `  ${weak("Continue")}${bold}distilcode -s ${input.sessionID}${reset}`,
    "",
  ].join("\n")
}
