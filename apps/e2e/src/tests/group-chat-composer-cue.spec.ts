import type { Locator, Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * The group-chat composer cue: the placeholder names who will answer. Nothing sits under the box. The composer is never disabled while anything loads.
 */

const NEUTRAL = 'Message this conversation'
const NEUTRAL_PLACEHOLDER = 'Message · @ to mention'

/** The formatting box carries its placeholder on the empty paragraph, only while the box is empty. */
const placeholderOf = (box: Locator) => box.locator('p.is-editor-empty')

/** Holds the requests the cue depends on for `ms`, so loading states can be observed. */
async function throttleCueRequests(page: Page, ms: number) {
	await page.route(/\/api\/(conversations\/[^/?]+(\/messages)?)(\?|$)/, async (route) => {
		await new Promise((resolve) => setTimeout(resolve, ms))
		await route.continue()
	})
}

async function agentsInChat(
	account: { api: import('../helpers/api.helper').TestAPI; workspaceId: string },
	count: number,
) {
	const stamp = Date.now()
	const agents = []
	for (let i = 0; i < count; i++) {
		const agent = await account.api.createAgentActor(`Cue Agent ${i} ${stamp}`)
		await account.api.addWorkspaceMember(account.workspaceId, agent.id)
		agents.push(agent)
	}
	const conversation = await account.api.createConversation(account.workspaceId, {
		title: `Cue chat ${stamp}`,
		participant_actor_ids: agents.map((a) => a.id),
	})
	return { agents, conversation }
}

test.describe('Group chat composer cue', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`a fresh chat with three agents shows the neutral placeholder and no line @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const { conversation } = await agentsInChat(account, 3)

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const box = page.getByRole('textbox', { name: NEUTRAL })
			await expect(box).toBeVisible({ timeout: 15_000 })

			// Nobody would answer: the neutral placeholder shows, and nothing sits under the box.
			await expect(placeholderOf(box)).toHaveAttribute('data-placeholder', NEUTRAL_PLACEHOLDER)
			await expect(page.getByText('No agent will reply')).toHaveCount(0)
			await expect(box).not.toHaveAttribute('aria-describedby', /.+/)

			// Picking a tag leaves the chip in the box, so the placeholder gives way to it.
			await box.press('@')
			await page.getByRole('option', { name: /Cue Agent 0/ }).click()
			await expect(box.locator('[data-composer-tag]')).toHaveText(/Cue Agent 0/)
			await expect(placeholderOf(box)).toHaveCount(0)
		})
	}

	test('never disables the box while participants and messages load, in a 1-1 and a group chat', async ({
		page,
		account,
	}) => {
		const oneToOne = await agentsInChat(account, 1)
		const group = await agentsInChat(account, 3)
		await throttleCueRequests(page, 2_500)

		for (const { conversation } of [oneToOne, group]) {
			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const box = page.getByRole('textbox', { name: NEUTRAL })
			await expect(box).toBeVisible({ timeout: 15_000 })

			// While the requests are held: neutral text, and typing works.
			await expect(box).toBeEnabled()
			await expect(placeholderOf(box)).toHaveAttribute('data-placeholder', NEUTRAL_PLACEHOLDER)
			await box.fill('typed while loading')
			await expect(box).toHaveText('typed while loading')
			await expect(page.getByText('No agent will reply')).toHaveCount(0)
			await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()

			// Once the data lands the text is still there and the box is still enabled.
			await expect(box).toBeEnabled()
			await expect(box).toHaveText('typed while loading')
		}
	})
})
