import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * Items Filter button and editable pills (flag items-filter-bar): pick a custom field and two
 * values from the Filter menu, read the result as a pill, switch it to "is not", remove it.
 */

const TYPES = ['manufacturing_industrial', 'retail', 'logistics'] as const

for (const viewport of SHIP_GATE_VIEWPORTS) {
	test.describe(`Items filter bar at ${viewport.width}px`, () => {
		test.use({ viewport })

		test('a field filter is picked in the menu, shown as a pill and flipped to is not', async ({
			page,
			account,
		}) => {
			await account.api.updateWorkspace(account.workspaceId, {
				settings: {
					field_definitions: {
						bet: [{ name: 'business_type', type: 'enum', values: [...TYPES] }],
					},
				},
			})
			for (const [index, type] of TYPES.entries()) {
				await account.api.createObject(account.workspaceId, {
					type: 'bet',
					title: `Filter bar bet ${index + 1}`,
					status: 'active',
					metadata: { business_type: type },
				})
			}

			// Test-only override, read synchronously by useFeatureFlag.
			await page.addInitScript(() => localStorage.setItem('ff:items-filter-bar', 'on'))
			await page.goto(`/${account.workspaceId}/objects?type=bet`)
			await expect(page.getByText('Filter bar bet 1')).toBeVisible({ timeout: 15000 })

			await page.getByRole('button', { name: 'Filter', exact: true }).click()
			await page.getByRole('combobox').fill('business')
			await page.keyboard.press('Enter')
			await page.getByRole('option', { name: /Manufacturing industrial/ }).click()
			await page.getByRole('option', { name: /Retail/ }).click()
			if (viewport.width < 768) {
				await page.getByRole('button', { name: 'Done' }).click()
			} else {
				await page.keyboard.press('Escape')
				await page.keyboard.press('Escape')
			}

			const pill = page.getByRole('group', { name: 'Business type filter' })
			await expect(pill).toBeVisible()
			await expect(pill).toContainText('is any of')
			await expect(pill).toContainText('Manufacturing industrial +1')
			await expect(page.getByText('2 of 3 bets')).toBeVisible()
			await expect(page.getByText('Filter bar bet 3')).toHaveCount(0)

			await pill.getByRole('button', { name: /operator/ }).click()
			await page.getByRole('menuitemradio', { name: 'is not' }).click()
			await expect(page.getByText('1 of 3 bets')).toBeVisible()
			await expect(page.getByText('Filter bar bet 3')).toBeVisible()

			await pill.getByRole('button', { name: 'Remove Business type filter' }).click()
			await expect(pill).toHaveCount(0)
			await expect(page.getByText('3 bets')).toBeVisible()

			// No horizontal page scroll at any ship-gate width.
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
			)
			expect(overflow).toBe(false)
		})
	})
}
