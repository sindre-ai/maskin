/**
 * Reading Google Calendar through the Calendar API (`www.googleapis.com/calendar/v3`), the same
 * API the normal Google sign-in already covers. Google's hosted Calendar tool server can refuse
 * our sign-in with a 401 while this API accepts the same token, so these calls keep agents
 * reading calendars when the hosted tools are down. The hosted tools are not replaced.
 *
 * Reads are GET only. Writes (create, update and delete one event) go through the same API and
 * the calendar.events scope; they are the last section of this file and are gated per call by the
 * route (Read & write access). The calendar list and the events are trimmed to the fields an
 * agent needs, and every id, time and page token is checked before it reaches a URL.
 */

import { randomUUID } from 'node:crypto'

const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3'

export const CALENDAR_DEFAULT_RESULTS = 25
export const CALENDAR_EVENTS_MAX_RESULTS = 50
/** Days one list call looks ahead when no window is given. */
export const CALENDAR_DEFAULT_FUTURE_DAYS = 30
/** Longest window one call may ask for, so a call cannot page through years of events. */
export const CALENDAR_MAX_WINDOW_DAYS = 366
const DAY_MS = 86_400_000
const MAX_QUERY_LENGTH = 200
/** Attendees kept per event; a company-wide invite would otherwise fill an agent's context. */
const MAX_ATTENDEES = 20

// A calendar id is "primary", an email address, or one of Google's own ids such as
// "en.usa#holiday@group.v.calendar.google.com". Only these characters are allowed, and "." and
// ".." are refused, so a value cannot add a path segment to the URL.
const CALENDAR_ID_RE = /^[A-Za-z0-9_.@#+-]{1,255}$/
const PAGE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,512}$/

export type CalendarErrorCode =
	| 'INVALID_INPUT'
	| 'NOT_FOUND'
	| 'INSUFFICIENT_SCOPE'
	| 'RECONSENT_REQUIRED'
	| 'REJECTED'
	| 'UNAVAILABLE'

export class CalendarError extends Error {
	constructor(
		readonly code: CalendarErrorCode,
		message: string,
	) {
		super(message)
		this.name = 'CalendarError'
	}
}

