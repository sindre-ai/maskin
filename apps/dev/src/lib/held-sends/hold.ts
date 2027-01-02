import type { Database } from '@maskin/db'
import { agentCaps, heldSends } from '@maskin/db/schema'
import {
	DEFAULT_RELEASE_WINDOW_SECONDS,
	HOLD_UNTIL_DIGEST_SECONDS,
	type MandateAudience,
	type MandateInitiator,
} from '@maskin/shared'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { recordEvent } from '../events/record-event'

/**
 * The undo window. An allowed send (a Do and tell row, or a Check then do row whose check passed)
 * does not go at once: it is held for a window with a cancel button, then the sweep releases it
 * (see release.ts). The hold is a database row with a release time taken from the database
 * clock, so a deploy during the window loses nothing: the row is still there when the server is
 * back, and the next sweep releases it.
 *
 * The gate calls holdSend where its decision for a saved draft is allow or check and the check
 * passed. Floors never reach here: a floor action asks a person and has no window.
 */

export type HeldSendRow = typeof heldSends.$inferSelect

export interface HoldSendParams {
	workspaceId: string
	agentId: string
	kind: string
	objectId: string
	objectType: string
	/** The content hash of the text that was allowed. Release only sends this exact text. */
	contentHash: string
	authorActorId: string | null
	sessionId?: string | null
	/** The mandate row that allowed the send, so a cancel can drop it. */
	mandateId: string | null
	/** The grant that allowed the send, so a held send carries the grant, not only the old row. */
	grantId?: string | null
	tier: 'check_then_do' | 'do_and_tell'
	audience?: MandateAudience | null
	initiator?: MandateInitiator | null
	/**
	 * The provider identity that will send, for a fan-out provider (LinkedIn sends as one page or one
	 * profile). Stored so the sender at release uses the same one the agent did.
	 */
	integrationId?: string | null
	identitySlug?: string | null
	/**
	 * The destination the tool call named rather than the draft, when the send needs one: a Slack
	 * reply's parent message ts. Stored so the sender at release makes the same call the tool would.
	 */
	target?: string | null
	/**
	 * A delayed tool call (kind "tool_call"): the tool's name and its arguments as JSON text, for the
	 * sender to replay at release. Cleared when the row settles or is cancelled (see tool-call.ts).
	 */
	toolName?: string | null
	toolArgs?: string | null
	/** Seconds to wait. Defaults to 15 minutes, or 24 hours when the row holds until the digest. */
	windowSeconds?: number
	/** The row that allowed the send holds until the next digest (24 hours at most). */
	holdUntilDigest?: boolean
}

/**
 * The cancel window a person picked for this agent (1, 5 or 15 minutes, set on its limits), or the
 * default of 15 minutes. Read at hold time, so a change applies to the next send and never to one
 * that already waits.
 */
export async function agentCancelWindowSeconds(
	db: Database,
	workspaceId: string,
	agentId: string,
): Promise<number> {
	const [row] = await db
		.select({ minutes: agentCaps.cancelWindowMinutes })
		.from(agentCaps)
		.where(and(eq(agentCaps.workspaceId, workspaceId), eq(agentCaps.agentId, agentId)))
		.limit(1)
	return row?.minutes ? row.minutes * 60 : DEFAULT_RELEASE_WINDOW_SECONDS
}

export const HELD_SEND_HELD_ACTION = 'send_held'

/** The kind of a delayed tool call, held with its tool name and arguments (see tool-call.ts). */
export const TOOL_CALL_KIND = 'tool_call'

/**
 * Holds one allowed send. Holding the same send twice (the same draft text, kind, agent, account
 * and target) returns the first hold, so a retry by the agent cannot start a second window. A send
 * that differs in any of those is a different send and gets its own hold: a Slack edit is never
 * answered with the post's hold, and a Resend send is never answered with the Gmail one.
 */
export async function holdSend(db: Database, p: HoldSendParams): Promise<HeldSendRow> {
	const holdUntilDigest = p.holdUntilDigest ?? false
	const windowSeconds =
		p.windowSeconds ??
		(holdUntilDigest
			? HOLD_UNTIL_DIGEST_SECONDS
			: await agentCancelWindowSeconds(db, p.workspaceId, p.agentId))
	if (!Number.isInteger(windowSeconds) || windowSeconds < 0) {
		throw new Error('The undo window must be a whole number of seconds, 0 or more')
	}
	return db.transaction(async (tx) => {
		const [created] = await tx
			.insert(heldSends)
			.values({
				workspaceId: p.workspaceId,
				agentId: p.agentId,
				kind: p.kind,
				objectId: p.objectId,
				objectType: p.objectType,
				contentHash: p.contentHash,
				authorActorId: p.authorActorId,
				sessionId: p.sessionId ?? null,
				mandateId: p.mandateId,
				grantId: p.grantId ?? null,
				tier: p.tier,
				audience: p.audience ?? null,
				initiator: p.initiator ?? null,
				integrationId: p.integrationId ?? null,
				identitySlug: p.identitySlug ?? null,
				target: p.target ?? null,
				toolName: p.toolName ?? null,
				toolArgs: p.toolArgs ?? null,
				windowSeconds,
				holdUntilDigest,
				// The database clock, the same one the sweep and the cancel read.
				releaseAt: sql`now() + make_interval(secs => ${windowSeconds})`,
			})
			.onConflictDoNothing()
			.returning()
		if (created) {
			await recordEvent(tx, {
				workspaceId: p.workspaceId,
				actorId: p.agentId,
				action: HELD_SEND_HELD_ACTION,
				entityType: p.objectType,
				entityId: p.objectId,
				data: {
					held_send_id: created.id,
					kind: p.kind,
					content_hash: p.contentHash,
					tier: p.tier,
					mandate_id: p.mandateId,
					grant_id: p.grantId ?? null,
					release_at: created.releaseAt.toISOString(),
					hold_until_digest: holdUntilDigest,
				},
			})
			return created
		}
		// The same send again returns its own row. Anything else on the same draft text (another
		// kind, another agent, another account, another target) is a different send, and answering
		// it with the first hold would release something else: a duplicate post instead of an edit,
		// an email from the wrong account. Nullable parts match on null, like the index folds them.
		const sameIntegration = p.integrationId
			? eq(heldSends.integrationId, p.integrationId)
			: isNull(heldSends.integrationId)
		const sameIdentity = p.identitySlug
			? eq(heldSends.identitySlug, p.identitySlug)
			: isNull(heldSends.identitySlug)
		const sameTarget = p.target ? eq(heldSends.target, p.target) : isNull(heldSends.target)
		const [existing] = await tx
			.select()
			.from(heldSends)
			.where(
				and(
					eq(heldSends.workspaceId, p.workspaceId),
					eq(heldSends.objectId, p.objectId),
					eq(heldSends.contentHash, p.contentHash),
					eq(heldSends.kind, p.kind),
					eq(heldSends.agentId, p.agentId),
					sameIntegration,
					sameIdentity,
					sameTarget,
					inArray(heldSends.status, ['held', 'claimed']),
				),
			)
			.limit(1)
		if (!existing) throw new Error('Could not hold the send')
		return existing
	})
}
