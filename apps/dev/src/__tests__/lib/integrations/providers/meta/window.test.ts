import { describe, expect, it } from 'vitest'
import { HOUR_MS, decideWindow } from '../../../../../lib/integrations/providers/meta/window'

const NOW = new Date('2027-01-10T12:00:00Z')
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS)

describe('decideWindow', () => {
	it('is open for 24 hours on every channel', () => {
		for (const channel of ['messenger', 'instagram', 'whatsapp'] as const) {
			expect(decideWindow(channel, ago(0), NOW)).toEqual({ kind: 'open' })
			expect(decideWindow(channel, ago(24), NOW)).toEqual({ kind: 'open' })
		}
	})
	it('allows the Human Agent tag from 24 hours to 7 days on Messenger and Instagram, and only that tag', () => {
		for (const channel of ['messenger', 'instagram'] as const) {
			expect(decideWindow(channel, ago(25), NOW)).toEqual({
				kind: 'human_agent',
				tag: 'HUMAN_AGENT',
			})
			expect(decideWindow(channel, ago(24 * 7), NOW)).toEqual({
				kind: 'human_agent',
				tag: 'HUMAN_AGENT',
			})
		}
		const tags = JSON.stringify([decideWindow('messenger', ago(30), NOW)])
		for (const banned of ['CONFIRMED_EVENT_UPDATE', 'ACCOUNT_UPDATE', 'POST_PURCHASE_UPDATE']) {
			expect(tags).not.toContain(banned)
		}
	})
	it('closes after 7 days and when nobody wrote', () => {
		expect(decideWindow('instagram', ago(24 * 7 + 1), NOW)).toMatchObject({
			kind: 'closed',
			code: 'WINDOW_CLOSED',
		})
		expect(decideWindow('messenger', null, NOW)).toMatchObject({
			kind: 'closed',
			code: 'NO_CUSTOMER_MESSAGE',
		})
	})
	it('WhatsApp outside 24 hours, or with no record, is template only', () => {
		expect(decideWindow('whatsapp', ago(25), NOW)).toMatchObject({ kind: 'template_only' })
		expect(decideWindow('whatsapp', ago(24 * 6), NOW)).toMatchObject({ kind: 'template_only' })
		expect(decideWindow('whatsapp', null, NOW)).toMatchObject({ kind: 'template_only' })
	})
})
