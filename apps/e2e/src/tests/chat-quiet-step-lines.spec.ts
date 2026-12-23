import { expect, test } from '../fixtures/auth.fixture'
import { E2E_AGENT_SERVER_SECRET, TestAPI } from '../helpers/api.helper'
import { seedLiveChatSession, toolUseLine, userLine } from '../helpers/chat-log-stream.helper'
import { grantPlanHeadroom } from '../helpers/plan.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * A finished turn is one quiet line (icon, plain summary, chevron) that opens to one sentence
 * per step with the tool's own name at the right, and an answer that carries sources ends with
 * "Sources: names · As of day, time". An answer with none draws no footer.
 *
 * The web E2E stack has no container runtime, so, as in chat-live-log-stream.spec.ts, the session
 * is a real `pending` row presented as `running`; its log lines go through the real ingest
 * endpoint. The turn closes with a `result` line, which makes it a finished turn. Sources are
 * written by an agent, so that test posts as a real agent actor with a `sources` block, exactly as
 * the post tool does.
 */

const resultLine = JSON.stringify({ type: 'result', is_error: false, result: 'It is 21 tasks.' })

for (const vp of SHIP_GATE_VIEWPORTS) {
	test.describe(`Quiet step lines at ${vp.label}`, () => {
		test.use({ viewport: { width: vp.width, height: vp.height } })

		for (const scheme of ['light', 'dark'] as const) {
			test(`a finished turn is one line that opens to plain steps, ${scheme}`, async ({
				page,
				account,
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: scheme })
				const title = `E2E quiet steps ${Date.now()}`
				const live = await seedLiveChatSession(page, account, title)
				await account.api.postSessionLogs(
					live.sessionId,
					[
						{ stream: 'stdout', content: userLine(live.triggerMessageId) },
						{ stream: 'stdout', content: toolUseLine('list_objects') },
						{ stream: 'stdout', content: toolUseLine('Read') },
						{ stream: 'stdout', content: resultLine },
					],
					E2E_AGENT_SERVER_SECRET,
				)

				await page.goto(`/${account.workspaceId}/chats/${live.conversationId}`)
				await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 10_000 })

				const line = page.getByTestId('message-activity-done')
				await expect(line).toBeVisible({ timeout: 10_000 })
				await expect(line).toContainText('Looked something up, read a file')
				const toggle = line.getByRole('button', { name: /^Toggle .* steps$/ })
				await expect(toggle).toHaveAttribute('aria-expanded', 'false')
				// Closed, no step is listed.
				await expect(page.getByRole('list', { name: 'Steps' })).toHaveCount(0)
				await testInfo.attach(`closed-${scheme}-${vp.width}`, {
					body: await page.screenshot(),
					contentType: 'image/png',
				})

				await toggle.click()
				await expect(toggle).toHaveAttribute('aria-expanded', 'true')
				const steps = page.getByRole('list', { name: 'Steps' })
				await expect(steps).toContainText('Looked things up')
				await expect(steps).toContainText('list_objects')
				await expect(steps).toContainText('Read a file')
				await expect(steps).not.toContainText('mcp__')
				await testInfo.attach(`open-${scheme}-${vp.width}`, {
					body: await page.screenshot(),
					contentType: 'image/png',
				})

				// Closing it again hides the list.
				await toggle.click()
				await expect(page.getByRole('list', { name: 'Steps' })).toHaveCount(0)
			})
		}

		test('an answer with sources ends with the footer, and one without has none', async ({
			page,
			account,
		}, testInfo) => {
			await grantPlanHeadroom(account.apiKey, account.workspaceId)
			const agent = await account.api.createAgentActor(`E2E Sources Agent ${Date.now()}`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			const title = `E2E sources footer ${Date.now()}`
			const conversation = await account.api.createConversation(account.workspaceId, {
				title,
				participant_actor_ids: [agent.id],
			})
			const asAgent = new TestAPI(agent.api_key)
			await asAgent.postConversationMessage(conversation.id, account.workspaceId, {
				content: 'There are 14 bets.',
			})
			await asAgent.postConversationMessage(conversation.id, account.workspaceId, {
				content: 'There are 21 tasks done in the last 7 days.',
				metadata: {
					sources: {
						version: 1,
						items: [
							{ name: 'Tasks list, done in the last 7 days', as_of: '2026-12-05T20:16:00+01:00' },
						],
					},
				},
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 10_000 })
			await expect(page.getByText('There are 14 bets.')).toBeVisible({ timeout: 10_000 })
			// Only the answer that named its sources has a footer.
			const footer = page.getByTestId('answer-sources')
			await expect(footer).toHaveCount(1)
			await expect(footer).toBeVisible()
			await expect(footer).toContainText('Sources: Tasks list, done in the last 7 days · As of')
			await testInfo.attach(`sources-${vp.width}`, {
				body: await page.screenshot(),
				contentType: 'image/png',
			})
		})
	})
}
