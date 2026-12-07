export * as Scheduler from "./scheduler"

import path from "path"
import { Process } from "@/util/process"

export const TASK_NAME = "DistilCodeEarlyWindow"

export type Schedule = {
  enabled?: boolean
  time?: string
  providers?: readonly string[]
}

export type Result = { ok: true } | { ok: false; error: string }

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export function isValidTime(time: string | undefined): time is string {
  return typeof time === "string" && TIME_RE.test(time)
}

export function shouldSchedule(schedule: Schedule | undefined): schedule is Schedule & { time: string } {
  return schedule?.enabled === true && isValidTime(schedule.time) && (schedule.providers?.length ?? 0) > 0
}

/** The executable + leading args that re-invoke this CLI (handles `bun src/index.ts` in dev). */
function selfInvocation() {
  const exec = process.execPath
  const base = path.basename(exec).toLowerCase()
  const runtime = base.startsWith("bun") || base === "node" || base === "node.exe"
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : undefined
  if (runtime && entry) return [exec, entry]
  return [exec]
}

function quote(value: string) {
  return /\s/.test(value) ? `"${value}"` : value
}

export function taskCommand() {
  return [...selfInvocation(), "early-window", "fire"].map(quote).join(" ")
}

export function installArgs(time: string) {
  return ["schtasks", "/Create", "/SC", "DAILY", "/ST", time, "/TN", TASK_NAME, "/TR", taskCommand(), "/F"]
}

export function uninstallArgs() {
  return ["schtasks", "/Delete", "/TN", TASK_NAME, "/F"]
}

export async function install(time: string): Promise<Result> {
  if (process.platform !== "win32") return { ok: false, error: "OS scheduling is only supported on Windows" }
  const out = await Process.run(installArgs(time), { nothrow: true })
  if (out.code === 0) return { ok: true }
  return { ok: false, error: out.stderr.toString().trim() || `schtasks exited with ${out.code}` }
}

export async function uninstall(): Promise<Result> {
  if (process.platform !== "win32") return { ok: false, error: "OS scheduling is only supported on Windows" }
  const out = await Process.run(uninstallArgs(), { nothrow: true })
  if (out.code === 0) return { ok: true }
  const stderr = out.stderr.toString().trim()
  if (/cannot find|does not exist/i.test(stderr)) return { ok: true }
  return { ok: false, error: stderr || `schtasks exited with ${out.code}` }
}

export async function status(): Promise<{ installed: boolean; output?: string }> {
  if (process.platform !== "win32") return { installed: false }
  const out = await Process.run(["schtasks", "/Query", "/TN", TASK_NAME], { nothrow: true })
  return { installed: out.code === 0, output: out.stdout.toString() }
}

/** Keeps the OS scheduled task in sync with the configured schedule. */
export async function reconcile(schedule: Schedule | undefined): Promise<Result> {
  try {
    if (shouldSchedule(schedule)) return await install(schedule.time)
    if (process.platform !== "win32") return { ok: true }
    return await uninstall()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
