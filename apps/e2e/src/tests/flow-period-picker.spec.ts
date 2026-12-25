import { expect, test } from '../fixtures/auth.fixture'

/**
 * The period picker on the flow page: the Targets heading carries it when a number is counted over
 * a period, the choice goes in the address, and a weekly target viewed over a span that is not a
 * week reads as a plain count with "Target 40 per week", with no pace pill.
 */
test.describe('Flow page — period picker', () => {
	test('picking a period changes the targets and the address, and a copied link keeps it', async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: 1280, height: 800 })
		const loop = await account.api.createObject(account.workspaceId, {
			type: 'loop',
			title: 'Phone sales',
			status: 'pilot',
		})
		await account.api.updateObject(loop.id, account.workspaceId, {
			metadata: {
				targets: [
					{
						label: 'Calls placed',
						source: 'metric:phone_sales.calls_this_week',
						actual: 0,
						target: 40,
					},
				],
			},
		})

		await page.goto(`/${account.workspaceId}/loops/${loop.id}`)
		const trigger = page.getByTestId('period-picker-trigger')
		await expect(trigger).toContainText('Last 7 days', { timeout: 15_000 })
		// Last 7 days is not a week of the calendar, so the card shows the plain count.
		const card = page.getByTestId('target-card')
		await expect(card).toContainText('Target 40 per week')
		await expect(card).not.toContainText('0 of 40')

		await trigger.click()
		await page.getByRole('button', { name: /^Last week/ }).click()
		await expect(page).toHaveURL(/period=last_week/)
		await expect(trigger).toContainText('Last week')
		await expect(card).toContainText('0 of 40')

		// A copied link opens the same window.
		const link = page.url()
		await page.goto('about:blank')
		await page.goto(link)
		await expect(page.getByTestId('period-picker-trigger')).toContainText('Last week', {
			timeout: 15_000,
		})
	})
})
