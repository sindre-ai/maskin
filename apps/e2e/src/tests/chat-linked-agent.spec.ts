import type { Page, TestInfo } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { TestAPI } from '../helpers/api.helper'
import { SHIP_GATE_VIEWPORTS, VIEWPORTS } from '../helpers/viewports'

// The picture goes into the HTML report as an attachment (apps/e2e/playwright-report, uploaded by
// CI as the playwright-report-N artifact), because test-results/ is not uploaded.
async function picture(page: Page, testInfo: TestInfo, name: string) {
	// Colours ease over 180ms; let them settle before the picture.
	await page.waitForTimeout(400)
	await testInfo.attach(name, {
		body: await page.screenshot({ path: `test-results/${name}.png` }),
		contentType: 'image/png',
	})
}

test.describe('Chat — a linked agent draws like an object and a loop', () => {
	for (const vp of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
		test(`one message mixes an object, an agent and a loop as card, chip and preview at ${vp.width}px`, async ({
			page,
			account,
		}, testInfo) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const ws = account.workspaceId
			const agentName = `Unfurl QA Agent ${Date.now()}`
			const agent = await account.api.createAgentActor(agentName)
			await account.api.addWorkspaceMember(ws, agent.id)
			const task = await account.api.createObject(ws, {
				type: 'task',
				title: 'Write the weekly digest',
				status: 'todo',
				driver: agent.id,
			})
			const loop = await account.api.createObject(ws, {
				type: 'loop',
				title: 'Customer feedback',
				status: 'pilot',
				content: 'Every customer who gives feedback hears back within 30 days',
			})
			// The E2E stack has no container runtime, so a running session cannot exist. A pending one
			// reads queued, which is Idle, so the seeded row is presented as running with a route mock
			// (the same way chat-live-log-stream.spec.ts does it).
			const session = await account.api.createSession(ws, {
				actor_id: agent.id,
				action_prompt: 'Write the weekly digest',
				auto_start: false,
			})
			await page.route('**/api/sessions*', async (route) => {
				const response = await route.fetch()
				let body: unknown
				try {
					body = await response.json()
				} catch {
					await route.fulfill({ response })
					return
				}
				if (!Array.isArray(body)) {
					await route.fulfill({ response })
					return
				}
				await route.fulfill({
					response,
					json: body.map((s) =>
						(s as { id?: string }).id === session.id
							? { ...(s as Record<string, unknown>), status: 'running' }
							: s,
					),
				})
			})
			const conversation = await account.api.createConversation(ws, {
				title: 'E2E linked agent',
				participant_actor_ids: [agent.id],
				initial_message: 'Opening the thread',
			})
			await new TestAPI(agent.api_key).postConversationMessage(conversation.id, ws, {
				content: [
					`The task is [here](/${ws}/objects/${task.id}), [the agent](/${ws}/agents/${agent.id}) owns it and the loop [runs it](/${ws}/loops/${loop.id}).`,
					`[the agent](/${ws}/agents/${agent.id})`,
					`[the loop](/${ws}/loops/${loop.id})`,
				].join('\n\n'),
			})
			await page.goto(`/${ws}/chats/${conversation.id}`)

			const thread = page.getByTestId('thread-messages')
			// The agent link alone on its line is a card with the agent's own name, not the link text.
			const agentCard = thread.locator('[data-linked-card]', { hasText: agentName })
			await expect(agentCard).toBeVisible({ timeout: 10_000 })
			await expect(agentCard).toContainText('Agent')
			await expect(agentCard).toContainText('Working now')
			await expect(thread.getByText('the agent', { exact: true })).toHaveCount(0)

			// The loop card sits next to it, drawn the same way.
			const loopCard = thread.locator('[data-linked-card]', { hasText: 'Customer feedback' })
			await expect(loopCard).toBeVisible()
			await expect(loopCard).toContainText('Flow')

			// The agent linked inside the sentence is a chip, with the state in its name.
			const chip = thread.getByRole('link', { name: `Agent, Working now: ${agentName}` }).first()
			await expect(chip).toBeVisible()
			// The object linked inside the sentence is a chip too.
			await expect(
				thread.getByRole('link', { name: /^Task, To do: Write the weekly digest/ }).first(),
			).toBeVisible()

			for (const card of [agentCard, loopCard]) {
				const box = await card.boundingBox()
				expect(box?.width ?? 0).toBeLessThanOrEqual(460)
			}
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			)
			expect(overflow).toBeLessThanOrEqual(0)

			const preview = page.locator('[data-linked-preview]')
			if (vp.width === VIEWPORTS.desktop.width) {
				// A pointer device at 640px or wider: hover opens the same card as a preview.
				await chip.hover()
				await expect(preview).toBeVisible()
				await expect(preview).toContainText(agentName)
				await expect(preview).toContainText('Working now')
				await picture(page, testInfo, `linked-agent-${vp.width}-light`)
				await page.evaluate(() => document.documentElement.classList.add('dark'))
				await picture(page, testInfo, `linked-agent-${vp.width}-dark`)
				await page.mouse.move(5, 5)
				await expect(preview).toHaveCount(0)
			} else {
				await chip.hover()
				await expect(preview).toHaveCount(0)
				await picture(page, testInfo, `linked-agent-${vp.width}-light`)
				await page.evaluate(() => document.documentElement.classList.add('dark'))
				await picture(page, testInfo, `linked-agent-${vp.width}-dark`)
			}

			// A tap on the open card shows the fuller card in a sheet: the small card leaves out when
			// the agent was last active, the sheet has it.
			await agentCard.getByRole('button', { name: /^Unfold card/ }).click()
			await expect(agentCard).not.toContainText('Last active')
			await agentCard.getByRole('button', { name: /Opens details/ }).click()
			const details = page.getByRole('dialog', { name: 'Item preview' })
			await expect(details).toContainText(agentName)
			await expect(details).toContainText('Last active')
			await expect(details.getByRole('link', { name: 'Open' })).toBeVisible()
		})
	}
})

