import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * A browser chat push carries one Reply button (apps/web/public/sw.js). It opens the chat with
 * `?reply=1`, and the page puts the cursor in the box once and drops the param again, so a
 * refresh or Back does not refocus. A click on the push body carries no param and focuses nothing,
 * so a phone keyboard never opens unasked.
 */

for (const viewport of SHIP_GATE_VIEWPORTS) {
	test.describe(`Chat push reply — ${viewport.label}`, () => {
		test.use({ viewport: { width: viewport.width, height: viewport.height } })

		test('?reply=1 puts the cursor in the box and drops the param', async ({ page, account }) => {
			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `Push reply ${Date.now()}`,
				participant_actor_ids: [],
				initial_message: 'A conversation to reply into',
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}?reply=1`)
			const textbox = page.getByRole('textbox').last()
			await expect(textbox).toBeVisible({ timeout: 10_000 })
			await expect(textbox).toBeFocused({ timeout: 20_000 })
			await expect
				.poll(() => new URL(page.url()).searchParams.get('reply'), { timeout: 10_000 })
				.toBeNull()
		})

		test('the chat opens unfocused without the param', async ({ page, account }) => {
			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `Push body ${Date.now()}`,
				participant_actor_ids: [],
				initial_message: 'A conversation opened from the push body',
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const textbox = page.getByRole('textbox').last()
			await expect(textbox).toBeVisible({ timeout: 10_000 })
			await expect(textbox).not.toBeFocused()
		})
	})
}
