import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

/**
 * A decision card reached its deadline with no answer and its default was carried out (see
 * services/decision-default-wake.ts). The web page sends `foryou_card_action` with
 * `answered_by_default: false` when a person taps; this is the other half, `answered_by_default: true`,
 * kept as its own event so it never counts as a person acting on a card. Ids and flags only: no card
 * text, option label or name.
 *
 * Best-effort: a capture failure never blocks the wake.
 */
export async function trackCardAnsweredByDefault(p: {
	workspaceId: string
	agentId: string
	cardId: number
}): Promise<void> {
	try {
		await capturePosthogEvent('foryou_card_default_applied', p.agentId, {
			workspace_id: p.workspaceId,
			card_id: String(p.cardId),
			card_kind: 'decision',
			answered_by_default: true,
		})
	} catch (err) {
		logger.warn('Failed to emit foryou_card_default_applied', {
			cardId: p.cardId,
			error: String(err),
		})
	}
}

/**
 * An agent tried to post a card that repeats one of its own that ran out unanswered in the last 7
 * days, and the server refused it (see lib/ask-repost.ts). Counts only: ids and numbers, never the
 * title, the card text or a name.
 *
 * Best-effort: a capture failure never blocks the refusal.
 */
export async function trackAskReposted(p: {
	workspaceId: string
	agentId: string
	lapsedCardId: number
	/** Whole days since the lapsed card's end date. */
	daysSinceLapse: number
	/** How alike the two titles are, as a whole percent. */
	similarityPercent: number
}): Promise<void> {
	try {
		await capturePosthogEvent('ask_reposted', p.agentId, {
			workspace_id: p.workspaceId,
			agent_id: p.agentId,
			lapsed_card_id: String(p.lapsedCardId),
			days_since_lapse: p.daysSinceLapse,
			similarity_percent: p.similarityPercent,
		})
	} catch (err) {
		logger.warn('Failed to emit ask_reposted', {
			lapsedCardId: p.lapsedCardId,
			error: String(err),
		})
	}
}

/**
 * A decision card reached its deadline with no answer and no default, so it was escalated once (see
 * services/ask-escalation.ts). Ids, counts and a kind only: no card text, option label or name.
 * `escalated_to_kind` is agent (the Chief of Staff), human (a second person) or none (nobody to
 * escalate to). `waited_minutes` is how long the card stood, from posting to its deadline.
 *
 * Best-effort: a capture failure never blocks the escalation.
 */
export async function trackAskEscalated(p: {
	workspaceId: string
	agentId: string
	cardId: number
	escalatedToKind: 'agent' | 'human' | 'none'
	waitedMinutes: number
	driverWoken: boolean
}): Promise<void> {
	try {
		await capturePosthogEvent('foryou_ask_escalated', p.agentId, {
			workspace_id: p.workspaceId,
			card_id: String(p.cardId),
			escalated_to_kind: p.escalatedToKind,
			waited_minutes: p.waitedMinutes,
			driver_woken: p.driverWoken,
		})
	} catch (err) {
		logger.warn('Failed to emit foryou_ask_escalated', {
			cardId: p.cardId,
			error: String(err),
		})
	}
}
