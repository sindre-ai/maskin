import { loadCapabilityGrants } from '@mandat/api'
import type { Database, Transaction } from '@maskin/db'
import { mandates } from '@maskin/db/schema'
import type { MandateSource, MandateTier } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { rowsFromGrants } from './grants-as-rules'
import { assertOldTablesWritable, readsGrants } from './moved-marker'
import type { MandateRowInput } from './types'

/**
 * The mandates table, read and written. Read on every call and never cached, so a change applies
 * to the very next action. A workspace with no rows returns an empty list, and the gate then
 * answers with the group level alone, which is today's behaviour.
 */

/**
 * The rules the gate decides with. A workspace that has moved reads them from the grants table
 * (rowsFromGrants), so a rung changed there applies to the very next action; one that has not
 * reads the old table. Anything that needs the old rows themselves, the move and its report, reads
 * loadOldMandateRows.
 */
export async function loadMandateRows(
	db: Database | Transaction,
	workspaceId: string,
): Promise<MandateRowInput[]> {
	if (await readsGrants(db, workspaceId)) {
		return rowsFromGrants(await loadCapabilityGrants(db, workspaceId))
	}
	return loadOldMandateRows(db, workspaceId)
}

/** The rows of the old mandates table, whether or not the workspace has moved. */
export async function loadOldMandateRows(
	db: Database | Transaction,
	workspaceId: string,
): Promise<MandateRowInput[]> {
	const rows = await db.select().from(mandates).where(eq(mandates.workspaceId, workspaceId))
	return rows.map((r) => ({
		id: r.id,
		agentId: r.agentId,
		kind: r.kind,
		audience: r.audience,
		initiator: r.initiator,
		tier: r.tier,
		maxAmount: r.maxAmount === null ? null : Number(r.maxAmount),
		maxPerDay: r.maxPerDay,
		actionTypes: r.actionTypes,
		holdUntilDigest: r.holdUntilDigest,
		source: r.source,
	}))
}

export interface SetMandateParams {
	workspaceId: string
	/** The actor asking for the change. Only a human admin or owner may write a row. */
	actorId: string
	agentId: string | null
	kind: string
	audience: MandateRowInput['audience']
	initiator: MandateRowInput['initiator']
	tier: MandateRowInput['tier']
	maxAmount?: number | null
	maxPerDay?: number | null
	/**
	 * The action types the row covers. Null or empty covers every type. Left out, a row that already
	 * exists keeps its list, so a screen that does not know the field cannot wipe it.
	 */
	actionTypes?: string[] | null
	/** 'earned' is a person accepting the digest's standing-rule offer. Defaults to 'person'. */
	source?: 'person' | 'earned'
	/** Hold this row's sends until the next digest (24 hours at most) instead of 15 minutes. */
	holdUntilDigest?: boolean
}

export class MandateWriteRefused extends Error {}

/**
 * Sets one row. An agent gets a refusal whatever its role: an agent that could write this could
 * allow its own sends. The unique scope (agent, kind, audience, initiator) makes a second write for
 * the same scope replace the first.
 */
export async function setMandateRow(db: Database, p: SetMandateParams): Promise<string> {
	if (!(await isWorkspaceHumanAdminOrOwner(db, p.actorId, p.workspaceId))) {
		throw new MandateWriteRefused('Only a human admin or owner can change the mandate rules')
	}
	// After the move to grants the rules table is read-only.
	await assertOldTablesWritable(db, p.workspaceId)
	const values = {
		workspaceId: p.workspaceId,
		agentId: p.agentId,
		kind: p.kind,
		audience: p.audience,
		initiator: p.initiator,
		tier: p.tier,
		maxAmount: p.maxAmount == null ? null : String(p.maxAmount),
		maxPerDay: p.maxPerDay ?? null,
		actionTypes: p.actionTypes && p.actionTypes.length > 0 ? p.actionTypes : null,
		source: p.source ?? ('person' as const),
		setBy: p.actorId,
		cause: null,
		holdUntilDigest: p.holdUntilDigest ?? false,
	}
	// Matched in memory because the null scopes (any agent, any audience, any initiator) are part of
	// the key.
	const rows = await db.select().from(mandates).where(eq(mandates.workspaceId, p.workspaceId))
	const match = rows.find(
		(r) =>
			r.kind === p.kind &&
			r.agentId === p.agentId &&
			r.audience === p.audience &&
			r.initiator === p.initiator,
	)
	if (match) {
		const kept = p.actionTypes === undefined ? { actionTypes: match.actionTypes } : {}
		await db
			.update(mandates)
			.set({ ...values, ...kept, setAt: new Date() })
			.where(eq(mandates.id, match.id))
		return match.id
	}
	const [created] = await db.insert(mandates).values(values).returning({ id: mandates.id })
	if (!created) throw new Error('Could not save the mandate row')
	return created.id
}

const TIER_RANK = { do_and_tell: 0, check_then_do: 1, ask: 2 } as const

/** What lowering a row changed, so a Put back can restore it. */
export type LowerTrace =
	| { result: 'unchanged' }
	| {
			result: 'lowered'
			from: MandateTier
			to: MandateTier
			previousSource: MandateSource
			previousSetBy: string | null
	  }

/**
 * The way back down: the system lowers a row one tier, never raises one. Do and tell goes to Check
 * then do, Check then do goes to Ask, Ask stays. Written as source 'system' with its cause, so the
 * digest can say what dropped and why. Takes a transaction too, so a cancel and its drop commit
 * together. Returns what changed, for Put back.
 */
export async function lowerMandateRowTraced(
	db: Database | Transaction,
	params: { rowId: string; cause: string },
): Promise<LowerTrace> {
	const [row] = await db.select().from(mandates).where(eq(mandates.id, params.rowId))
	if (!row) return { result: 'unchanged' }
	await assertOldTablesWritable(db, row.workspaceId)
	if (TIER_RANK[row.tier] >= TIER_RANK.ask) return { result: 'unchanged' }
	const next: MandateTier = row.tier === 'do_and_tell' ? 'check_then_do' : 'ask'
	await db
		.update(mandates)
		.set({ tier: next, source: 'system', setBy: null, cause: params.cause, setAt: new Date() })
		.where(eq(mandates.id, row.id))
	return {
		result: 'lowered',
		from: row.tier,
		to: next,
		previousSource: row.source,
		previousSetBy: row.setBy,
	}
}

export async function lowerMandateRow(
	db: Database | Transaction,
	params: { rowId: string; cause: string },
): Promise<'lowered' | 'unchanged'> {
	return (await lowerMandateRowTraced(db, params)).result
}

/**
 * Revokes one row. Only a human admin or owner, for the same reason a write is: an agent that
 * could revoke a row could lift the rule that holds it. Returns false when no such row is in this
 * workspace.
 */
export async function removeMandateRow(
	db: Database,
	p: { workspaceId: string; rowId: string; actorId: string },
): Promise<boolean> {
	if (!(await isWorkspaceHumanAdminOrOwner(db, p.actorId, p.workspaceId))) {
		throw new MandateWriteRefused('Only a human admin or owner can change the mandate rules')
	}
	await assertOldTablesWritable(db, p.workspaceId)
	const removed = await db
		.delete(mandates)
		.where(and(eq(mandates.id, p.rowId), eq(mandates.workspaceId, p.workspaceId)))
		.returning({ id: mandates.id })
	return removed.length > 0
}
