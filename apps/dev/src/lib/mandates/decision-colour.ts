import type { Database } from '@maskin/db'
import { objects, relationships } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { logger } from '../logger'
import { openLinks } from '../relationship-links'
import type { DecisionColour } from './types'

/**
 * The colour the gate reads for an action: the strictest colour among the decision pages (knowledge
 * pages with doc_type decision_record) that inform the object being acted on. It is read from
 * records, never from what the agent says. The agent logs the decision with the draft or task as
 * its origin, the Protokol tool writes the informs link, and the gate finds it here.
 *
 * A page with no usable rating counts as amber (an unrated decision is not green). A page that is
 * missing or cannot be read adds nothing: the answer is none, and the gate decides as before.
 */

export interface DecisionColourFacts {
	colour: DecisionColour
	/** The page that gave the colour. null when the colour is none. */
	pageId: string | null
}

const NONE: DecisionColourFacts = { colour: 'none', pageId: null }

const RANK: Record<Exclude<DecisionColour, 'none'>, number> = { green: 0, amber: 1, red: 2 }

type PageMeta = Record<string, unknown> | null

/** One page's colour. Unrated, or a value that is not a colour, is amber. */
export function pageColour(meta: PageMeta): Exclude<DecisionColour, 'none'> {
	const colour = meta?.colour
	if (meta?.rated === false) return 'amber'
	return colour === 'green' || colour === 'amber' || colour === 'red' ? colour : 'amber'
}

/**
 * The strictest of the pages. Among equals the lowest page id wins, so the cause names the same
 * page whatever order the rows come in.
 */
export function strictestColour(
	pages: ReadonlyArray<{ id: string; metadata: PageMeta }>,
): DecisionColourFacts {
	let best: { id: string; colour: Exclude<DecisionColour, 'none'> } | null = null
	for (const page of pages) {
		const colour = pageColour(page.metadata)
		if (
			!best ||
			RANK[colour] > RANK[best.colour] ||
			(RANK[colour] === RANK[best.colour] && page.id < best.id)
		) {
			best = { id: page.id, colour }
		}
	}
	return best ? { colour: best.colour, pageId: best.id } : NONE
}

export async function loadDecisionColour(
	db: Database,
	workspaceId: string,
	objectId: string | null | undefined,
): Promise<DecisionColourFacts> {
	if (!objectId) return NONE
	try {
		const pages = await db
			.select({ id: objects.id, metadata: objects.metadata })
			.from(relationships)
			.innerJoin(objects, eq(objects.id, relationships.sourceId))
			.where(
				and(
					eq(relationships.targetId, objectId),
					eq(relationships.type, 'informs'),
					openLinks,
					eq(objects.workspaceId, workspaceId),
					eq(objects.type, 'knowledge'),
					sql`${objects.metadata}->>'doc_type' = 'decision_record'`,
				),
			)
		return strictestColour(pages.map((p) => ({ id: p.id, metadata: p.metadata as PageMeta })))
	} catch (err) {
		logger.warn('Could not read the decision colour, the gate decides without it', {
			workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return NONE
	}
}
