import type { Locator, Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { TestAPI } from '../helpers/api.helper'
import { VIEWPORTS } from '../helpers/viewports'

/**
 * A draft in chat is cut at about 12 lines, and its button reads Read full draft to approve: the
 * first tap opens the full text and approves nothing, then it reads Approve draft. A draft that
 * fits has no gate. After the click the card reads Approved, waiting for send,
 * and Sent once the send is recorded. Real API for the objects; only the Sent state is faked, by
 * answering the object read with a recorded send, because no send tool runs in this stack.
 */

const WIDTHS = [VIEWPORTS.mobile, VIEWPORTS.tabletLandscape, VIEWPORTS.desktop]

const LONG_LINES = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the long draft.`)
// Paragraphs, so each source line is its own line on screen.
const LONG_DRAFT = LONG_LINES.join('\n\n')
const SHORT_DRAFT = 'Hej Merethe, tak for forbindelsen.\n\nHvad arbejder I med lige nu?'

async function assertNoHorizontalOverflow(page: Page, label: string) {
	await page.waitForTimeout(200)
	const { scrollWidth, innerWidth } = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		innerWidth: window.innerWidth,
	}))
	expect(scrollWidth, `${label}: page overflows horizontally`).toBeLessThanOrEqual(innerWidth + 1)
}

/** True when nothing inside the card scrolls on its own. */
async function hasNoInnerScroll(card: Locator) {
	return card.evaluate((root) =>
		[...root.querySelectorAll('*')].every((el) => {
			const { overflowY } = getComputedStyle(el)
			return overflowY !== 'auto' && overflowY !== 'scroll'
		}),
	)
}

async function createDraft(
	account: { api: TestAPI; workspaceId: string },
	title: string,
	content: string,
) {
	return account.api.createObject(account.workspaceId, {
		type: 'task',
		title,
		status: 'todo',
		content,
		metadata: { kind: 'linkedin_message', to: 'Merethe Aas' },
	})
}

async function chatWithAgentMessage(
	account: { api: TestAPI; workspaceId: string },
	content: (workspaceId: string) => string,
) {
	// Posted by a second agent actor: only the non-own branch of MessageBubble renders cards.
	const agent = await account.api.createAgentActor(`Draft Clamp QA ${Date.now()}`)
	await account.api.addWorkspaceMember(account.workspaceId, agent.id)
	const conversation = await account.api.createConversation(account.workspaceId, {
		title: 'E2E draft clamp',
		participant_actor_ids: [agent.id],
		initial_message: 'Opening the thread',
	})
	await new TestAPI(agent.api_key).postConversationMessage(conversation.id, account.workspaceId, {
		content: content(account.workspaceId),
	})
	return conversation
}

test.describe('Chat — a long draft is clamped and gated', () => {
	for (const vp of WIDTHS) {
		test(`a draft over 12 lines is approved only on the second tap @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const draft = await createDraft(account, 'Long note to Merethe', LONG_DRAFT)
			const conversation = await chatWithAgentMessage(
				account,
				(ws) => `Here is the [draft](/${ws}/objects/${draft.id}).`,
			)

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			await expect(thread).toBeVisible({ timeout: 10_000 })

			const approve = thread.getByRole('button', { name: 'Approve draft' })
			const read = thread.getByRole('button', { name: 'Read full draft to approve' })
			await expect(read).toBeEnabled()
			await expect(approve).toHaveCount(0)
			await expect(thread.getByText('Line 1 of the long draft.')).toBeVisible()
			// Cut off inside the box: the text is taller than the box it shows, and nothing scrolls.
			const card = thread.locator('[data-linked-card]')
			const readBox = card.locator('[data-draft-box="read-only"]')
			const readText = readBox.locator('> div').first()
			await expect(readBox.locator('[data-draft-box-fade]')).toHaveCount(1)
			const cut = await readText.evaluate((el) => ({
				full: el.scrollHeight,
				shown: el.clientHeight,
			}))
			expect(cut.full).toBeGreaterThan(cut.shown + 1)
			expect(await hasNoInnerScroll(card)).toBe(true)
			const readStyle = await readBox.evaluate((el) => {
				const s = getComputedStyle(el)
				return { width: el.getBoundingClientRect().width, font: s.fontSize, line: s.lineHeight }
			})

			// The first tap opens the full text and approves nothing. The text box looks the same:
			// same width, font and line height, only taller.
			await read.click()
			await expect(thread.getByText(/Approved, waiting for send|Sending…/)).toHaveCount(0)
			const editBox = card.getByRole('textbox', { name: 'Edit the text' })
			await expect(editBox).toHaveValue(/Line 30 of the long draft\./)
			const editStyle = await editBox.evaluate((el) => {
				const s = getComputedStyle(el)
				return { width: el.getBoundingClientRect().width, font: s.fontSize, line: s.lineHeight }
			})
			expect(editStyle).toEqual(readStyle)
			expect(await hasNoInnerScroll(card)).toBe(true)
			await expect(approve).toBeEnabled()
			await expect(read).toHaveCount(0)

			// Folding the text asks for the full read again.
			await thread.getByRole('button', { name: 'Show less' }).click()
			await expect(read).toBeEnabled()
			await thread.getByRole('button', { name: 'Show all' }).click()

			await approve.click()
			await expect(thread.getByText(/Approved, waiting for send|Sending…/)).toBeVisible()
			await expect(thread.getByRole('button', { name: 'Approve draft' })).toHaveCount(0)

			await assertNoHorizontalOverflow(page, vp.label)
		})

		test(`a card settles on one button and never flips between two @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const long = await createDraft(account, 'Long flicker note', LONG_DRAFT)
			const short = await createDraft(account, 'Short flicker note', SHORT_DRAFT)
			const conversation = await chatWithAgentMessage(
				account,
				(ws) =>
					`Long: [long](/${ws}/objects/${long.id})\n\nShort: [short](/${ws}/objects/${short.id})`,
			)

			// Record every button label that ever appears in the thread, from before the cards mount.
			await page.addInitScript(() => {
				const seen = new Set<string>()
				;(window as unknown as { __labels: Set<string> }).__labels = seen
				const scan = () => {
					for (const card of document.querySelectorAll('[data-linked-card]')) {
						const which = (card.textContent ?? '').includes('Line 1 of') ? 'long' : 'short'
						for (const b of card.querySelectorAll('button')) {
							const label = (b.textContent ?? '').trim()
							if (label) seen.add(`${which}: ${label}`)
						}
					}
				}
				new MutationObserver(scan).observe(document, {
					subtree: true,
					childList: true,
					characterData: true,
				})
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			await expect(thread.locator('[data-linked-card]')).toHaveCount(2, { timeout: 10_000 })
			await expect(thread.getByRole('button', { name: 'Read full draft to approve' })).toBeEnabled()
			await expect(thread.getByRole('button', { name: 'Approve draft' })).toHaveCount(1)
			await page.waitForTimeout(1500) // a render loop would still be flipping here

			const labels = await page.evaluate(() =>
				[...(window as unknown as { __labels: Set<string> }).__labels].sort(),
			)
			// The long card never showed Approve draft, and the short card never showed the gate.
			expect(labels).not.toContain('long: Approve draft')
			expect(labels).not.toContain('short: Read full draft to approve')
			await expect(thread.getByRole('button', { name: 'Read full draft to approve' })).toHaveCount(
				1,
			)
			const longCard = thread.locator('[data-linked-card]').filter({ hasText: 'Line 1 of' })
			await expect(longCard.getByRole('button', { name: 'Approve draft' })).toHaveCount(0)
			await assertNoHorizontalOverflow(page, vp.label)
		})

		test(`a draft of 12 lines or fewer is approvable at once @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const draft = await createDraft(account, 'Short note to Merethe', SHORT_DRAFT)
			const conversation = await chatWithAgentMessage(
				account,
				(ws) => `Here is the [draft](/${ws}/objects/${draft.id}).`,
			)

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			await expect(thread).toBeVisible({ timeout: 10_000 })

			await expect(thread.getByRole('button', { name: 'Approve draft' })).toBeEnabled()
			await expect(thread.getByRole('button', { name: 'Show all' })).toHaveCount(0)
			await expect(thread.getByRole('button', { name: 'Read full draft to approve' })).toHaveCount(
				0,
			)

			await thread.getByRole('button', { name: 'Approve draft' }).click()
			await expect(thread.getByText(/Approved, waiting for send|Sending…/)).toBeVisible()
			await assertNoHorizontalOverflow(page, vp.label)
		})

		test(`three drafts in one message each get their own Approve draft @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const titles = ['First note', 'Second note', 'Third note']
			const drafts = []
			for (const title of titles) {
				drafts.push(await createDraft(account, title, SHORT_DRAFT))
			}
			const conversation = await chatWithAgentMessage(account, (ws) =>
				drafts.map((d, i) => `Draft ${i + 1}: [${titles[i]}](/${ws}/objects/${d.id})`).join('\n\n'),
			)

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			await expect(thread).toBeVisible({ timeout: 10_000 })

			await expect(thread.locator('[data-linked-card]')).toHaveCount(3)
			await expect(thread.getByRole('button', { name: 'Approve draft' })).toHaveCount(3)
			await assertNoHorizontalOverflow(page, vp.label)
		})

		test(`a draft whose send is recorded reads Sent @ ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const draft = await createDraft(account, 'Sent note to Merethe', SHORT_DRAFT)
			const conversation = await chatWithAgentMessage(
				account,
				(ws) => `Here is the [draft](/${ws}/objects/${draft.id}).`,
			)
			await page.route(`**/api/objects/${draft.id}`, async (route) => {
				if (route.request().method() !== 'GET') return route.continue()
				const response = await route.fetch()
				const json = await response.json()
				if (json.preview) json.preview.delivery = { state: 'sent', at: null }
				return route.fulfill({ response, json })
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			await expect(thread).toBeVisible({ timeout: 10_000 })

			// The folded row's Sent chip and the card's Sent status line both read Sent.
			await expect(thread.getByText('Sent', { exact: true }).first()).toBeVisible()
			await expect(thread.getByRole('button', { name: 'Approve draft' })).toHaveCount(0)
			await assertNoHorizontalOverflow(page, vp.label)
		})
	}
})
