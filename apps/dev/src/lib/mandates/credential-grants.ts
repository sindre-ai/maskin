import type { Database, Transaction } from '@maskin/db'
import { capabilityGrants } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'

/**
 * Grants for a saved key or login, written once a workspace has moved to grants. A key is on or
 * off for an agent, so each credential is its own capability: credential:<integration id>. (Every
 * saved key shares the provider name "custom", so a capability named after the provider would give
 * one key's access to all of them.) The agent's own grant at Do is on, at Off is off. "Allow in
 * this chat" is a chat lift on top of an own grant, so one is written first at Off when the agent
 * has none, and the lift ends after CHAT_ALLOW_HOURS: a lift can never be permanent.
 */

export const credentialCapability = (integrationId: string): string => `credential:${integrationId}`

/** How long an "Allow in this chat" for a saved key lasts. Same as every other chat lift. */
export const CHAT_ALLOW_HOURS = 8

type Db = Database | Transaction

/** The agent's own grant for a credential, or null. */
async function ownGrant(
	db: Db,
	p: { workspaceId: string; integrationId: string; agentId: string },
) {
	const [row] = await db
		.select({ id: capabilityGrants.id, rung: capabilityGrants.rung })
		.from(capabilityGrants)
		.where(
			and(
				eq(capabilityGrants.workspaceId, p.workspaceId),
				eq(capabilityGrants.agentId, p.agentId),
				eq(capabilityGrants.capability, credentialCapability(p.integrationId)),
				eq(capabilityGrants.narrows, false),
				isNull(capabilityGrants.conversationId),
			),
		)
		.limit(1)
	return row ?? null
}

/** Puts each agent's own grant for the credential at Do. Returns the rung each had before (null: none). */
export async function allowCredentialForAgents(
	db: Db,
	p: {
		workspaceId: string
		integrationId: string
		agentIds: string[]
		setBy: string | null
		cause: string
	},
): Promise<Map<string, string | null>> {
	const before = new Map<string, string | null>()
	for (const agentId of [...new Set(p.agentIds)]) {
		const existing = await ownGrant(db, { ...p, agentId })
		before.set(agentId, existing?.rung ?? null)
		if (existing) {
			if (existing.rung === 'do') continue
			await db
				.update(capabilityGrants)
				.set({ rung: 'do', source: 'person', setBy: p.setBy, cause: p.cause, setAt: new Date() })
				.where(eq(capabilityGrants.id, existing.id))
			continue
		}
		await db.insert(capabilityGrants).values({
			workspaceId: p.workspaceId,
			agentId,
			capability: credentialCapability(p.integrationId),
			rung: 'do',
			source: 'person',
			setBy: p.setBy,
			cause: p.cause,
		})
	}
	return before
}

/**
 * "Allow in this chat": a lift to Do in one conversation, ending after CHAT_ALLOW_HOURS. A lift
 * never stands alone, so the agent's own grant is written at Off first when it has none. A second
 * Allow for the same chat renews the end. Returns the rung the agent had before.
 */
export async function allowCredentialInChat(
	db: Db,
	p: {
		workspaceId: string
		integrationId: string
		agentId: string
		conversationId: string
		setBy: string | null
		cause: string
		now?: Date
	},
): Promise<string | null> {
	const now = p.now ?? new Date()
	const capability = credentialCapability(p.integrationId)
	const existing = await ownGrant(db, p)
	if (!existing) {
		await db.insert(capabilityGrants).values({
			workspaceId: p.workspaceId,
			agentId: p.agentId,
			capability,
			rung: 'off',
			source: 'person',
			setBy: p.setBy,
			cause: p.cause,
		})
	}
	const expiresAt = new Date(now.getTime() + CHAT_ALLOW_HOURS * 60 * 60 * 1000)
	await db
		.insert(capabilityGrants)
		.values({
			workspaceId: p.workspaceId,
			agentId: p.agentId,
			capability,
			rung: 'do',
			source: 'person',
			setBy: p.setBy,
			cause: p.cause,
			conversationId: p.conversationId,
			expiresAt,
		})
		.onConflictDoNothing()
	// A repeated Allow renews the end of the lift it finds.
	await db
		.update(capabilityGrants)
		.set({ expiresAt, setBy: p.setBy, cause: p.cause, setAt: now })
		.where(
			and(
				eq(capabilityGrants.workspaceId, p.workspaceId),
				eq(capabilityGrants.agentId, p.agentId),
				eq(capabilityGrants.capability, capability),
				eq(capabilityGrants.conversationId, p.conversationId),
			),
		)
	return existing?.rung ?? null
}
