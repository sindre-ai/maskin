import { beforeEach, describe, expect, it, vi } from 'vitest'

const deliverTurnToAgent = vi.fn()

vi.mock('../../services/conversation-responder', () => ({
	deliverTurnToAgent: (...args: unknown[]) => deliverTurnToAgent(...args),
	historyEntries: async () => [],
}))

import { wakeAgentFromCard } from '../../services/chat-card-wake'

// A db whose n-th select() resolves to the n-th queued rows, whatever the chain after it.
function queuedDb(queue: unknown[][]) {
	return {
		select: () => {
			const rows = Promise.resolve(queue.shift() ?? [])
			const chain = Object.assign(rows, {
				from: () => chain,
				innerJoin: () => chain,
				where: () => chain,
				orderBy: () => chain,
				limit: () => rows,
			})
			return chain
		},
	} as never
}

const person = {
	actorId: 'human-1',
	name: 'Person',
	type: 'human',
	agentState: 'idle',
	metadata: {},
}
const agent = { actorId: 'agent-1', name: 'Agent', type: 'agent', agentState: 'idle', metadata: {} }

function wake(anchorRow: { id: number; threadRootId: number | null }, cardMessageId?: number) {
	return wakeAgentFromCard({
		db: queuedDb([[{ id: 'conv-1' }], [person, agent], [anchorRow], []]),
		sessionManager: {} as never,
		workspaceId: 'ws-1',
		callerId: 'human-1',
		card: { conversation_id: 'conv-1', agent_id: 'agent-1' },
		instruction: 'The person answered',
		cardMessageId,
	})
}

describe('wakeAgentFromCard', () => {
	beforeEach(() => deliverTurnToAgent.mockReset())

	it('hands the turn to the thread the question card sits in', async () => {
		await wake({ id: 50, threadRootId: 40 }, 50)
		expect(deliverTurnToAgent).toHaveBeenCalledWith(
			expect.objectContaining({ messageId: 50, threadRootId: 40 }),
		)
	})

	it('keeps a main-chat card in the main chat', async () => {
		await wake({ id: 50, threadRootId: null }, 50)
		expect(deliverTurnToAgent).toHaveBeenCalledWith(
			expect.objectContaining({ messageId: 50, threadRootId: null }),
		)
	})
})
