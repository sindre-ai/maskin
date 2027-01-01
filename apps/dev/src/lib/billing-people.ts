/**
 * billing-people.ts — who looks after billing in a workspace.
 *
 * The billing owner comes first. Every other human owner and admin follows, because they can all
 * change the plan (the checkout routes take the same owner/admin gate). Agents are never listed:
 * they have no inbox and cannot buy a plan. Used by the plan-used-up mail and by the "Ask billing
 * owner" request, so both reach the same people.
 */
import type { Database } from '@maskin/db'
import { actors, workspaceMembers, workspaces } from '@maskin/db/schema'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'

/** The most people told at once. A workspace with more admins than this is told the first ones. */
export const MAX_BILLING_PEOPLE = 10

export interface BillingPerson {
	actorId: string
	name: string
	/** Null when the person has no address on file. */
	email: string | null
	/** The person's saved language (null for the device's). The plan-used-up mail is written in it. */
	language?: string | null
}

/** The billing owner (when a person), then the human owners and admins, each listed once. */
export async function loadBillingPeople(
	db: Database,
	workspaceId: string,
): Promise<BillingPerson[]> {
	const [ws] = await db
		.select({ billingOwnerId: workspaces.billingOwnerId })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	const people: BillingPerson[] = []
	const seen = new Set<string>()
	const add = (p: BillingPerson) => {
		if (seen.has(p.actorId) || people.length >= MAX_BILLING_PEOPLE) return
		seen.add(p.actorId)
		people.push(p)
	}
	if (ws?.billingOwnerId) {
		const [owner] = await db
			.select({
				actorId: actors.id,
				email: actors.email,
				name: actors.name,
				language: actors.language,
			})
			.from(actors)
			.where(and(eq(actors.id, ws.billingOwnerId), eq(actors.type, 'human')))
			.limit(1)
		if (owner) add(owner)
	}
	const admins = await db
		.select({
			actorId: actors.id,
			email: actors.email,
			name: actors.name,
			language: actors.language,
			role: workspaceMembers.role,
		})
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				inArray(workspaceMembers.role, ['owner', 'admin']),
				eq(actors.type, 'human'),
			),
		)
		// Owners before admins, then a stable order, so the same people are told each time.
		.orderBy(desc(workspaceMembers.role), asc(actors.id))
		.limit(MAX_BILLING_PEOPLE + 1)
	for (const a of admins)
		add({ actorId: a.actorId, name: a.name, email: a.email, language: a.language })
	return people
}
