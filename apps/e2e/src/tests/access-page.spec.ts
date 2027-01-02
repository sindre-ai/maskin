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

		test('pauses an agent, says who and when, and resumes it', async ({ page, account }) => {
			await account.api.createAgentActor('Stopper', account.workspaceId)
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'on'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await page.getByRole('tab', { name: 'Stopper' }).click()
			await page.getByRole('button', { name: 'Pause Stopper' }).click()
			await expect(page.getByText(/Stopper is paused\. .* paused it on/)).toBeVisible({
				timeout: 15000,
			})
			// Still there after a reload: the pause is stored, not only shown.
			await page.reload()
			await page.getByRole('tab', { name: /Stopper/ }).click()
			await expect(page.getByText(/Stopper is paused\./)).toBeVisible()
			await page.getByRole('button', { name: 'Resume Stopper' }).click()
			await expect(page.getByRole('button', { name: 'Pause Stopper' })).toBeVisible({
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

		test('shows held actions with the right tap and the server sentence', async ({
			page,
			account,
		}) => {
			const row = (
				id: string,
				status: string,
				line: string,
				cancel: boolean,
				markWrong: boolean,
			) => ({
				id,
				object_id: id,
				kind: 'slack_message',
				agent_id: id,
				agent_name: 'Writer',
				status,
				status_line: line,
				actions: { cancel, mark_wrong: markWrong },
				release_at: '2026-12-27T14:20:00.000Z',
			})
			await page.route('**/api/held-sends', (route) =>
				route.fulfill({
					json: {
						held_sends: [
							row(
								'11111111-1111-4111-8111-111111111111',
								'held',
								'Waiting, cancel until 14:20',
								true,
								false,
							),
							row('22222222-2222-4222-8222-222222222222', 'released', 'Sent 14:05', false, true),
						],
					},
				}),
			)
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'on'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await expect(page.getByText('Waiting, cancel until 14:20')).toBeVisible({ timeout: 15000 })
			await expect(page.getByText('Sent 14:05')).toBeVisible()
			// Cancel only while it waits, Mark wrong only after it went.
			await expect(page.getByRole('button', { name: /^Cancel it/ })).toHaveCount(1)
			await expect(page.getByRole('button', { name: 'Mark wrong' })).toHaveCount(1)
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
			)
			expect(overflow).toBe(false)
		})

		test('says plainly when no action is held', async ({ page, account }) => {
			await page.route('**/api/held-sends', (route) => route.fulfill({ json: { held_sends: [] } }))
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'on'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await expect(page.getByText('Nothing held')).toBeVisible({ timeout: 15000 })
			await expect(page.getByText('Actions that wait to go out show up here.')).toBeVisible()
		})

		test('shows nothing with the flag off', async ({ page, account }) => {
			await page.addInitScript(() => localStorage.setItem('ff:access-page', 'off'))
			await page.goto(`/${account.workspaceId}/settings/access`)
			await expect(page.getByRole('heading', { name: 'What agents may do alone' })).toHaveCount(0)
		})
	})
}
