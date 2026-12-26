/**
 * Failure alerts for the Digital Post poller.
 *
 * Why: a letter not received within 7 days is sent back to Virk, so a poller that fails quietly
 * loses post. This reporter watches the poller's events and raises two kinds of alert, each at
 * two levels, long before the 7 days are up:
 *   - a letter still not saved and receipted: 24 hours (warning), 72 hours (urgent)
 *   - the poller cannot list at all: no successful list for 24 hours, then 72 hours
 *
 * Time is counted from when this process first saw the letter, which is never earlier than the
 * real delivery, so the real clock can be a little ahead of what we say. A restart forgets it.
 * It cannot see a poller that is not running at all: a missing-heartbeat check from outside is
 * part of the production deploy, not of this code.
 *
 * Proven against the mock and a test database only, not against Digital Post.
 */
import type { PollEvent, PollReporter } from './poller'

const HOUR = 60 * 60 * 1000
export const RETURN_WINDOW_MS = 7 * 24 * HOUR
export const WARN_AFTER_MS = 24 * HOUR
export const URGENT_AFTER_MS = 72 * HOUR

export type AlertLevel = 'warning' | 'urgent'

export interface DigitalPostAlert {
	/** Stable per cause and level, so the sender can send it once per day. */
	causeKey: string
	level: AlertLevel
	headline: string
	rationale: string
}

export interface AlertSender {
	/** True when a card was written. False (nothing sent, or already sent today) is tried again next cycle. */
	send(alert: DigitalPostAlert): Promise<boolean>
}

export interface FailureAlerterOptions {
	sender: AlertSender
	now?: () => number
	warnAfterMs?: number
	urgentAfterMs?: number
}

interface Seen {
	firstSeen: number
	/** Listed by Digital Post with an id we cannot use, so it can never be fetched. */
	unusable?: boolean
	lastFailure?: { stage: string; error: string }
}

function hours(ms: number): string {
	const h = Math.floor(ms / HOUR)
	return h >= 48 ? `${Math.floor(h / 24)} days` : `${h} hours`
}

function dateOf(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10)
}

const STAGE_WORDS: Record<string, string> = {
	fetch: 'downloading it',
	parse: 'reading it',
	save: 'saving it',
	receipt: 'confirming receipt',
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, ' ').trim().slice(0, 200)
}

export class FailureAlerter implements PollReporter {
	private readonly now: () => number
	private readonly warnAfterMs: number
	private readonly urgentAfterMs: number
	private readonly letters = new Map<string, Seen>()
	private lastListOk: number
	/** Ids that failed the id check in the cycle being reported, joined to the letters at list_ok. */
	private unusableIds: string[] = []
	/** Alerts already sent this UTC day, so the database is not asked every ten minutes. */
	private readonly sentToday = new Map<string, string>()

	constructor(private readonly opts: FailureAlerterOptions) {
		this.now = opts.now ?? Date.now
		this.warnAfterMs = opts.warnAfterMs ?? WARN_AFTER_MS
		this.urgentAfterMs = opts.urgentAfterMs ?? URGENT_AFTER_MS
		this.lastListOk = this.now()
	}

	async report(event: PollEvent): Promise<void> {
		const at = this.now()
		switch (event.kind) {
			case 'invalid_ids':
				// Sent just before list_ok in the same cycle. Letters we cannot fetch are still waiting.
				this.unusableIds = event.ids
				break
			case 'list_ok': {
				this.lastListOk = at
				const listed = new Set([...event.ids, ...this.unusableIds])
				for (const id of event.ids) {
					if (!this.letters.has(id)) this.letters.set(id, { firstSeen: at })
				}
				for (const id of this.unusableIds) {
					const seen = this.letters.get(id) ?? { firstSeen: at }
					seen.unusable = true
					this.letters.set(id, seen)
				}
				this.unusableIds = []
				// A letter no longer listed was received, here or elsewhere: nothing left to alert on.
				for (const id of [...this.letters.keys()]) {
					if (!listed.has(id)) this.letters.delete(id)
				}
				break
			}
			case 'letter_failed': {
				const seen = this.letters.get(event.id) ?? { firstSeen: at }
				seen.lastFailure = { stage: event.stage, error: event.error }
				this.letters.set(event.id, seen)
				break
			}
			case 'letter_done':
				this.letters.delete(event.id)
				break
			case 'cycle_end':
				await this.evaluate(at)
				break
			default:
				break
		}
	}

	private level(age: number): AlertLevel | null {
		if (age >= this.urgentAfterMs) return 'urgent'
		if (age >= this.warnAfterMs) return 'warning'
		return null
	}

	private async evaluate(at: number): Promise<void> {
		const outage = this.level(at - this.lastListOk)
		if (outage) {
			const age = at - this.lastListOk
			await this.send({
				causeKey: `digital_post_down:${outage}`,
				level: outage,
				headline:
					outage === 'urgent'
						? 'Digital Post letters may be sent back to Virk soon'
						: 'Digital Post has not been checked for a day',
				rationale: `We have not been able to ask Digital Post for new letters for ${hours(age)}. Letters not received within 7 days are sent back to Virk, so anything waiting there is at risk from about ${dateOf(at - age + RETURN_WINDOW_MS)}. Check that the receiver is running and that its certificate and key are still valid. You get one note per day while this lasts.`,
			})
		}
		for (const [id, seen] of this.letters) {
			const level = this.level(at - seen.firstSeen)
			if (!level) continue
			const age = at - seen.firstSeen
			const why = seen.unusable
				? 'The id Digital Post gave for it could not be used, so it cannot be downloaded.'
				: seen.lastFailure
					? `The last try failed while ${STAGE_WORDS[seen.lastFailure.stage] ?? seen.lastFailure.stage}: ${oneLine(seen.lastFailure.error)}`
					: 'It has not been processed yet.'
			await this.send({
				causeKey: `digital_post_stuck:${id}:${level}`,
				level,
				headline:
					level === 'urgent'
						? 'A Digital Post letter will be sent back to Virk soon'
						: 'A Digital Post letter has not been received for a day',
				rationale: `Letter ${oneLine(id)} has been waiting for ${hours(age)} and is not saved yet. ${why} If it is not received within 7 days of arriving, Digital Post sends it back to Virk. We first saw it on ${dateOf(seen.firstSeen)}, so treat about ${dateOf(seen.firstSeen + RETURN_WINDOW_MS)} as the last safe day. You get one note per day while this lasts.`,
			})
		}
	}

	private async send(alert: DigitalPostAlert): Promise<void> {
		const day = new Date(this.now()).toISOString().slice(0, 10)
		if (this.sentToday.get(alert.causeKey) === day) return
		try {
			// Only a card that was written counts. The sender also returns false when the database
			// failed or there is no owner, and then the next cycle must try again. If a card already
			// went out today the sender says so with false and writes nothing, so this stays safe.
			if (await this.opts.sender.send(alert)) this.sentToday.set(alert.causeKey, day)
		} catch {
			// Not marked as sent, so the next cycle tries again. The poller must keep receiving.
		}
	}
}
