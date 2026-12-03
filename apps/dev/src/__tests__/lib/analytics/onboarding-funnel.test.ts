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
	startRefusedErrorCategory,
	trackFirstRunRefused,
	trackFirstRunSettled,
	trackFirstRunStarted,
	trackIntroReply,
	trackOnboardingStep,
	trackWelcomeReply,
} from '../../../lib/analytics/onboarding-funnel'
import { LlmCredentialsUnavailableError, TrialNotStartedError } from '../../../lib/llm-routing'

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

describe('trackWelcomeReply', () => {
	const args = { workspaceId: 'ws-1', conversationId: 'conv-1', humanId: 'human-1', messageId: 8 }

	it('sends welcome_replied on the first message the person wrote in the sign-up chat', async () => {
		await trackWelcomeReply(dbWith([{ id: 1 }], [{ id: 8 }]), args)
		expect(trackFlowStepMock).toHaveBeenCalledOnce()
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'welcome_replied', flowId: 'human-1', actorId: 'human-1' }),
		)
	})

	it('sends nothing for a later message', async () => {
		await trackWelcomeReply(dbWith([{ id: 1 }], [{ id: 5 }]), args)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('sends nothing in a chat without the sign-up briefing', async () => {
		await trackWelcomeReply(dbWith([]), args)
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})
})

describe('startRefusedErrorCategory', () => {
	it('calls a missing trial card or a missing key missing_model_key, anything else unknown', () => {
		expect(startRefusedErrorCategory(new TrialNotStartedError())).toBe('missing_model_key')
		expect(
			startRefusedErrorCategory(
				new LlmCredentialsUnavailableError('no key', false, { noCredentialsConfigured: true }),
			),
		).toBe('missing_model_key')
		expect(startRefusedErrorCategory(new LlmCredentialsUnavailableError('rejected'))).toBe(
			'unknown',
		)
		expect(startRefusedErrorCategory(new Error('boom'))).toBe('unknown')
	})
})

describe('trackFirstRunRefused', () => {
	const args = {
		workspaceId: 'ws-1',
		humanId: 'human-1',
		authorType: 'human',
		error: new TrialNotStartedError(),
	}

	it('sends flow_error on first_run_started when the person has no earlier chat run', async () => {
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

	it('sends nothing when the person has an earlier chat run', async () => {
		await trackFirstRunRefused(dbWith([{ id: 'sess-0' }]), args)
		expect(trackFlowErrorMock).not.toHaveBeenCalled()
	})

	it('sends nothing for a message an agent wrote', async () => {
		await trackFirstRunRefused(dbWith([]), { ...args, authorType: 'agent' })
		expect(trackFlowErrorMock).not.toHaveBeenCalled()
	})
})
