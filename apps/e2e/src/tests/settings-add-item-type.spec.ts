import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

test.describe('Settings, Item types — add a type', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`an owner reviews, then adds Products, at ${vp.width}px`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const ws = account.workspaceId
			await page.goto(`/${ws}/settings/objects`)

			await page.getByRole('button', { name: 'Add type' }).click()
			await page.getByLabel('Name').fill('Products')
			await page.getByRole('button', { name: 'Add property' }).click()
			await page.getByLabel('Property name').fill('Price')
			await page.getByRole('radio', { name: 'Number' }).click()
			await page.getByRole('button', { name: 'Review' }).click()

			// The confirm step shows what will be created, and nothing exists yet.
			await expect(page.getByText('Nothing changes until you confirm.')).toBeVisible()
			await expect(page.getByText('new, active, done')).toBeVisible()
			await expect(page.getByText('Price (Number)')).toBeVisible()
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			)
			expect(overflow).toBeLessThanOrEqual(0)
			await page.screenshot({ path: `test-results/add-item-type-confirm-${vp.width}.png` })

			await page.getByRole('button', { name: 'Add Products' }).click()
			// It opens on the new type's properties.
			await expect(page).toHaveURL(/type=products/)
			await expect(page.getByRole('heading', { name: 'Products' })).toBeVisible()
			await expect(page.getByText('Price')).toBeVisible()

			await page.goto(`/${ws}/settings/objects`)
			await expect(page.getByRole('link', { name: /Products/ })).toBeVisible()
		})
	}

	test('a name that already exists is refused before anything is written', async ({
		page,
		account,
	}) => {
		await page.goto(`/${account.workspaceId}/settings/objects`)
		await page.getByRole('button', { name: 'Add type' }).click()
		await page.getByLabel('Name').fill('Task')
		await expect(page.getByText('An item type called Task already exists.')).toBeVisible()
		await expect(page.getByRole('button', { name: 'Review' })).toBeDisabled()
	})

	test('a proposal in the address opens the dialog filled in', async ({ page, account }) => {
		const proposal = encodeURIComponent(
			JSON.stringify({ name: 'Deals', statuses: ['open', 'won'] }),
		)
		await page.goto(`/${account.workspaceId}/settings/objects?proposal=${proposal}`)
		await expect(page.getByLabel('Name')).toHaveValue('Deals')
		await expect(page.getByLabel('Statuses')).toHaveValue('open, won')
		await page.getByRole('button', { name: 'Review' }).click()
		await expect(page.getByText('open, won')).toBeVisible()
		await page.getByRole('button', { name: 'Add Deals' }).click()
		await expect(page).toHaveURL(/type=deals/)
		await expect(page).not.toHaveURL(/proposal=/)
	})
})
