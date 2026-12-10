import { beforeEach, describe, expect, it, vi } from 'vitest'

const { trackFlowStepMock, trackFlowErrorMock, startedByPersonMock } = vi.hoisted(() => ({
	trackFlowStepMock: vi.fn().mockResolvedValue(undefined),
	trackFlowErrorMock: vi.fn().mockResolvedValue(undefined),
	startedByPersonMock: vi.fn(),
}))
vi.mock('../../../lib/analytics/flow-events', () => ({
	trackFlowStep: trackFlowStepMock,
	trackFlowError: trackFlowErrorMock,
}))
vi.mock('../../../lib/session-access', () => ({ startedByPerson: startedByPersonMock }))

import {
	firstRunErrorCategory,
	readTrialState,
	startRefusalCategory,
	trackFirstRunRefused,
	trackFirstRunSettled,
	trackFirstRunStarted,
	trackIntroReply,
	trackOnboardingStep,
	trackWelcomeReply,
} from '../../../lib/analytics/onboarding-funnel'

// A db whose select chain resolves to the queued rows, one array per query.
function dbWith(...rows: unknown[][]) {
	const queue = [...rows]
	const chain: Record<string, unknown> = {}
	for (const m of ['from', 'where', 'innerJoin', 'orderBy']) chain[m] = () => chain
	chain.limit = () => Promise.resolve(queue.shift() ?? [])
	return { select: () => chain } as never
}

const session = {
	id: 'sess-1',
	workspaceId: 'ws-1',
	createdBy: 'human-1',
	triggerId: null,
	conversationId: 'conv-1',
	createdAt: new Date('2026-11-13T10:00:00Z'),
}

beforeEach(() => {
	trackFlowStepMock.mockClear()
	trackFlowErrorMock.mockClear()
	startedByPersonMock.mockReset()
	startedByPersonMock.mockResolvedValue(true)
})

describe('trackOnboardingStep', () => {
	it('sends the step on the person id, which is also the flow id', async () => {
		await trackOnboardingStep({ workspaceId: 'ws-1', humanId: 'human-1', step: 'workspace_ready' })
		expect(trackFlowStepMock).toHaveBeenCalledWith({
			workspaceId: 'ws-1',
			actorId: 'human-1',
			flow: 'signup_to_first_result',
			step: 'workspace_ready',
			flowId: 'human-1',
			detail: undefined,
		})
	})
})

