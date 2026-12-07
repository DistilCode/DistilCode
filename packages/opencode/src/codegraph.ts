export * as CodeGraph from "./codegraph"

import path from "path"
import fs from "fs/promises"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import type { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"

export const SERVER_NAME = "codegraph"
export const TOOL_PERMISSION = `${SERVER_NAME}_*`

const PACKAGE = "@colbymchenry/codegraph"
const BIN = "codegraph"
const INDEX_DIR = ".codegraph"

/**
 * Resolution order: explicit override, a PATH install, then opencode's npm
 * cache. Never installs - `ensureBin` handles provisioning.
 */
export async function resolveBin(): Promise<string | undefined> {
  const override = process.env.OPENCODE_CODEGRAPH_BIN
  if (override) return override
  if (typeof Bun !== "undefined") {
    const onPath = Bun.which(BIN)
    if (onPath) return onPath
  }
  // npm's Windows shim set ships an extensionless script next to the `.cmd`
  // that cross-spawn cannot launch, so prefer the `.cmd` there.
  const binDir = path.join(Global.Path.cache, "packages", Npm.sanitize(PACKAGE), "node_modules", ".bin")
  for (const candidate of process.platform === "win32" ? [`${BIN}.cmd`, BIN] : [BIN]) {
    const file = path.join(binDir, candidate)
    if (await exists(file)) return file
  }
  return undefined
}

/** Resolves the CLI, installing the npm package when it is missing. */
export async function ensureBin(): Promise<string | undefined> {
  const resolved = await resolveBin()
  if (resolved) return resolved
  await Npm.which(PACKAGE, BIN)
  return resolveBin()
}

export async function indexed(directory: string): Promise<boolean> {
  return exists(path.join(directory, INDEX_DIR))
}

export function mcpConfig(bin: string, directory: string): ConfigMCPV1.Info {
  return { type: "local", command: [bin, "serve", "--mcp"], cwd: directory }
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  )
}
