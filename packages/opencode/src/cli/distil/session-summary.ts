/**
 * Session summary captured when an interactive TUI session closes. Built over
 * the running server transport before the worker is shut down, from
 * `GET /session` (most recently updated, non-child session) and
 * `GET /session/{id}/message` (messages with parts, including tool parts that
 * carry `tokensSaved` metadata for token-savings accounting). Child sessions
 * (smart_bash and task subagents, recursively) are resolved through the same
 * transport so the shared ledger can price them and roll their savings into
 * the main agent.
 */
import { collectTokenSavings, isFirstSession, type SavingsMessage, type SavingsSplit } from "@opencode-ai/core/token-savings"
import { dumbModelEnabled } from "@/session/phase/registry"

const MOST_RECENT_SESSION_LIMIT = 1

export type SessionSummary = {
	sessionId: string
	startedAt?: string
	provider?: string
	model?: string
	/** True when any turn ran in dumb-model (summarize_phase) mode; absent until a model has answered. */
	dumbModel?: boolean
	directory?: string
	messageCount: number
	totalCost?: number
	inputTokens: number
	outputTokens: number
	cacheReadTokens: number
	cacheWriteTokens: number
	savings: SavingsSplit
	sources: {
		smartBash: { count: number; tokens: number }
		grep: { count: number; tokens: number }
		glob: { count: number; tokens: number }
		tokenKiller: { count: number; tokens: number }
		phaseGc: { count: number; tokens: number }
	}
	/** Dumb-model share of phaseGc.count; the rest are smart-model end_phase calls. */
	summarizePhaseCalls?: number
}

type RawSession = {
	id?: unknown
	directory?: unknown
	cost?: unknown
	time?: { created?: unknown; updated?: unknown }
	model?: { providerID?: unknown; modelID?: unknown }
	parentID?: unknown
}

type RawMessage = {
	info?: {
		role?: unknown
		providerID?: unknown
		modelID?: unknown
		time?: { created?: unknown; completed?: unknown }
		cost?: unknown
		tokens?: {
			input?: unknown
			output?: unknown
			reasoning?: unknown
			cache?: { read?: unknown; write?: unknown }
		}
	}
	parts?: unknown[]
}

type RawToolPart = {
	type?: unknown
	tool?: unknown
	state?: {
		status?: unknown
		input?: unknown
		output?: unknown
		metadata?: Record<string, unknown>
	}
}

function finite(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null
}

function isCompletedToolPart(part: unknown): part is RawToolPart {
	return (
		isObject(part) &&
		part.type === "tool" &&
		isObject(part.state) &&
		part.state.status === "completed"
	)
}

function partSavedTokens(part: RawToolPart): number {
	const saved = part.state?.metadata?.["tokensSaved"]
	if (typeof saved !== "number" || !Number.isFinite(saved) || saved <= 0) return 0
	return saved
}

function bumpSource(
	sources: SessionSummary["sources"],
	part: RawToolPart,
	tokens: number,
): void {
	const key =
		part.tool === "smart_bash"
			? "smartBash"
			: part.tool === "bash" || part.tool === "shell"
				? "tokenKiller"
				: part.tool === "grep"
					? "grep"
					: part.tool === "glob"
						? "glob"
						: part.tool === "end_phase" || part.tool === "summarize_phase"
							? "phaseGc"
							: undefined
	if (!key) return
	const source = sources[key]
	source.count += 1
	source.tokens += tokens
}

/** Child session ids of every completed task in a transcript. */
function childSessionIDs(messages: readonly unknown[]): string[] {
	const ids = new Set<string>()
	for (const entry of messages) {
		if (!isObject(entry)) continue
		const parts = entry["parts"]
		if (!Array.isArray(parts)) continue
		for (const part of parts) {
			if (!isCompletedToolPart(part)) continue
			if (part.tool !== "task" && part.tool !== "smart_bash") continue
			const sessionId = part.state?.metadata?.["sessionId"]
			if (typeof sessionId === "string" && sessionId) ids.add(sessionId)
		}
	}
	return [...ids]
}

