import { parseChartSpec } from '@/components/activity/comment-chart'
import i18n from '@/lib/i18n'
import { settingsTitle } from '@/lib/palette/go-to'
import { plainStateLine, plainStepRow, plainTurnSummary } from '@/lib/plain-activity'
import { noPictureMessage, overLimitMessage } from '@/lib/post-limit'
import { resolveProvenance } from '@/lib/viewer-provenance'
import { viewerReadOnlyMessage } from '@/lib/workspace-role'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

// The last sweep for English left in screens: text that is built in code (activity lines, post
// limits, provenance strips, the palette's settings rows) reads in the interface language.
describe('leftover screens in Danish', () => {
	beforeAll(async () => {
		await i18n.loadNamespaces('leftovers')
		const da = (await import('@/locales/leftovers.da')).default
		i18n.addResourceBundle('da', 'leftovers', da)
		const area = await import('@/locales/area/access.da.json')
		i18n.addResourceBundle('da', 'area', area.default)
	})
	afterEach(async () => {
		await i18n.changeLanguage('en')
	})

	it('keeps English as it was', () => {
		expect(overLimitMessage(1)).toBe('This is 1 character over the limit. Shorten it to approve.')
		expect(plainTurnSummary(['read', 'read', 'edit'])).toBe('Read 2 files, edited a file')
		expect(settingsTitle({ label: 'Keychain', path: 'settings/keychain' })).toBe(
			'Settings › Keychain',
		)
	})

	it('translates the agent activity lines and the turn summary', async () => {
		await i18n.changeLanguage('da')
		expect(plainStateLine([{ kind: 'thinking' } as never])).toBe('Tænker')
		expect(plainStepRow({ kind: 'text' } as never)?.sentence).toBe('Skrev et svar')
		expect(plainTurnSummary(['read', 'read', 'edit'])).toBe('Læste 2 filer, redigerede en fil')
		expect(plainTurnSummary(['tool', 'tool', 'tool'])).toBe('Brugte 3 værktøjer')
	})

	it('translates the post limit and the missing picture line', async () => {
		await i18n.changeLanguage('da')
		expect(overLimitMessage(12)).toBe('Der er 12 tegn for meget. Forkort teksten for at godkende.')
		expect(noPictureMessage()).toMatch(/^Intet billede/)
	})

	it('translates the provenance strip label', async () => {
		await i18n.changeLanguage('da')
		const attacher = {
			id: 'a',
			title: 'Spec',
			attacherName: 'Ida',
			attachedAt: '2026-01-01',
			archived: false,
			targetArchived: false,
		} as never
		expect(resolveProvenance([attacher]).strip.label).toBe('Knyttet til Spec af Ida')
	})

	it('translates the chart problem and the settings row', async () => {
		await i18n.changeLanguage('da')
		const result = parseChartSpec('')
		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.reason).toBe('diagrammets kilde er tom')
		expect(settingsTitle({ label: 'Keychain', path: 'settings/keychain' })).toMatch(
			/^Indstillinger › /,
		)
	})

	it('translates the read-only sentence for viewers', async () => {
		await i18n.changeLanguage('da')
		expect(viewerReadOnlyMessage()).toBe('Seere kan læse, men ikke ændre dette')
	})
})
