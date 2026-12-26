import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * Shared object page (flag work-state-roll-up): the same page for a bet and a task, with one state
 * banner and a Details panel that is 280px wide from 1024px and hidden below it, where Driver and
 * Updated sit under the title. Flag off, none of it draws.
 */

for (const viewport of SHIP_GATE_VIEWPORTS) {
	test.describe(`Shared object page at ${viewport.width}px`, () => {
		test.use({ viewport })

		test('a bet and a task get one state banner and the Details panel rules', async ({
			page,
			account,
		}) => {
			const { api, workspaceId } = account
			const bet = await api.createObject(workspaceId, {
				type: 'bet',
				title: 'Shared page bet',
				status: 'active',
			})
			const task = await api.createObject(workspaceId, {
				type: 'task',
				title: 'Shared page task',
				status: 'todo',
			})
			await api.createRelationship(workspaceId, {
				source_type: 'object',
				source_id: bet.id,
				target_type: 'object',
				target_id: task.id,
				type: 'breaks_into',
			})

			// Test-only override, read synchronously by useFeatureFlag.
			await page.addInitScript(() => localStorage.setItem('ff:work-state-roll-up', 'on'))

			for (const [id, title] of [
				[bet.id, 'Shared page bet'],
				[task.id, 'Shared page task'],
			]) {
				await page.goto(`/${workspaceId}/objects/${id}`)
				await expect(page.getByText(title).first()).toBeVisible({ timeout: 15000 })
				await expect(page.locator('[data-work-state]')).toHaveCount(1)

				const panel = page.getByRole('complementary', { name: 'Details' })
				const inline = page.locator('[data-details-inline]')
				if (viewport.width >= 1024) {
					await expect(panel).toBeVisible()
					const box = await panel.boundingBox()
					expect(Math.round(box?.width ?? 0)).toBe(280)
					// The meta line (type, Status, chips, owner) wraps inside the column and never runs
					// under the panel: every child ends left of the panel's edge.
					const meta = await page
						.locator('[data-object-meta]')
						.first()
						.evaluate((el) =>
							[...el.querySelectorAll('*')].map((child) => child.getBoundingClientRect().right),
						)
					const panelLeft = box?.x ?? 0
					for (const right of meta) expect(right).toBeLessThanOrEqual(panelLeft)
					await expect(panel.getByText('Session')).toBeVisible()
					await expect(inline).toBeHidden()
				} else {
					await expect(panel).toBeHidden()
					await expect(inline).toBeVisible()
					// exact: the default match is a substring, so 'Driver' also finds the 'No driver' value.
					await expect(inline.getByText('Driver', { exact: true })).toBeVisible()
					await expect(inline.getByText('Updated', { exact: true })).toBeVisible()
				}
			}

			// The bet lists its task; the task page has no Tasks section.
			await page.goto(`/${workspaceId}/objects/${bet.id}`)
			await expect(page.getByRole('region', { name: 'Tasks' })).toContainText('Shared page task', {
				timeout: 15000,
			})
			await page.goto(`/${workspaceId}/objects/${task.id}`)
			await expect(page.locator('[data-work-state]')).toHaveCount(1, { timeout: 15000 })
			await expect(page.getByRole('region', { name: 'Tasks' })).toHaveCount(0)
		})

		test('with the flag off the page has no banner and no Details panel', async ({
			page,
			account,
		}) => {
			const { api, workspaceId } = account
			const task = await api.createObject(workspaceId, {
				type: 'task',
				title: 'Plain page task',
				status: 'todo',
			})

			await page.addInitScript(() => localStorage.setItem('ff:work-state-roll-up', 'off'))
			await page.goto(`/${workspaceId}/objects/${task.id}`)
			await expect(page.getByText('Plain page task').first()).toBeVisible({ timeout: 15000 })
			await expect(page.locator('[data-work-state]')).toHaveCount(0)
			await expect(page.getByRole('complementary', { name: 'Details' })).toHaveCount(0)
			await expect(page.locator('[data-details-inline]')).toHaveCount(0)
		})
	})
}
