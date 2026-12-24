import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

export const OBJECT_SEARCH_RUN = 'object_search_run'

export interface ObjectSearchRunProps {
	workspaceId: string
	actorId: string
	actorType: string
	/** Rows the word match returned for this page. */
	wordHits: number
	/** Rows in the returned page that only the meaning match found. */
	meaningOnlyHits: number
	/** Time the search took in the route, meaning leg included. */
	ms: number
	/** The meaning leg ran for this search. */
	meaningEnabled: boolean
	/** False only when the meaning leg ran and failed. */
	meaningOk: boolean
}

/**
 * One `object_search_run` for every agent search (GET /api/objects/search), word-only or
 * not, so a speed and hit baseline exists before the meaning half is switched on.
 * Counts and timing only: never the query text, titles or error text.
 * Fire and forget: a failed capture never reaches the caller.
 */
export function trackObjectSearchRun(p: ObjectSearchRunProps): void {
	try {
		void Promise.resolve(
			capturePosthogEvent(OBJECT_SEARCH_RUN, p.actorId, {
				workspace_id: p.workspaceId,
				actor_type: p.actorType,
				word_hits: p.wordHits,
				meaning_only_hits: p.meaningOnlyHits,
				ms: Math.round(p.ms),
				meaning_enabled: p.meaningEnabled,
				meaning_ok: p.meaningOk,
			}),
		).catch((err) => {
			logger.warn('Failed to emit object_search_run', { error: String(err) })
		})
	} catch (err) {
		logger.warn('Failed to emit object_search_run', { error: String(err) })
	}
}
