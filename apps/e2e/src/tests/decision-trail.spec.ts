import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * Decision trail page and export, behind the decision-trail flag. The list shows who decided, the
 * outcome, linked items by type and id, and the self-reported note. Export shows the exact text
 * first and makes no file until the person confirms.
 *
 * The API is mocked so the surface is deterministic. The mock hands the file out only for the
 * hash of the preview it showed, as the real route does.
 */

const RECORD_A = '11111111-1111-4111-8111-111111111111'
const RECORD_B = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'
const PREVIEW = '# Decision record\n\nrow one\nrow two\n'
const HASH = 'a'.repeat(64)

function row(id: string, over: Record<string, unknown>) {
	return {
		id,
		title: 'Use the short title',
		status: 'decided',
		source: 'card_answer',
		selfReported: false,
		deciderId: null,
		deciderName: 'Sebastian',
		deciderType: 'human',
		outcome: null,
		reviewDate: null,
		colour: null,
		factors: null,
		askedInProtokol: false,
		links: [],
		createdAt: new Date().toISOString(),
		what: null,
		assumptions: null,
		reversalCriteria: null,
		allowedBy: null,
		...over,
	}
}

test.describe('Decision trail', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`lists decisions and exports after a preview @ ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.addInitScript(() => localStorage.setItem('ff:decision-trail', 'on'))

			await page.route('**/api/decision-trail', async (route) => {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						note: 'x',
						total: 2,
						next_cursor: null,
						items: [
							row(RECORD_A, {
								title: 'Hire the contractor',
								source: 'agent_reported',
								selfReported: true,
								deciderName: 'Events Lead',
								deciderType: 'agent',
								status: 'review due',
								links: [{ type: 'task', id: TASK }],
							}),
							row(RECORD_B, {
								title: 'Pick a supplier',
								source: 'protokol',
								selfReported: true,
								status: 'review due',
								askedInProtokol: true,
								colour: 'amber',
							}),
						],
					}),
				})
			})
			const calls: Array<Record<string, unknown>> = []
			await page.route('**/api/decision-trail/export', async (route) => {
				const body = route.request().postDataJSON()
				calls.push(body)
				if (!body.confirm_hash) {
					return route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify({
							preview: PREVIEW,
							filename: 'decision-record.md',
							row_count: 2,
							cut: false,
							confirm_hash: HASH,
						}),
					})
				}
				return route.fulfill({
					status: body.confirm_hash === HASH ? 200 : 409,
					contentType: 'application/json',
					body: JSON.stringify({
						filename: 'decision-record.md',
						mime_type: 'text/markdown; charset=utf-8',
						content: PREVIEW,
						row_count: 2,
					}),
				})
			})

			await page.goto(`/${account.workspaceId}/decision-trail`)

			await expect(page.getByText('not an audit trail')).toBeVisible()
			await expect(page.getByText('Hire the contractor')).toBeVisible()
			await expect(page.getByText('Decided by Events Lead (agent)')).toBeVisible()
			await expect(page.getByText(`task ${TASK.slice(0, 8)}`)).toBeVisible()
			await expect(page.getByText('Asked in Protokol')).toBeVisible()
			await expect(page.getByText('Self-reported').first()).toBeVisible()

			await page.getByRole('button', { name: 'Export' }).click()
			await page.getByRole('button', { name: 'Show preview' }).click()
			await expect(page.getByText('row one')).toBeVisible()
			// Showing the preview made no file: only the preview call went out.
			expect(calls).toHaveLength(1)
			expect(calls[0]?.confirm_hash).toBeUndefined()

			const download = page.waitForEvent('download')
			await page.getByRole('button', { name: 'Make the file' }).click()
			expect((await download).suggestedFilename()).toBe('decision-record.md')
			expect(calls).toHaveLength(2)
			expect(calls[1]?.confirm_hash).toBe(HASH)
		})
	}

	test('the page is empty with the flag off', async ({ page, account }) => {
		await page.addInitScript(() => localStorage.setItem('ff:decision-trail', 'off'))
		await page.goto(`/${account.workspaceId}/decision-trail`)
		await expect(page.getByText('Decision record')).toHaveCount(0)
	})
})
