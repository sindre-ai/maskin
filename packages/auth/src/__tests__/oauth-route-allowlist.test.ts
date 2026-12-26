import { describe, expect, it } from 'vitest'
import {
	OAUTH_ALLOWED_ROUTES,
	OAUTH_REFUSED_ROUTES,
	OAUTH_SWITCHED_ROUTES,
	classifyOAuthRoute,
	isOAuthRequestAllowed,
} from '../oauth-route-allowlist'

describe('classifyOAuthRoute', () => {
	it('allows a route the MCP tools call', () => {
		expect(classifyOAuthRoute('GET', '/api/objects/:id')).toBe('allowed')
		expect(classifyOAuthRoute('post', '/api/objects')).toBe('allowed')
	})

	it('refuses credential, membership and account routes on purpose', () => {
		expect(classifyOAuthRoute('POST', '/api/actors/:id/api-keys')).toBe('refused')
		expect(classifyOAuthRoute('POST', '/api/workspaces')).toBe('refused')
		expect(classifyOAuthRoute('POST', '/api/actors')).toBe('refused')
		expect(classifyOAuthRoute('POST', '/api/workspaces/:id/members')).toBe('refused')
	})

	it('treats a route nobody classified as unclassified, and the method is part of the key', () => {
		expect(classifyOAuthRoute('GET', '/api/brand-new')).toBe('unclassified')
		expect(classifyOAuthRoute('DELETE', '/api/objects')).toBe('unclassified')
	})

	it('puts the two firm lookups on the switched list, not on the allowed or refused one', () => {
		expect(classifyOAuthRoute('POST', '/api/firm-lookups/find')).toBe('switched')
		expect(classifyOAuthRoute('GET', '/api/firm-lookups/firms/:cvr')).toBe('switched')
		expect(OAUTH_SWITCHED_ROUTES).toHaveLength(2)
	})

	it('has no route on two lists', () => {
		const refused = new Set(OAUTH_REFUSED_ROUTES)
		const switched = new Set(OAUTH_SWITCHED_ROUTES)
		expect(OAUTH_ALLOWED_ROUTES.filter((r) => refused.has(r) || switched.has(r))).toEqual([])
		expect(OAUTH_SWITCHED_ROUTES.filter((r) => refused.has(r))).toEqual([])
	})

	it('has no duplicate entries', () => {
		const all = [...OAUTH_ALLOWED_ROUTES, ...OAUTH_SWITCHED_ROUTES, ...OAUTH_REFUSED_ROUTES]
		expect(new Set(all).size).toBe(all.length)
	})
})

describe('isOAuthRequestAllowed', () => {
	const route = (method: string, path: string) => ({ method, path })

	it('allows a request whose matched handlers are all allowed', () => {
		expect(
			isOAuthRequestAllowed([
				route('ALL', '/api/*'),
				route('GET', '/api/objects/:id'),
				route('GET', '/api/objects/search'),
			]),
		).toBe(true)
	})

	it('refuses when any matched handler is refused', () => {
		expect(
			isOAuthRequestAllowed([
				route('GET', '/api/objects/:id'),
				route('GET', '/api/objects/secret-thing'),
			]),
		).toBe(false)
	})

	it('refuses a request that matched only middleware or a catch-all', () => {
		expect(isOAuthRequestAllowed([])).toBe(false)
		expect(isOAuthRequestAllowed([route('ALL', '/api/*'), route('GET', '*')])).toBe(false)
	})

	it('refuses a handler registered for every method', () => {
		expect(isOAuthRequestAllowed([route('ALL', '/api/objects')])).toBe(false)
	})
})

describe('isOAuthRequestAllowed with the outsider switch', () => {
	const route = (method: string, path: string) => ({ method, path })
	const find = [route('ALL', '/api/*'), route('POST', '/api/firm-lookups/find')]
	const get = [route('ALL', '/api/*'), route('GET', '/api/firm-lookups/firms/:cvr')]

	it('refuses the firm lookups while the switch is off, which is the default', () => {
		expect(isOAuthRequestAllowed(find, { outsiderAccess: false })).toBe(false)
		expect(isOAuthRequestAllowed(get, { outsiderAccess: false })).toBe(false)
		expect(isOAuthRequestAllowed(find, {})).toBe(false)
	})

	it('allows the firm lookups while the switch is on', () => {
		expect(isOAuthRequestAllowed(find, { outsiderAccess: true })).toBe(true)
		expect(isOAuthRequestAllowed(get, { outsiderAccess: true })).toBe(true)
	})

	it('keeps every other refused route refused with the switch on', () => {
		expect(
			isOAuthRequestAllowed([route('POST', '/api/workspaces')], { outsiderAccess: true }),
		).toBe(false)
		expect(
			isOAuthRequestAllowed(
				[route('POST', '/api/firm-lookups/find'), route('POST', '/api/actors')],
				{
					outsiderAccess: true,
				},
			),
		).toBe(false)
	})
})
