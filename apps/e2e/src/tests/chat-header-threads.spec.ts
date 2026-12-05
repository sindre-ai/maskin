import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { TestAPI, createTestActor } from '../helpers/api.helper'
import { grantPlanHeadroom } from '../helpers/plan.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * Chat header and thread unread state on web (flag chat-header-threads): one 56px header row, a
 * visible people button, the Threads list for this chat with a dot on the header button when a
 * thread has new replies, and the pill that says how many are new.
 *
 * Requires a live backend. Every conversation, message and second person is created through the
 * real routes via TestAPI. The flag is switched with the test-only localStorage override.
 */

async function setFlag(page: Page, state: 'on' | 'off') {
	await page.addInitScript((value: string) => {
		localStorage.setItem('ff:chat-header-threads', value)
	}, state)
}

async function seedUnreadThread(account: { api: TestAPI; workspaceId: string; apiKey: string }) {
	// A trial workspace allows a single human seat; this needs two.
	await grantPlanHeadroom(account.apiKey, account.workspaceId)
	const actor = await createTestActor({ name: `E2E Replier ${Date.now()}` })
	await account.api.addHumanByInvite(account.workspaceId, actor)
	const other = new TestAPI(actor.api_key)
	const conversation = await account.api.createConversation(account.workspaceId, {
		title: `E2E header ${Date.now()}`,
		participant_actor_ids: [actor.id],
	})
	const rootText = `Root message ${Date.now()}`
	const root = await other.postConversationMessage(conversation.id, account.workspaceId, {
		content: rootText,
	})
	for (const content of ['First reply', 'Second reply']) {
		await other.postConversationMessage(conversation.id, account.workspaceId, {
			content,
			thread_root_id: root.id,
		})
	}
	return { conversationId: conversation.id, rootText }
}

for (const vp of SHIP_GATE_VIEWPORTS) {
	test.describe(`Chat header and threads at ${vp.label}`, () => {
		test('with the flag on the header is one 56px row with a visible people button', async ({
			page,
			account,
		}) => {
			await setFlag(page, 'on')
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const { conversationId } = await seedUnreadThread(account)
			await page.goto(`/${account.workspaceId}/chats/${conversationId}`)

			const header = page.getByTestId('thread-header')
			await expect(header).toBeVisible({ timeout: 10_000 })
			expect((await header.boundingBox())?.height).toBe(56)
			await expect(page.getByRole('button', { name: /participants/ })).toBeVisible()
		})

		test('a thread with new replies puts a dot on the header button and says how many are new', async ({
			page,
			account,
		}) => {
			await setFlag(page, 'on')
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const { conversationId, rootText } = await seedUnreadThread(account)
			await page.goto(`/${account.workspaceId}/chats/${conversationId}`)

			const pill = page.getByRole('button', { name: /2 new replies · \d\d:\d\d\. Open thread/ })
			await expect(pill).toBeVisible({ timeout: 10_000 })

			const button = page.getByRole('button', { name: 'Threads, 1 with new replies' })
			await expect(button).toBeVisible()
			await expect(page.getByTestId('threads-unread-dot')).toBeVisible()

			await button.click()
			const row = page.getByRole('link').filter({ hasText: rootText })
			await expect(row).toBeVisible()
			await expect(row).toContainText(/2 new replies · \d\d:\d\d/)
		})

		test('with the flag off the header and pill look as they do today', async ({
			page,
			account,
		}) => {
			await setFlag(page, 'off')
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const { conversationId } = await seedUnreadThread(account)
			await page.goto(`/${account.workspaceId}/chats/${conversationId}`)

			await expect(page.getByRole('button', { name: '2 new replies. Open thread' })).toBeVisible({
				timeout: 10_000,
			})
			await expect(page.getByRole('button', { name: 'Open Overview' })).toBeVisible()
			await expect(page.getByTestId('threads-unread-dot')).toHaveCount(0)
		})
	})
}
