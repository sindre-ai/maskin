import type { Database } from '@maskin/db'
import { actors, integrations } from '@maskin/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { encrypt } from '../crypto'
import { recordEvent } from '../events/record-event'
import {
	CUSTOM_MCP_PROVIDER,
	type CustomMcpServer,
	customMcpServerSchema,
	readCustomServer,
} from './custom-mcp'
import { captureToolListing } from './tool-baseline'
import type { ToolPin } from './tool-fingerprint'
import {
	type TrustState,
	isPinnedLaunch,
	launchKey,
	runsInContainer,
	trustStateOf,
} from './tool-trust'

/**
 * What a person decided about a custom tool server, kept in the server's stored config (fields on
 * the same blob, no table): who trusted it, each tool's pin, the tools marked changed or new, the
 * tools flagged. The gateway sets the marks when a tool's definition no longer matches its pin;
 * only a person's action clears them. Nothing here ever raises a rung.
 */

type Tx = Parameters<typeof recordEvent>[0]

async function loadServerRow(db: Database, workspaceId: string, integrationId: string) {
	const [row] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.id, integrationId),
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	return row ?? null
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((n) => b.includes(n))
}

const union = (a: readonly string[] | undefined, b: readonly string[]) =>
	[...new Set([...(a ?? []), ...b])].sort()

/** Locks the server row, applies a change to its parsed config and writes it back with an event. */
async function changeServer<T>(
	db: Database,
	input: { workspaceId: string; integrationId: string; actorId: string },
	apply: (
		server: CustomMcpServer,
	) => { next: CustomMcpServer; event: string; count: number; result: T } | null,
	fallback: T,
): Promise<T> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select()
			.from(integrations)
			.where(
				and(
					eq(integrations.id, input.integrationId),
					eq(integrations.workspaceId, input.workspaceId),
					eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				),
			)
			.limit(1)
			.for('update')
		const server = row ? readCustomServer(row) : null
		if (!row || !server) return fallback
		const applied = apply(server)
		if (!applied) return fallback
		const next = customMcpServerSchema.parse(applied.next)
		await tx
			.update(integrations)
			.set({ credentials: encrypt(JSON.stringify({ server: next })), updatedAt: new Date() })
			.where(eq(integrations.id, row.id))
		await recordEvent(tx as Tx, {
			workspaceId: input.workspaceId,
			actorId: input.actorId,
			action: 'updated',
			entityType: 'integration',
			entityId: row.id,
			data: { provider: CUSTOM_MCP_PROVIDER, change: applied.event, count: applied.count },
		})
		return applied.result
	})
}

export interface ListingMarks {
	/** The tools newly marked by this call, for the card. Already marked tools are not in it. */
	freshChanged: string[]
	freshAdded: string[]
	changed: string[]
	added: string[]
}

/**
 * Writes what the gateway saw when it compared a listing with the pins: adds the changed and new
 * tools to the marks, and writes the full pin for a tool that still matches the older fingerprint
 * (so its text is kept for the next change). A tool already marked stays marked, so the mark does
 * not flicker when a later list happens to match again. Writes only when something grows.
 */
export async function recordToolJudgement(
	db: Database,
	input: {
		workspaceId: string
		integrationId: string
		actorId: string
		changed: readonly string[]
		added: readonly string[]
		upgrades?: Readonly<Record<string, ToolPin>>
	},
): Promise<ListingMarks> {
	const empty: ListingMarks = { freshChanged: [], freshAdded: [], changed: [], added: [] }
	const upgrades = input.upgrades ?? {}
	if (
		input.changed.length === 0 &&
		input.added.length === 0 &&
		Object.keys(upgrades).length === 0
	) {
		return empty
	}
	return changeServer(
		db,
		input,
		(server) => {
			const changed = union(server.changed_tools, input.changed)
			const added = union(server.new_tools, input.added)
			// Only a tool with the older fingerprint and no pin yet takes a pin, and only from a listing
			// that matched that fingerprint (the caller checked).
			const pinsNow: Record<string, ToolPin> = { ...(server.tool_pins ?? {}) }
			let pinned = false
			for (const [name, pin] of Object.entries(upgrades)) {
				if (!pinsNow[name] && server.tool_fingerprints?.[name] !== undefined) {
					pinsNow[name] = pin
					pinned = true
				}
			}
			const grew =
				!sameSet(server.changed_tools ?? [], changed) || !sameSet(server.new_tools ?? [], added)
			if (!grew && !pinned) return null
			const next: CustomMcpServer = {
				...server,
				...(changed.length > 0 ? { changed_tools: changed } : {}),
				...(added.length > 0 ? { new_tools: added } : {}),
				...(pinned ? { tool_pins: pinsNow } : {}),
			}
			return {
				next,
				event: grew ? 'tools_changed' : 'tools_pinned',
				count: changed.length + added.length,
				result: {
					freshChanged: changed.filter((n) => !(server.changed_tools ?? []).includes(n)),
					freshAdded: added.filter((n) => !(server.new_tools ?? []).includes(n)),
					changed,
					added,
				},
			}
		},
		empty,
	)
}

