import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

// A markdown file opens text-first: the first-line heading as the title, one meta line, one row
// for what it is attached to, the text, and a bar at the bottom with "Ask about this file" and
// "Edit and review". The top bar is one File actions button; size and file name live in the
// properties drawer. Like the other markdown specs this needs real file storage, so it runs
// against a local stack.

for (const vp of SHIP_GATE_VIEWPORTS) {
	test(`markdown file opens text-first at ${vp.label}`, async ({ page, account }) => {
		await page.setViewportSize({ width: vp.width, height: vp.height })
		const obj = await account.api.createObject(account.workspaceId, {
			type: 'bet',
			title: 'Read view bet',
			status: 'opportunity',
		})
		const file = await account.api.createFile(account.workspaceId, {
			name: 'brief.md',
			mime_type: 'text/markdown',
			content: '# Brief title\n\nFirst line of the brief.\n\nSecond line.\n',
			encoding: 'utf8',
		})
		await account.api.createRelationship(account.workspaceId, {
			source_type: 'object',
			source_id: obj.id,
			target_type: 'file',
			target_id: file.id,
			type: 'attached',
		})
		await page.goto(`/${account.workspaceId}/files/${file.id}`)

		// The title is the heading, shown once; the file name is not in the page body.
		await expect(page.getByRole('heading', { name: 'Brief title', level: 1 })).toBeVisible()
		await expect(page.getByText('Brief title')).toHaveCount(1)
		await expect(page.getByRole('heading', { name: 'brief.md' })).toHaveCount(0)
		await expect(page.getByText('Tap a line to pin a comment')).toBeVisible()
		await expect(page.getByRole('button', { name: 'First line of the brief.' })).toBeVisible()
		await expect(page.getByRole('link', { name: /Read view bet/ })).toBeVisible()

		// One button in the top bar, and the bar at the bottom.
		await expect(page.getByRole('button', { name: 'File actions' })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Ask about this file' })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Edit and review' })).toBeVisible()

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
		)
		expect(overflow).toBe(false)

		await page.getByRole('button', { name: 'Edit and review' }).click()
		await expect(page.getByTestId('file-read-view')).toHaveCount(0)
	})

	test(`properties drawer opens from the menu and closes with Escape at ${vp.label}`, async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: vp.width, height: vp.height })
		const file = await account.api.createFile(account.workspaceId, {
			name: 'drawer.md',
			mime_type: 'text/markdown',
			content: '# Drawer file\n\nSome text.\n\n- one\n- two\n',
			encoding: 'utf8',
		})
		await page.goto(`/${account.workspaceId}/files/${file.id}`)
		const actions = page.getByRole('button', { name: 'File actions' })

		await actions.click()
		for (const name of [
			'Download',
			'Comments',
			'Properties',
			'Edit tags',
			'Linked items and files',
		]) {
			await expect(page.getByRole('menuitem', { name })).toBeVisible()
		}
		await page.getByRole('menuitem', { name: 'Properties' }).click()

		// Name, type, size, added by and added; focus moves to the close button.
		for (const label of ['name', 'type', 'size', 'added by', 'added']) {
			await expect(page.getByText(label, { exact: true })).toBeVisible()
		}
		await expect(page.getByRole('button', { name: 'Collapse properties' })).toBeFocused()

		await page.keyboard.press('Escape')
		await expect(page.getByRole('button', { name: 'Collapse properties' })).toHaveCount(0)
		await expect(actions).toBeFocused()

		// It is not remembered: closed again on the next visit.
		await page.reload()
		await expect(page.getByRole('button', { name: 'Collapse properties' })).toHaveCount(0)
	})

	test(`an empty file and a missing file show their states at ${vp.label}`, async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: vp.width, height: vp.height })
		const file = await account.api.createFile(account.workspaceId, {
			name: 'empty.md',
			mime_type: 'text/markdown',
			content: '',
			encoding: 'utf8',
		})
		await page.goto(`/${account.workspaceId}/files/${file.id}`)
		await expect(
			page.getByText('This file has no text yet. Choose Edit and review to start writing.'),
		).toBeVisible()
		await expect(page.getByRole('button', { name: 'Edit and review' })).toBeVisible()

		await page.goto(`/${account.workspaceId}/files/00000000-0000-4000-8000-000000000000`)
		await expect(page.getByText('File not found')).toBeVisible()
		await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
	})
}
