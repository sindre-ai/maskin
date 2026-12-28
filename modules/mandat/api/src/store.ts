import type { Database, Transaction } from '@maskin/db'
import { capabilityGrants } from '@maskin/db/schema'
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm'
import type { Grant } from './grants'

/**
 * The grants table, read. Read on every call and never cached, so a rung change is followed on
 * the very next try. A workspace with no grants returns an empty list, and every gate then answers
 * from today's access levels and mandates rows, which is today's behaviour. Nothing writes to the
 * table yet: the move of today's levels and rows into it, and the page that edits it, come after.
 */
export async function loadCapabilityGrants(
	db: Database | Transaction,
	workspaceId: string,
): Promise<Grant[]> {
	const rows = await db
		.select()
		.from(capabilityGrants)
		// A row whose expiry has passed is not read, by the database clock. Rows with no expiry stay.
		.where(
			and(
				eq(capabilityGrants.workspaceId, workspaceId),
				or(isNull(capabilityGrants.expiresAt), gt(capabilityGrants.expiresAt, sql`now()`)),
			),
		)
	return rows.map((r) => ({
		id: r.id,
		agentId: r.agentId,
		capability: r.capability,
		rung: r.rung,
		narrows: r.narrows,
		audience: r.audience,
		initiator: r.initiator,
		maxAmount: r.maxAmount === null ? null : Number(r.maxAmount),
		maxPerDay: r.maxPerDay,
		actionTypes: r.actionTypes,
		holdUntilDigest: r.holdUntilDigest,
		source: r.source,
		conversationId: r.conversationId,
		expiresAt: r.expiresAt,
	}))
}
