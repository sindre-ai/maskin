import { expect, test } from '../fixtures/auth.fixture'
import { openAgentTab } from '../helpers/agent-tab.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

test.describe('Agent detail — header and Usage block', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`renders header, outcome line and Usage block @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const outcome = 'Keeps the marketing pipeline unclogged'
			const agent = await account.api.createAgentActor('Ada Atom')
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			// Set the one-line role that surfaces as "Owns". The
			// PATCH goes through the same schema the UI reads back from useActor.
			await (
				account.api as unknown as {
					updateActor(id: string, data: { description: string }): Promise<unknown>
				}
			).updateActor(agent.id, { description: outcome })

			await page.goto(`/${account.workspaceId}/agents/${agent.id}`)

			await expect(page.getByRole('heading', { name: 'Ada Atom', exact: true })).toBeVisible({
				timeout: 10_000,
			})
			await expect(page.getByText('Owns', { exact: true })).toBeVisible()
			await expect(page.getByText(outcome)).toBeVisible()

			// The agent-level actions (disable, delete) sit in the ··· menu in the detail
			// bar, reachable at every viewport…
			const more = page.getByRole('button', { name: 'More actions' })
			await expect(more).toBeVisible()
			await more.click()
			await expect(page.getByRole('menuitem', { name: /Disable agent|Enable agent/ })).toBeVisible()
			await page.keyboard.press('Escape')
			// …and never duplicated into the page body beside the outcome line.
			await expect(
				page.locator('.max-w-280').getByRole('button', { name: /Disable agent|Enable agent/ }),
			).toHaveCount(0)

			// The header renders in both colour schemes. Below 640px it gives way to a back
			// row once another tab is open, so it is checked here, on Overview.
			for (const scheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme: scheme })
				await expect(page.getByRole('heading', { name: 'Ada Atom', exact: true })).toBeVisible()
			}
			await page.emulateMedia({ colorScheme: 'light' })

			// Usage block (on the Setup tab): label, tabs, both columns.
			await openAgentTab(page, 'setup')
			const usage = page.getByRole('region', { name: 'Usage' })
			await expect(usage).toBeVisible()
			await expect(usage.getByText('Usage', { exact: true })).toBeVisible()
			await expect(usage.getByRole('button', { name: '24h' })).toBeVisible()
			await expect(usage.getByRole('button', { name: '30d' })).toBeVisible()
			await expect(usage.getByText('of plan used')).toBeVisible()
			await expect(usage.getByText('sessions', { exact: true })).toBeVisible()
			await expect(usage.getByText('PLAN USED / MONTH')).toBeVisible()

			// Switching to 7d re-labels the chart — proves the tabs drive the
			// window, not just cosmetic state.
			await usage.getByRole('button', { name: '7d' }).click()
			await expect(usage.getByText('PLAN USED / WEEK')).toBeVisible()

			// 90d is the mockup's third period (2381) and gets its own label.
			await usage.getByRole('button', { name: '90d' }).click()
			await expect(usage.getByText('PLAN USED / QUARTER')).toBeVisible()

			// The Usage block renders in both colour schemes.
			for (const scheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme: scheme })
				await expect(usage).toBeVisible()
			}
			await page.emulateMedia({ colorScheme: 'light' })
		})

		// The v2 detail bar and the order the page reads in (mockup 2309–2490).
		test(`detail bar, identity row and section order @ ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const agent = await account.api.createAgentActor('Orla Order')
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			await page.goto(`/${account.workspaceId}/agents/${agent.id}`)

			await expect(page.getByRole('heading', { name: 'Orla Order', exact: true })).toBeVisible({
				timeout: 15_000,
			})
			await openAgentTab(page, 'setup')
			await expect(page.getByRole('region', { name: 'System prompt' })).toBeVisible({
				timeout: 15_000,
			})

			// `Agents › {name}` replaces the nav row's <h1>, and the crumb links back.
			// Scoped to the detail bar — the sidebar carries an "Agents" link too.
			const crumb = page.locator('header').getByRole('link', { name: 'Agents', exact: true })
			await expect(crumb).toBeVisible()

			// The agent-level actions are in the ··· menu, in both schemes.
			const more = page.getByRole('button', { name: 'More actions' })
			for (const scheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme: scheme })
				await expect(more).toBeVisible()
			}
			await page.emulateMedia({ colorScheme: 'light' })

			// Instructions comes before Skills (Tools moved to Integrations).
			const order = await page
				.locator('section[aria-labelledby]')
				.evaluateAll((els) =>
					els.map((e) => e.getAttribute('aria-labelledby') ?? '').filter(Boolean),
				)
			const at = (id: string) => order.findIndex((v) => v.includes(id))
			expect(at('instructions')).toBeGreaterThanOrEqual(0)
			expect(at('instructions')).toBeLessThan(at('skills'))

			// Disabling the agent flips the menu item to Enable.
			await more.click()
			await page.getByRole('menuitem', { name: 'Disable agent' }).click()
			await more.click()
			await expect(page.getByRole('menuitem', { name: 'Enable agent' })).toBeVisible({
				timeout: 15_000,
			})
		})
	}
})

