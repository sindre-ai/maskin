import { describe, expect, it } from 'vitest'
import {
	type Candidate,
	MAX_BACKUP_PULLS_PER_DAY,
	MAX_STARTS_PER_TICK,
	REVIEW_CAP,
	agentForLane,
	backupPullPrompt,
	pickStarts,
} from '../services/backup-pull-sweep'

const WS = 'ws-1'
const REVIEWER = 'reviewer'
const CTO = 'cto'
const agents = new Map([[WS, { reviewerId: REVIEWER, ctoId: CTO }]])

let n = 0
const candidate = (overrides: Partial<Candidate> = {}): Candidate => ({
	taskId: `task-${++n}`,
	taskTitle: 'A task',
	workspaceId: WS,
	status: 'in_review',
	driver: 'developer',
	driverIsAgent: true,
	pullsToday: 0,
	...overrides,
})

describe('agentForLane', () => {
	it('sends in_progress to an agent driver, never to a person', () => {
		const lane = { status: 'in_progress' as const, driver: 'developer' }
		expect(agentForLane({ ...lane, driverIsAgent: true }, { reviewerId: null, ctoId: null })).toBe(
			'developer',
		)
		expect(
			agentForLane({ ...lane, driverIsAgent: false }, { reviewerId: REVIEWER, ctoId: CTO }),
		).toBe(null)
	})

	it('sends in_review to the Code Reviewer and validated to the CTO', () => {
		const base = { driver: null, driverIsAgent: false }
		const a = { reviewerId: REVIEWER, ctoId: CTO }
		expect(agentForLane({ ...base, status: 'in_review' }, a)).toBe(REVIEWER)
		expect(agentForLane({ ...base, status: 'validated' }, a)).toBe(CTO)
		expect(agentForLane({ ...base, status: 'in_review' }, { reviewerId: null, ctoId: CTO })).toBe(
			null,
		)
	})
})

describe('pickStarts', () => {
	it('keeps the oldest first and holds reviews to the cap, counting what already runs', () => {
		const reviews = [candidate(), candidate(), candidate()]
		const { starts } = pickStarts(reviews, agents, new Map())
		expect(starts.map((s) => s.candidate.taskId)).toEqual([reviews[0].taskId, reviews[1].taskId])
		expect(starts.length).toBe(REVIEW_CAP)

		const withOneRunning = pickStarts(reviews, agents, new Map([[REVIEWER, 1]]))
		expect(withOneRunning.starts.map((s) => s.candidate.taskId)).toEqual([reviews[0].taskId])

		const full = pickStarts(reviews, agents, new Map([[REVIEWER, REVIEW_CAP]]))
		expect(full.starts).toEqual([])
	})

	it('does not let a full review queue block the other lanes', () => {
		const queue = [candidate(), candidate(), candidate(), candidate({ status: 'validated' })]
		const { starts } = pickStarts(queue, agents, new Map([[REVIEWER, REVIEW_CAP]]))
		expect(starts.map((s) => s.actorId)).toEqual([CTO])
	})

	it('starts at most the per-tick limit', () => {
		const many = Array.from({ length: 10 }, () => candidate({ status: 'validated' }))
		expect(pickStarts(many, agents, new Map()).starts.length).toBe(MAX_STARTS_PER_TICK)
	})

	it('reports a task at the daily cap instead of starting it', () => {
		const stuck = candidate({ pullsToday: MAX_BACKUP_PULLS_PER_DAY })
		const fresh = candidate()
		const { starts, capped } = pickStarts([stuck, fresh], agents, new Map())
		expect(capped).toEqual([stuck])
		expect(starts.map((s) => s.candidate.taskId)).toEqual([fresh.taskId])
	})

	it('starts nothing for an empty queue or a workspace without the agent', () => {
		expect(pickStarts([], agents, new Map()).starts).toEqual([])
		const other = candidate({ workspaceId: 'ws-2' })
		expect(pickStarts([other], agents, new Map()).starts).toEqual([])
	})
})

describe('backupPullPrompt', () => {
	it('names the task and says nobody asked for the run', () => {
		const c = candidate({ status: 'in_progress' })
		const prompt = backupPullPrompt(c)
		expect(prompt).toContain(c.taskId)
		expect(prompt).toContain('No person asked for this run')
		expect(prompt).toContain('in_review')
	})
})
