import type { Database, Transaction } from '@maskin/db'
import { capabilityGrants } from '@maskin/db/schema'
import type { MandateSource, MandateTier } from '@maskin/shared'
import { and, eq, like, or } from 'drizzle-orm'
import { isWorkspaceMoved } from './moved-marker'
import { type LowerTrace, loadMandateRows, lowerMandateRowTraced } from './rows'

/**
 * The row a held send names. Before a workspace moves it is a mandates row. After, it is a grant:
 * the one that took over the old row's id, or every exception that came from the old row (the move
 * writes "mandates:<id>" into each one's cause), so a held send made before the move, or by a gate
 * that still reads the frozen rules, still finds what holds it. A grant id names itself.
 *
 * Only an exception is ever named, never an own grant, so lowering or restoring one cannot touch
 * an agent's level.
 */

const TIER_OF: Record<string, MandateTier | undefined> = {
	ask: 'ask',
	check_then_do: 'check_then_do',
	do_and_tell: 'do_and_tell',
}
const STRICT: Record<MandateTier, number> = { do_and_tell: 0, check_then_do: 1, ask: 2 }

/** The column holding a grant's cause is 500 characters (the move writes it that way). */
const CAUSE_MAX = 500
const LINK = /mandates:[0-9a-f-]{36}/g

/**
 * The cause of a grant that a held send lowered. The cause is also how a held send finds the grant
 * (the move writes "mandates:<id>" into it), so the links stay: a second held send on the same
 * workspace-wide row must still find the grants, and Put back must still be able to name them.
 */
function causeKeepingLinks(cause: string, previous: string | null): string {
	const links = [...new Set(previous?.match(LINK) ?? [])]
	if (links.length === 0) return cause.slice(0, CAUSE_MAX)
	const tail = ` (${links.join(', ')})`
	return `${cause.slice(0, Math.max(0, CAUSE_MAX - tail.length))}${tail}`
}

async function namedGrants(db: Database | Transaction, workspaceId: string, rowId: string) {
	return db
		.select()
		.from(capabilityGrants)
		.where(
			and(
				eq(capabilityGrants.workspaceId, workspaceId),
				eq(capabilityGrants.narrows, true),
				or(eq(capabilityGrants.id, rowId), like(capabilityGrants.cause, `%mandates:${rowId}%`)),
			),
		)
}

/**
 * The tier that now holds the send, or null when the row is gone. When a row became several grants,
 * the stricter one for this agent counts: a release may not go out on a looser copy.
 */
export async function readNamedRowTier(
	db: Database,
	p: { workspaceId: string; agentId: string; rowId: string },
): Promise<MandateTier | null> {
	if (await isWorkspaceMoved(db, p.workspaceId)) {
		const tiers = (await namedGrants(db, p.workspaceId, p.rowId))
			.filter((g) => g.agentId === null || g.agentId === p.agentId)
			.map((g) => TIER_OF[g.rung])
			.filter((t): t is MandateTier => t !== undefined)
		if (tiers.length === 0) return null
		return tiers.reduce((a, b) => (STRICT[b] > STRICT[a] ? b : a))
	}
	const row = (await loadMandateRows(db, p.workspaceId)).find((r) => r.id === p.rowId)
	return row?.tier ?? null
}

/** The way back down for the row a held send names: one tier, never raised. */
export async function lowerNamedRowTraced(
	tx: Transaction,
	p: { workspaceId: string; rowId: string; cause: string },
): Promise<LowerTrace> {
	if (!(await isWorkspaceMoved(tx, p.workspaceId))) {
		return lowerMandateRowTraced(tx, { rowId: p.rowId, cause: p.cause })
	}
	let trace: LowerTrace = { result: 'unchanged' }
	for (const g of await namedGrants(tx, p.workspaceId, p.rowId)) {
		const from = TIER_OF[g.rung]
		if (!from || from === 'ask') continue
		const to: MandateTier = from === 'do_and_tell' ? 'check_then_do' : 'ask'
		await tx
			.update(capabilityGrants)
			.set({
				rung: to,
				source: 'system',
				setBy: null,
				cause: causeKeepingLinks(p.cause, g.cause),
				setAt: new Date(),
			})
			.where(eq(capabilityGrants.id, g.id))
		// Put back reads the first one lowered; every copy of one row had the same tier unless the
		// agent's level changed it, and restoring checks each grant's rung against what the drop left.
		if (trace.result === 'unchanged') {
			trace = {
				result: 'lowered',
				from,
				to,
				previousSource: g.source as MandateSource,
				previousSetBy: g.setBy,
			}
		}
	}
	return trace
}

/**
 * Put back for a moved workspace: restores each grant of the row that still reads what the drop
 * left it at. Returns false when none does (a person changed it since), and writes nothing then.
 */
export async function restoreNamedRow(
	tx: Transaction,
	p: {
		workspaceId: string
		rowId: string
		fromTier: MandateTier
		toTier: MandateTier
		previousSource: MandateSource | null
		actorId: string
	},
): Promise<boolean> {
	const hit = (await namedGrants(tx, p.workspaceId, p.rowId)).filter((g) => g.rung === p.toTier)
	if (hit.length === 0) return false
	for (const g of hit) {
		await tx
			.update(capabilityGrants)
			.set({
				rung: p.fromTier,
				source: p.previousSource ?? 'person',
				setBy: p.actorId,
				cause: (g.cause?.match(LINK) ?? []).length
					? `Moved from ${[...new Set(g.cause?.match(LINK))].join(', ')}`.slice(0, CAUSE_MAX)
					: null,
				setAt: new Date(),
			})
			.where(eq(capabilityGrants.id, g.id))
	}
	return true
}
