import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * The one access page (flag access-page): it opens in Settings with the flag on, shows its title,
 * and does not scroll sideways at any ship-gate width.
 */

for (const viewport of SHIP_GATE_VIEWPORTS) {
	test.describe(`Access page at ${viewport.width}px`, () => {
		test.use({ viewport })

		test('opens with the flag on and fits the screen', async ({ page, account }) => {
			// Test-only override, read synchronously by useFeatureFlag.
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'on'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await expect(page.getByRole('heading', { name: 'What agents may do alone' })).toBeVisible({
				timeout: 15000,
			})

			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
			)
			expect(overflow).toBe(false)
		})

		test('stops an agent, says who and when, and resumes it', async ({ page, account }) => {
			await account.api.createAgentActor('Stopper', account.workspaceId)
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'on'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await page.getByRole('tab', { name: 'Stopper' }).click()
			await page.getByRole('button', { name: 'Stop Stopper' }).click()
			await expect(page.getByText(/Stopper is stopped\. .* stopped it on/)).toBeVisible({
				timeout: 15000,
			})
			// Still there after a reload: the Stop is stored, not only shown.
			await page.reload()
			await page.getByRole('tab', { name: /Stopper/ }).click()
			await expect(page.getByText(/Stopper is stopped\./)).toBeVisible()
			await page.getByRole('button', { name: 'Resume Stopper' }).click()
			await expect(page.getByRole('button', { name: 'Stop Stopper' })).toBeVisible({
				timeout: 15000,
			})
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
			)
			expect(overflow).toBe(false)
		})

		test('opens from a Tools tab link and fits the screen', async ({ page, account }) => {
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'on'))
			await page.goto(`/${account.workspaceId}/settings/access?tab=tools`)
			await expect(page.getByRole('heading', { name: 'What agents may do alone' })).toBeVisible({
				timeout: 15000,
			})
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
			)
			expect(overflow).toBe(false)
		})

		test('shows nothing with the flag off', async ({ page, account }) => {
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'off'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await expect(page.getByRole('heading', { name: 'What agents may do alone' })).toHaveCount(0)
		})
	})
}
