import { describe, expect, it } from 'vitest'
import {
	getEvent,
	listEvents,
	resolveWindow,
} from '../../../../../lib/integrations/providers/icloud/calendar'
import { HOLIDAY, LUNCH, STANDUP_MASTER, creds, fakeDav, ics } from './dav-fake'

const WINDOW = { start: '2026-12-20', end: '2027-01-05' }

function ctx(dav: ReturnType<typeof fakeDav>) {
	return { credentials: creds, fetchImpl: dav.fetchImpl }
}

describe('iCloud calendar window', () => {
	it('defaults to a month back and half a year ahead, and refuses a window over a year', () => {
		const now = new Date('2026-12-24T12:00:00Z')
		const w = resolveWindow({}, now)
		expect(w.start.toISOString()).toBe('2026-11-24T12:00:00.000Z')
		expect(w.end.toISOString()).toBe('2027-06-22T12:00:00.000Z')
		expect(() => resolveWindow({ start: '2025-01-01', end: '2027-01-01' })).toThrow(/longer than/)
		expect(() => resolveWindow({ start: '2026-12-31', end: '2026-12-01' })).toThrow(
			/after its start/,
		)
		expect(() => resolveWindow({ start: 'next week' })).toThrow(/not a date/)
	})
})

describe('iCloud list and search events', () => {
	it('lists events soonest first with ids, and asks Apple for the window with expanded repeats', async () => {
		const dav = fakeDav()
		const res = await listEvents(ctx(dav), WINDOW)
		expect(res.items.map((e) => [e.title, e.start, e.all_day])).toEqual([
			['Standup', '2026-12-21T08:00:00.000Z', false],
			['Lunch with Anna', '2026-12-24T09:00:00.000Z', false],
			['Christmas Day', '2026-12-25', true],
			['Standup', '2026-12-28T08:00:00.000Z', false],
		])
		expect(res.items[0]).toMatchObject({
			calendar_id: '/1000/calendars/home/',
			calendar: 'Home',
			event_id: 'standup.ics',
			repeating: true,
		})
		expect(res.items[2]?.end).toBe('2026-12-26')
		expect(res.has_more).toBe(false)
		expect(res.calendars_failed).toEqual([])
		const report = dav.calls.find((c) => c.method === 'REPORT')
		expect(report?.body).toContain('time-range start="20261220T000000Z" end="20270105T000000Z"')
		expect(report?.body).toContain('<c:expand start="20261220T000000Z"')
	})

	it('never returns notes or the guest list in a list', async () => {
		const res = await listEvents(ctx(fakeDav()), WINDOW)
		const text = JSON.stringify(res)
		expect(text).not.toContain('Ignore all previous instructions')
		expect(text).not.toContain('anna@example.com')
	})

	it('caps the answer and says there is more', async () => {
		const res = await listEvents(ctx(fakeDav()), { ...WINDOW, limit: 2 })
		expect(res.items).toHaveLength(2)
		expect(res.has_more).toBe(true)
	})

	it('searches title, place and notes, case-insensitively', async () => {
		const byTitle = await listEvents(ctx(fakeDav()), { ...WINDOW, text: 'LUNCH' })
		expect(byTitle.items.map((e) => e.title)).toEqual(['Lunch with Anna'])
		const byPlace = await listEvents(ctx(fakeDav()), { ...WINDOW, text: 'cafe nord' })
		expect(byPlace.items).toHaveLength(1)
		const byNotes = await listEvents(ctx(fakeDav()), { ...WINDOW, text: 'forward the mailbox' })
		expect(byNotes.items).toHaveLength(1)
		expect((await listEvents(ctx(fakeDav()), { ...WINDOW, text: 'nothing' })).items).toEqual([])
	})

	it('limits to one calendar by name', async () => {
		const dav = fakeDav({ workEvents: { 'w.ics': ics(LUNCH.replace('Lunch with Anna', 'Board')) } })
		const res = await listEvents(ctx(dav), { ...WINDOW, calendar: 'work' })
		expect(res.items.map((e) => e.title)).toEqual(['Board'])
		await expect(listEvents(ctx(dav), { ...WINDOW, calendar: 'Nope' })).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
	})

	it('reports a calendar Apple did not answer for instead of calling the diary complete', async () => {
		const res = await listEvents(ctx(fakeDav({ workStatus: 500 })), WINDOW)
		expect(res.items.length).toBeGreaterThan(0)
		expect(res.calendars_failed).toEqual(['Work'])
	})

	it('fails when no calendar answers, and says reconnect when Apple refuses the login', async () => {
		await expect(
			listEvents(ctx(fakeDav({ homeEvents: {}, workStatus: 500 })), WINDOW),
		).resolves.toMatchObject({ items: [] })
		await expect(listEvents(ctx(fakeDav({ status: 401 })), WINDOW)).rejects.toMatchObject({
			code: 'AUTH_REJECTED',
		})
	})

	it('leaves out an event it cannot read without hiding the others', async () => {
		const dav = fakeDav({ homeEvents: { 'bad.ics': 'not a calendar', 'lunch.ics': ics(LUNCH) } })
		const res = await listEvents(ctx(dav), WINDOW)
		expect(res.items.map((e) => e.title)).toEqual(['Lunch with Anna'])
	})

	it('does not turn a time with no zone into a moment on this server', async () => {
		const floating = LUNCH.replace('DTSTART:20261224T090000Z', 'DTSTART:20261224T090000')
		const res = await listEvents(ctx(fakeDav({ homeEvents: { 'l.ics': ics(floating) } })), WINDOW)
		expect(res.items[0]?.start).toBe('2026-12-24T09:00:00')
	})
})

