// What Resend tells us when a person opens or clicks the daily mail, turned into the two PostHog
// events of the daily mail bet. Pure functions, no network, so the privacy rule is easy to test:
//
//   Counts, ids and categories only. Never an address, a name, a subject, a link or any text.
//
// The mail is tagged when it is sent (MAIL_TAG_*), and Resend echoes the tags on every open and
// click. The tags carry the person's actor id and the workspace id, so the event needs no
// address lookup. The block comes from the clicked link's own marker (?block=waiting) and is kept
// only when it is one short lower-case word. The link itself is never stored: the stop link holds
// a secret token and the other links hold object ids.

export const MAIL_OPENED_EVENT = 'email_opened'
export const MAIL_CLICKED_EVENT = 'email_clicked'

/** The tag names the mail is sent with. Resend allows letters, digits, underscore and dash. */
export const MAIL_TAG_KIND = 'mail_kind'
export const MAIL_TAG_ACTOR = 'actor_id'
export const MAIL_TAG_WORKSPACE = 'workspace_id'
export const MAIL_TAG_STEP = 'step'

/** The one kind of mail these events cover. Every other mail Maskin sends is ignored. */
export const DIGEST_MAIL_KIND = 'digest'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BLOCK_RE = /^[a-z][a-z0-9_]{0,31}$/
const STEP_RE = /^[a-z0-9_]{1,16}$/

export type MailEngagement = {
	event: typeof MAIL_OPENED_EVENT | typeof MAIL_CLICKED_EVENT
	distinctId: string
	properties: Record<string, string | null>
	timestamp: Date
}

/** Tags as Resend sends them: an object, or a list of name and value pairs. */
function readTags(raw: unknown): Record<string, string> {
	const out: Record<string, string> = {}
	if (Array.isArray(raw)) {
		for (const t of raw) {
			if (t && typeof t === 'object') {
				const { name, value } = t as { name?: unknown; value?: unknown }
				if (typeof name === 'string' && typeof value === 'string') out[name] = value
			}
		}
	} else if (raw && typeof raw === 'object') {
		for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v
	}
	return out
}

/** The block marker of a clicked link, or null when the link has none or it is not a plain word. */
export function blockFromLink(link: unknown): string | null {
	if (typeof link !== 'string') return null
	let block: string | null
	try {
		block = new URL(link).searchParams.get('block')
	} catch {
		return null
	}
	return block && BLOCK_RE.test(block) ? block : null
}

/**
 * The event for one Resend delivery, or null when it is not ours to count: another event type,
 * another kind of mail, or a mail whose tags do not name a person and a workspace.
 */
export function mailEngagementFromDelivery(
	payload: unknown,
	svixId: string | undefined,
): MailEngagement | null {
	if (!payload || typeof payload !== 'object') return null
	const { type, created_at: createdAt, data } = payload as Record<string, unknown>
	if (type !== 'email.opened' && type !== 'email.clicked') return null
	if (!data || typeof data !== 'object') return null
	const d = data as Record<string, unknown>

	const tags = readTags(d.tags)
	if (tags[MAIL_TAG_KIND] !== DIGEST_MAIL_KIND) return null
	const actorId = tags[MAIL_TAG_ACTOR]
	const workspaceId = tags[MAIL_TAG_WORKSPACE]
	if (!actorId || !workspaceId || !UUID_RE.test(actorId) || !UUID_RE.test(workspaceId)) return null

	const clicked = type === 'email.clicked'
	const click = d.click && typeof d.click === 'object' ? (d.click as Record<string, unknown>) : null
	const at = typeof createdAt === 'string' ? new Date(createdAt) : new Date()
	const step = tags[MAIL_TAG_STEP]

	return {
		event: clicked ? MAIL_CLICKED_EVENT : MAIL_OPENED_EVENT,
		distinctId: actorId,
		properties: {
			workspace_id: workspaceId,
			actor_id: actorId,
			// A person opens or clicks, but the id is the system's bookkeeping, not a profile:
			// the same choice as email_sent, which keeps these out of human activity counts.
			actor_type: 'system',
			kind: DIGEST_MAIL_KIND,
			step: step && STEP_RE.test(step) ? step : null,
			// Opens carry no block: a mail is opened as a whole.
			block: clicked ? blockFromLink(click?.link) : null,
			// Resend retries a delivery with the same Svix id; PostHog drops the repeat.
			...(svixId ? { $insert_id: svixId } : {}),
		},
		timestamp: Number.isNaN(at.getTime()) ? new Date() : at,
	}
}
