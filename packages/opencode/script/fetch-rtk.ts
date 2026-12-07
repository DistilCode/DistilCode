#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const version = "v0.48.0"
const releases = `https://github.com/rtk-ai/rtk/releases/download/${version}`
const vendor = join(import.meta.dir, "..", "vendor", "rtk")

export function rustTarget(os: string, arch: string) {
  if (arch !== "x64" && arch !== "arm64") return null
  if (os === "win32") return arch === "x64" ? "x86_64-pc-windows-msvc" : null
  if (os === "darwin") return arch === "x64" ? "x86_64-apple-darwin" : "aarch64-apple-darwin"
  if (os === "linux") return arch === "x64" ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-gnu"
  return null
}

export async function fetchRtk(os: string, arch: string) {
  const target = rustTarget(os, arch)
  if (!target) return null
  const binary = os === "win32" ? "rtk.exe" : "rtk"
  const destination = join(vendor, target, binary)
  const marker = join(vendor, target, "RTK_VERSION")
  if (existsSync(destination) && existsSync(marker) && readFileSync(marker, "utf8").trim() === version) {
    return destination
  }

  const archive = `rtk-${target}.${os === "win32" ? "zip" : "tar.gz"}`
  const work = join(tmpdir(), `rtk-${target}-${process.pid}-${Date.now()}`)
  mkdirSync(work, { recursive: true })
  try {
    const checksums = await fetch(`${releases}/checksums.txt`)
    if (!checksums.ok) throw new Error(`RTK checksums download failed: HTTP ${checksums.status}`)
    const expected = (await checksums.text()).split("\n").find((line) => line.trim().endsWith(archive))?.trim().split(/\s+/)[0]
    if (!expected || !/^[a-f\d]{64}$/i.test(expected)) throw new Error(`Missing RTK checksum for ${archive}`)

    const response = await fetch(`${releases}/${archive}`)
    if (!response.ok) throw new Error(`RTK download failed: HTTP ${response.status} (${archive})`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (createHash("sha256").update(bytes).digest("hex") !== expected.toLowerCase()) {
      throw new Error(`RTK checksum mismatch for ${archive}`)
    }
    const file = join(work, archive)
    writeFileSync(file, bytes)
    await $`tar -xf ${file} -C ${work}`
    const extracted = join(work, binary)
    if (!existsSync(extracted)) throw new Error(`RTK archive ${archive} does not contain ${binary}`)
    mkdirSync(join(vendor, target), { recursive: true })
    copyFileSync(extracted, destination)
    if (os !== "win32") chmodSync(destination, 0o755)
    writeFileSync(marker, `${version}\n`)
    return destination
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const binary = await fetchRtk(process.platform, process.arch)
  console.log(binary ?? "RTK has no release for this platform")
}
