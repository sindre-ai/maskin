import { describe, expect, it } from 'vitest'
import { MERGER_ROLE, REVIEWER_ROLE, hasRole } from '../lib/actor-roles'
import {
	type Candidate,
	LANES,
	type Lane,
	MAX_STARTS_PER_TICK,
	REVIEW_CAP,
	type RoleAgents,
	agentForCandidate,
	pickStarts,
	stalledWorkPrompt,
} from '../services/stalled-work'

const WS = 'ws-1'
const REVIEWER = 'reviewer'
const MERGER = 'merger'
const roleAgents: RoleAgents = new Map([
	[
		WS,
		new Map([
			[REVIEWER_ROLE, { id: REVIEWER, name: 'R' }],
			[MERGER_ROLE, { id: MERGER, name: 'M' }],
		]),
	],
])

const lane = (name: string): Lane => {
	const found = LANES.find((l) => l.name === name)
	if (!found) throw new Error(`no lane ${name}`)
	return found
}

let n = 0
const candidate = (laneName: string, overrides: Partial<Candidate> = {}): Candidate => ({
	lane: lane(laneName),
	objectId: `obj-${++n}`,
	title: 'A thing',
	workspaceId: WS,
	driver: 'developer',
	driverIsAgent: true,
	pullsToday: 0,
	updatedAt: new Date(2026, 11, 29, 8, n),
	lastSessionId: null,
	lastTriggerId: null,
	...overrides,
})

describe('hasRole', () => {
	it('reads the roles list on the actor metadata', () => {
		expect(hasRole({ roles: ['reviewer'] }, 'reviewer')).toBe(true)
		expect(hasRole({ roles: ['merger'] }, 'reviewer')).toBe(false)
		expect(hasRole({ roles: 'reviewer' }, 'reviewer')).toBe(false)
		expect(hasRole(null, 'reviewer')).toBe(false)
	})
})

describe('agentForCandidate', () => {
	it('sends a driver lane to an agent driver, never to a person', () => {
		const task = candidate('task_in_progress')
		expect(agentForCandidate(task, roleAgents)).toBe('developer')
		expect(agentForCandidate({ ...task, driverIsAgent: false }, roleAgents)).toBe(null)
	})

	it('finds a role lane by role, and nobody when no agent holds it', () => {
		expect(agentForCandidate(candidate('task_in_review'), roleAgents)).toBe(REVIEWER)
		expect(agentForCandidate(candidate('task_validated'), roleAgents)).toBe(MERGER)
		expect(agentForCandidate(candidate('task_in_review'), new Map())).toBe(null)
	})

	it('treats a bet like a task: another row, same rule', () => {
		expect(agentForCandidate(candidate('bet_active'), roleAgents)).toBe('developer')
	})
})

describe('pickStarts', () => {
	it('keeps the oldest first and holds reviews to the cap, counting what already runs', () => {
		const reviews = [
			candidate('task_in_review'),
			candidate('task_in_review'),
			candidate('task_in_review'),
		]
		const { starts } = pickStarts(reviews, roleAgents, new Map())
		expect(starts.map((s) => s.candidate.objectId)).toEqual([
			reviews[0].objectId,
			reviews[1].objectId,
		])
		expect(starts.length).toBe(REVIEW_CAP)

		const withOneRunning = pickStarts(reviews, roleAgents, new Map([[REVIEWER, 1]]))
		expect(withOneRunning.starts.map((s) => s.candidate.objectId)).toEqual([reviews[0].objectId])

		const full = pickStarts(reviews, roleAgents, new Map([[REVIEWER, REVIEW_CAP]]))
		expect(full.starts).toEqual([])
	})

	it('does not let a full review queue block the other lanes', () => {
		const queue = [
			candidate('task_in_review'),
			candidate('task_in_review'),
			candidate('task_in_review'),
			candidate('task_validated'),
		]
		const { starts } = pickStarts(queue, roleAgents, new Map([[REVIEWER, REVIEW_CAP]]))
		expect(starts.map((s) => s.actorId)).toEqual([MERGER])
	})

	it('starts at most the per-tick limit', () => {
		const many = Array.from({ length: 10 }, () => candidate('task_validated'))
		expect(pickStarts(many, roleAgents, new Map()).starts.length).toBe(MAX_STARTS_PER_TICK)
	})

	it('reports an object at its lane cap instead of starting it, once', () => {
		const stuck = candidate('task_in_review', { pullsToday: lane('task_in_review').maxPerDay })
		const fresh = candidate('task_in_review')
		const { starts, capped } = pickStarts([stuck, fresh], roleAgents, new Map())
		expect(capped).toEqual([stuck])
		expect(starts.map((s) => s.candidate.objectId)).toEqual([fresh.objectId])
	})

	it('starts an object once when two lanes match it', () => {
		const first = candidate('task_ended_early')
		const second = { ...first, lane: lane('task_in_progress') }
		const { starts } = pickStarts([first, second], roleAgents, new Map())
		expect(starts).toHaveLength(1)
		expect(starts[0].candidate.lane.name).toBe('task_ended_early')
	})

	it('starts nothing for an empty queue or a workspace without the role', () => {
		expect(pickStarts([], roleAgents, new Map()).starts).toEqual([])
		const other = candidate('task_in_review', { workspaceId: 'ws-2' })
		expect(pickStarts([other], roleAgents, new Map()).starts).toEqual([])
	})
})

describe('lanes', () => {
	it('keeps every lane name unique and every cap above zero', () => {
		const names = LANES.map((l) => l.name)
		expect(new Set(names).size).toBe(names.length)
		for (const l of LANES) expect(l.maxPerDay).toBeGreaterThan(0)
	})

	it('only blocks tasks', () => {
		for (const l of LANES) if (l.onCapped === 'block') expect(l.objectType).toBe('task')
	})
})

describe('stalledWorkPrompt', () => {
	it('names the object and says nobody asked for the run', () => {
		const c = candidate('task_in_progress')
		const prompt = stalledWorkPrompt(c)
		expect(prompt).toContain(c.objectId)
		expect(prompt).toContain('No person asked for this run')
		expect(prompt).toContain('in_review')
	})

	it('speaks of a bet for a bet lane and of a restart for the resume lane', () => {
		expect(stalledWorkPrompt(candidate('bet_active'))).toContain('Read the bet')
		expect(stalledWorkPrompt(candidate('task_ended_early'), 2)).toContain('automatic restart 2')
	})
})