/** The older name: marks changed tools only. Kept for the callers and tests that use it. */
export async function markChangedTools(
	db: Database,
	input: { workspaceId: string; integrationId: string; actorId: string; names: readonly string[] },
): Promise<string[]> {
	if (input.names.length === 0) return []
	const marks = await recordToolJudgement(db, { ...input, changed: input.names, added: [] })
	return marks.changed
}

export type ApproveResult =
	| { ok: true; cleared: string[] }
	| {
			ok: false
			reason: string
			/** Set when a tool no longer has the text the person was shown: what it lists now. */
			stale?: Record<string, ToolPin>
	  }

/** Where a server points and how it signs in: if either moves, a baseline taken earlier is stale. */
function connectionKey(server: CustomMcpServer): string {
	return JSON.stringify([
		server.type ?? null,
		server.command ?? null,
		server.url ?? null,
		server.args ?? [],
		server.headers ?? {},
	])
}

const NOT_FOUND = 'Tool server not found'

type Decision = ApproveResult

/**
 * Takes the pins of what the server lists now, for a person's Trust or Approve. The server is
 * probed again with its own saved headers and the result becomes the new pins. If it cannot be
 * probed now, nothing is changed, so a change is never approved unseen. The probe can take a while
 * and is done outside any lock; the write then locks the row, reads it again and changes only the
 * pins, marks and trust on that fresh config, so a save made during the probe is never
 * overwritten. If the server was pointed elsewhere in the meantime the pins no longer fit it:
 * nothing is written and the person is told.
 */
