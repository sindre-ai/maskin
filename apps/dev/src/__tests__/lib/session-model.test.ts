import { describe, expect, it, vi } from 'vitest'
import { ModelRefusedError, assertSessionModelAllowed } from '../../lib/session-model'

const checkAgentModelForWorkspace = vi.hoisted(() => vi.fn())
vi.mock('../../lib/agent-model-check', () => ({ checkAgentModelForWorkspace }))

function dbWithAgentConfig(llmConfig: unknown) {
	return {
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => [{ llmConfig }] }) }),
		}),
	} as never
}

describe('assertSessionModelAllowed', () => {
	it('does nothing and checks nothing when no model is named', async () => {
		checkAgentModelForWorkspace.mockReset()
		await expect(
			assertSessionModelAllowed(dbWithAgentConfig({}), {
				workspaceId: 'ws',
				agentId: 'agent',
				model: undefined,
			}),
		).resolves.toBeUndefined()
		expect(checkAgentModelForWorkspace).not.toHaveBeenCalled()
	})

	it('refuses with the reason in plain words as a 400', async () => {
		checkAgentModelForWorkspace.mockResolvedValue('"gpt-x" is not a model Maskin offers.')
		const err = await assertSessionModelAllowed(dbWithAgentConfig({}), {
			workspaceId: 'ws',
			agentId: 'agent',
			model: 'gpt-x',
		}).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(ModelRefusedError)
		expect((err as ModelRefusedError).status).toBe(400)
		expect((err as ModelRefusedError).message).toBe('"gpt-x" is not a model Maskin offers.')
	})

	it('passes the agent key flag, and treats the model as new, never as stored', async () => {
		checkAgentModelForWorkspace.mockReset()
		checkAgentModelForWorkspace.mockResolvedValue(null)
		await assertSessionModelAllowed(dbWithAgentConfig({ api_key: 'sk-agent' }), {
			workspaceId: 'ws',
			agentId: 'agent',
			model: 'claude-opus-5-5',
		})
		expect(checkAgentModelForWorkspace).toHaveBeenCalledWith(expect.anything(), {
			workspaceId: 'ws',
			model: 'claude-opus-5-5',
			storedModel: null,
			hasAgentKey: true,
		})
	})
})