async function calendarCall<T>(
	accessToken: string,
	path: string,
	params?: URLSearchParams,
	write?: { method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
): Promise<T> {
	const url = `${CALENDAR_API_BASE}${path}${params ? `?${params}` : ''}`
	let res: Response
	try {
		res = await fetch(
			url,
			write
				? {
						method: write.method,
						headers: {
							Authorization: `Bearer ${accessToken}`,
							...(write.body === undefined ? {} : { 'Content-Type': 'application/json' }),
						},
						...(write.body === undefined ? {} : { body: JSON.stringify(write.body) }),
					}
				: { headers: { Authorization: `Bearer ${accessToken}` } },
		)
	} catch {
		throw new CalendarError('UNAVAILABLE', 'The connection to Google Calendar failed. Try again.')
	}
	if (res.ok) {
		// A reply with no body (204 No Content when there is nothing to list) is an empty
		// result, not a failure: return an empty object so the caller's `?? []` fallbacks
		// produce an empty list instead of throwing on the missing JSON.
		if (res.status === 204) return {} as T
		const text = await res.text()
		if (text === '') return {} as T
		return JSON.parse(text) as T
	}

	let detail = res.statusText
	try {
		detail = ((await res.json()) as { error?: { message?: string } }).error?.message ?? detail
	} catch {
		// keep the status text
	}
	if (res.status === 401) {
		throw new CalendarError(
			'RECONSENT_REQUIRED',
			'Google Calendar rejected the saved login. A person needs to reconnect Google Calendar in Settings → Integrations.',
		)
	}
	if (res.status === 403 && /scope|insufficient|permission/i.test(detail)) {
		throw new CalendarError(
			'INSUFFICIENT_SCOPE',
			'This Google Calendar connection is not allowed to do that. A person needs to reconnect Google Calendar in Settings → Integrations.',
		)
	}
	// 410 is Google's answer for an event that was already deleted.
	if (res.status === 404 || res.status === 410) {
		throw new CalendarError(
			'NOT_FOUND',
			'Google Calendar has no such calendar or event in the connected account. Check the id with google_calendar_list_calendars.',
		)
	}
	if (res.status >= 400 && res.status < 500) {
		throw new CalendarError('REJECTED', `Google Calendar refused the request: ${detail}`)
	}
	throw new CalendarError(
		'UNAVAILABLE',
		`Google Calendar returned an error (${res.status}). Try again.`,
	)
}

function assertCalendarId(value: string) {
	if (!CALENDAR_ID_RE.test(value) || value === '.' || value === '..') {
		throw new CalendarError(
			'INVALID_INPUT',
			'That is not a calendar id. Use an id from google_calendar_list_calendars, or "primary".',
		)
	}
}

// ---- calendars ----------------------------------------------------------------------------

interface RawCalendarListEntry {
	id?: string
	summary?: string
	primary?: boolean
	accessRole?: string
	timeZone?: string
}

export interface CalendarListEntry {
	calendar_id: string
	summary: string
	primary: boolean
	access_role: string
	time_zone: string | null
}

export interface CalendarList {
	calendars: CalendarListEntry[]
	next_page_token: string | null
}

/** The calendars the connected account can see, primary first as Google orders them. */
export async function listCalendars(
	accessToken: string,
	input: { pageToken?: string } = {},
): Promise<CalendarList> {
	if (input.pageToken !== undefined && !PAGE_TOKEN_RE.test(input.pageToken)) {
		throw new CalendarError('INVALID_INPUT', 'That is not a Google Calendar page token.')
	}
	const params = new URLSearchParams({
		maxResults: '250',
		fields: 'items(id,summary,primary,accessRole,timeZone),nextPageToken',
	})
	if (input.pageToken) params.set('pageToken', input.pageToken)
	const data = await calendarCall<{
		items?: RawCalendarListEntry[]
		nextPageToken?: string
	}>(accessToken, '/users/me/calendarList', params)
	return {
		calendars: (data.items ?? []).flatMap((item) =>
			item.id
				? [
						{
							calendar_id: item.id,
							summary: item.summary ?? item.id,
							primary: item.primary ?? false,
							access_role: item.accessRole ?? 'reader',
							time_zone: item.timeZone ?? null,
						},
					]
				: [],
		),
		next_page_token: data.nextPageToken ?? null,
	}
}

// ---- events -------------------------------------------------------------------------------

interface RawCalendarEvent {
	id?: string
	summary?: string
	status?: string
	start?: { date?: string; dateTime?: string }
	end?: { date?: string; dateTime?: string }
	location?: string
	organizer?: { email?: string; displayName?: string; self?: boolean }
	attendees?: Array<{
		email?: string
		displayName?: string
		responseStatus?: string
		organizer?: boolean
		self?: boolean
	}>
	htmlLink?: string
	hangoutLink?: string
	conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> }
}

export interface CalendarEventAttendee {
	email: string
	name: string
	response_status: string
	organizer: boolean
	self: boolean
}

export interface CalendarEventOrganizer {
	email: string
	name: string
	self: boolean
}

export interface CalendarEvent {
	event_id: string
	calendar_id: string
	summary: string
	/** ISO time with its offset, or the date for an all-day event. */
	start: string
	end: string
	all_day: boolean
	location: string
	organizer: CalendarEventOrganizer | null
	/** The first attendees, capped at 20; see attendee_count. */
	attendees: CalendarEventAttendee[]
	attendee_count: number
	attendees_truncated: boolean
	/** Whether the connected calendar's owner is on the invite. */
	self_attending: boolean
	/** Their answer ("accepted", "declined", "tentative", "needsAction"), when they are on it. */
	self_response: string | null
	status: string
	html_link: string | null
}

