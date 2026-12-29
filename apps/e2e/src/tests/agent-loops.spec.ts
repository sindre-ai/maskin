import { expect, test } from '../fixtures/auth.fixture'
import { openAgentTab } from '../helpers/agent-tab.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

// "Works in" (v11) is the agent's only outbound link to its
// work. A loop's agents are derived from its `metadata.trigger_ids` → each
// trigger's target actor, so the seed below has to build both halves.

test.describe('Agent detail — Works in', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`lists the loops the agent runs and links through @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const agent = await account.api.createAgentActor('Lena Looper')
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			const loop = await account.api.createObject(account.workspaceId, {
				type: 'loop',
				title: 'Customer feedback loop',
				status: 'pilot',
			})
			const trigger = await account.api.createTrigger(account.workspaceId, {
				name: 'Nightly sweep',
				type: 'cron',
				action_prompt: 'Sweep the feedback queue',
				target_actor_id: agent.id,
				config: { expression: '0 3 * * *' },
			})
			await account.api.updateObject(loop.id, account.workspaceId, {
				metadata: { trigger_ids: [trigger.id] },
			})

			await page.goto(`/${account.workspaceId}/agents/${agent.id}`)

			// "Works in" is a row of flow chips on the Setup tab.
			await openAgentTab(page, 'setup')
			await expect(page.getByText('Works in', { exact: true })).toBeVisible({ timeout: 10_000 })
			const row = page.getByRole('link', { name: /Customer feedback loop/ })
			await expect(row).toBeVisible()

			// The chip is legible in both schemes.
			for (const scheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme: scheme })
				await expect(row).toBeVisible()
			}
			await page.emulateMedia({ colorScheme: 'light' })

			await row.click()
			await expect(page).toHaveURL(new RegExp(`/loops/${loop.id}$`))
		})

		test(`draws no section for an agent with no loops @ ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const agent = await account.api.createAgentActor('Solo Sam')
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			await page.goto(`/${account.workspaceId}/agents/${agent.id}`)

			// Nothing is drawn for an agent that works in no loop.
			await openAgentTab(page, 'setup')
			await expect(page.getByRole('region', { name: 'System prompt' })).toBeVisible({
				timeout: 10_000,
			})
			await expect(page.getByText('Works in', { exact: true })).toHaveCount(0)
		})
	}
})