test.describe('Agent detail — delete action', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`removes a workspace agent and returns to the index @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const agent = await account.api.createAgentActor('Dez Dispose')
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			await page.goto(`/${account.workspaceId}/agents/${agent.id}`)

			await expect(page.getByRole('heading', { name: 'Dez Dispose', exact: true })).toBeVisible({
				timeout: 10_000,
			})

			// Delete agent lives in the ··· menu, reachable on touch at every ship-gate
			// viewport (no hover-only reveal).
			const more = page.getByRole('button', { name: 'More actions' })
			await expect(more).toBeVisible()
			for (const scheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme: scheme })
				await expect(more).toBeVisible()
			}
			await page.emulateMedia({ colorScheme: 'light' })

			// Cancel is a real escape hatch — the agent is still there, and the
			// menu item comes back afterwards.
			await more.click()
			await page.getByRole('menuitem', { name: 'Delete agent' }).click()
			await expect(page.getByText('Delete this agent?')).toBeVisible()
			await page.getByRole('button', { name: 'Cancel' }).click()
			await expect(page.getByText('Delete this agent?')).toHaveCount(0)
			await more.click()
			await expect(page.getByRole('menuitem', { name: 'Delete agent' })).toBeVisible()

			// Confirming the second time actually removes the agent and lands
			// back on the agents index without it in the list.
			await page.getByRole('menuitem', { name: 'Delete agent' }).click()
			await page.getByRole('button', { name: 'Confirm' }).click()

			await expect(page).toHaveURL(new RegExp(`/${account.workspaceId}/agents/?$`), {
				timeout: 15_000,
			})
			await expect(page.getByRole('link', { name: /Dez Dispose/ })).toHaveCount(0)
		})
	}
})

test.describe('Agent detail — inline identity editing', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`renames the agent and edits its outcome @ ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const agent = await account.api.createAgentActor('Bo Byte')
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			await page.goto(`/${account.workspaceId}/agents/${agent.id}`)

			await expect(page.getByRole('heading', { name: 'Bo Byte', exact: true })).toBeVisible({
				timeout: 10_000,
			})

			// Name — the editor is reachable on touch (no hover-only reveal).
			const editName = page.getByRole('button', { name: 'Edit agent name' })
			await expect(editName).toBeVisible()
			await editName.click()
			const nameField = page.getByRole('textbox', { name: 'Agent name' })
			await nameField.fill('Bo Bytesmith')
			await nameField.press('Enter')
			await expect(page.getByRole('heading', { name: 'Bo Bytesmith', exact: true })).toBeVisible()

			// Outcome — starts unset, so the placeholder is the edit target.
			const editOutcome = page.getByRole('button', { name: 'Edit outcome' })
			await expect(editOutcome).toBeVisible()
			await editOutcome.click()
			const outcomeField = page.getByRole('textbox', { name: 'Outcome' })
			await outcomeField.fill('Keeps the build green')
			await outcomeField.press('Enter')
			await expect(page.getByText('Keeps the build green')).toBeVisible()

			// Both edits persisted, not just optimistic UI.
			await page.reload()
			await expect(page.getByRole('heading', { name: 'Bo Bytesmith', exact: true })).toBeVisible({
				timeout: 10_000,
			})
			await expect(page.getByText('Keeps the build green')).toBeVisible()

			// The edit affordances render in both colour schemes.
			for (const scheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme: scheme })
				await expect(page.getByRole('button', { name: 'Edit agent name' })).toBeVisible()
			}
			await page.emulateMedia({ colorScheme: 'light' })
		})
	}
})