function trimEvent(event: RawCalendarEvent, calendarId: string): CalendarEvent {
	const all = event.attendees ?? []
	const me = all.find((a) => a.self)
	const attendees = all.slice(0, MAX_ATTENDEES).flatMap((a) =>
		a.email
			? [
					{
						email: a.email,
						name: a.displayName ?? '',
						response_status: a.responseStatus ?? 'needsAction',
						organizer: a.organizer ?? false,
						self: a.self ?? false,
					},
				]
			: [],
	)
	return {
		event_id: event.id ?? '',
		calendar_id: calendarId,
		summary: event.summary ?? '(no title)',
		start: event.start?.dateTime ?? event.start?.date ?? '',
		end: event.end?.dateTime ?? event.end?.date ?? '',
		all_day: Boolean(event.start?.date),
		location: event.location ?? '',
		organizer: event.organizer?.email
			? {
					email: event.organizer.email,
					name: event.organizer.displayName ?? '',
					self: event.organizer.self ?? false,
				}
			: null,
		attendees,
		attendee_count: all.length,
		attendees_truncated: all.length > attendees.length,
		self_attending: me !== undefined,
		self_response: me?.responseStatus ?? null,
		status: event.status ?? 'confirmed',
		html_link: event.htmlLink ?? null,
	}
}

export interface ListEventsInput {
	calendarId?: string
	timeMin?: string
	timeMax?: string
	maxResults?: number
	query?: string
	pageToken?: string
	/** "Now" for the default window; tests pass a fixed instant. */
	now?: Date
}

export interface CalendarEvents {
	calendar_id: string
	time_min: string
	time_max: string
	events: CalendarEvent[]
	next_page_token: string | null
}

function parseWhen(value: string, field: string): Date {
	const when = new Date(value)
	if (Number.isNaN(when.getTime())) {
		throw new CalendarError(
			'INVALID_INPUT',
			`${field} must be a date and time with an offset, such as 2026-11-27T09:00:00Z.`,
		)
	}
	return when
}

/**
 * Events in a time window, in start order, with recurring events expanded. Defaults to the next
 * 30 days; a call may ask for any window up to 366 days.
 */
export async function listEvents(
	accessToken: string,
	input: ListEventsInput,
): Promise<CalendarEvents> {
	const calendarId = input.calendarId?.trim() || 'primary'
	assertCalendarId(calendarId)

	if (input.pageToken !== undefined && !PAGE_TOKEN_RE.test(input.pageToken)) {
		throw new CalendarError('INVALID_INPUT', 'That is not a Google Calendar page token.')
	}
	const query = (input.query ?? '').trim()
	if (query.length > MAX_QUERY_LENGTH) {
		throw new CalendarError(
			'INVALID_INPUT',
			`The search is over ${MAX_QUERY_LENGTH} characters. Make it shorter.`,
		)
	}

	const now = input.now ?? new Date()
	const from = input.timeMin ? parseWhen(input.timeMin, 'time_min') : now
	const to = input.timeMax
		? parseWhen(input.timeMax, 'time_max')
		: new Date(from.getTime() + CALENDAR_DEFAULT_FUTURE_DAYS * DAY_MS)
	if (to.getTime() <= from.getTime()) {
		throw new CalendarError('INVALID_INPUT', 'time_max must be after time_min.')
	}
	if (to.getTime() - from.getTime() > CALENDAR_MAX_WINDOW_DAYS * DAY_MS) {
		throw new CalendarError(
			'INVALID_INPUT',
			`One call may look at most ${CALENDAR_MAX_WINDOW_DAYS} days ahead. Narrow time_max.`,
		)
	}

	const max = Math.min(
		Math.max(Math.trunc(input.maxResults ?? CALENDAR_DEFAULT_RESULTS), 1),
		CALENDAR_EVENTS_MAX_RESULTS,
	)
	const params = new URLSearchParams({
		timeMin: from.toISOString(),
		timeMax: to.toISOString(),
		singleEvents: 'true',
		orderBy: 'startTime',
		maxResults: String(max),
		fields:
			'items(id,summary,status,start,end,location,organizer,attendees,htmlLink),nextPageToken',
	})
	if (query) params.set('q', query)
	if (input.pageToken) params.set('pageToken', input.pageToken)

	const data = await calendarCall<{
		items?: RawCalendarEvent[]
		nextPageToken?: string
	}>(accessToken, `/calendars/${encodeURIComponent(calendarId)}/events`, params)
	return {
		calendar_id: calendarId,
		time_min: from.toISOString(),
		time_max: to.toISOString(),
		events: (data.items ?? []).map((event) => trimEvent(event, calendarId)),
		next_page_token: data.nextPageToken ?? null,
	}
}

