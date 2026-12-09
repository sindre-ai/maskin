/**
 * The success event register_lookup_completed. Same helper shape and property names as the web
 * front door's web_read_completed. It carries the call, whether it worked, the source and the
 * caller's session and agent ids. Never a CVR number, a name or any text. Sent straight to
 * PostHog; a failed send is dropped and never reaches the caller.
 */

export interface Outcome {
	call: 'find_companies' | 'get_company'
	ok: boolean
	source: string
}

/** Optional ids an agent may pass so real sessions can be counted. Only UUIDs are kept. */
export interface CallerIds {
	session_id?: string
	actor_id?: string
}

export type EventSink = (outcome: Outcome, ids: CallerIds) => void

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function cleanIds(raw: Record<string, unknown>): CallerIds {
	const pick = (value: unknown) =>
		typeof value === 'string' && UUID.test(value) ? value : undefined
	return { session_id: pick(raw.session_id), actor_id: pick(raw.actor_id) }
}

/**
 * The exact property set that leaves the server: the five data properties, plus the shared
 * plumbing the front door also sends (surface, actor_type, emitted_from, no person profile).
 * Anything not listed here is never sent.
 */
export function eventProperties(outcome: Outcome, ids: CallerIds): Record<string, unknown> {
	const props: Record<string, unknown> = {
		call: outcome.call,
		ok: outcome.ok,
		source: outcome.source,
		surface: 'backend',
		actor_type: 'agent',
		emitted_from: 'virk_cvr_mcp',
		$process_person_profile: false,
	}
	if (ids.session_id) props.session_id = ids.session_id
	if (ids.actor_id) props.actor_id = ids.actor_id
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
			event: 'register_lookup_completed',
			distinct_id: ids.actor_id ?? 'virk-cvr-mcp',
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
