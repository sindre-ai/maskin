import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * Done-of-total task progress (flag work-state-roll-up): a thin bar and "2/3" on the bet row, and a
 * Progress card with "2 of 3 tasks done" on the bet page. Discarded tasks are not counted.
 */

for (const viewport of SHIP_GATE_VIEWPORTS) {
	test.describe(`Bet progress at ${viewport.width}px`, () => {
		test.use({ viewport })

		test('the row and the bet page show done over total and skip discarded tasks', async ({
			page,
			account,
		}) => {
			const { api, workspaceId } = account
			const bet = await api.createObject(workspaceId, {
				type: 'bet',
				title: 'Progress bet',
				status: 'active',
			})
			for (const [index, status] of ['done', 'completed', 'todo', 'discarded'].entries()) {
				const task = await api.createObject(workspaceId, {
					type: 'task',
					title: `Progress task ${index + 1}`,
					status: 'todo',
				})
				if (status !== 'todo') await api.updateObject(task.id, workspaceId, { status })
				await api.createRelationship(workspaceId, {
					source_type: 'object',
					source_id: bet.id,
					target_type: 'object',
					target_id: task.id,
					type: 'breaks_into',
				})
			}

			// Test-only override, read synchronously by useFeatureFlag.
			await page.addInitScript(() => localStorage.setItem('ff:work-state-roll-up', 'on'))
			await page.goto(`/${workspaceId}/objects?type=bet`)
			await expect(page.getByText('Progress bet')).toBeVisible({ timeout: 15000 })
			if (viewport.width >= 640) {
				await expect(page.getByRole('img', { name: '2 of 3 tasks done' })).toBeVisible()
				await expect(page.getByText('2/3', { exact: true })).toBeVisible()
			} else {
				await expect(page.getByText('2/3 done')).toBeVisible()
			}

			await page.goto(`/${workspaceId}/objects/${bet.id}`)
			await expect(page.getByText('2 of 3 tasks done', { exact: true })).toBeVisible({
				timeout: 15000,
			})
			await expect(page.getByRole('img', { name: '2 of 3 tasks done' })).toBeVisible()
		})

		test('with the flag off nothing about progress shows', async ({ page, account }) => {
			const { api, workspaceId } = account
			const bet = await api.createObject(workspaceId, {
				type: 'bet',
				title: 'Quiet bet',
				status: 'active',
			})
			const task = await api.createObject(workspaceId, {
				type: 'task',
				title: 'Quiet task',
				status: 'todo',
			})
			await api.createRelationship(workspaceId, {
				source_type: 'object',
				source_id: bet.id,
				target_type: 'object',
				target_id: task.id,
				type: 'breaks_into',
			})

			await page.addInitScript(() => localStorage.setItem('ff:work-state-roll-up', 'off'))
			await page.goto(`/${workspaceId}/objects/${bet.id}`)
			await expect(page.getByText('Quiet bet').first()).toBeVisible({ timeout: 15000 })
			await expect(page.getByText(/tasks done/)).toHaveCount(0)
		})
	})
}
