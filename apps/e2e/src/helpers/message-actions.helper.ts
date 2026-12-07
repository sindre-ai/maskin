import type { Page } from '@playwright/test'

/**
 * Presses one of the actions the toolbar draws over a message (Reply in thread, Edit message).
 * The toolbar shows on hover or focus. Part of it sits above the message, so moving the mouse
 * onto it would leave the message and hide it again: hover the message, then focus the button,
 * which keeps the toolbar up, and click.
 */
export async function pressMessageAction(page: Page, messageText: string, action: string) {
	const message = page
		.getByTestId('thread-messages')
		.locator('[data-message-id]')
		.filter({ hasText: messageText })
		.first()
	await message.hover()
	const button = message.getByRole('button', { name: action }).first()
	await button.focus()
	await button.click()
}

/** Opens the toolbar's More menu on a message and picks one item (Ask again). */
export async function pressMessageMenuItem(page: Page, messageText: string, item: string) {
	const message = page
		.getByTestId('thread-messages')
		.locator('[data-message-id]')
		.filter({ hasText: messageText })
		.first()
	await message.hover()
	const more = message.getByRole('button', { name: 'More' })
	await more.focus()
	await more.click()
	await page.getByRole('menuitem', { name: item }).click()
}