// ---- writes: create, update and delete one event ------------------------------------------

const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,1024}$/
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/
const HAS_OFFSET_RE = /(Z|[+-]\d{2}:\d{2})$/
const RECURRENCE_RE = /^(RRULE|EXRULE|RDATE|EXDATE)[:;]/
const MAX_WRITE_ATTENDEES = 100

export type SendUpdates = 'none' | 'all' | 'externalOnly'
export type EventVisibility = 'default' | 'public' | 'private' | 'confidential'

export interface EventReminders {
	useDefault?: boolean
	overrides?: Array<{ method: 'email' | 'popup'; minutes: number }>
}

/** The fields a create or an update may set. On an update only the fields passed are changed. */
export interface EventFields {
	summary?: string
	description?: string
	/** A date ("2026-12-07", all-day) or a date and time ("2026-12-07T11:30:00+01:00"). */
	start?: string
	/** For an all-day event the day after the last day, as Google counts it. */
	end?: string
	/** IANA name such as "Europe/Copenhagen". Needed when start or end has no offset. */
	timeZone?: string
	location?: string
	recurrence?: string[]
	reminders?: EventReminders
	visibility?: EventVisibility
	colorId?: string
	/** "busy" blocks the time, "free" does not. */
	freeBusy?: 'busy' | 'free'
	/** True adds a Meet link. Left out: no link. */
	addMeet?: boolean
}

export interface CreateEventInput extends EventFields {
	calendarId?: string
	summary: string
	start: string
	end: string
	attendees?: string[]
	sendUpdates?: SendUpdates
	/** Test hook for the Meet request id. */
	requestId?: string
}

export interface UpdateEventInput extends EventFields {
	calendarId?: string
	eventId: string
	addAttendees?: string[]
	removeAttendees?: string[]
	sendUpdates?: SendUpdates
	requestId?: string
}

export interface WrittenEvent extends CalendarEvent {
	/** The Meet link, when the event has one. */
	meet_link: string | null
}

function assertEventId(value: string) {
	if (!EVENT_ID_RE.test(value)) {
		throw new CalendarError(
			'INVALID_INPUT',
			'That is not an event id. Use an event_id from google_calendar_list_events.',
		)
	}
}

function cleanEmails(values: string[] | undefined, field: string): string[] {
	const out: string[] = []
	for (const raw of values ?? []) {
		const email = raw.trim().toLowerCase()
		if (!EMAIL_RE.test(email)) {
			throw new CalendarError(
				'INVALID_INPUT',
				`${field} has an entry that is not an email address.`,
			)
		}
		if (!out.includes(email)) out.push(email)
	}
	return out
}

function assertTimeZone(zone: string) {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: zone })
	} catch {
		throw new CalendarError(
			'INVALID_INPUT',
			'time_zone must be an IANA time zone such as Europe/Copenhagen.',
		)
	}
}

