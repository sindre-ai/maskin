import { expect, test } from '../fixtures/auth.fixture'
import type { TestAPI } from '../helpers/api.helper'

/**
 * Regression pin for touch-device Enter in the chat composer.
 *
 * The composer sends on a bare Enter and inserts a newline on Shift+Enter. A
 * touch device's soft keyboard has no Shift key, so plain Enter is the only
 * Enter a phone or tablet user can type: it could never produce a newline and
 * always sent the message. The first fix gated on `useIsMobile()` (width under
 * 768), which missed a phone in landscape and would have taken Enter-to-send
 * away from an iPad at 810 wide.
 *
 * The gate is now the primary pointer, not the width: `(pointer: coarse)` means
 * touch, so Enter inserts a newline and the visible Send button sends. A fine
 * pointer (mouse or trackpad) keeps Enter-to-send at any width.
 *
 * The touch cases run in a real touch context (`hasTouch` + `isMobile`) at the
 * iPad widths that broke the width check. The send case runs with a fine
 * pointer at 1024 — a width the old check called desktop, so it also pins that
 * the pointer decides, not the width.
 */

async function setUpConversation(api: TestAPI, workspaceId: string) {
	const agent = await api.createAgentActor(`E2E Mobile Enter Agent ${Date.now()}`)
	await api.addWorkspaceMember(workspaceId, agent.id)

	const conversation = await api.createConversation(workspaceId, {
		title: 'E2E mobile enter',
		participant_actor_ids: [agent.id],
	})

	return { conversation }
}

const TEXT = 'first line of a mobile message'

test.describe('Enter on a touch-primary device inserts a newline', () => {
	test.use({ hasTouch: true, isMobile: true })

	for (const width of [768, 810]) {
		test(`Enter inserts a newline at ${width} wide`, async ({ page, account }) => {
			await page.setViewportSize({ width, height: 1024 })
			const { conversation } = await setUpConversation(account.api, account.workspaceId)

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			await expect(page.getByRole('heading', { name: 'E2E mobile enter' })).toBeVisible({
				timeout: 10_000,
			})

			const composer = page.getByLabel('Message this conversation')
			await expect(composer).toBeVisible()
			await composer.fill(TEXT)
			await expect(composer).toHaveText(TEXT)

			await composer.press('Enter')

			// The newline is inserted and the message is NOT sent: a send would
			// have cleared the composer, so retaining the text is the proof.
			// Asserting the line break too pins that the keypress reached the
			// input rather than being swallowed.
			await expect(composer).toHaveText(TEXT)
			await expect(composer.locator('div, br')).not.toHaveCount(0)

			// The send affordance still works on touch — the fix changes which
			// gesture sends, not whether sending is possible.
			await page.getByRole('button', { name: 'Send message' }).click()
			await expect(composer).toHaveText('')
		})
	}
})

test.describe('Enter with a fine pointer sends', () => {
	test.use({ hasTouch: false, isMobile: false })

	test('Enter sends at 1024 wide', async ({ page, account }) => {
		await page.setViewportSize({ width: 1024, height: 768 })
		const { conversation } = await setUpConversation(account.api, account.workspaceId)

		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		await expect(page.getByRole('heading', { name: 'E2E mobile enter' })).toBeVisible({
			timeout: 10_000,
		})

		const composer = page.getByLabel('Message this conversation')
		await expect(composer).toBeVisible()
		await composer.fill(TEXT)
		await expect(composer).toHaveText(TEXT)

		await composer.press('Enter')

		// Enter-to-send: the composer clears.
		await expect(composer).toHaveText('')
	})
})
