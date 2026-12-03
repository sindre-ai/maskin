import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock, trackFlowStepMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
	trackFlowStepMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({ capturePosthogEvent: capturePosthogEventMock }))
vi.mock('../../../lib/analytics/flow-events', () => ({
	trackFlowStep: trackFlowStepMock,
	trackFlowError: vi.fn().mockResolvedValue(undefined),
}))

import type { Database } from '@maskin/db'
import { FLOW_STEPS } from '@maskin/shared'
import { maybeTrackOnboardingSecondMessage } from '../../../lib/analytics/onboarding-events'
import { trackIntroReply, trackWelcomeReply } from '../../../lib/analytics/onboarding-funnel'

// A db whose every select resolves to the next queued row list, whatever the chain looks like.
function dbWith(...results: unknown[][]): Database {
	const queue = [...results]
	const chain = (): unknown => {
		const node: Record<string, unknown> = Promise.resolve(queue.shift() ?? []) as never
		for (const m of ['from', 'where', 'limit', 'innerJoin', 'orderBy']) node[m] = () => node
		return node
	}
	return { select: () => chain() } as unknown as Database
}

// Main sends onboarding_second_message and the sign-up funnel sends flow_step. A person's one
// message in a chat must reach exactly one of them, never both, so no step is counted twice.
// They are two readings of different messages: the funnel step welcome_replied is the person's
// first written message (the funnel), the event is their second (the rate). They are read
// apart and never added together. Every message below goes through all the trackers, the way
// routes/conversations.ts calls them.
async function sendMessage(p: {
	messageId: number
	firstHuman: number
	opening: unknown
	hasSignupBriefing: boolean
	humanMessagesWritten: number
	firstWritten?: number
}) {
	await trackIntroReply(dbWith([{ id: p.firstHuman }], [{ metadata: p.opening }]), {
		workspaceId: 'ws-1',
		conversationId: 'conv-1',
		humanId: 'human-1',
		messageId: p.messageId,
		tappedStepIndex: null,
	})
	await trackWelcomeReply(
		dbWith(p.hasSignupBriefing ? [{ id: 1 }] : [], [{ id: p.firstWritten ?? p.messageId }]),
		{ workspaceId: 'ws-1', conversationId: 'conv-1', humanId: 'human-1', messageId: p.messageId },
	)
	await maybeTrackOnboardingSecondMessage(
		dbWith(p.hasSignupBriefing ? [{ id: 1 }] : [], [{ value: p.humanMessagesWritten }]),
		{ workspaceId: 'ws-1', conversationId: 'conv-1', actorId: 'human-1' },
	)
}

const signupOpening = { delivery: { kind: 'signup_onboarding' } }
const introOpening = { delivery: { kind: 'agent_intro' } }

beforeEach(() => {
	capturePosthogEventMock.mockClear()
	trackFlowStepMock.mockClear()
})

describe('one message, one onboarding event', () => {
	it('the second message in the sign-up chat sends onboarding_second_message and no funnel step', async () => {
		// The hidden briefing is written by the person, so it is the first human message (id 1).
		await sendMessage({
			messageId: 12,
			firstHuman: 1,
			opening: signupOpening,
			hasSignupBriefing: true,
			humanMessagesWritten: 2,
			firstWritten: 8,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock.mock.calls[0]?.[0]).toBe('onboarding_second_message')
		expect(trackFlowStepMock).not.toHaveBeenCalled()
	})

	it('the first message in the sign-up chat sends welcome_replied and no onboarding event', async () => {
		await sendMessage({
			messageId: 8,
			firstHuman: 1,
			opening: signupOpening,
			hasSignupBriefing: true,
			humanMessagesWritten: 1,
		})

		expect(trackFlowStepMock).toHaveBeenCalledOnce()
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'welcome_replied', flowId: 'human-1' }),
		)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('the first reply under an agent intro sends intro_clicked and not onboarding_second_message', async () => {
		await sendMessage({
			messageId: 7,
			firstHuman: 7,
			opening: introOpening,
			hasSignupBriefing: false,
			humanMessagesWritten: 2,
		})

		expect(trackFlowStepMock).toHaveBeenCalledOnce()
		expect(trackFlowStepMock).toHaveBeenCalledWith(
			expect.objectContaining({ step: 'intro_clicked' }),
		)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('a chat with no sign-up briefing sends no welcome_replied', async () => {
		await sendMessage({
			messageId: 8,
			firstHuman: 1,
			opening: null,
			hasSignupBriefing: false,
			humanMessagesWritten: 1,
		})

		expect(trackFlowStepMock).not.toHaveBeenCalled()
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('the funnel has no step that stands for the second message', () => {
		const steps: readonly string[] = FLOW_STEPS.signup_to_first_result
		expect(steps.filter((s) => /second|message/.test(s))).toEqual([])
		expect(steps).toContain('welcome_shown')
		expect(steps).toContain('welcome_replied')
	})
})