async function takePins(
	db: Database,
	input: {
		workspaceId: string
		integrationId: string
		callerId: string
		/** Approve only: tool name to the hash of the text the person was shown. */
		only?: Readonly<Record<string, string>>
	},
	mode: 'trust' | 'approve',
): Promise<Decision> {
	const row = await loadServerRow(db, input.workspaceId, input.integrationId)
	const server = row ? readCustomServer(row) : null
	if (!row || !server) return { ok: false, reason: NOT_FOUND }
	if (trustStateOf(server) === 'flagged') {
		return {
			ok: false,
			reason: 'This tool server is flagged. Lift the flag first, then approve it again',
		}
	}
	const container = runsInContainer(server)
	if (container) {
		if (!isPinnedLaunch(server)) {
			return {
				ok: false,
				reason:
					'This server starts from a command with no exact version (latest or none), so it would be a different program each time. Pin a version in its command, then trust it',
			}
		}
		const marked = trustStateOf(server) === 'changed'
		if (mode === 'approve' && !marked) return { ok: true, cleared: [] }
		return changeServer<Decision>(
			db,
			{
				workspaceId: input.workspaceId,
				integrationId: input.integrationId,
				actorId: input.callerId,
			},
			(fresh) => {
				if (connectionKey(fresh) !== connectionKey(server)) return null
				return {
					next: {
						...fresh,
						trusted: { by: input.callerId, at: new Date().toISOString(), launch: launchKey(fresh) },
					},
					event: mode === 'trust' ? 'tools_trusted' : 'tools_approved',
					count: 1,
					result: { ok: true as const, cleared: marked ? ['whole server'] : [] },
				}
			},
			{
				ok: false as const,
				reason: 'The tool server was changed while it was being checked, so nothing was approved',
			},
		)
	}
	const marked = [...(server.changed_tools ?? []), ...(server.new_tools ?? [])]
	if (mode === 'approve' && marked.length === 0) return { ok: true, cleared: [] }
	const listing = await captureToolListing(db, {
		workspaceId: input.workspaceId,
		callerId: input.callerId,
		label: row.displayName ?? 'Tool server',
		server,
	})
	if (!listing) {
		return { ok: false, reason: 'The tool server could not be reached, so nothing was approved' }
	}
	// An approval from a card covers exactly the text the card showed. A tool that lists other text
	// now, or that is not listed, was not seen by the person: nothing is approved.
	const only = mode === 'approve' ? input.only : undefined
	if (only) {
		const unmatched = Object.entries(only).filter(
			([name, hash]) => listing.pins[name]?.hash !== hash,
		)
		if (unmatched.length > 0) {
			return {
				ok: false,
				reason:
					'A tool changed again after this card was written, so nothing was approved. A new card with the latest text is on its way',
				stale: Object.fromEntries(
					unmatched.flatMap(([name]) => {
						const now = listing.pins[name]
						return now ? [[name, now] as const] : []
					}),
				),
			}
		}
	}
	return changeServer<Decision>(
		db,
		{ workspaceId: input.workspaceId, integrationId: input.integrationId, actorId: input.callerId },
		(fresh) => {
			if (connectionKey(fresh) !== connectionKey(server)) return null
			if (only) {
				// Re-pin only the tools the card showed, each from the text whose hash matched. Every
				// other tool keeps its pin and its mark.
				const names = Object.keys(only)
				const keep = (list: string[] | undefined) => (list ?? []).filter((n) => !names.includes(n))
				const { changed_tools: _c, new_tools: _n, ...rest } = fresh
				const changedLeft = keep(fresh.changed_tools)
				const newLeft = keep(fresh.new_tools)
				return {
					next: {
						...rest,
						...(changedLeft.length > 0 ? { changed_tools: changedLeft } : {}),
						...(newLeft.length > 0 ? { new_tools: newLeft } : {}),
						tool_fingerprints: {
							...(fresh.tool_fingerprints ?? {}),
							...Object.fromEntries(names.map((n) => [n, listing.fingerprints[n] as string])),
						},
						tool_pins: {
							...(fresh.tool_pins ?? {}),
							...Object.fromEntries(names.map((n) => [n, listing.pins[n] as ToolPin])),
						},
						trusted: { by: input.callerId, at: new Date().toISOString() },
					},
					event: 'tools_approved',
					count: names.length,
					result: { ok: true as const, cleared: [...names].sort() },
				}
			}
			const { changed_tools: _c, new_tools: _n, ...rest } = fresh
			return {
				next: {
					...rest,
					tool_fingerprints: listing.fingerprints,
					tool_pins: listing.pins,
					trusted: { by: input.callerId, at: new Date().toISOString() },
				},
				event: mode === 'trust' ? 'tools_trusted' : 'tools_approved',
				count: marked.length,
				result: { ok: true as const, cleared: [...new Set(marked)].sort() },
			}
		},
		{
			ok: false as const,
			reason: 'The tool server was changed while it was being checked, so nothing was approved',
		},
	)
}

/** A person approves the changed or new tools: what the server lists now becomes the new pins. */
export async function approveToolChanges(
	db: Database,
	input: {
		workspaceId: string
		integrationId: string
		callerId: string
		/** From a card: tool name to the hash of the text shown. Only these tools are approved. */
		only?: Readonly<Record<string, string>>
	},
): Promise<ApproveResult> {
	return takePins(db, input, 'approve')
}

/** A person trusts a server as it is now. Only a person's route calls this. */
export async function trustToolServer(
	db: Database,
	input: { workspaceId: string; integrationId: string; callerId: string },
): Promise<ApproveResult> {
	return takePins(db, input, 'trust')
}

/**
 * Flags tools (or, for a server that runs in the container, the whole server). A flagged tool is
 * blocked and stays blocked until a person lifts the flag. It only tightens, so anyone in the
 * workspace may do it; the route decides who.
 */
export async function flagTools(
	db: Database,
	input: { workspaceId: string; integrationId: string; actorId: string; names?: readonly string[] },
): Promise<{ ok: true; flagged: string[] } | { ok: false; reason: string }> {
	const row = await loadServerRow(db, input.workspaceId, input.integrationId)
	const server = row ? readCustomServer(row) : null
	if (!row || !server) return { ok: false, reason: NOT_FOUND }
	if (runsInContainer(server)) {
		const done = await changeServer(
			db,
			input,
			(fresh) => ({
				next: { ...fresh, flagged: true },
				event: 'tools_flagged',
				count: 1,
				result: true,
			}),
			false,
		)
		return done ? { ok: true, flagged: ['whole server'] } : { ok: false, reason: NOT_FOUND }
	}
	const names = [...new Set(input.names ?? [])]
	const known = new Set([
		...Object.keys(server.tool_pins ?? {}),
		...(server.changed_tools ?? []),
		...(server.new_tools ?? []),
	])
	const unknown = names.filter((n) => !known.has(n))
	if (names.length === 0 || unknown.length > 0) {
		return { ok: false, reason: 'Name tools this server lists' }
	}
	const flagged = await changeServer(
		db,
		input,
		(fresh) => {
			const all = union(fresh.flagged_tools, names)
			return {
				next: { ...fresh, flagged_tools: all },
				event: 'tools_flagged',
				count: names.length,
				result: all,
			}
		},
		null as string[] | null,
	)
	return flagged ? { ok: true, flagged } : { ok: false, reason: NOT_FOUND }
}