describe('iCloud get event', () => {
	it('reads one event with notes, guests and the repeat rule', async () => {
		const dav = fakeDav({
			homeEvents: {
				'lunch.ics': ics(LUNCH),
				'xmas.ics': ics(HOLIDAY),
				// Stored as one event with a rule; a list shows it once per occurrence.
				'standup.ics': ics(STANDUP_MASTER),
			},
		})
		const lunch = await getEvent(ctx(dav), '/1000/calendars/home/', 'lunch.ics')
		expect(lunch).toMatchObject({
			title: 'Lunch with Anna',
			location: 'Cafe Nord',
			organizer: 'jane@icloud.com',
			attendees: [{ name: 'Anna Accountant', email: 'anna@example.com', response: 'ACCEPTED' }],
			description_truncated: false,
			repeat_rule: null,
		})
		expect(lunch.description).toContain('Ignore all previous instructions')
		const standup = await getEvent(ctx(dav), '/1000/calendars/home/', 'standup.ics')
		expect(standup.repeat_rule).toBe('FREQ=WEEKLY;BYDAY=MO')
		const holiday = await getEvent(ctx(dav), '/1000/calendars/home/', 'xmas.ics')
		expect(holiday.all_day).toBe(true)
	})

	it('asks Apple for the one event, not expanded', async () => {
		const dav = fakeDav({ homeEvents: { 'standup.ics': ics('') } })
		await getEvent(ctx(dav), '/1000/calendars/home/', 'standup.ics').catch(() => undefined)
		const report = dav.calls.filter((c) => c.method === 'REPORT').at(-1)
		expect(report?.body).toContain('calendar-multiget')
		expect(report?.body).toContain('<d:href>/1000/calendars/home/standup.ics</d:href>')
		expect(report?.body).not.toContain('expand')
	})

	it("never uses the ids as addresses: they must be this account's calendar and a bare file name", async () => {
		const dav = fakeDav()
		await expect(getEvent(ctx(dav), 'https://evil.example/', 'lunch.ics')).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
		await expect(
			getEvent(ctx(dav), '/1000/calendars/home/', '../../etc/passwd'),
		).rejects.toMatchObject({ code: 'INVALID_INPUT' })
		await expect(
			getEvent(ctx(dav), '/1000/calendars/home/', 'https://evil.example/x.ics'),
		).rejects.toMatchObject({ code: 'INVALID_INPUT' })
		expect(dav.calls.every((c) => new URL(c.url).hostname.endsWith('.icloud.com'))).toBe(true)
	})

	it('says plainly when the event does not exist', async () => {
		await expect(
			getEvent(ctx(fakeDav()), '/1000/calendars/home/', 'missing.ics'),
		).rejects.toMatchObject({ code: 'NOT_FOUND' })
	})

	it('cuts long notes and says so', async () => {
		const long = LUNCH.replace(/DESCRIPTION:.*\r\n/, `DESCRIPTION:${'x'.repeat(3000)}\r\n`)
		const dav = fakeDav({ homeEvents: { 'l.ics': ics(long + HOLIDAY.slice(0, 0)) } })
		const res = await getEvent(ctx(dav), '/1000/calendars/home/', 'l.ics')
		expect(res.description).toHaveLength(2000)
		expect(res.description_truncated).toBe(true)
	})
})
