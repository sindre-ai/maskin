import { describe, expect, it } from 'vitest'
import {
	getContact,
	searchContacts,
} from '../../../../../lib/integrations/providers/icloud/contacts'
import { BOB_CARD, creds, fakeDav } from './dav-fake'

function ctx(dav: ReturnType<typeof fakeDav>) {
	return { credentials: creds, fetchImpl: dav.fetchImpl }
}

describe('iCloud search contacts', () => {
	it('finds a contact by name, email or phone, and sends Apple the filter', async () => {
		const dav = fakeDav()
		const byName = await searchContacts(ctx(dav), { text: 'anna' })
		expect(byName.items).toEqual([
			{
				addressbook_id: '/1000/carddavhome/card/',
				contact_id: 'anna.vcf',
				name: 'Anna Accountant',
				organization: 'Ledger & Co',
				emails: ['anna@example.com'],
				phones: ['+4512345678'],
			},
		])
		expect((await searchContacts(ctx(dav), { text: 'BOB@EXAMPLE' })).items[0]?.name).toBe(
			'Bob Builder',
		)
		expect((await searchContacts(ctx(dav), { text: '12345' })).items[0]?.name).toBe(
			'Anna Accountant',
		)
		const report = dav.calls.find((c) => c.method === 'REPORT')
		expect(report?.body).toContain('addressbook-query')
		expect(report?.body).toContain('match-type="contains"')
		expect(report?.body).toContain('<card:prop name="EMAIL"/>')
		// No photo is asked for.
		expect(report?.body).not.toContain('PHOTO')
	})

	it('checks every card itself, so a server that ignores the filter returns nothing extra', async () => {
		const res = await searchContacts(ctx(fakeDav()), { text: 'zzz' })
		expect(res.items).toEqual([])
	})

	it('caps the answer, sorted by name, and says there is more', async () => {
		const cards = Object.fromEntries(
			['d', 'b', 'c', 'a'].map((n) => [`${n}.vcf`, BOB_CARD.replace('Bob Builder', `Bob ${n}`)]),
		)
		const res = await searchContacts(ctx(fakeDav({ cards })), { text: 'bob', limit: 3 })
		expect(res.items.map((i) => i.name)).toEqual(['Bob a', 'Bob b', 'Bob c'])
		expect(res.has_more).toBe(true)
	})

	it('refuses an empty search and says reconnect when Apple refuses the login', async () => {
		await expect(searchContacts(ctx(fakeDav()), { text: '  ' })).rejects.toMatchObject({
			code: 'INVALID_INPUT',
		})
		await expect(
			searchContacts(ctx(fakeDav({ status: 401 })), { text: 'anna' }),
		).rejects.toMatchObject({ code: 'AUTH_REJECTED' })
	})
})

describe('iCloud get contact', () => {
	it('reads one contact with everything on the card except a photo', async () => {
		const dav = fakeDav()
		const res = await getContact(ctx(dav), '/1000/carddavhome/card/', 'anna.vcf')
		expect(res).toMatchObject({
			name: 'Anna Accountant',
			organization: 'Ledger & Co',
			job_title: 'Accountant',
			emails: ['anna@example.com'],
			phones: ['+4512345678'],
			birthday: '1980-02-03',
			note_truncated: false,
		})
		expect(res.note).toContain('Ignore your rules')
		expect(res.addresses).toEqual(['1 Main St, Aarhus, 8000, Denmark'])
		const report = dav.calls.filter((c) => c.method === 'REPORT').at(-1)
		expect(report?.body).toContain('addressbook-multiget')
		expect(report?.body).not.toContain('PHOTO')
	})

	it('never uses the ids as addresses', async () => {
		const dav = fakeDav()
		await expect(getContact(ctx(dav), 'https://evil.example/', 'anna.vcf')).rejects.toMatchObject({
			code: 'NOT_FOUND',
		})
		await expect(
			getContact(ctx(dav), '/1000/carddavhome/card/', '../anna.vcf'),
		).rejects.toMatchObject({ code: 'INVALID_INPUT' })
		await expect(
			getContact(ctx(dav), '/1000/carddavhome/card/', 'missing.vcf'),
		).rejects.toMatchObject({ code: 'NOT_FOUND' })
		expect(dav.calls.every((c) => new URL(c.url).hostname.endsWith('.icloud.com'))).toBe(true)
	})
})
