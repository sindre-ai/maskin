import type { Database } from '@maskin/db'
import { objects, relationships } from '@maskin/db/schema'
import { and, eq, ne, sql } from 'drizzle-orm'
import { logger } from './logger'
import { TITLE_HIT_WEIGHT, tokenIlikePattern } from './search-rank'
import { tokenizeSearchQuery } from './search-tokens'

/** The create answer lists at most this many close items of the same type. */
export const MAX_SIMILAR_ITEMS = 5

/** Key of the `duplicates` link's metadata that a person later confirms or removes. */
export const PENDING_DUPLICATE_FLAG = 'pending'

export interface SimilarItem {
	id: string
	title: string | null
	status: string
}

/**
 * The closest existing, non-archived items of the same type as a new item, found with the title
 * and content match the search already uses: the new title's words against each item's title and
 * body, title hits counting most. Needs at least two of the title's words to match (one, for a
 * one-word title) and one of them in the title, so a short generic title does not match half the
 * workspace.
 *
 * Run it before the insert, so the new item cannot match itself. Best effort: a failure returns
 * an empty list, because creating an item is never blocked by this check.
 */
export async function findSimilarItems(
	db: Database,
	p: { workspaceId: string; type: string; title: string | null | undefined },
): Promise<SimilarItem[]> {
	const tokens = tokenizeSearchQuery(p.title ?? '')
	if (tokens.length === 0) return []

	const patterns = tokens.map(tokenIlikePattern)
	const matchedWords = sql.join(
		patterns.map(
			(pattern) =>
				sql`(case when ${objects.title} ilike ${pattern} or ${objects.content} ilike ${pattern} then 1 else 0 end)`,
		),
		sql` + `,
	)
	const titleWords = sql.join(
		patterns.map((pattern) => sql`(case when ${objects.title} ilike ${pattern} then 1 else 0 end)`),
		sql` + `,
	)
	const needed = Math.min(2, tokens.length)

	try {
		const rows = await db
			.select({ id: objects.id, title: objects.title, status: objects.status })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, p.workspaceId),
					eq(objects.type, p.type),
					ne(objects.status, 'archived'),
					sql`(${matchedWords}) >= ${needed}`,
					sql`(${titleWords}) >= 1`,
				),
			)
			.orderBy(
				sql`((${titleWords}) * ${TITLE_HIT_WEIGHT}::int + (${matchedWords})) desc`,
				sql`${objects.updatedAt} desc`,
			)
			.limit(MAX_SIMILAR_ITEMS)
		return rows
	} catch (err) {
		logger.warn('Similar-item lookup failed', {
			workspaceId: p.workspaceId,
			objectType: p.type,
			error: String(err),
		})
		return []
	}
}

type PossibleDuplicateTarget =
	| { ok: true }
	| { ok: false; reason: 'not_found' }
	| { ok: false; reason: 'type_mismatch'; actualType: string }

/** Whether `targetId` is an item of this workspace and of the same type as the new item. */
export async function checkPossibleDuplicateTarget(
	db: Database,
	p: { workspaceId: string; targetId: string; type: string },
): Promise<PossibleDuplicateTarget> {
	const [target] = await db
		.select({ type: objects.type })
		.from(objects)
		.where(and(eq(objects.workspaceId, p.workspaceId), eq(objects.id, p.targetId)))
		.limit(1)
	if (!target) return { ok: false, reason: 'not_found' }
	if (target.type !== p.type) return { ok: false, reason: 'type_mismatch', actualType: target.type }
	return { ok: true }
}

/**
 * The `duplicates` link from a new item to the existing one it may repeat. It carries
 * `metadata.pending = true` until a person confirms or removes it. Nothing is merged.
 * Takes the database or a transaction.
 */
export async function insertPendingDuplicateLink(
	db: Pick<Database, 'insert'>,
	p: { newId: string; existingId: string; actorId: string },
): Promise<typeof relationships.$inferSelect | undefined> {
	const [link] = await db
		.insert(relationships)
		.values({
			sourceType: 'object',
			sourceId: p.newId,
			targetType: 'object',
			targetId: p.existingId,
			type: 'duplicates',
			metadata: { [PENDING_DUPLICATE_FLAG]: true },
			createdBy: p.actorId,
		})
		.onConflictDoNothing({
			target: [relationships.sourceId, relationships.targetId, relationships.type],
		})
		.returning()
	return link
}
