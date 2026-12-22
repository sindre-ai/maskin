import { expect, test } from '../fixtures/auth.fixture'
import type { TestAPI } from '../helpers/api.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

// A 1x1 PNG. The server only needs valid bytes; the card draws whatever it is given.
const PNG_1X1_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAarVyFEAAAAASUVORK5CYII='

interface Account {
	workspaceId: string
	api: TestAPI
}

async function seedPost(
	account: Account,
	input: { title: string; content: string; metadata: Record<string, unknown>; images: number },
) {
	const post = await account.api.createObject(account.workspaceId, {
		type: 'task',
		title: input.title,
		content: input.content,
		status: 'todo',
		metadata: input.metadata,
	})
	for (let i = 0; i < input.images; i++) {
		const file = await account.api.createFile(account.workspaceId, {
			name: `slide-${i + 1}.png`,
			mime_type: 'image/png',
			content: PNG_1X1_BASE64,
			encoding: 'base64',
		})
		await account.api.createRelationship(account.workspaceId, {
			source_type: 'object',
			source_id: post.id,
			target_type: 'file',
			target_id: file.id,
			type: 'attached',
		})
	}
	return post
}

test.describe('Social post preview', () => {
	// createFile needs S3/SeaweedFS, which the verify-e2e CI job does not provision.
	test.skip(!!process.env.CI, 'S3/SeaweedFS not available in CI')

	for (const viewport of SHIP_GATE_VIEWPORTS) {
		test.describe(viewport.label, () => {
			test.use({ viewport: { width: viewport.width, height: viewport.height } })

			test('a LinkedIn carousel shows as a post card with every slide and a counter', async ({
				page,
				account,
			}) => {
				const post = await seedPost(account, {
					title: 'Carousel post',
					content: 'Seven things we learned.',
					metadata: {
						content_type: 'linkedin_post',
						account: 'sebk_personal',
						author: 'Maskin Team',
						headline: 'Digital employees',
					},
					images: 3,
				})
				await page.goto(`/${account.workspaceId}/objects/${post.id}`)

				const card = page.getByRole('article', { name: 'LinkedIn post preview' })
				await expect(card).toBeVisible({ timeout: 15000 })
				await expect(card.getByText('Maskin Team')).toBeVisible()
				// The provider id is a detail line, never the name on the author row.
				await expect(card.getByText('sebk_personal')).toHaveCount(0)
				await expect(card.getByText('Seven things we learned.')).toBeVisible()
				await expect(card.getByRole('img')).toHaveCount(3, { timeout: 15000 })
				await expect(card.getByText('1 / 3')).toBeVisible()
				for (const label of ['Like', 'Comment', 'Repost', 'Send']) {
					await expect(card.getByText(label, { exact: true })).toBeVisible()
				}
				// Arrows page the carousel on a desktop; on a phone the row is swiped.
				const next = card.getByRole('button', { name: 'Next slide' })
				if (viewport.width >= 768) {
					await next.click()
					await expect(card.getByText('2 / 3')).toBeVisible()
				} else {
					await expect(next).toBeHidden()
				}
			})

			test('an Instagram post with one image shows the picture before the caption', async ({
				page,
				account,
			}) => {
				const post = await seedPost(account, {
					title: 'Instagram post',
					content: 'A caption for the picture.',
					metadata: { content_type: 'instagram_post', account: 'maskin' },
					images: 1,
				})
				await page.goto(`/${account.workspaceId}/objects/${post.id}`)

				const card = page.getByRole('article', { name: 'Instagram post preview' })
				await expect(card).toBeVisible({ timeout: 15000 })
				const image = card.getByRole('img')
				await expect(image).toBeVisible({ timeout: 15000 })
				await expect(card.getByText(/ \/ /)).toHaveCount(0)
				const imageBox = await image.boundingBox()
				const captionBox = await card.getByText('A caption for the picture.').boundingBox()
				expect(imageBox && captionBox && imageBox.y < captionBox.y).toBe(true)
			})

			test('a Facebook post warns that bold marks are published as typed', async ({
				page,
				account,
			}) => {
				const post = await seedPost(account, {
					title: 'Facebook post',
					content: 'We shipped **a thing** today.',
					metadata: { content_type: 'facebook_post' },
					images: 0,
				})
				await page.goto(`/${account.workspaceId}/objects/${post.id}`)

				const card = page.getByRole('article', { name: 'Facebook post preview' })
				await expect(card).toBeVisible({ timeout: 15000 })
				await expect(card.getByText('We shipped **a thing** today.')).toBeVisible()
				await expect(card.getByText('Share', { exact: true })).toBeVisible()
				await expect(
					page.getByRole('alert').filter({ hasText: 'not formatting on Facebook' }),
				).toBeVisible()
			})
		})
	}
})