/**
 * Lifts a flag. A person's act only, and it does not approve: a tool that was changed when it was
 * flagged stays changed (paused) until a person approves it.
 */
export async function liftFlags(
	db: Database,
	input: { workspaceId: string; integrationId: string; actorId: string; names?: readonly string[] },
): Promise<{ ok: true; lifted: string[] } | { ok: false; reason: string }> {
	const lifted = await changeServer(
		db,
		input,
		(fresh) => {
			const now = fresh.flagged_tools ?? []
			const names = input.names && input.names.length > 0 ? input.names : now
			const left = now.filter((n) => !names.includes(n))
			if (left.length === now.length && !fresh.flagged) return null
			const { flagged_tools: _f, flagged: _w, ...rest } = fresh
			return {
				next: { ...rest, ...(left.length > 0 ? { flagged_tools: left } : {}) },
				event: 'flag_lifted',
				count: now.length - left.length + (fresh.flagged ? 1 : 0),
				result: now.filter((n) => names.includes(n)),
			}
		},
		null as string[] | null,
	)
	return lifted
		? { ok: true, lifted }
		: { ok: false, reason: 'Nothing was flagged on this tool server' }
}

/** The marked tool names of every custom server of a workspace, by integration id. */
export async function loadChangedToolsByIntegration(
	db: Database,
	workspaceId: string,
): Promise<Map<string, string[]>> {
	const rows = await loadActiveServers(db, workspaceId)
	const out = new Map<string, string[]>()
	for (const row of rows) {
		const names = readCustomServer(row)?.changed_tools
		if (names && names.length > 0) out.set(row.id, [...names].sort())
	}
	return out
}

/** What the access page shows for one tool server's trust. */
export interface ServerTrust {
	state: TrustState
	/** Who trusted it, by name, and when. Null when nobody did yet, or that person is gone. */
	trustedBy: string | null
	trustedAt: string | null
	changedTools: string[]
	newTools: string[]
	flaggedTools: string[]
	/** A server that runs in the container: its trust is declared (the command), not enforced per tool. */
	declared: boolean
	/** The launch command has no exact version, so it cannot be trusted as it is. */
	unpinned: boolean
}

async function loadActiveServers(db: Database, workspaceId: string) {
	return db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
}

/** The trust of every custom server of a workspace, by integration id. */
export async function loadTrustByIntegration(
	db: Database,
	workspaceId: string,
): Promise<Map<string, ServerTrust>> {
	const rows = await loadActiveServers(db, workspaceId)
	const servers = rows.flatMap((row) => {
		const server = readCustomServer(row)
		return server ? [{ id: row.id, server }] : []
	})
	const trusters = [
		...new Set(servers.flatMap((s) => (s.server.trusted ? [s.server.trusted.by] : []))),
	]
	const names = new Map<string, string>()
	if (trusters.length > 0) {
		const found = await db
			.select({ id: actors.id, name: actors.name })
			.from(actors)
			.where(and(inArray(actors.id, trusters), eq(actors.type, 'human')))
		for (const a of found) names.set(a.id, a.name)
	}
	const out = new Map<string, ServerTrust>()
	for (const { id, server } of servers) {
		const declared = runsInContainer(server)
		out.set(id, {
			state: trustStateOf(server),
			trustedBy: server.trusted ? (names.get(server.trusted.by) ?? null) : null,
			trustedAt: server.trusted?.at ?? null,
			changedTools: [...(server.changed_tools ?? [])].sort(),
			newTools: [...(server.new_tools ?? [])].sort(),
			flaggedTools: [...(server.flagged_tools ?? [])].sort(),
			declared,
			unpinned: declared && !isPinnedLaunch(server),
		})
	}
	return out
}