/** One end of an event in the shape Google takes: { date } for all-day, { dateTime } otherwise. */
function whenField(
	value: string,
	field: string,
	timeZone: string | undefined,
): { date: string } | { dateTime: string; timeZone?: string } {
	const trimmed = value.trim()
	if (DATE_RE.test(trimmed)) {
		if (Number.isNaN(new Date(`${trimmed}T00:00:00Z`).getTime())) {
			throw new CalendarError('INVALID_INPUT', `${field} is not a real date.`)
		}
		return { date: trimmed }
	}
	if (!DATE_TIME_RE.test(trimmed) || Number.isNaN(new Date(trimmed).getTime())) {
		throw new CalendarError(
			'INVALID_INPUT',
			`${field} must be a date such as 2026-12-07 (all-day) or a date and time such as 2026-12-07T11:30:00+01:00.`,
		)
	}
	if (!HAS_OFFSET_RE.test(trimmed) && !timeZone) {
		throw new CalendarError(
			'INVALID_INPUT',
			`${field} has no time zone offset. Add one (such as +01:00) or pass time_zone.`,
		)
	}
	return { dateTime: trimmed, ...(timeZone ? { timeZone } : {}) }
}

/** Both ends must be the same kind, and the end must come after the start when that is known. */
function assertEndAfterStart(
	start: { date?: string; dateTime?: string },
	end: { date?: string; dateTime?: string },
) {
	if (Boolean(start.date) !== Boolean(end.date)) {
		throw new CalendarError(
			'INVALID_INPUT',
			'start and end must both be dates (all-day) or both be dates with a time.',
		)
	}
	const a = start.date ?? start.dateTime ?? ''
	const b = end.date ?? end.dateTime ?? ''
	const comparable = start.date !== undefined || (HAS_OFFSET_RE.test(a) && HAS_OFFSET_RE.test(b))
	if (comparable && new Date(b).getTime() <= new Date(a).getTime()) {
		throw new CalendarError('INVALID_INPUT', 'end must be after start.')
	}
}

/** The Google body for the fields passed. Nothing is sent for a field left out. */
function eventBody(input: EventFields): Record<string, unknown> {
	const body: Record<string, unknown> = {}
	if (input.summary !== undefined) body.summary = input.summary
	if (input.description !== undefined) body.description = input.description
	if (input.location !== undefined) body.location = input.location
	if (input.timeZone !== undefined) assertTimeZone(input.timeZone)
	if (input.start !== undefined) body.start = whenField(input.start, 'start', input.timeZone)
	if (input.end !== undefined) body.end = whenField(input.end, 'end', input.timeZone)
	if (input.recurrence !== undefined) {
		for (const line of input.recurrence) {
			if (!RECURRENCE_RE.test(line.trim())) {
				throw new CalendarError(
					'INVALID_INPUT',
					'recurrence lines must start with RRULE:, EXRULE:, RDATE: or EXDATE:, for example RRULE:FREQ=WEEKLY;COUNT=4.',
				)
			}
		}
		body.recurrence = input.recurrence.map((line) => line.trim())
	}
	if (input.reminders !== undefined) {
		body.reminders = {
			useDefault: input.reminders.useDefault ?? !input.reminders.overrides,
			...(input.reminders.overrides ? { overrides: input.reminders.overrides } : {}),
		}
	}
	if (input.visibility !== undefined) body.visibility = input.visibility
	if (input.colorId !== undefined) body.colorId = input.colorId
	if (input.freeBusy !== undefined) {
		body.transparency = input.freeBusy === 'free' ? 'transparent' : 'opaque'
	}
	return body
}

function writeParams(input: {
	sendUpdates?: SendUpdates
	addMeet?: boolean
}): URLSearchParams {
	// Always explicit: Google's own default is to email guests of a change, ours is not to.
	const params = new URLSearchParams({
		sendUpdates: input.sendUpdates ?? 'none',
		fields:
			'id,summary,status,start,end,location,organizer,attendees,htmlLink,hangoutLink,conferenceData',
	})
	if (input.addMeet) params.set('conferenceDataVersion', '1')
	return params
}

function meetRequest(requestId: string | undefined) {
	return {
		createRequest: {
			requestId: requestId ?? randomUUID(),
			conferenceSolutionKey: { type: 'hangoutsMeet' },
		},
	}
}

function meetLinkOf(event: RawCalendarEvent): string | null {
	const video = event.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')
	return event.hangoutLink ?? video?.uri ?? null
}