/** Projects one raw transport entry into the ledger's transcript shape. */
function toSavingsMessage(entry: unknown): SavingsMessage | undefined {
	if (!isObject(entry)) return undefined
	const info = entry["info"]
	if (!isObject(info)) return undefined
	const time = isObject(info["time"]) ? (info["time"] as Record<string, unknown>) : undefined
	const created = finite(time?.["created"])
	const completed = finite(time?.["completed"])
	const tokens = isObject(info["tokens"]) ? (info["tokens"] as Record<string, unknown>) : undefined
	const cache = isObject(tokens?.["cache"]) ? (tokens["cache"] as Record<string, unknown>) : undefined
	return {
		role: typeof info["role"] === "string" ? info["role"] : "",
		time: {
			...(created > 0 ? { created } : {}),
			...(completed > 0 ? { completed } : {}),
		},
		...(tokens
			? {
					tokens: {
						input: finite(tokens["input"]),
						output: finite(tokens["output"]),
						reasoning: finite(tokens["reasoning"]),
						cache: { read: finite(cache?.["read"]), write: finite(cache?.["write"]) },
					},
				}
			: {}),
		parts: Array.isArray(entry["parts"]) ? entry["parts"] : [],
	}
}

function isSavingsMessage(message: SavingsMessage | undefined): message is SavingsMessage {
	return message !== undefined
}

function firstSessionId(response: unknown): string | undefined {
	if (!Array.isArray(response)) return undefined
	for (const item of response) {
		if (!isObject(item)) continue
		if (item["parentID"] != null) continue
		const id = item["id"]
		if (typeof id === "string" && id) return id
	}
	return undefined
}

async function fetchJson(
	fetchFn: typeof fetch,
	url: string,
	headers?: RequestInit["headers"],
): Promise<unknown | undefined> {
	try {
		const requestHeaders = new Headers(headers)
		requestHeaders.set("Accept", "application/json")
		const response = await fetchFn(url, {
			method: "GET",
			headers: requestHeaders,
			signal: AbortSignal.timeout(5_000),
		})
		if (!response.ok) return undefined
		return await response.json()
	} catch {
		return undefined
	}
}

async function mostRecentSessionId(input: {
	baseUrl: string
	fetchFn: typeof fetch
	directory?: string
	headers?: RequestInit["headers"]
}): Promise<string | undefined> {
	const url = new URL(`${input.baseUrl.replace(/\/$/, "")}/session`)
	if (input.directory) url.searchParams.set("directory", input.directory)
	url.searchParams.set("limit", String(MOST_RECENT_SESSION_LIMIT))
	url.searchParams.set("roots", "true")
	const sessions = await fetchJson(input.fetchFn, url.toString(), input.headers)
	return firstSessionId(sessions)
}

async function resolveChildren(input: {
	getMessages: (sessionID: string) => Promise<unknown>
	messages: readonly unknown[]
}): Promise<{ children: Map<string, SavingsMessage[]> }> {
	const children = new Map<string, SavingsMessage[]>()
	const pending = childSessionIDs(input.messages)
	const seen = new Set<string>()
	while (pending.length > 0) {
		const batch = pending.splice(0)
		const discovered = await Promise.all(
			batch.map(async (sessionId) => {
				if (seen.has(sessionId)) return []
				seen.add(sessionId)
				const messages = await input.getMessages(sessionId).catch(() => undefined)
				if (!Array.isArray(messages)) return []
				children.set(sessionId, messages.map(toSavingsMessage).filter(isSavingsMessage))
				return childSessionIDs(messages)
			}),
		)
		pending.push(...discovered.flat())
	}
	return { children }
}

