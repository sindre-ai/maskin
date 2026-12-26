import {
	deriveAgentFocus,
	deriveAgentWorkload,
	describeQueue,
	describeSetupLine,
	describeStepAge,
	parseAgentTab,
	resolveAgentTab,
} from '@/lib/agent-detail'
import { describe, expect, it } from 'vitest'

const run = (id: string, status: string, createdAt: string) => ({ id, status, createdAt })

describe('parseAgentTab', () => {
	it('accepts the six tabs and nothing else', () => {
		expect(parseAgentTab('items')).toBe('items')
		expect(parseAgentTab('overview')).toBe('overview')
		expect(parseAgentTab('sessions')).toBe('sessions')
		expect(parseAgentTab('computer')).toBe('computer')
		expect(parseAgentTab('nope')).toBeUndefined()
		expect(parseAgentTab(3)).toBeUndefined()
		expect(parseAgentTab(undefined)).toBeUndefined()
	})
})

describe('deriveAgentFocus', () => {
	it('is empty for an agent with no runs', () => {
		expect(deriveAgentFocus([])).toBeNull()
	})

	it('puts a live run first, even behind a newer failure', () => {
		const focus = deriveAgentFocus([
			run('live', 'running', '2026-01-01T10:00:00Z'),
			run('bad', 'failed', '2026-01-02T10:00:00Z'),
		])
		expect(focus).toEqual({
			kind: 'working',
			session: run('live', 'running', '2026-01-01T10:00:00Z'),
		})
	})

	it('names the newest run when it failed', () => {
		const focus = deriveAgentFocus([
			run('old', 'completed', '2026-01-01T10:00:00Z'),
			run('bad', 'timeout', '2026-01-02T10:00:00Z'),
		])
		expect(focus?.kind).toBe('failed')
		expect(focus?.session.id).toBe('bad')
	})

	it('treats an older failure behind a newer success as history', () => {
		expect(
			deriveAgentFocus([
				run('bad', 'failed', '2026-01-01T10:00:00Z'),
				run('good', 'completed', '2026-01-02T10:00:00Z'),
			]),
		).toBeNull()
	})
})

describe('resolveAgentTab', () => {
	it('opens the simpler page on Overview and folds Sessions into it', () => {
		expect(resolveAgentTab(undefined, true)).toBe('overview')
		expect(resolveAgentTab('sessions', true)).toBe('overview')
		expect(resolveAgentTab('setup', true)).toBe('setup')
	})

	it('keeps the current page on Setup, and Overview (which it does not have) lands there', () => {
		expect(resolveAgentTab(undefined, false)).toBe('setup')
		expect(resolveAgentTab('overview', false)).toBe('setup')
		expect(resolveAgentTab('sessions', false)).toBe('sessions')
	})
})

const active = (id: string, actorId: string, status: string) => ({
	id,
	actorId,
	status,
	currentActivity: null,
	startedAt: null,
})

describe('deriveAgentWorkload', () => {
	it("splits one agent's active runs into running and queued, queued oldest first", () => {
		// The active request is newest first.
		const rows = [
			active('q3', 'a', 'queued'),
			active('other', 'b', 'running'),
			active('r1', 'a', 'running'),
			active('q2', 'a', 'starting'),
			active('q1', 'a', 'pending'),
		]
		const workload = deriveAgentWorkload(rows, 'a')
		expect(workload.running.map((s) => s.id)).toEqual(['r1'])
		expect(workload.queued.map((s) => s.id)).toEqual(['q1', 'q2', 'q3'])
	})

	it('counts a run waiting on a person as neither: it holds no slot and is not in the active set', () => {
		const workload = deriveAgentWorkload([active('w', 'a', 'waiting_for_input')], 'a')
		expect(workload).toEqual({ running: [], queued: [] })
	})

	it('is empty before the active request has answered', () => {
		expect(deriveAgentWorkload(undefined, 'a')).toEqual({ running: [], queued: [] })
	})
})

describe('describeStepAge', () => {
	const now = new Date('2026-12-25T12:00:00Z').getTime()
	it('reads seconds, minutes and hours', () => {
		expect(describeStepAge('2026-12-25T11:59:20Z', now)).toBe('40s ago')
		expect(describeStepAge('2026-12-25T11:50:00Z', now)).toBe('10m ago')
		expect(describeStepAge('2026-12-25T09:00:00Z', now)).toBe('3h ago')
	})

	it('says nothing without a step time', () => {
		expect(describeStepAge(null, now)).toBeNull()
		expect(describeStepAge(undefined, now)).toBeNull()
		expect(describeStepAge('not a date', now)).toBeNull()
	})
})

describe('describeQueue', () => {
	it('names the count, or that nothing waits', () => {
		expect(describeQueue(3)).toBe('3 queued')
		expect(describeQueue(0)).toBe('Nothing queued')
	})
})

describe('describeSetupLine', () => {
	it('counts skills and tools', () => {
		expect(describeSetupLine({ skills: 7, tools: 8 })).toEqual({
			skills: '7 skills',
			tools: '8 tools',
			prompt: 'Prompt',
		})
		expect(describeSetupLine({ skills: 1, tools: 1 })).toMatchObject({
			skills: '1 skill',
			tools: '1 tool',
		})
	})

	it('drops the numbers while their data has not arrived', () => {
		expect(describeSetupLine({})).toEqual({ skills: 'Skills', tools: 'Tools', prompt: 'Prompt' })
	})
})