function written(event: RawCalendarEvent, calendarId: string): WrittenEvent {
	return { ...trimEvent(event, calendarId), meet_link: meetLinkOf(event) }
}

function calendarIdOf(value: string | undefined): string {
	const calendarId = value?.trim() || 'primary'
	assertCalendarId(calendarId)
	return calendarId
}

/** Creates one event. No Meet link and no email to guests unless the call asks for them. */
export async function createEvent(
	accessToken: string,
	input: CreateEventInput,
): Promise<WrittenEvent> {
	const calendarId = calendarIdOf(input.calendarId)
	const body = eventBody(input)
	assertEndAfterStart(
		body.start as { date?: string; dateTime?: string },
		body.end as { date?: string; dateTime?: string },
	)
	const attendees = cleanEmails(input.attendees, 'attendees')
	if (attendees.length > MAX_WRITE_ATTENDEES) {
		throw new CalendarError(
			'INVALID_INPUT',
			`An event may have at most ${MAX_WRITE_ATTENDEES} guests.`,
		)
	}
	if (attendees.length > 0) body.attendees = attendees.map((email) => ({ email }))
	if (input.addMeet) body.conferenceData = meetRequest(input.requestId)

	const event = await calendarCall<RawCalendarEvent>(
		accessToken,
		`/calendars/${encodeURIComponent(calendarId)}/events`,
		writeParams(input),
		{ method: 'POST', body },
	)
	return written(event, calendarId)
}

/**
 * Changes only the fields passed. Guests are added or removed by address; the rest of the guest
 * list is kept as it is.
 */
export async function updateEvent(
	accessToken: string,
	input: UpdateEventInput,
): Promise<WrittenEvent> {
	const calendarId = calendarIdOf(input.calendarId)
	assertEventId(input.eventId)
	const path = `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(input.eventId)}`
	const body = eventBody(input)
	if (body.start && body.end) {
		assertEndAfterStart(
			body.start as { date?: string; dateTime?: string },
			body.end as { date?: string; dateTime?: string },
		)
	}

	const add = cleanEmails(input.addAttendees, 'add_attendees')
	const remove = cleanEmails(input.removeAttendees, 'remove_attendees')
	if (add.length > 0 || remove.length > 0) {
		const current = await calendarCall<RawCalendarEvent>(
			accessToken,
			path,
			new URLSearchParams({ fields: 'attendees' }),
		)
		const next = (current.attendees ?? []).filter(
			(a) => !a.email || !remove.includes(a.email.toLowerCase()),
		)
		for (const email of add) {
			if (!next.some((a) => a.email?.toLowerCase() === email)) next.push({ email })
		}
		if (next.length > MAX_WRITE_ATTENDEES) {
			throw new CalendarError(
				'INVALID_INPUT',
				`An event may have at most ${MAX_WRITE_ATTENDEES} guests.`,
			)
		}
		body.attendees = next
	}
	if (input.addMeet) body.conferenceData = meetRequest(input.requestId)
	if (Object.keys(body).length === 0) {
		throw new CalendarError('INVALID_INPUT', 'Pass at least one field to change.')
	}

	const event = await calendarCall<RawCalendarEvent>(accessToken, path, writeParams(input), {
		method: 'PATCH',
		body,
	})
	return written(event, calendarId)
}

/** Cancels one event. Guests are emailed only if the call asks for it. */
export async function deleteEvent(
	accessToken: string,
	input: { calendarId?: string; eventId: string; sendUpdates?: SendUpdates },
): Promise<{ calendar_id: string; event_id: string; deleted: true }> {
	const calendarId = calendarIdOf(input.calendarId)
	assertEventId(input.eventId)
	await calendarCall<unknown>(
		accessToken,
		`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(input.eventId)}`,
		new URLSearchParams({ sendUpdates: input.sendUpdates ?? 'none' }),
		{ method: 'DELETE' },
	)
	return { calendar_id: calendarId, event_id: input.eventId, deleted: true }
}