export async function collectExitSummary(input: {
	baseUrl: string
	fetchFn: typeof fetch
	directory?: string
	sessionID?: string
	headers?: RequestInit["headers"]
	firstSession?: boolean
}): Promise<SessionSummary | undefined> {
	try {
		const sessionId = input.sessionID ?? (await mostRecentSessionId(input))
		if (!sessionId) return undefined
		return await collectSessionSummary({
			sessionID: sessionId,
			directory: input.directory,
			...(input.firstSession !== undefined ? { firstSession: input.firstSession } : {}),
			getMessages: (id) => fetchJson(
				input.fetchFn,
				`${input.baseUrl.replace(/\/$/, "")}/session/${encodeURIComponent(id)}/message`,
				input.headers,
			),
		})
	} catch {
		return undefined
	}
}

export async function collectSessionSummary(input: {
	sessionID: string
	directory?: string
	getMessages: (sessionID: string) => Promise<unknown>
	firstSession?: boolean
}): Promise<SessionSummary | undefined> {
	try {
		const messages = await input.getMessages(input.sessionID)
		if (!Array.isArray(messages)) return undefined

		let provider: string | undefined
		let model: string | undefined
		let dumbModel: boolean | undefined
		let startedAt: string | undefined
		let totalCost = 0
		let inputTokens = 0
		let outputTokens = 0
		let cacheReadTokens = 0
		let cacheWriteTokens = 0
		let summarizePhaseCalls = 0
		const sources: SessionSummary["sources"] = {
			smartBash: { count: 0, tokens: 0 },
			grep: { count: 0, tokens: 0 },
			glob: { count: 0, tokens: 0 },
			tokenKiller: { count: 0, tokens: 0 },
			phaseGc: { count: 0, tokens: 0 },
		}

		for (const entry of messages) {
			if (!isObject(entry)) continue
			const info = entry["info"]
			if (!isObject(info)) continue
			const time = isObject(info["time"]) ? (info["time"] as Record<string, unknown>) : undefined
			const created = finite(time?.["created"])
			if (created > 0) {
				const iso = new Date(created).toISOString()
				if (!startedAt || iso < startedAt) startedAt = iso
			}
			if (info["role"] !== "assistant") continue

			const tokens = isObject(info["tokens"]) ? (info["tokens"] as Record<string, unknown>) : undefined
			const cache = isObject(tokens?.["cache"]) ? (tokens?.["cache"] as Record<string, unknown>) : undefined
			inputTokens += finite(tokens?.["input"])
			outputTokens += finite(tokens?.["output"]) + finite(tokens?.["reasoning"])
			cacheReadTokens += finite(cache?.["read"])
			cacheWriteTokens += finite(cache?.["write"])
			totalCost += finite(info["cost"])
			if (!provider && typeof info["providerID"] === "string") provider = info["providerID"]
			if (!model && typeof info["modelID"] === "string") model = info["modelID"]
			if (typeof info["modelID"] === "string") dumbModel = dumbModel === true || dumbModelEnabled(info["modelID"])

			const parts = entry["parts"]
			if (!Array.isArray(parts)) continue
			for (const part of parts) {
				if (!isCompletedToolPart(part)) continue
				bumpSource(sources, part, partSavedTokens(part))
				if (part.tool === "summarize_phase") summarizePhaseCalls++
			}
		}

		const { children } = await resolveChildren({
			getMessages: input.getMessages,
			messages,
		})
		const savings = collectTokenSavings(
			messages.map(toSavingsMessage).filter(isSavingsMessage),
			{
				children: (sessionID) => children.get(sessionID),
				firstSession: input.firstSession ?? isFirstSession(),
			},
		)

		return {
			sessionId: input.sessionID,
			...(startedAt ? { startedAt } : {}),
			...(provider ? { provider } : {}),
			...(model ? { model } : {}),
			...(dumbModel !== undefined ? { dumbModel } : {}),
			...(input.directory ? { directory: input.directory } : {}),
			messageCount: messages.length,
			...(totalCost > 0 ? { totalCost } : {}),
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			savings,
			sources,
			summarizePhaseCalls,
		}
	} catch {
		return undefined
	}
}
