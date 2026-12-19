import type { Database } from '@maskin/db'
import { checkResults } from '@maskin/db/schema'
import { and, desc, eq } from 'drizzle-orm'
import { CHECK_REGISTRY, type CheckLine, type CheckLineInput, verdictOf } from './check-lines'

/**
 * Check results the send gate reads. Nothing else about checks reaches the gate: not the
 * shadow verdicts, not the replay set. A result counts only when all of these hold:
 *
 *  - it was written for exactly the content hash being sent (an edit changes the hash, so an
 *    older result goes stale by itself);
 *  - its checker is not the draft's author;
 *  - its verdict is pass.
 *
 * A fail, an unknown, a stale result or no result at all means Ask.
 */

export type CheckGateOutcome =
	| { ok: true; resultId: string }
	| { ok: false; reason: 'no_result' | 'stale' | 'failed' | 'unknown' | 'author_checked' }

/** The server's own two lines, added to every stored result. */
export function serverCheckLines(params: {
	checkedHash: string
	currentHash: string
	checkerActorId: string
	authorActorId: string | null
}): CheckLine[] {
	return [
		{
			id: 'draft_hash_matches',
			source: CHECK_REGISTRY.draft_hash_matches.source,
			result: params.checkedHash === params.currentHash ? 'pass' : 'fail',
			evidence:
				params.checkedHash === params.currentHash
					? 'The hash read equals the hash of the draft now.'
					: 'The draft changed after it was read.',
		},
		{
			id: 'checker_not_author',
			source: CHECK_REGISTRY.checker_not_author.source,
			result:
				params.authorActorId && params.authorActorId === params.checkerActorId ? 'fail' : 'pass',
			evidence:
				params.authorActorId && params.authorActorId === params.checkerActorId
					? 'The checker wrote the draft.'
					: 'The checker is a different actor from the author.',
		},
	]
}

/** Stores one result. The caller has already proved the checker role and the hash. */
export async function recordCheckResult(
	db: Database,
	params: {
		workspaceId: string
		objectId: string
		contentHash: string
		kind: string
		checkerActorId: string
		authorActorId: string | null
		lines: CheckLineInput[]
		/** The hash the draft has now. A result for an older hash is stored as a fail. */
		currentHash: string
	},
) {
	const lines: CheckLine[] = [
		...params.lines,
		...serverCheckLines({
			checkedHash: params.contentHash,
			currentHash: params.currentHash,
			checkerActorId: params.checkerActorId,
			authorActorId: params.authorActorId,
		}),
	]
	const verdict = verdictOf(lines)
	const [row] = await db
		.insert(checkResults)
		.values({
			workspaceId: params.workspaceId,
			objectId: params.objectId,
			contentHash: params.contentHash,
			kind: params.kind,
			checkerActorId: params.checkerActorId,
			authorActorId: params.authorActorId,
			verdict,
			checks: lines,
		})
		.returning({ id: checkResults.id })
	return { id: row?.id as string, verdict, lines }
}

/**
 * Whether the gate may count a check for this exact text. Reads the newest result for the
 * object: a newer fail beats an older pass, so a re-check that finds a problem withdraws the
 * earlier pass. `authorActorId` is read by the caller from the draft, never from the agent.
 */
export async function checkGateOutcome(
	db: Database,
	params: {
		workspaceId: string
		objectId: string
		contentHash: string
		authorActorId: string | null
	},
): Promise<CheckGateOutcome> {
	const rows = await db
		.select({
			id: checkResults.id,
			contentHash: checkResults.contentHash,
			verdict: checkResults.verdict,
			checkerActorId: checkResults.checkerActorId,
		})
		.from(checkResults)
		.where(
			and(
				eq(checkResults.workspaceId, params.workspaceId),
				eq(checkResults.objectId, params.objectId),
			),
		)
		.orderBy(desc(checkResults.createdAt))
		.limit(20)
	if (rows.length === 0) return { ok: false, reason: 'no_result' }
	const forThisText = rows.filter((r) => r.contentHash === params.contentHash)
	const newest = forThisText[0]
	if (!newest) return { ok: false, reason: 'stale' }
	if (params.authorActorId && newest.checkerActorId === params.authorActorId) {
		return { ok: false, reason: 'author_checked' }
	}
	if (newest.verdict === 'fail') return { ok: false, reason: 'failed' }
	if (newest.verdict !== 'pass') return { ok: false, reason: 'unknown' }
	return { ok: true, resultId: newest.id }
}

/**
 * One fixed wording for the agent when the gate holds a send for want of a check. The cause is
 * the Check then do rule, so the way out is the checker's result, not a person's tap alone: name
 * the tool that reports one and the chat approval that still works, so the agent never posts a
 * card a rule already settles (see ask-settlement).
 */
export function checkRefusalMessage(
	reason: Exclude<CheckGateOutcome, { ok: true }>['reason'],
): string {
	const why: Record<typeof reason, string> = {
		no_result: 'No checker has read this text yet.',
		stale: 'The text changed after it was checked, so the earlier check no longer counts.',
		failed: 'The checker found a problem with this text.',
		unknown: 'The checker could not establish every check on this text.',
		author_checked: 'The check on this text came from its own author.',
	}
	return `${why[reason]} The rule for this kind of send is Check then do, so it needs a checker's passing result for this exact text before it goes: have a checker read it and call submit_check_result with this object's content hash and one line per check. A person saying yes in the chat (then call approve_draft_from_chat) also sends it. Nothing was sent.`
}
