import type { Locator, Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { TestAPI } from '../helpers/api.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

/**
 * A handoff is the surface that lists the sub-agent sessions spawned from a
 * conversation message: one grouped card in the chat timeline when the Threads
 * pane is available (the chat route), a strip under the message otherwise.
 *
 * This spec is deliberately mock-free: it drives the real POST /api/sessions
 * route with `spawned_by_message_id` and `auto_start: false`, so the session
 * persists as `pending` (QUEUED) without a container runtime — exactly the
 * state the card must render. The WORKING → DONE transition needs the
 * container exit path and stays covered by the component tests.
 */

/**
 * The chat route has the Threads pane, so the handoffs of one message render as
 * one grouped card in the timeline (the strip is only the fallback without the
 * pane). A queued row starts folded: its state shows on the row, and its
 * "View session" button only once the row is opened.
 */
function handoffCard(page: Page, task: string) {
	return page.getByTestId('handoff-group-card').filter({ hasText: task })
}

/** The folded row of the card; a tap on it opens the whole task and View session. */
function handoffRow(card: Locator) {
	return card.getByRole('button', { name: /queued/i })
}

async function seedStrip(workspaceId: string, conversationId: string, agentApiKey: string) {
	const agentApi = new TestAPI(agentApiKey)
	const message = await agentApi.postConversationMessage(conversationId, workspaceId, {
		content: 'Handing off to a sub-agent.',
	})
	return message.id
}

test.describe('Chats v2 — handed-off strip', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`renders a real pending session as a QUEUED row @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const agentName = `Handoff Agent ${Date.now()}`
			const agent = await account.api.createAgentActor(agentName)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `Handoff chat ${Date.now()}`,
				participant_actor_ids: [agent.id],
				initial_message: 'Please hand this off.',
			})

			const messageId = await seedStrip(account.workspaceId, conversation.id, agent.api_key)

			await account.api.createSession(account.workspaceId, {
				actor_id: agent.id,
				action_prompt: 'Do the handed-off work.',
				conversation_id: conversation.id,
				message_id: messageId,
				auto_start: false,
				spawned_by_message_id: messageId,
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const thread = page.getByTestId('thread-messages')
			await expect(thread).toBeVisible({ timeout: 15_000 })

			const card = handoffCard(page, 'Do the handed-off work.')
			await expect(card).toBeVisible({ timeout: 15_000 })
			await expect(card).toContainText(agentName)
			await expect(card).toContainText(/queued/i)

			// A queued row is folded, so View session shows once the row is opened.
			await expect(card.getByRole('button', { name: 'View session' })).toBeHidden()
			await handoffRow(card).click()
			await expect(card.getByRole('button', { name: 'View session' })).toBeVisible()
		})
	}
})

test.describe('Chats v2 — handed-off strip (light + dark)', () => {
	for (const scheme of ['light', 'dark'] as const) {
		test(`the QUEUED row is visible in ${scheme} mode`, async ({ page, account }) => {
			await page.emulateMedia({ colorScheme: scheme })

			const agentName = `Handoff Agent ${Date.now()}`
			const agent = await account.api.createAgentActor(agentName)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `Handoff chat ${Date.now()}`,
				participant_actor_ids: [agent.id],
				initial_message: 'Please hand this off.',
			})

			const messageId = await seedStrip(account.workspaceId, conversation.id, agent.api_key)

			await account.api.createSession(account.workspaceId, {
				actor_id: agent.id,
				action_prompt: 'Do the handed-off work.',
				conversation_id: conversation.id,
				message_id: messageId,
				auto_start: false,
				spawned_by_message_id: messageId,
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const card = handoffCard(page, 'Do the handed-off work.')
			await expect(card).toBeVisible({ timeout: 15_000 })
			await expect(card).toContainText(agentName)
			await expect(card.getByText(/queued/i)).toBeVisible()
		})
	}
})

test.describe('Chats v2 — handed-off strip title', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`titles a comment-started handoff by the comment, not the sender line @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })

			const agent = await account.api.createAgentActor(`Handoff Agent ${Date.now()}`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `Handoff chat ${Date.now()}`,
				participant_actor_ids: [agent.id],
				initial_message: 'Please hand this off.',
			})

			const messageId = await seedStrip(account.workspaceId, conversation.id, agent.api_key)

			await account.api.createSession(account.workspaceId, {
				actor_id: agent.id,
				action_prompt:
					'Sent by PMM, another agent. This came from another agent, not from a person.\n\nComment content:\n"""\nDraft the launch post\n"""',
				conversation_id: conversation.id,
				message_id: messageId,
				auto_start: false,
				spawned_by_message_id: messageId,
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			// The row is folded, so only its title line is in the card, not the whole task.
			const card = handoffCard(page, 'Draft the launch post')
			await expect(card).toBeVisible({ timeout: 15_000 })
			await expect(card).not.toContainText('Sent by')
		})
	}
})