describe('trackFirstRunStarted', () => {
	it('sends first_run_started when no earlier chat run exists', async () => {
		await trackFirstRunStarted(dbWith([]), session)
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'first_run_started', actorId: 'human-1' }),
		)
	})

	it('sends nothing when the person already had a chat run', async () => {
		await trackFirstRunStarted(dbWith([{ id: 'older' }]), session)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('sends nothing for a run no person started', async () => {
		startedByPersonMock.mockResolvedValue(false)
		await trackFirstRunStarted(dbWith([]), session)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('sends nothing for a run with no chat, such as the welcome session', async () => {
		await trackFirstRunStarted(dbWith([]), { ...session, conversationId: null })
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})
})

describe('readTrialState', () => {
	it('reads awaiting_card and started from the workspace billing settings', async () => {
		const waiting = { settings: { billing: { plan: 'trial', trial_state: 'awaiting_card' } } }
		const started = { settings: { billing: { plan: 'trial', trial_state: 'started' } } }
		expect(await readTrialState(dbWith([waiting]), 'ws-1')).toBe('awaiting_card')
		expect(await readTrialState(dbWith([started]), 'ws-1')).toBe('started')
	})

	it('reads none when the workspace has no trial state', async () => {
		expect(await readTrialState(dbWith([{ settings: {} }]), 'ws-1')).toBe('none')
		expect(await readTrialState(dbWith([{ settings: { billing: { plan: 'pro' } } }]), 'ws-1')).toBe(
			'none',
		)
	})

	it('reads nothing when the workspace is missing or the read fails', async () => {
		expect(await readTrialState(dbWith([]), 'ws-1')).toBeUndefined()
		const broken = {
			select: () => {
				throw new Error('db down')
			},
		} as never
		expect(await readTrialState(broken, 'ws-1')).toBeUndefined()
	})
})

describe('trial state on the first-run steps', () => {
	const waiting = { settings: { billing: { plan: 'trial', trial_state: 'awaiting_card' } } }

	it('adds trial_state to first_run_started', async () => {
		await trackFirstRunStarted(dbWith([], [waiting]), session)
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({
				step: 'first_run_started',
				detail: { trial_state: 'awaiting_card' },
			}),
		)
	})

	it('adds trial_state to first_run_completed', async () => {
		await trackFirstRunSettled(dbWith([session], [], [waiting]), 'sess-1', 'completed', undefined)
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({
				step: 'first_run_completed',
				detail: { trial_state: 'awaiting_card' },
			}),
		)
	})

	it('adds trial_state to a failed first run and a refused one', async () => {
		await trackFirstRunSettled(dbWith([session], [], [waiting]), 'sess-1', 'failed', undefined)
		await trackFirstRunRefused(dbWith([], [waiting]), {
			workspaceId: 'ws-1',
			humanId: 'human-1',
			err: Object.assign(new Error('x'), { name: 'TrialNotStartedError' }),
		})
		expect(trackFlowErrorMock).toHaveBeenCalledTimes(2)
		for (const call of trackFlowErrorMock.mock.calls) {
			expect(call[0]).toMatchObject({ trialState: 'awaiting_card' })
		}
	})
})

describe('trackFirstRunSettled', () => {
	it('sends first_run_completed when the first run completed', async () => {
		await trackFirstRunSettled(dbWith([session], []), 'sess-1', 'completed', undefined)
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'first_run_completed', actorId: 'human-1' }),
		)
	})

	it('sends flow_error with missing_model_key when the run could not start without a key', async () => {
		await trackFirstRunSettled(dbWith([session], []), 'sess-1', 'failed', 'not_logged_in')
		expect(trackFlowErrorMock).toHaveBeenCalledWith(
			expect.objectContaining({
				step: 'first_run_completed',
				flowId: 'human-1',
				errorCategory: 'missing_model_key',
			}),
		)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('sends nothing for a stop or a pause', async () => {
		await trackFirstRunSettled(dbWith([session], []), 'sess-1', 'user_stopped', undefined)
		await trackFirstRunSettled(dbWith([session], []), 'sess-1', 'paused', undefined)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
		expect(trackFlowErrorMock).not.toHaveBeenCalled()
	})

	it('sends nothing when it was not the first run', async () => {
		await trackFirstRunSettled(
			dbWith([session], [{ id: 'older' }]),
			'sess-1',
			'completed',
			undefined,
		)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})
})

describe('firstRunErrorCategory', () => {
	it('maps the reason code and outcome to a fixed category', () => {
		expect(firstRunErrorCategory({ reasonCode: 'not_logged_in', outcome: 'failed' })).toBe(
			'missing_model_key',
		)
		expect(firstRunErrorCategory({ reasonCode: undefined, outcome: 'timeout' })).toBe('timeout')
		expect(firstRunErrorCategory({ reasonCode: 'something_else', outcome: 'failed' })).toBe(
			'unknown',
		)
	})
})

