import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	CalendarError,
	createEvent,
	deleteEvent,
	updateEvent,
} from '../../../../lib/integrations/providers/google-calendar/calendar'

/**
 * Creating, changing and cancelling one event. Google is stubbed at fetch: this proves what we
 * send (defaults, shape, refusals before any call), not that Google behaves as assumed.
 */

const fetchMock = vi.fn()

beforeEach(() => {
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	fetchMock.mockReset()
	vi.unstubAllGlobals()
})

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	})

const CREATED = {
	id: 'evt-new',
	summary: 'Coffee with Alex',
	status: 'confirmed',
	start: { dateTime: '2026-12-07T11:30:00+01:00' },
	end: { dateTime: '2026-12-07T12:30:00+01:00' },
	location: 'Vesterbro, Copenhagen',
	organizer: { email: 'owner@example.com', self: true },
	attendees: [{ email: 'alex@example.com', responseStatus: 'needsAction' }],
	htmlLink: 'https://calendar.google.com/event?eid=evt-new',
}

function lastCall() {
	const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit]
	return {
		url: new URL(url),
		method: init.method,
		headers: init.headers as Record<string, string>,
		body: init.body ? JSON.parse(String(init.body)) : undefined,
	}
}

describe('createEvent', () => {
	it('makes an in-person event with no Meet link and no email to guests by default', async () => {
		fetchMock.mockResolvedValue(json(200, CREATED))

		const event = await createEvent('tok', {
			summary: 'Coffee with Alex',
			start: '2026-12-07T11:30:00+01:00',
			end: '2026-12-07T12:30:00+01:00',
			location: 'Vesterbro, Copenhagen',
			attendees: ['Alex@Example.com'],
		})

		const call = lastCall()
		expect(call.method).toBe('POST')
		expect(call.url.pathname).toBe('/calendar/v3/calendars/primary/events')
		expect(call.headers.Authorization).toBe('Bearer tok')
		// Nobody is emailed, and Google is not asked for conference data.
		expect(call.url.searchParams.get('sendUpdates')).toBe('none')
		expect(call.url.searchParams.has('conferenceDataVersion')).toBe(false)
		expect(call.body).toEqual({
			summary: 'Coffee with Alex',
			location: 'Vesterbro, Copenhagen',
			start: { dateTime: '2026-12-07T11:30:00+01:00' },
			end: { dateTime: '2026-12-07T12:30:00+01:00' },
			attendees: [{ email: 'alex@example.com' }],
		})
		expect(call.body.conferenceData).toBeUndefined()
		expect(event).toMatchObject({
			event_id: 'evt-new',
			calendar_id: 'primary',
			location: 'Vesterbro, Copenhagen',
			html_link: 'https://calendar.google.com/event?eid=evt-new',
			meet_link: null,
		})
		expect(event.attendees.map((a) => a.email)).toEqual(['alex@example.com'])
	})

	it('adds a Meet link only when asked, and returns it', async () => {
		fetchMock.mockResolvedValue(
			json(200, { ...CREATED, hangoutLink: 'https://meet.google.com/abc-defg-hij' }),
		)

		const event = await createEvent('tok', {
			summary: 'Call',
			start: '2026-12-07T11:30:00Z',
			end: '2026-12-07T12:00:00Z',
			addMeet: true,
			requestId: 'req-1',
		})

		const call = lastCall()
		expect(call.url.searchParams.get('conferenceDataVersion')).toBe('1')
		expect(call.body.conferenceData).toEqual({
			createRequest: { requestId: 'req-1', conferenceSolutionKey: { type: 'hangoutsMeet' } },
		})
		expect(event.meet_link).toBe('https://meet.google.com/abc-defg-hij')
	})

	it('emails guests only when send_updates says so', async () => {
		fetchMock.mockResolvedValue(json(200, CREATED))

		await createEvent('tok', {
			summary: 'x',
			start: '2026-12-07T11:30:00Z',
			end: '2026-12-07T12:00:00Z',
			sendUpdates: 'externalOnly',
		})

		expect(lastCall().url.searchParams.get('sendUpdates')).toBe('externalOnly')
	})

	it('makes an all-day event from dates, on a named calendar', async () => {
		fetchMock.mockResolvedValue(json(200, CREATED))

		await createEvent('tok', {
			calendarId: 'team@group.calendar.google.com',
			summary: 'Offsite',
			start: '2026-12-07',
			end: '2026-12-08',
			freeBusy: 'free',
			visibility: 'private',
			colorId: '5',
			reminders: { overrides: [{ method: 'popup', minutes: 30 }] },
			recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'],
		})

		const call = lastCall()
		expect(call.url.pathname).toBe('/calendar/v3/calendars/team%40group.calendar.google.com/events')
		expect(call.body).toMatchObject({
			start: { date: '2026-12-07' },
			end: { date: '2026-12-08' },
			transparency: 'transparent',
			visibility: 'private',
			colorId: '5',
			reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] },
			recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'],
		})
	})

	it('uses time_zone for a time with no offset', async () => {
		fetchMock.mockResolvedValue(json(200, CREATED))

		await createEvent('tok', {
			summary: 'x',
			start: '2026-12-07T11:30:00',
			end: '2026-12-07T12:30:00',
			timeZone: 'Europe/Copenhagen',
		})

		expect(lastCall().body.start).toEqual({
			dateTime: '2026-12-07T11:30:00',
			timeZone: 'Europe/Copenhagen',
		})
	})

	it.each([
		[
			'a time with no offset and no time zone',
			{ start: '2026-12-07T11:30:00', end: '2026-12-07T12:30:00' },
		],
		['an end before the start', { start: '2026-12-07T12:30:00Z', end: '2026-12-07T11:30:00Z' }],
		['a date start with a time end', { start: '2026-12-07', end: '2026-12-07T12:30:00Z' }],
		['text that is not a date', { start: 'next monday', end: 'next monday' }],
		[
			'an unknown time zone',
			{ start: '2026-12-07T11:30:00', end: '2026-12-07T12:30:00', timeZone: 'Mars/Base' },
		],
		[
			'a guest that is not an email',
			{ start: '2026-12-07', end: '2026-12-08', attendees: ['not an email'] },
		],
		[
			'a recurrence line that is not a rule',
			{ start: '2026-12-07', end: '2026-12-08', recurrence: ['every week'] },
		],
	])('refuses %s and asks Google nothing', async (_name, fields) => {
		await expect(createEvent('tok', { summary: 'x', ...fields })).rejects.toMatchObject({
			code: 'INVALID_INPUT',
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('refuses a calendar id that could change the Google URL', async () => {
		await expect(
			createEvent('tok', {
				calendarId: '../users/me',
				summary: 'x',
				start: '2026-12-07',
				end: '2026-12-08',
			}),
		).rejects.toBeInstanceOf(CalendarError)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('turns a Google refusal into a plain message', async () => {
		fetchMock.mockResolvedValue(json(400, { error: { message: 'Invalid attendee email.' } }))

		await expect(
			createEvent('tok', { summary: 'x', start: '2026-12-07', end: '2026-12-08' }),
		).rejects.toMatchObject({
			code: 'REJECTED',
			message: expect.stringContaining('Invalid attendee'),
		})
	})
})

describe('updateEvent', () => {
	it('sends only the fields passed, and emails nobody by default', async () => {
		fetchMock.mockResolvedValue(json(200, CREATED))

		await updateEvent('tok', { eventId: 'evt-new', location: 'New address 1' })

		const call = lastCall()
		expect(call.method).toBe('PATCH')
		expect(call.url.pathname).toBe('/calendar/v3/calendars/primary/events/evt-new')
		expect(call.url.searchParams.get('sendUpdates')).toBe('none')
		expect(call.body).toEqual({ location: 'New address 1' })
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('adds and removes guests and keeps the rest of the list', async () => {
		fetchMock
			.mockResolvedValueOnce(
				json(200, {
					attendees: [
						{ email: 'owner@example.com', self: true, responseStatus: 'accepted' },
						{ email: 'alex@example.com', responseStatus: 'accepted' },
						{ email: 'old@example.com' },
					],
				}),
			)
			.mockResolvedValueOnce(json(200, CREATED))

		await updateEvent('tok', {
			eventId: 'evt-new',
			addAttendees: ['new@example.com', 'ALEX@example.com'],
			removeAttendees: ['Old@example.com'],
		})

		expect(fetchMock).toHaveBeenCalledTimes(2)
		const [, readInit] = fetchMock.mock.calls[0] as [string, RequestInit]
		expect(readInit.method ?? 'GET').toBe('GET')
		expect(lastCall().body.attendees).toEqual([
			{ email: 'owner@example.com', self: true, responseStatus: 'accepted' },
			{ email: 'alex@example.com', responseStatus: 'accepted' },
			{ email: 'new@example.com' },
		])
	})

	it('adds a Meet link when asked', async () => {
		fetchMock.mockResolvedValue(json(200, CREATED))

		await updateEvent('tok', { eventId: 'evt-new', addMeet: true, requestId: 'req-2' })

		expect(lastCall().url.searchParams.get('conferenceDataVersion')).toBe('1')
		expect(lastCall().body.conferenceData.createRequest.requestId).toBe('req-2')
	})

	it('refuses an update that changes nothing, and a bad event id, before calling Google', async () => {
		await expect(updateEvent('tok', { eventId: 'evt-new' })).rejects.toMatchObject({
			code: 'INVALID_INPUT',
		})
		await expect(updateEvent('tok', { eventId: '../x', summary: 'y' })).rejects.toMatchObject({
			code: 'INVALID_INPUT',
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('says so when the event does not exist', async () => {
		fetchMock.mockResolvedValue(json(404, { error: { message: 'Not Found' } }))

		await expect(updateEvent('tok', { eventId: 'gone', summary: 'y' })).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
	})
})

describe('deleteEvent', () => {
	it('cancels the event and emails nobody by default', async () => {
		fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

		const result = await deleteEvent('tok', { eventId: 'evt-new' })

		const call = lastCall()
		expect(call.method).toBe('DELETE')
		expect(call.url.pathname).toBe('/calendar/v3/calendars/primary/events/evt-new')
		expect(call.url.searchParams.get('sendUpdates')).toBe('none')
		expect(call.body).toBeUndefined()
		expect(result).toEqual({ calendar_id: 'primary', event_id: 'evt-new', deleted: true })
	})

	it('passes send_updates through', async () => {
		fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

		await deleteEvent('tok', { eventId: 'evt-new', sendUpdates: 'all' })

		expect(lastCall().url.searchParams.get('sendUpdates')).toBe('all')
	})

	it('treats an event that is already gone (410) as not found', async () => {
		fetchMock.mockResolvedValue(json(410, { error: { message: 'Resource has been deleted' } }))

		await expect(deleteEvent('tok', { eventId: 'evt-new' })).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
	})
})
