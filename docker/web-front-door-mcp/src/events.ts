/**
 * The success event web_read_completed. It carries the kind of call, the site for social reads,
 * and whether it worked or was blocked. Never an address, a query or any page text. Sent
 * straight to PostHog; a failed send is dropped and never reaches the caller.
 */

import type { Site } from './limiter.js'
import type { Reason } from './reasons.js'

export interface Outcome {
	call: 'search' | 'read' | 'extract'
	kind: 'search' | 'page' | 'pdf' | 'social' | 'archive' | 'none'
	site?: Site
	ok: boolean
	blocked: boolean
	/** Which reader produced the text. Set on reads and extracts that loaded a page, not on search or a block before any read. */
	reader?: 'plain' | 'browser'
	/** One word from a fixed list, set when the call was blocked or failed. Never text from the call. */
	reason?: Reason
	/** Search only: how many engines did not answer, and the one word for why. Also on a partial answer. */
	enginesFailed?: number
	engineReason?: Reason
	/** True when a search was answered from memory. */
	cached?: true
	/**
	 * Reads and extracts only: yes when this address was already read in the last 10 minutes.
	 * A yes or no, so a repeat share can be counted. Never the address itself.
	 */
	repeat?: boolean
}

/** Optional ids an agent may pass so real sessions can be counted. Only UUIDs are kept. */
export interface CallerIds {
	session_id?: string
	actor_id?: string
	workspace_id?: string
}

export type EventSink = (outcome: Outcome, ids: CallerIds) => void

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function cleanIds(raw: Record<string, unknown>): CallerIds {
	const pick = (value: unknown) =>
		typeof value === 'string' && UUID.test(value) ? value : undefined
	return {
		session_id: pick(raw.session_id),
		actor_id: pick(raw.actor_id),
		workspace_id: pick(raw.workspace_id),
	}
}

/** The exact property set that leaves the server. Anything not listed here is never sent. */
export function eventProperties(outcome: Outcome, ids: CallerIds): Record<string, unknown> {
	const props: Record<string, unknown> = {
		call: outcome.call,
		kind: outcome.kind,
		ok: outcome.ok,
		blocked: outcome.blocked,
		surface: 'backend',
		actor_type: 'agent',
		emitted_from: 'web_front_door',
		$process_person_profile: false,
	}
	if (outcome.site) props.site = outcome.site
	if (outcome.reader) props.reader = outcome.reader
	if (outcome.reason) props.reason = outcome.reason
	if (outcome.enginesFailed) props.engines_failed = outcome.enginesFailed
	if (outcome.engineReason) props.engine_reason = outcome.engineReason
	if (outcome.cached) props.cached = true
	if (outcome.repeat !== undefined) props.repeat = outcome.repeat
	if (ids.session_id) props.session_id = ids.session_id
	if (ids.actor_id) props.actor_id = ids.actor_id
	if (ids.workspace_id) props.workspace_id = ids.workspace_id
	return props
}

export function posthogSink(
	config: { posthogKey: string; posthogHost: string },
	send: typeof fetch = fetch,
): EventSink {
	if (!config.posthogKey) return () => {}
	return (outcome, ids) => {
		const body = JSON.stringify({
			api_key: config.posthogKey,
			event: 'web_read_completed',
			distinct_id: ids.actor_id ?? 'web-front-door',
			properties: eventProperties(outcome, ids),
		})
		send(`${config.posthogHost}/capture/`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
			signal: AbortSignal.timeout(3000),
		}).catch(() => {})
	}
}
