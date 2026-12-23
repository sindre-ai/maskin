import { expect, test } from '../fixtures/auth.fixture'
import type { TestAPI } from '../helpers/api.helper'

/**
 * The chat message box with formatting. Typing markdown or using the shortcuts formats the text, a
 * tag stays a chip, Enter sends, and what reaches the server is the markdown.
 */

async function setUpConversation(api: TestAPI, workspaceId: string) {
	const agent = await api.createAgentActor(`E2E Rich Agent ${Date.now()}`)
	await api.addWorkspaceMember(workspaceId, agent.id)
	const conversation = await api.createConversation(workspaceId, {
		title: 'E2E rich composer',
		participant_actor_ids: [agent.id],
	})
	return { conversation, agent }
}

async function lastSent(api: TestAPI, conversationId: string, workspaceId: string) {
	const { messages } = await api.listConversationMessages(conversationId, workspaceId)
	return messages[0]
}

test.describe('Chat message box with formatting', () => {
	test('formats with markdown typing and shortcuts, then sends markdown', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await box.click()

		await page.keyboard.type('plain ')
		await page.keyboard.press('ControlOrMeta+b')
		await page.keyboard.type('bold')
		await page.keyboard.press('ControlOrMeta+b')
		await page.keyboard.type(' and ')
		await page.keyboard.press('ControlOrMeta+i')
		await page.keyboard.type('italic')
		await page.keyboard.press('ControlOrMeta+i')
		await page.keyboard.type(' and `code` ')
		await expect(box.locator('strong')).toHaveText('bold')
		await expect(box.locator('em')).toHaveText('italic')
		await expect(box.locator('code')).toHaveText('code')
		await page.screenshot({ path: 'test-results/rich-composer-formatted.png' })

		await box.press('Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('**bold**')
		const sent = await lastSent(account.api, conversation.id, account.workspaceId)
		expect(sent?.content).toContain('*italic*')
		expect(sent?.content).toContain('`code`')
		// The box is empty again after the send.
		await expect(box).toHaveText('')
	})

	test('lists and quotes: Enter continues the list, the last Enter sends', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()

		await page.keyboard.type('- one')
		await page.keyboard.press('Enter')
		await page.keyboard.type('two')
		await expect(box.locator('ul > li')).toHaveCount(2)
		// Nothing was sent by the Enter inside the list.
		expect(
			(await account.api.listConversationMessages(conversation.id, account.workspaceId)).messages,
		).toHaveLength(0)
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toMatch(/- one\n- two/)

		await box.click()
		await page.keyboard.type('> quoted')
		await expect(box.locator('blockquote')).toHaveCount(1)
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('> quoted')
	})

	test('Shift+Enter makes a new line and Enter sends it as one message', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.keyboard.type('line one')
		await page.keyboard.press('Shift+Enter')
		await page.keyboard.type('line two')
		await page.keyboard.press('Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('line one\nline two')
	})

	test('a tag is a chip in the sentence and its id is sent', async ({ page, account }) => {
		const { conversation, agent } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.keyboard.type('hey @E2E')
		const option = page.getByRole('option', { name: /E2E Rich Agent/ }).first()
		await expect(option).toBeVisible({ timeout: 10_000 })
		await option.click()
		await expect(box.locator('[data-composer-tag]')).toHaveCount(1)
		await page.keyboard.type('please look')
		await page.screenshot({ path: 'test-results/rich-composer-tag.png' })
		await box.press('Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('@E2E Rich Agent')
		const sent = await lastSent(account.api, conversation.id, account.workspaceId)
		expect(JSON.stringify(sent?.metadata ?? {})).toContain(agent.id)
	})

	test('a table copied from a sheet arrives as a markdown table', async ({ page, account }) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await box.evaluate((el) => {
			const data = new DataTransfer()
			data.setData(
				'text/html',
				'<table><tbody><tr><td>Name</td><td>Qty</td></tr><tr><td>Apples</td><td>3</td></tr></tbody></table>',
			)
			data.setData('text/plain', 'Name\tQty\nApples\t3')
			el.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
			)
		})
		await expect(box.locator('table')).toHaveCount(1)
		await page.screenshot({ path: 'test-results/rich-composer-table.png' })
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('| Name | Qty |')
		const sent = await lastSent(account.api, conversation.id, account.workspaceId)
		expect(sent?.content).toContain('| --- | --- |')
		expect(sent?.content).toContain('| Apples | 3 |')
	})

	test('a draft with formatting and a tag comes back after a reload', async ({ page, account }) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.keyboard.press('ControlOrMeta+b')
		await page.keyboard.type('keep me')
		await page.keyboard.press('ControlOrMeta+b')
		await page.keyboard.type(' @E2E')
		await page
			.getByRole('option', { name: /E2E Rich Agent/ })
			.first()
			.click()
		await page.reload()
		const restored = page.getByLabel('Message this conversation')
		await expect(restored.locator('strong')).toHaveText('keep me', { timeout: 15_000 })
		await expect(restored.locator('[data-composer-tag]')).toHaveCount(1)
	})

	test('on a phone Enter inserts a new line and the send button sends', async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: 375, height: 700 })
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await box.click()
		await page.keyboard.type('first')
		await page.keyboard.press('Enter')
		await page.keyboard.type('second')
		expect(
			(await account.api.listConversationMessages(conversation.id, account.workspaceId)).messages,
		).toHaveLength(0)
		await page.screenshot({ path: 'test-results/rich-composer-mobile.png' })
		await page.getByRole('button', { name: 'Send message' }).click()
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('second')
	})

	test('markdown as you type: stars, a dash and a number format live', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.keyboard.type('**word** and *soft* ')
		await expect(box.locator('strong')).toHaveText('word')
		await expect(box.locator('em')).toHaveText('soft')
		await page.keyboard.press('Shift+Enter')
		await page.keyboard.press('Shift+Enter')
		await page.keyboard.type('- bullet')
		await expect(box.locator('ul > li')).toHaveCount(1)
		await page.keyboard.press('Enter')
		await page.keyboard.press('Enter')
		await page.keyboard.type('1. first')
		await expect(box.locator('ol > li')).toHaveCount(1)
		await page.screenshot({ path: 'test-results/rich-composer-typing.png' })
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('**word**')
		const sent = await lastSent(account.api, conversation.id, account.workspaceId)
		expect(sent?.content).toContain('*soft*')
		expect(sent?.content).toMatch(/^- bullet/m)
		expect(sent?.content).toMatch(/^1\. first/m)
	})

	test('pasting a link over selected text makes the text the link', async ({ page, account }) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.keyboard.type('this is a Link')
		await page.keyboard.press('Shift+ControlOrMeta+ArrowLeft')
		await box.evaluate((el) => {
			const data = new DataTransfer()
			data.setData('text/plain', 'https://example.com/docs')
			el.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
			)
		})
		await expect(box.locator('a')).toHaveText('Link')
		await expect(box.locator('a')).toHaveAttribute('href', 'https://example.com/docs')
		await page.screenshot({ path: 'test-results/rich-composer-paste-link.png' })
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('this is a [Link](https://example.com/docs)')
	})

	test('pasting a link with nothing selected stays as it is', async ({ page, account }) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.keyboard.type('see ')
		await box.evaluate((el) => {
			const data = new DataTransfer()
			data.setData('text/plain', 'https://example.com/docs')
			el.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
			)
		})
		await expect(box).toContainText('https://example.com/docs')
	})

	test('a pasted link shows as a link without angle brackets once sent', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await box.evaluate((el) => {
			const data = new DataTransfer()
			data.setData('text/plain', 'https://example.com/docs')
			el.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
			)
		})
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toContain('https://example.com/docs')
		// The sent message, not the box: until the send settles the box still holds the pasted link.
		// An address sent on its own line is a link card, so the link is found by its address.
		const link = page
			.getByTestId('thread-messages')
			.locator('a[href="https://example.com/docs"]')
			.first()
		await expect(link).toBeVisible()
		await expect(link).toHaveAttribute('href', 'https://example.com/docs')
		await expect(page.getByText('<https://example.com/docs>')).toHaveCount(0)
		await page.screenshot({ path: 'test-results/rich-composer-sent-link.png' })
	})

	test('Show formatting opens a row of buttons that act on the selection', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		// Hidden until asked for.
		await expect(page.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0)
		await page.getByRole('button', { name: 'Attach file' }).click()
		await page.getByRole('menuitem', { name: 'Show formatting' }).click()
		const bar = page.getByRole('toolbar', { name: 'Formatting' })
		await expect(bar).toBeVisible()
		for (const name of [
			'Bold',
			'Italic',
			'Strikethrough',
			'Link',
			'Bulleted list',
			'Numbered list',
			'Quote',
			'Inline code',
			'Code block',
		]) {
			await expect(bar.getByRole('button', { name })).toBeVisible()
		}

		await box.click()
		await page.keyboard.type('make bold')
		await page.keyboard.press('Shift+ControlOrMeta+ArrowLeft')
		await bar.getByRole('button', { name: 'Bold' }).click()
		await expect(box.locator('strong')).toHaveText('bold')
		await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true')
		await page.screenshot({ path: 'test-results/rich-composer-format-row.png' })
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('make **bold**')

		// The choice is remembered for this person: the row is open after a reload.
		await page.reload()
		await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible({
			timeout: 15_000,
		})
		await page.getByRole('button', { name: 'Attach file' }).click()
		await expect(page.getByRole('menuitem', { name: 'Hide formatting' })).toBeVisible()
	})

	test('the Link button wraps the selection in the address typed', async ({ page, account }) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await box.click()
		await page.getByRole('button', { name: 'Attach file' }).click()
		await page.getByRole('menuitem', { name: 'Show formatting' }).click()
		await box.click()
		await page.keyboard.type('read the docs')
		await page.keyboard.press('Shift+ControlOrMeta+ArrowLeft')
		await page
			.getByRole('toolbar', { name: 'Formatting' })
			.getByRole('button', { name: 'Link' })
			.click()
		await page.getByLabel('Link address').fill('example.com/docs')
		await page.getByRole('button', { name: 'Apply' }).click()
		await expect(box.locator('a')).toHaveAttribute('href', 'https://example.com/docs')
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('read the [docs](https://example.com/docs)')
	})

	test('the format row works at phone width', async ({ page, account }) => {
		await page.setViewportSize({ width: 375, height: 700 })
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await page.getByRole('button', { name: 'Attach file' }).click()
		await page.getByRole('menuitem', { name: 'Show formatting' }).click()
		const bar = page.getByRole('toolbar', { name: 'Formatting' })
		await expect(bar).toBeVisible()
		await box.click()
		await page.keyboard.type('tap bold')
		await page.keyboard.press('Shift+ControlOrMeta+ArrowLeft')
		await bar.getByRole('button', { name: 'Bold' }).click()
		await expect(box.locator('strong')).toHaveText('bold')
		await page.screenshot({ path: 'test-results/rich-composer-format-row-mobile.png' })
		await page.getByRole('button', { name: 'Send message' }).click()
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('tap **bold**')
	})

	test('typing a colon and two letters lists emoji; Enter picks one instead of sending', async ({
		page,
		account,
	}) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await box.click()
		await page.keyboard.type('nice :s')
		await expect(page.getByRole('dialog', { name: 'Insert emoji' })).toHaveCount(0)
		await page.keyboard.type('mi')
		const list = page.getByRole('dialog', { name: 'Insert emoji' })
		await expect(list).toBeVisible()
		await expect(list.getByRole('option').first()).toHaveAttribute('aria-selected', 'true')
		await page.screenshot({ path: 'test-results/emoji-picker-desktop.png' })
		await page.keyboard.press('ArrowDown')
		await page.keyboard.press('Enter')
		await expect(list).toHaveCount(0)
		await expect(box).toContainText('nice 😃')
		// The Enter only picked: nothing was sent.
		expect(await lastSent(account.api, conversation.id, account.workspaceId)).toBeUndefined()
		await page.keyboard.press('Enter')
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('nice 😃')
	})

	test('a click picks an emoji and Escape keeps the typed text', async ({ page, account }) => {
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await box.click()
		await page.keyboard.type(':rocket')
		const list = page.getByRole('dialog', { name: 'Insert emoji' })
		await expect(list).toBeVisible()
		await page.keyboard.press('Escape')
		await expect(list).toHaveCount(0)
		await expect(box).toContainText(':rocket')
		await page.keyboard.press('Backspace')
		await page.keyboard.type('t')
		await page.keyboard.press('Backspace')
		await page.keyboard.type('t')
		await expect(list).toHaveCount(0)
		await page.keyboard.press('Control+a')
		await page.keyboard.press('Backspace')
		await page.keyboard.type(':party')
		await list.getByRole('option', { name: 'partying face' }).click()
		await expect(box).toContainText('🥳')
	})

	test('the emoji list works at phone width', async ({ page, account }) => {
		await page.setViewportSize({ width: 375, height: 700 })
		const { conversation } = await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
		const box = page.getByLabel('Message this conversation')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await box.click()
		await page.keyboard.type(':hea')
		const sheet = page.getByRole('dialog', { name: 'Insert emoji' })
		await expect(sheet).toBeVisible()
		const frame = await sheet.boundingBox()
		expect(frame?.x).toBeGreaterThanOrEqual(0)
		expect((frame?.x ?? 0) + (frame?.width ?? 0)).toBeLessThanOrEqual(375)
		// The sheet sits above the line being typed, not over it.
		const typed = await box.boundingBox()
		expect((frame?.y ?? 0) + (frame?.height ?? 0)).toBeLessThanOrEqual(typed?.y ?? 0)
		await page.screenshot({ path: 'test-results/emoji-picker-mobile.png' })
		await sheet.getByRole('option', { name: 'heart', exact: true }).click()
		await expect(box).toContainText('❤️')
		await page.getByRole('button', { name: 'Send message' }).click()
		await expect
			.poll(
				async () => (await lastSent(account.api, conversation.id, account.workspaceId))?.content,
				// A send is held for 5 seconds behind the Undo bar before it reaches the server.
				{ timeout: 15_000 },
			)
			.toBe('❤️')
	})

	test('the new-chat page has the same box', async ({ page, account }) => {
		await setUpConversation(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats/new`)
		const box = page.getByLabel('First message')
		await expect(box).toBeVisible({ timeout: 15_000 })
		await box.click()
		await page.keyboard.press('ControlOrMeta+b')
		await page.keyboard.type('hello')
		await expect(box.locator('strong')).toHaveText('hello')
		await page.screenshot({ path: 'test-results/rich-composer-new-chat.png' })
	})
})
