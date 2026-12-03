import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { sendFromComposer } from '../helpers/composer.helper'
import { VIEWPORTS } from '../helpers/viewports'

/**
 * New flow page — the fixed Create flow bar, measured.
 *
 * Below md the footer of the plan card is a bar fixed to the bottom, and the
 * card keeps a reserve of room under its last section for it. This runs the
 * worst case (a plan with two missing connections, whose one-line reminder
 * wraps) and asserts what a reviewer would otherwise have to eyeball: the page
 * does not scroll sideways, the last section ends above the bar, and the bar
 * fits inside the reserve. The measured numbers go to the log and the report.
 */

// Slack and GitHub are both named in the when clause: two providers the plan
// needs, neither connected in a fresh workspace. The clause must not contain a
// word the parser cuts at (have, then, ping, notify, message, ask, also).
const TWO_CONNECTIONS_SENTENCE =
	'When a github pull request is opened or a slack thread starts, have a triage agent review it and ask me before it replies.'

// The providers list is stubbed so both exist, with long display names. The
// reminder in the bar names them, so this is the widest it gets in practice.
const STUBBED_PROVIDERS = [
	{ name: 'slack', displayName: 'Google Calendar' },
	{ name: 'github', displayName: 'Google Drive' },
]

async function stubProviders(page: Page) {
	await page.route(
		(url) => url.pathname === '/api/integrations/providers',
		async (route) => {
			const response = await route.fetch()
			const real = (await response.json()) as Array<Record<string, unknown>>
			const rest = real.filter((p) => !STUBBED_PROVIDERS.some((s) => s.name === p.name))
			const stubs = STUBBED_PROVIDERS.map((s) => ({
				...s,
				authType: 'oauth2',
				events: [],
			}))
			await route.fulfill({ response, json: [...rest, ...stubs] })
		},
	)
}

async function measure(page: Page) {
	return page.evaluate(() => {
		const root = document.documentElement
		const button = [...document.querySelectorAll('button')].find((b) =>
			/create flow/i.test(b.textContent ?? ''),
		)
		const lastSection = document.querySelector('section[aria-label="Integrations required"]')
		if (!button || !lastSection) return null

		// The bar is the closest ancestor of the button that is position: fixed.
		let bar: HTMLElement | null = button.parentElement
		while (bar && getComputedStyle(bar).position !== 'fixed') bar = bar.parentElement

		// Scroll every scroller around the last section to its end.
		window.scrollTo(0, document.body.scrollHeight)
		for (let el: HTMLElement | null = lastSection.parentElement; el; el = el.parentElement) {
			const overflowY = getComputedStyle(el).overflowY
			if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(overflowY)) {
				el.scrollTop = el.scrollHeight
			}
		}

		let card: HTMLElement | null = lastSection.parentElement
		while (card && !card.className.toString().includes('rounded-2xl')) card = card.parentElement

		return {
			scrollWidth: root.scrollWidth,
			clientWidth: root.clientWidth,
			darkClass: root.classList.contains('dark'),
			barFixed: Boolean(bar),
			barHeight: bar ? bar.getBoundingClientRect().height : 0,
			barTop: bar ? bar.getBoundingClientRect().top : 0,
			lastSectionBottom: lastSection.getBoundingClientRect().bottom,
			reserve: card ? Number.parseFloat(getComputedStyle(card).marginBottom) : 0,
			buttonBottom: button.getBoundingClientRect().bottom,
			viewportHeight: window.innerHeight,
		}
	})
}

test.describe('New flow page — fixed Create flow bar', () => {
	for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
		for (const scheme of ['light', 'dark'] as const) {
			test(`blocked plan with two missing connections at ${viewport.label}, ${scheme}`, async ({
				page,
				account,
			}, testInfo) => {
				await page.setViewportSize({ width: viewport.width, height: viewport.height })
				await page.addInitScript((mode) => localStorage.setItem('maskin-theme', mode), scheme)
				await stubProviders(page)

				await page.goto(`/${account.workspaceId}/loops/new`)
				const composer = page.getByRole('textbox', { name: /describe your flow/i })
				await composer.fill(TWO_CONNECTIONS_SENTENCE)
				await sendFromComposer(page, composer, viewport.width)

				await expect(page.getByText('Needs connecting first')).toBeVisible({ timeout: 10000 })
				// Two missing connections, both listed as not connected.
				await expect(page.getByLabel(/not connected$/)).toHaveCount(2)
				await expect(page.getByRole('button', { name: /create flow/i })).toBeDisabled()

				const m = await measure(page)
				if (!m) throw new Error('could not find the Create flow button and the last section')

				const summary =
					`${viewport.width}x${viewport.height} ${scheme}: ` +
					`scrollWidth ${m.scrollWidth} / clientWidth ${m.clientWidth}, ` +
					`bar ${m.barFixed ? `${m.barHeight.toFixed(1)}px` : 'not fixed'}, ` +
					`reserve ${m.reserve.toFixed(1)}px, ` +
					`last section bottom ${m.lastSectionBottom.toFixed(1)}, bar top ${m.barTop.toFixed(1)}`
				console.log(`[new-flow-bar] ${summary}`)
				testInfo.annotations.push({ type: 'measured', description: summary })
				await testInfo.attach(`new-flow-${viewport.width}-${scheme}.png`, {
					body: await page.screenshot(),
					contentType: 'image/png',
				})

				// The theme really switched.
				expect(m.darkClass).toBe(scheme === 'dark')
				// No sideways scroll.
				expect(m.scrollWidth).toBeLessThanOrEqual(m.clientWidth)

				if (viewport.width < 768) {
					expect(m.barFixed).toBe(true)
					// The bar sits at the bottom of the screen.
					expect(m.buttonBottom).toBeLessThanOrEqual(m.viewportHeight)
					// It fits in the room the card keeps for it, and the last section ends above it.
					expect(m.barHeight).toBeLessThanOrEqual(m.reserve)
					expect(m.lastSectionBottom).toBeLessThanOrEqual(m.barTop + 0.5)
				} else {
					expect(m.barFixed).toBe(false)
				}
			})
		}
	}
})
