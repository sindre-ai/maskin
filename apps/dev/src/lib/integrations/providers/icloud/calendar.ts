import ICAL from 'ical.js'
import { ICloudError } from './client'
import {
	type Collection,
	type DavContext,
	type DavObject,
	discoverCollections,
	isObjectId,
	reportEventById,
	reportEvents,
} from './dav'

/**
 * Read-only calendar calls. A window of time is always part of the question, and Apple answers it:
 * nothing downloads a whole calendar. Event text is written by whoever made or invited to the
 * event, so every field that carries it is untrusted.
 */

export const DEFAULT_EVENT_LIMIT = 25
export const MAX_EVENT_LIMIT = 50
/** The window of a list or search that names none: a month back to half a year ahead. */
export const DEFAULT_WINDOW_DAYS_BACK = 30
export const DEFAULT_WINDOW_DAYS_AHEAD = 180
export const MAX_WINDOW_DAYS = 366
/** Events read from one calendar before the rest are left out. */
const MAX_EVENTS_PER_CALENDAR = 500
const MAX_TEXT_CHARS = 2_000
const MAX_ATTENDEES = 50
const DAY_MS = 24 * 60 * 60 * 1000

export interface EventSummary {
	calendar_id: string
	calendar: string
	event_id: string
	title: string | null
	/** A date for an all-day event, otherwise a time. Times with no zone are the calendar's own. */
	start: string | null
	/** Where the event ends. For an all-day event this is the day after its last day. */
	end: string | null
	all_day: boolean
	location: string | null
	repeating: boolean
}

export interface EventDetail extends EventSummary {
	description: string | null
	description_truncated: boolean
	status: string | null
	organizer: string | null
	attendees: { name: string | null; email: string | null; response: string | null }[]
	attendees_truncated: boolean
	/** The repeat rule as written, for example FREQ=WEEKLY;BYDAY=MO. */
	repeat_rule: string | null
}

export interface EventsResult {
	window: { start: string; end: string }
	items: EventSummary[]
	/** True when more events matched than the limit or Apple's answer was cut: narrow the window. */
	has_more: boolean
	/** Calendars that Apple did not answer for, by name. Their events are not in the list. */
	calendars_failed: string[]
}

export interface EventsInput {
	start?: string
	end?: string
	text?: string
	limit?: number
}

function parseWhen(value: string | undefined): Date | undefined {
	if (!value) return undefined
	const d = new Date(value)
	return Number.isNaN(d.getTime()) ? undefined : d
}

/** The window a call asks for, always bounded: at most a year, never inverted. */
export function resolveWindow(input: { start?: string; end?: string }, now = new Date()) {
	const asked = { start: parseWhen(input.start), end: parseWhen(input.end) }
	if (input.start && !asked.start) {
		throw new ICloudError('INVALID_INPUT', 'The start of the window is not a date. Use 2026-12-24.')
	}
	if (input.end && !asked.end) {
		throw new ICloudError('INVALID_INPUT', 'The end of the window is not a date. Use 2026-12-31.')
	}
	let start = asked.start
	let end = asked.end
	if (!start && !end) {
		start = new Date(now.getTime() - DEFAULT_WINDOW_DAYS_BACK * DAY_MS)
		end = new Date(now.getTime() + DEFAULT_WINDOW_DAYS_AHEAD * DAY_MS)
	} else if (start && !end) {
		end = new Date(start.getTime() + 30 * DAY_MS)
	} else if (end && !start) {
		start = new Date(end.getTime() - 30 * DAY_MS)
	}
	if (!start || !end || end.getTime() <= start.getTime()) {
		throw new ICloudError('INVALID_INPUT', 'The end of the window must be after its start.')
	}
	if (end.getTime() - start.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
		throw new ICloudError(
			'INVALID_INPUT',
			`The window is longer than ${MAX_WINDOW_DAYS} days. Ask for a shorter one.`,
		)
	}
	return { start, end }
}

function formatTime(t: ICAL.Time | null | undefined): string | null {
	if (!t) return null
	try {
		if (t.isDate) return t.toString()
		// A time with no zone is written as it is. Turning it into a moment would use this
		// server's clock, which is not the person's.
		if (t.zone.tzid === 'floating') return t.toString()
		return t.toJSDate().toISOString()
	} catch {
		return null
	}
}

function clip(value: string | null | undefined, max = MAX_TEXT_CHARS) {
	const text = (value ?? '').trim()
	return { text: text ? text.slice(0, max) : null, truncated: text.length > max }
}

function emailOf(value: unknown): string | null {
	const s = typeof value === 'string' ? value : ''
	const m = /^mailto:(.+)$/i.exec(s)
	return (m ? m[1] : s) || null
}

function vevents(data: string): ICAL.Component[] {
	try {
		const root = new ICAL.Component(ICAL.parse(data))
		return root.name === 'vevent' ? [root] : root.getAllSubcomponents('vevent')
	} catch {
		// One unreadable event is left out; it must not hide the others.
		return []
	}
}

