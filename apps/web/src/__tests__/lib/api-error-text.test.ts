import { ApiError } from '@/lib/api'
import i18n from '@/lib/i18n'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

describe('server errors in the screen language', () => {
	beforeAll(async () => {
		await i18n.loadNamespaces('leftovers')
		const da = (await import('@/locales/leftovers.da')).default
		i18n.addResourceBundle('da', 'leftovers', da)
	})
	afterEach(async () => {
		await i18n.changeLanguage('en')
	})

	it('leaves the server text alone in English', () => {
		const err = new ApiError(404, 'Workspace not found')
		expect(err.message).toBe('Workspace not found')
		expect(err.serverMessage).toBe('Workspace not found')
	})

	it('translates a known message in Danish and keeps the original', async () => {
		await i18n.changeLanguage('da')
		const err = new ApiError(404, 'Workspace not found')
		expect(err.message).toBe('Arbejdsområdet blev ikke fundet')
		expect(err.serverMessage).toBe('Workspace not found')
	})

	it('gives an unknown message in a plain family one sentence for its status', async () => {
		await i18n.changeLanguage('da')
		expect(new ApiError(404, 'Gizmo not found').message).toBe('Ikke fundet')
		expect(new ApiError(503, '<html>bad gateway</html>').message).toMatch(/Noget gik galt/)
		expect(new ApiError(429, 'Slow down').message).toMatch(/For mange anmodninger/)
	})

	it('leaves a validation message the server wrote as it is', async () => {
		await i18n.changeLanguage('da')
		expect(new ApiError(400, 'Name must be at least 3 characters').message).toBe(
			'Name must be at least 3 characters',
		)
	})

	it('has a Danish line for every English error line', async () => {
		const en = (await import('@/locales/leftovers/errors.en.json')).default as Record<
			string,
			string
		>
		const da = (await import('@/locales/leftovers/errors.da.json')).default as Record<
			string,
			string
		>
		expect(Object.keys(da).sort()).toEqual(Object.keys(en).sort())
	})
})
