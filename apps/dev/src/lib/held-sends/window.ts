import type { Database } from '@maskin/db'
import { capabilityGrants, mandates, objects } from '@maskin/db/schema'
import { DEFAULT_RELEASE_WINDOW_SECONDS } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { ensureCancelCard } from '../access-cards/cancel-card'
import type { AllowedSendHold } from '../mandates/send-rules'
import { type HeldSendRow, holdSend } from './hold'

/**
 * Holding an allowed send for the undo window, in the one place every send path calls.
 *
 * The send paths do not send a saved draft at once when the rules allowed it with no person's yes.
 * They call this instead, and the sweep later releases the text through the sender registered for
 * the kind (see release.ts). Only a saved draft can be held: a direct call with text has no object
 * to re-read at release, and decide.ts already refuses a Do and tell or Check then do outcome for
 * one. A person's earlier approval needs no window either, so a caller only comes here for a draft
 * that would go out on the rules alone.
 */

/** Thrown where the send happens inside a provider tool, so the handler can answer "held" instead. */
export class HeldForWindowError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'HeldForWindowError'
	}
}

/** What the agent is told after the hold: nothing went out, and it must not send it again. */
export function heldSendMessage(
	windowSeconds = DEFAULT_RELEASE_WINDOW_SECONDS,
	holdUntilDigest = false,
): string {
	if (holdUntilDigest) {
		return 'Held until the next digest, 24 hours at most, so a person can cancel it. Nothing has been sent yet. It goes out on its own when the hold ends unless it is cancelled. Do not call this tool again for the same draft.'
	}
	const minutes = Math.max(1, Math.round(windowSeconds / 60))
	return `Held for ${minutes} minutes so a person can cancel it. Nothing has been sent yet. It goes out on its own when the window ends unless it is cancelled. Do not call this tool again for the same draft.`
}

export interface HoldWindowParams {
	workspaceId: string
	agentId: string
	/** The send kind the sender is registered under (see mandates/send-kinds.ts). */
	kind: string
	/** The row that allowed the send, from the rules result (SendRuleResult.hold). */
	hold: AllowedSendHold
	/** The draft's object type. Read from the object when the caller does not have it. */
	objectType?: string
	sessionId?: string | null
	/** The integration that will send, so a workspace with two accounts of one provider is right. */
	integrationId?: string | null
	/** The provider identity that will send, for a fan-out provider (LinkedIn). */
	identitySlug?: string | null
	/** The destination the tool call named rather than the draft (a Slack reply's parent message ts). */
	target?: string | null
	windowSeconds?: number
}

async function objectTypeOf(db: Database, workspaceId: string, objectId: string): Promise<string> {
	const [row] = await db
		.select({ type: objects.type })
		.from(objects)
		.where(and(eq(objects.id, objectId), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!row) throw new Error('The draft to hold does not exist')
	return row.type
}

/**
 * Whether the row that allowed a send holds until the next digest. The held send carries the id of
 * the row (a mandate row today, or the grant it moved to, which keeps the old row's id), so both
 * tables are asked. A row that is gone since reads as the 15 minute window.
 */
async function rowHoldsUntilDigest(
	db: Database,
	workspaceId: string,
	rowId: string,
): Promise<boolean> {
	const [grant] = await db
		.select({ hold: capabilityGrants.holdUntilDigest })
		.from(capabilityGrants)
		.where(and(eq(capabilityGrants.id, rowId), eq(capabilityGrants.workspaceId, workspaceId)))
		.limit(1)
	if (grant) return grant.hold
	const [row] = await db
		.select({ hold: mandates.holdUntilDigest })
		.from(mandates)
		.where(and(eq(mandates.id, rowId), eq(mandates.workspaceId, workspaceId)))
		.limit(1)
	return row?.hold ?? false
}

/**
 * Holds one allowed draft send. Returns the row, so a caller can name the window. Holding the same
 * text twice returns the first hold (holdSend), so a retry cannot start a second window.
 */
export async function holdAllowedSend(db: Database, p: HoldWindowParams): Promise<HeldSendRow> {
	const holdUntilDigest =
		p.windowSeconds === undefined && (await rowHoldsUntilDigest(db, p.workspaceId, p.hold.grantId))
	const held = await holdSend(db, {
		workspaceId: p.workspaceId,
		agentId: p.agentId,
		kind: p.kind,
		objectId: p.hold.objectId,
		objectType: p.objectType ?? (await objectTypeOf(db, p.workspaceId, p.hold.objectId)),
		contentHash: p.hold.contentHash,
		authorActorId: p.hold.authorActorId,
		sessionId: p.sessionId ?? null,
		mandateId: p.hold.mandateId,
		grantId: p.hold.grantId,
		tier: p.hold.tier,
		audience: p.hold.audience,
		initiator: p.hold.initiator,
		integrationId: p.integrationId ?? null,
		identitySlug: p.identitySlug ?? null,
		target: p.target ?? null,
		windowSeconds: p.windowSeconds,
		holdUntilDigest,
	})
	// One card per hold, for people who have the access page. Never delays or undoes the hold.
	await ensureCancelCard(db, held)
	return held
}

/**
 * Holds the send and throws so a provider tool stops before calling its provider. The handler
 * catches HeldForWindowError and answers with the message as an ordinary result, not an error.
 */
export async function holdOrThrow(db: Database, p: HoldWindowParams): Promise<never> {
	const held = await holdAllowedSend(db, p)
	throw new HeldForWindowError(heldSendMessage(held.windowSeconds, held.holdUntilDigest))
}
