import { describe, expect, it, vi } from 'vitest'
import {
	davRequest,
	discoverCollections,
	elements,
	hasElement,
	isAppleDavUrl,
	isObjectId,
	parseMultistatus,
	textOf,
} from '../../../../../lib/integrations/providers/icloud/dav'
import { PASSWORD, creds, fakeDav } from './dav-fake'

describe('iCloud DAV XML helpers', () => {
	it('reads elements whatever prefix the server uses, and skips look-alike names', () => {
		const xml =
			'<D:resourcetype><D:collection/><C:calendar xmlns:C="urn:x"/><C:calendar-proxy-read/></D:resourcetype>'
		expect(hasElement(xml, 'calendar')).toBe(true)
		expect(hasElement('<c:calendar-data>x</c:calendar-data>', 'calendar')).toBe(false)
		expect(elements('<a:href>/x/</a:href><href>/y/</href>', 'href')).toEqual(['/x/', '/y/'])
		// An empty element has no inside to return.
		expect(elements('<d:href/>', 'href')).toEqual([])
	})

	it('decodes entities and keeps CDATA as written', () => {
		expect(textOf('A &amp; B &lt;c&gt; &#65;&#x42;')).toBe('A & B <c> AB')
		expect(textOf('<![CDATA[1 < 2 &amp; 3]]>')).toBe('1 < 2 &amp; 3')
		expect(textOf('<d:href>/a/</d:href>')).toBe('/a/')
	})

	it('keeps only properties Apple said it has', () => {
		const xml =
			'<multistatus><response><href>/a/</href>' +
			'<propstat><prop><displayname>Yes</displayname></prop><status>HTTP/1.1 200 OK</status></propstat>' +
			'<propstat><prop><getctag/></prop><status>HTTP/1.1 404 Not Found</status></propstat>' +
			'</response></multistatus>'
		const [r] = parseMultistatus(xml)
		expect(r?.href).toBe('/a/')
		expect(r?.props).toContain('Yes')
		expect(r?.props).not.toContain('getctag')
	})

	it('accepts only bare event and contact file names as ids', () => {
		expect(isObjectId('ABC-123.ics')).toBe(true)
		expect(isObjectId('anna.vcf')).toBe(true)
		for (const bad of [
			'../x.ics',
			'/a/b.ics',
			'https://evil.example/a.ics',
			'a.txt',
			'a b.ics',
			'',
		]) {
			expect(isObjectId(bad)).toBe(false)
		}
	})
})

describe('iCloud DAV addresses', () => {
	it('allows https on icloud.com and its subdomains only', () => {
		expect(isAppleDavUrl(new URL('https://p01-caldav.icloud.com/x/'))).toBe(true)
		expect(isAppleDavUrl(new URL('https://caldav.icloud.com/'))).toBe(true)
		for (const bad of [
			'http://caldav.icloud.com/',
			'https://icloud.com.evil.example/',
			'https://evil-icloud.com/',
			'https://user:pw@caldav.icloud.com/',
			'https://127.0.0.1/',
			'https://localhost/',
		]) {
			expect(isAppleDavUrl(new URL(bad))).toBe(false)
		}
	})

	it('never sends the login to an address outside icloud.com, even when Apple points there', async () => {
		const fetchImpl = vi.fn(
			async () =>
				new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } }),
		)
		await expect(
			davRequest(
				{ credentials: creds, fetchImpl: fetchImpl as unknown as typeof fetch },
				'PROPFIND',
				'https://caldav.icloud.com/',
				'<x/>',
				'0',
			),
		).rejects.toMatchObject({ code: 'NOT_REACHABLE' })
		expect(fetchImpl).toHaveBeenCalledTimes(1)
	})

	it('follows a redirect inside icloud.com and stops after three', async () => {
		const seen: string[] = []
		const fetchImpl = vi.fn(async (url: string | URL | Request) => {
			seen.push(String(url))
			return new Response('', {
				status: 301,
				headers: { location: 'https://p01-caldav.icloud.com/a' },
			})
		})
		await expect(
			davRequest(
				{ credentials: creds, fetchImpl: fetchImpl as unknown as typeof fetch },
				'PROPFIND',
				'https://caldav.icloud.com/',
				'<x/>',
				'0',
			),
		).rejects.toMatchObject({ code: 'NOT_REACHABLE' })
		expect(seen).toHaveLength(4)
	})

	it('refuses an address in a reply that points outside icloud.com', async () => {
		const evil = fakeDav()
		const original = evil.mock.getMockImplementation()
		evil.mock.mockImplementation(async (input, init) => {
			if (String(input) === 'https://caldav.icloud.com/1000/principal/') {
				return new Response(
					'<multistatus xmlns="DAV:"><response><href>/p/</href><propstat><prop><calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"><href>https://evil.example/cal/</href></calendar-home-set></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>',
					{ status: 207 },
				)
			}
			return (original as NonNullable<typeof original>)(input, init)
		})
		await expect(
			discoverCollections({ credentials: creds, fetchImpl: evil.fetchImpl }, 'calendar'),
		).rejects.toMatchObject({ code: 'NOT_REACHABLE' })
		expect(evil.calls.every((c) => new URL(c.url).hostname.endsWith('icloud.com'))).toBe(true)
	})
})

describe('iCloud DAV requests', () => {
	it('says Apple refused the login on 401 and 403, and nothing else is a refusal', async () => {
		for (const status of [401, 403]) {
			const dav = fakeDav({ status })
			await expect(
				discoverCollections({ credentials: creds, fetchImpl: dav.fetchImpl }, 'calendar'),
			).rejects.toMatchObject({ code: 'AUTH_REJECTED' })
		}
		for (const status of [500, 503, 429]) {
			const dav = fakeDav({ status })
			await expect(
				discoverCollections({ credentials: creds, fetchImpl: dav.fetchImpl }, 'calendar'),
			).rejects.toMatchObject({ code: 'NOT_REACHABLE' })
		}
	})

	it('finds calendars through principal and home set, and skips reminders and inboxes', async () => {
		const dav = fakeDav()
		const found = await discoverCollections(
			{ credentials: creds, fetchImpl: dav.fetchImpl },
			'calendar',
		)
		expect(found.map((c) => [c.name, c.id])).toEqual([
			['Home', '/1000/calendars/home/'],
			['Work', '/1000/calendars/work/'],
		])
		expect(dav.calls.map((c) => c.method)).toEqual(['PROPFIND', 'PROPFIND', 'PROPFIND'])
	})

	it('finds address books on the contacts server', async () => {
		const dav = fakeDav()
		const found = await discoverCollections(
			{ credentials: creds, fetchImpl: dav.fetchImpl },
			'addressbook',
		)
		expect(found.map((c) => c.name)).toEqual(['Contacts'])
		expect(dav.calls.map((c) => c.url).slice(0, 2)).toEqual([
			'https://contacts.icloud.com/.well-known/carddav',
			'https://contacts.icloud.com/carddav-root/',
		])
	})

	it('only ever asks: PROPFIND and REPORT, with the login on icloud.com hosts only', async () => {
		const dav = fakeDav()
		await discoverCollections({ credentials: creds, fetchImpl: dav.fetchImpl }, 'calendar')
		for (const call of dav.calls) {
			expect(['PROPFIND', 'REPORT']).toContain(call.method)
			expect(new URL(call.url).hostname.endsWith('.icloud.com')).toBe(true)
			expect(call.authorization).toBe(
				`Basic ${Buffer.from(`${creds.apple_id}:${PASSWORD}`).toString('base64')}`,
			)
		}
	})
})