test.describe('Chat — agent names open the agent page, the title renames', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`the agent's name links to its page and the title renames in place @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const ws = account.workspaceId
			const agentName = `Title Link Agent ${Date.now()}`
			const agent = await account.api.createAgentActor(agentName)
			await account.api.addWorkspaceMember(ws, agent.id)
			const conversation = await account.api.createConversation(ws, {
				title: 'E2E title link',
				participant_actor_ids: [agent.id],
				initial_message: 'Opening the thread',
			})
			await new TestAPI(agent.api_key).postConversationMessage(conversation.id, ws, {
				content: 'Here is my answer.',
			})
			await page.goto(`/${ws}/chats/${conversation.id}`)

			const thread = page.getByTestId('thread-messages')
			// The author's name on the agent's message is a link to the agent.
			const author = thread.getByRole('link', { name: agentName }).first()
			await expect(author).toBeVisible({ timeout: 10_000 })
			await expect(author).toHaveAttribute('href', `/${ws}/agents/${agent.id}`)

			// Clicking the title renames it in place; the header menu offers the same.
			const title = page.getByRole('button', { name: 'Rename conversation: E2E title link' })
			await expect(title).toBeVisible()
			await title.click()
			const input = page.getByRole('textbox', { name: 'Conversation title' })
			await input.fill('Renamed by title')
			await input.press('Enter')
			await expect(
				page.getByRole('button', { name: 'Rename conversation: Renamed by title' }),
			).toBeVisible()

			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth,
			)
			expect(overflow).toBeLessThanOrEqual(1)

			// The agent's page opens from its row in the participants list.
			await page.getByRole('button', { name: /participants — manage/ }).click()
			// Scoped to the popover: the author link in the thread carries the same name.
			const row = page.getByRole('dialog').getByRole('link', { name: new RegExp(agentName) })
			await expect(row).toHaveAttribute('href', `/${ws}/agents/${agent.id}`)
			await row.click()
			await expect(page).toHaveURL(new RegExp(`/agents/${agent.id}`))
		})
	}
})