describe('trackIntroReply', () => {
	const args = {
		workspaceId: 'ws-1',
		conversationId: 'conv-1',
		humanId: 'human-1',
		messageId: 7,
		tappedStepIndex: null as number | null,
	}
	const introOpening = [{ metadata: { delivery: { kind: 'agent_intro' } } }]

	it('sends intro_clicked as typed for the first human message under an intro', async () => {
		await trackIntroReply(dbWith([{ id: 7 }], introOpening), args)
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'intro_clicked', detail: { via: 'typed' } }),
		)
	})

	it('sends intro_clicked as a button with the step index when a send step was tapped', async () => {
		await trackIntroReply(dbWith([{ id: 7 }], introOpening), { ...args, tappedStepIndex: 2 })
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ detail: { via: 'button', step_index: 2 } }),
		)
	})

	it('sends nothing when an earlier human message exists', async () => {
		await trackIntroReply(dbWith([{ id: 3 }], introOpening), args)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('sends nothing when the chat does not open with an intro', async () => {
		await trackIntroReply(dbWith([{ id: 7 }], [{ metadata: null }]), args)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})
})

// A db whose every select resolves to the next queued row list, whatever the chain ends in.
function anyChainDb(...rows: unknown[][]) {
	const queue = [...rows]
	const chain = (): unknown => {
		const node: Record<string, unknown> = Promise.resolve(queue.shift() ?? []) as never
		for (const m of ['from', 'where', 'limit', 'innerJoin', 'orderBy']) node[m] = () => node
		return node
	}
	return { select: () => chain() } as never
}

describe('trackWelcomeReply', () => {
	const args = { workspaceId: 'ws-1', conversationId: 'conv-1', humanId: 'human-1' }
	const signupOpening = [{ metadata: { delivery: { kind: 'signup_onboarding' } } }]

	it('sends welcome_replied on the person id for the first message in the sign-up chat', async () => {
		await trackWelcomeReply(anyChainDb(signupOpening, [{ value: 1 }]), args)
		expect(trackFlowStepMock).toHaveBeenCalledOnce()
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'welcome_replied', actorId: 'human-1', flowId: 'human-1' }),
		)
	})

	it('sends nothing for the second message', async () => {
		await trackWelcomeReply(anyChainDb(signupOpening, [{ value: 2 }]), args)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('sends nothing in a chat that did not open at sign-up', async () => {
		await trackWelcomeReply(anyChainDb([{ metadata: { delivery: { kind: 'agent_intro' } } }]), args)
		await trackWelcomeReply(anyChainDb([{ metadata: null }]), args)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})
})

describe('startRefusalCategory', () => {
	it('reads a trial with no card and a missing key as missing_model_key', () => {
		const trial = Object.assign(new Error('Your trial has not started.'), {
			name: 'TrialNotStartedError',
		})
		const key = Object.assign(new Error('No credentials'), {
			name: 'LlmCredentialsUnavailableError',
		})
		expect(startRefusalCategory(trial)).toBe('missing_model_key')
		expect(startRefusalCategory(key)).toBe('missing_model_key')
	})

	it('reads anything else as unknown', () => {
		expect(startRefusalCategory(new Error('boom'))).toBe('unknown')
		expect(startRefusalCategory('boom')).toBe('unknown')
	})
})

describe('trackFirstRunRefused', () => {
	const trial = Object.assign(new Error('Your trial has not started. Add a card.'), {
		name: 'TrialNotStartedError',
	})
	const args = { workspaceId: 'ws-1', humanId: 'human-1', err: trial }

	it('sends a flow_error on first_run_started when the person has no earlier chat run', async () => {
		await trackFirstRunRefused(dbWith([]), args)
		expect(trackFlowErrorMock).toHaveBeenCalledWith({
			workspaceId: 'ws-1',
			actorId: 'human-1',
			flow: 'signup_to_first_result',
			step: 'first_run_started',
			flowId: 'human-1',
			errorCategory: 'missing_model_key',
		})
	})

	it('sends nothing when the person already has a chat run', async () => {
		await trackFirstRunRefused(dbWith([{ id: 'sess-0' }]), args)
		expect(trackFlowErrorMock).not.toHaveBeenCalled()
	})

	it('never sends the error text', async () => {
		await trackFirstRunRefused(dbWith([]), args)
		expect(JSON.stringify(trackFlowErrorMock.mock.calls)).not.toContain('Add a card')
	})
})
