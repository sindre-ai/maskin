import { describe, expect, it } from 'vitest'
import { DEFAULT_KEY_SITES, normalizeKeySites, parseKeySite, resolveKeySites } from '../key-sites'

describe('parseKeySite', () => {
	it('reads a bare host, a url and a wildcard', () => {
		expect(parseKeySite('API.Stripe.com')).toEqual({
			kind: 'https',
			host: 'api.stripe.com',
			stored: 'api.stripe.com',
		})
		expect(parseKeySite('https://api.stripe.com/v1/charges?x=1')).toMatchObject({
			kind: 'https',
			host: 'api.stripe.com',
		})
		expect(parseKeySite('*.example.com')).toMatchObject({ kind: 'https', host: '*.example.com' })
	})

	it('marks plain http', () => {
		expect(parseKeySite('http://intranet.example.com/x')).toEqual({
			kind: 'http',
			host: 'intranet.example.com',
			stored: 'http://intranet.example.com',
		})
	})

	it.each(['', 'localhost', '10.0.0.1', 'a b.com', 'ftp://x.com', 'x.com:8080', '*', '-a.com'])(
		'refuses %j',
		(value) => {
			expect(parseKeySite(value).kind).toBe('invalid')
		},
	)
})

describe('normalizeKeySites', () => {
	it('drops duplicates and blanks, and names what it could not read', () => {
		expect(normalizeKeySites(['api.x.com', 'https://api.x.com/', '', '  ', 'not a site'])).toEqual({
			sites: ['api.x.com'],
			invalid: ['not a site'],
		})
	})
})

describe('resolveKeySites', () => {
	it('uses the owner list first', () => {
		expect(resolveKeySites('stripe', { allowed_sites: ['api.example.com'] })).toEqual({
			status: 'sites',
			hosts: ['api.example.com'],
			source: 'owner',
			query: false,
			body: false,
		})
	})

	it('falls back to the recognised service', () => {
		expect(resolveKeySites('stripe', {})).toMatchObject({
			status: 'sites',
			hosts: [...DEFAULT_KEY_SITES.stripe],
			source: 'default',
		})
	})

	it('needs sites for a key with no list and no known service', () => {
		expect(resolveKeySites('custom', {})).toEqual({ status: 'needs_sites' })
		expect(resolveKeySites('openai-style', null)).toEqual({ status: 'needs_sites' })
		expect(resolveKeySites('custom', { allowed_sites: [] })).toEqual({ status: 'needs_sites' })
	})

	it('reads the query and body switches', () => {
		expect(
			resolveKeySites('custom', {
				allowed_sites: ['api.example.com'],
				site_substitution: { query: true, body: 'yes' },
			}),
		).toMatchObject({ status: 'sites', query: true, body: false })
	})

	it('leaves a plain http key as it is', () => {
		expect(resolveKeySites('custom', { allowed_sites: ['http://a.example.com'] })).toEqual({
			status: 'plain_http',
			sites: ['http://a.example.com'],
		})
	})
})
