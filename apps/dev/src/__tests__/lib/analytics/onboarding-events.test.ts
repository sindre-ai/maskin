import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import type { Database } from '@maskin/db'
import {
	FIRST_JOB_DRAFT_LINE,
	maybeTrackOnboardingChorePicked,
	maybeTrackOnboardingFirstResult,
	maybeTrackOnboardingJobStarted,
	maybeTrackOnboardingResearchAnswered,
	maybeTrackOnboardingSecondMessage,
} from '../../../lib/analytics/onboarding-events'

/** A db whose every select resolves to the next queued row list, whatever the chain looks like. */
function fakeDb(...results: unknown[][]): Database {
	const queue = [...results]
	const chain = (): unknown => {
		const node: Record<string, unknown> = Promise.resolve(queue.shift() ?? []) as never
		for (const m of ['from', 'where', 'orderBy', 'limit', 'innerJoin']) node[m] = () => node
		return node
	}
	return { select: () => chain() } as unknown as Database
}

beforeEach(() => {
	capturePosthogEventMock.mockReset()
	capturePosthogEventMock.mockResolvedValue(undefined)
})

const second = { workspaceId: 'ws-1', conversationId: 'conv-1', actorId: 'human-1' }

describe('maybeTrackOnboardingSecondMessage', () => {
	it('emits once, with ids only, when the second message lands in a sign-up chat', async () => {
		await maybeTrackOnboardingSecondMessage(fakeDb([{ id: 1 }], [{ value: 2 }]), second)

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith('onboarding_second_message', 'human-1', {
			workspace_id: 'ws-1',
			conversation_id: 'conv-1',
		})
	})

	it('stays quiet on the first and on the third message', async () => {
		await maybeTrackOnboardingSecondMessage(fakeDb([{ id: 1 }], [{ value: 1 }]), second)
		await maybeTrackOnboardingSecondMessage(fakeDb([{ id: 1 }], [{ value: 3 }]), second)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('stays quiet in a chat that did not start at sign-up', async () => {
		await maybeTrackOnboardingSecondMessage(fakeDb([], [{ value: 2 }]), second)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})
})

const answer = {
	workspaceId: 'ws-1',
	actorId: 'human-1',
	objectId: 'obj-1',
	parentEventId: 7,
	content: 'Looks right',
}
const card = [
	{
		data: {
			decision: {
				options: [
					{ label: 'Looks right' },
					{ label: 'Needs correction' },
					{ label: 'Wrong entirely' },
				],
			},
		},
	},
]

describe('maybeTrackOnboardingResearchAnswered', () => {
	it('emits the answer as one property when a person taps an option on the research card', async () => {
		await maybeTrackOnboardingResearchAnswered(fakeDb(card), answer)
		await maybeTrackOnboardingResearchAnswered(fakeDb(card), {
			...answer,
			content: 'Wrong entirely',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledTimes(2)
		expect(capturePosthogEventMock.mock.calls[0]).toEqual([
			'onboarding_research_answered',
			'human-1',
			{ workspace_id: 'ws-1', answer: 'looks_right' },
		])
		expect(capturePosthogEventMock.mock.calls[1]?.[2]).toMatchObject({ answer: 'wrong' })
	})

	it('ignores text that is not one of the three answers, without reading the database', async () => {
		await maybeTrackOnboardingResearchAnswered(fakeDb(), { ...answer, content: 'Thanks, go ahead' })
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('ignores a reply that is not under a decision card with that option', async () => {
		await maybeTrackOnboardingResearchAnswered(fakeDb([{ data: { content: 'hi' } }]), answer)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('ignores a decision card that does not carry all three answers', async () => {
		const otherCard = [
			{ data: { decision: { options: [{ label: 'Looks right' }, { label: 'Wrong entirely' }] } } },
		]
		await maybeTrackOnboardingResearchAnswered(fakeDb(otherCard), answer)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})
})

describe('maybeTrackOnboardingChorePicked', () => {
	const choreCard = { delivery: { kind: 'signup_chore_question' } }

	it('emits the pick id and nothing else, for a tap on the sign-up card', async () => {
		await maybeTrackOnboardingChorePicked({
			workspaceId: 'ws-1',
			actorId: 'human-1',
			cardMetadata: choreCard,
			answers: [{ selected: ['Late payments to chase'] }],
		})
		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith('onboarding_chore_picked', 'human-1', {
			workspace_id: 'ws-1',
			pick_id: 'late_payments',
		})
	})

	it('sends nothing for a card that is not the sign-up card, or an unknown label', async () => {
		await maybeTrackOnboardingChorePicked({
			workspaceId: 'ws-1',
			actorId: 'human-1',
			cardMetadata: { question: {} },
			answers: [{ selected: ['Hiring'] }],
		})
		await maybeTrackOnboardingChorePicked({
			workspaceId: 'ws-1',
			actorId: 'human-1',
			cardMetadata: choreCard,
			answers: [{ selected: ['a thing I typed'] }],
		})
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})
})

describe('onboarding_job_started and onboarding_first_result', () => {
	const answered = {
		actorId: 'cos-1',
		metadata: {
			delivery: { kind: 'signup_chore_question' },
			question_answered: {
				at: new Date(Date.now() - 90_000).toISOString(),
				by_actor_id: 'human-1',
				answers: [{ header: 'Your week', selected: ['Customer emails'] }],
			},
		},
	}
	const started = { workspaceId: 'ws-1', conversationId: 'conv-1', actorId: 'human-1' }
	const draft = {
		workspaceId: 'ws-1',
		conversationId: 'conv-1',
		authorId: 'cos-1',
		content: `Hi Jo, thanks for your email.\n\n${FIRST_JOB_DRAFT_LINE}`,
	}

	it('job_started fires on the first message after the tap, with the pick id', async () => {
		await maybeTrackOnboardingJobStarted(fakeDb([answered], [{ value: 1 }]), started)
		expect(capturePosthogEventMock).toHaveBeenCalledWith('onboarding_job_started', 'human-1', {
			workspace_id: 'ws-1',
			pick_id: 'customer_emails',
		})
	})

	it('job_started stays quiet for a later message, an unanswered card, or no card', async () => {
		await maybeTrackOnboardingJobStarted(fakeDb([answered], [{ value: 2 }]), started)
		await maybeTrackOnboardingJobStarted(
			fakeDb([{ actorId: 'cos-1', metadata: { delivery: { kind: 'signup_chore_question' } } }]),
			started,
		)
		await maybeTrackOnboardingJobStarted(fakeDb([]), started)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('first_result fires on the first draft, with the pick id and seconds since the pick', async () => {
		await maybeTrackOnboardingFirstResult(fakeDb([answered], [{ value: 1 }]), draft)
		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		const [event, distinctId, props] = capturePosthogEventMock.mock.calls[0] ?? []
		expect(event).toBe('onboarding_first_result')
		expect(distinctId).toBe('human-1')
		expect(props).toMatchObject({ workspace_id: 'ws-1', pick_id: 'customer_emails' })
		expect(props.seconds_since_pick).toBeGreaterThanOrEqual(90)
		expect(Object.keys(props).sort()).toEqual(['pick_id', 'seconds_since_pick', 'workspace_id'])
	})

	it('first_result stays quiet without the draft line, from another author, or for a later draft', async () => {
		await maybeTrackOnboardingFirstResult(fakeDb([answered], [{ value: 1 }]), {
			...draft,
			content: 'Here is a thought.',
		})
		await maybeTrackOnboardingFirstResult(fakeDb([answered], [{ value: 1 }]), {
			...draft,
			authorId: 'someone-else',
		})
		await maybeTrackOnboardingFirstResult(fakeDb([answered], [{ value: 2 }]), draft)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})
})
