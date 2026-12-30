import { readFile } from 'node:fs/promises'
import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

// Settings, History: an owner downloads the workspace's history as one file.
test.describe('Settings: export history', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`an owner exports the history from Settings at ${vp.width}px`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.goto(`/${account.workspaceId}/settings`)

			const section = page.getByRole('heading', { name: 'History', exact: true })
			await expect(section).toBeVisible({ timeout: 10_000 })
			await expect(page.getByLabel('From date')).toBeVisible()
			await expect(page.getByLabel('To date')).toBeVisible()
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			)
			expect(overflow).toBeLessThanOrEqual(0)

			const response = page.waitForResponse(
				(r) => r.url().includes('/api/events/export') && r.request().method() === 'GET',
			)
			const download = page.waitForEvent('download')
			await page.getByRole('button', { name: 'Export history' }).click()
			expect((await response).status()).toBe(200)
			// Read the file the person gets, not the network body: it is what an auditor opens.
			const file = await download
			expect(file.suggestedFilename()).toMatch(/^history-\d{4}-\d{2}-\d{2}\.jsonl$/)
			const body = await readFile((await file.path()) as string, 'utf8')
			expect(body.split('\n')[0]).toContain('"t":"header"')
			await page.screenshot({ path: `test-results/settings-history-export-${vp.width}.png` })
		})
	}
})
