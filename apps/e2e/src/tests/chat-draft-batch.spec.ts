import { expect, test } from '../fixtures/auth.fixture'
import { TestAPI } from '../helpers/api.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * A message that links several drafts shows them in batch cards of ten, not one card each. One
 * button approves the drafts a card shows, and the card then reads them as approved.
 */
test.describe('Chat — one card approves several drafts', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`12 linked drafts make two cards (10 and 2) and one tap approves a card @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const ws = account.workspaceId
			const agent = await account.api.createAgentActor(`Draft Batch QA ${Date.now()}`)
			await account.api.addWorkspaceMember(ws, agent.id)

			const drafts = []
			for (let i = 1; i <= 12; i++) {
				drafts.push(
					await account.api.createObject(ws, {
						type: 'task',
						title: `DM to Person ${i}`,
						status: 'todo',
						content: `Hej Person ${i}, tak for forbindelsen.`,
						metadata: { kind: 'linkedin_message', to: `Person ${i}` },
					}),
				)
			}
			const conversation = await account.api.createConversation(ws, {
				title: 'E2E draft batch',
				participant_actor_ids: [agent.id],
				initial_message: 'Opening the thread',
			})
			await new TestAPI(agent.api_key).postConversationMessage(conversation.id, ws, {
				content: `Here are the drafts.\n\n${drafts.map((d) => `[${d.title}](/${ws}/objects/${d.id})`).join('\n\n')}`,
			})

			await page.goto(`/${ws}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			const cards = thread.locator('[data-draft-batch]')
			await expect(cards).toHaveCount(2, { timeout: 15_000 })
			await expect(cards.nth(0).locator('li')).toHaveCount(10)
			await expect(cards.nth(1).locator('li')).toHaveCount(2)
			// No draft has a card of its own beside the batch.
			await expect(thread.locator('[data-linked-card]')).toHaveCount(0)

			// A short text needs no opening: one tap approves the ten drafts the card shows.
			await cards.nth(0).getByRole('button', { name: 'Approve all 10 drafts' }).click()
			await expect(cards.nth(0).getByText('Approved, waiting for send')).toHaveCount(10, {
				timeout: 15_000,
			})
			// The second card is untouched.
			await expect(cards.nth(1).getByRole('button', { name: 'Approve all 2 drafts' })).toBeVisible()

			for (const colorScheme of ['light', 'dark'] as const) {
				await page.emulateMedia({ colorScheme })
				await expect(
					cards.nth(1).getByRole('button', { name: 'Approve all 2 drafts' }),
				).toBeVisible()
			}
			const { scrollWidth, innerWidth } = await page.evaluate(() => ({
				scrollWidth: document.documentElement.scrollWidth,
				innerWidth: window.innerWidth,
			}))
			expect(scrollWidth, `${vp.label}: page overflows horizontally`).toBeLessThanOrEqual(
				innerWidth + 1,
			)
		})
	}
})