function summarize(vevent: ICAL.Component, collection: Collection, objectId: string): EventSummary {
	const event = new ICAL.Event(vevent)
	return {
		calendar_id: collection.id,
		calendar: collection.name,
		event_id: objectId,
		title: clip(event.summary).text,
		start: formatTime(event.startDate),
		end: formatTime(event.endDate),
		all_day: Boolean(event.startDate?.isDate),
		location: clip(event.location).text,
		repeating: event.isRecurring() || vevent.hasProperty('recurrence-id'),
	}
}

function matches(item: EventSummary, vevent: ICAL.Component, needle: string): boolean {
	const description = String(vevent.getFirstPropertyValue('description') ?? '')
	const haystack = `${item.title ?? ''}\n${item.location ?? ''}\n${description}`.toLowerCase()
	return haystack.includes(needle)
}

function sortKey(item: EventSummary): number {
	const t = item.start ? Date.parse(item.start) : Number.NaN
	return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t
}

/**
 * Events in a window, soonest first, from every calendar (or one, by name or id). With text, only
 * events whose title, place or notes contain it. Apple expands repeating events, so a weekly
 * meeting is one entry per week in the window.
 */
export async function listEvents(
	ctx: DavContext,
	input: EventsInput & { calendar?: string },
): Promise<EventsResult> {
	const { start, end } = resolveWindow(input)
	const limit = Math.min(
		Math.max(Math.trunc(input.limit ?? DEFAULT_EVENT_LIMIT), 1),
		MAX_EVENT_LIMIT,
	)
	const needle = input.text?.trim().toLowerCase()
	let calendars = await discoverCollections(ctx, 'calendar')
	if (input.calendar) {
		const wanted = input.calendar.toLowerCase()
		calendars = calendars.filter((c) => c.id === input.calendar || c.name.toLowerCase() === wanted)
		if (calendars.length === 0) {
			throw new ICloudError(
				'NOT_FOUND',
				'There is no calendar with that name. Leave the calendar out to search all of them.',
			)
		}
	}

	const found: { item: EventSummary; sort: number }[] = []
	const failed: string[] = []
	let cut = false
	const state: { rejected: ICloudError | null } = { rejected: null }
	await Promise.all(
		calendars.map(async (calendar) => {
			let objects: DavObject[]
			try {
				objects = await reportEvents(ctx, calendar, start, end)
			} catch (err) {
				if (err instanceof ICloudError && err.code === 'AUTH_REJECTED') state.rejected = err
				failed.push(calendar.name)
				return
			}
			if (objects.length > MAX_EVENTS_PER_CALENDAR) cut = true
			for (const object of objects.slice(0, MAX_EVENTS_PER_CALENDAR)) {
				for (const vevent of vevents(object.data)) {
					const item = summarize(vevent, calendar, object.id)
					if (needle && !matches(item, vevent, needle)) continue
					found.push({ item, sort: sortKey(item) })
				}
			}
		}),
	)
	// Apple refusing the login on any calendar is a login problem, not a missing calendar.
	if (state.rejected) throw state.rejected
	if (failed.length > 0 && failed.length === calendars.length) {
		throw new ICloudError('NOT_REACHABLE', 'Apple calendar could not be reached.')
	}

	found.sort((a, b) => a.sort - b.sort || (a.item.title ?? '').localeCompare(b.item.title ?? ''))
	return {
		window: { start: start.toISOString(), end: end.toISOString() },
		items: found.slice(0, limit).map((f) => f.item),
		has_more: found.length > limit || cut,
		calendars_failed: failed.sort(),
	}
}

/** One event as stored: its details, who is invited and its repeat rule. */
export async function getEvent(
	ctx: DavContext,
	calendarId: string,
	eventId: string,
): Promise<EventDetail> {
	if (!isObjectId(eventId)) {
		throw new ICloudError(
			'INVALID_INPUT',
			'That is not an event id. Use the calendar_id and event_id from a list or search.',
		)
	}
	// The id must be one of this account's own calendars. It is never used as an address.
	const calendars = await discoverCollections(ctx, 'calendar')
	const calendar = calendars.find((c) => c.id === calendarId)
	if (!calendar) {
		throw new ICloudError(
			'NOT_FOUND',
			'There is no calendar with that id. Use the calendar_id from a list or search.',
		)
	}
	const object = await reportEventById(ctx, calendar, eventId)
	const vevent = object ? vevents(object.data)[0] : undefined
	if (!object || !vevent) {
		throw new ICloudError('NOT_FOUND', 'There is no event with that id in that calendar.')
	}
	const event = new ICAL.Event(vevent)
	const description = clip(event.description)
	const attendees = event.attendees.slice(0, MAX_ATTENDEES).map((a) => ({
		name: clip(a.getParameter('cn') as string | undefined, 200).text,
		email: emailOf(a.getFirstValue()),
		response: (a.getParameter('partstat') as string | undefined) ?? null,
	}))
	const rule = vevent.getFirstPropertyValue('rrule')
	return {
		...summarize(vevent, calendar, object.id),
		description: description.text,
		description_truncated: description.truncated,
		status: (vevent.getFirstPropertyValue('status') as string | null) ?? null,
		organizer: emailOf(event.organizer),
		attendees,
		attendees_truncated: event.attendees.length > MAX_ATTENDEES,
		repeat_rule: rule ? String(rule) : null,
	}
}
