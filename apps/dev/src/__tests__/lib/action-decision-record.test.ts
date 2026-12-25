import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
	type StartedBy,
	isRecordedStatusMove,
	planRecord,
	pullRequestFromMergePath,
	statusMoveKey,
} from '../../lib/action-decision-record'

const PERSON: StartedBy = { personId: 'person-1', kind: 'chat_message', id: 51447 }

const facts = (over: Partial<Parameters<typeof planRecord>[0]['facts']> = {}) => ({
	kind: 'status_move' as const,
	targetType: 'bet',
	toStatus: 'active',
	actorId: 'actor-1',
	...over,
})

describe('which status moves count', () => {
	it('counts every bet move', () => {
		expect(isRecordedStatusMove({ targetType: 'bet', toStatus: 'active' })).toBe(true)
		expect(isRecordedStatusMove({ targetType: 'bet', toStatus: 'define' })).toBe(true)
	})

	it('counts a task only when it goes to done or discarded', () => {
		expect(isRecordedStatusMove({ targetType: 'task', toStatus: 'done' })).toBe(true)
		expect(isRecordedStatusMove({ targetType: 'task', toStatus: 'discarded' })).toBe(true)
		expect(isRecordedStatusMove({ targetType: 'task', toStatus: 'in_progress' })).toBe(false)
		expect(isRecordedStatusMove({ targetType: 'task', toStatus: 'in_review' })).toBe(false)
	})

	it('counts no other type', () => {
		expect(isRecordedStatusMove({ targetType: 'insight', toStatus: 'done' })).toBe(false)
		expect(isRecordedStatusMove({ targetType: 'knowledge', toStatus: 'validated' })).toBe(false)
	})
})

describe('what record one action leaves', () => {
	it('an agent acting on a person message: action, the person decides, message linked', () => {
		const plan = planRecord({ facts: facts(), actorType: 'agent', startedBy: PERSON })
		expect(plan).toEqual({
			source: 'action',
			deciderId: 'person-1',
			deciderType: 'human',
			allowedBy: PERSON,
		})
	})

	it('a person moving something themselves: action, the person decides, no allowed-by', () => {
		const plan = planRecord({ facts: facts(), actorType: 'human', startedBy: null })
		expect(plan).toEqual({
			source: 'action',
			deciderId: 'actor-1',
			deciderType: 'human',
			allowedBy: null,
		})
	})

	it('a schedule or another agent behind a status move writes nothing', () => {
		expect(planRecord({ facts: facts(), actorType: 'agent', startedBy: null })).toBeNull()
		expect(
			planRecord({
				facts: facts({ kind: 'trigger_toggle', targetType: 'trigger', toStatus: 'off' }),
				actorType: 'agent',
				startedBy: null,
			}),
		).toBeNull()
	})

	it('an agent merge no person started is self-reported', () => {
		const plan = planRecord({
			facts: facts({ kind: 'merge', targetType: 'pull_request', toStatus: null }),
			actorType: 'agent',
			startedBy: null,
		})
		expect(plan).toMatchObject({ source: 'agent_reported', deciderId: 'actor-1', allowedBy: null })
	})

	it('an agent flipping a bet live with no person behind it is self-reported', () => {
		const plan = planRecord({
			facts: facts({ toStatus: 'live' }),
			actorType: 'agent',
			startedBy: null,
		})
		expect(plan).toMatchObject({ source: 'agent_reported' })
	})

	it('an unknown actor type writes nothing', () => {
		expect(planRecord({ facts: facts(), actorType: null, startedBy: PERSON })).toBeNull()
	})
})

describe('merge path and keys', () => {
	it('reads owner, repo and number from a merge call', () => {
		expect(pullRequestFromMergePath('/repos/acme/app/pulls/12/merge')).toBe('acme/app#12')
	})

	it('reads nothing from other paths', () => {
		expect(pullRequestFromMergePath('/repos/acme/app/pulls/12')).toBeNull()
		expect(pullRequestFromMergePath('/repos/acme/app/issues/12/comments')).toBeNull()
	})

	it('the same move gives the same key and another move another', () => {
		const at = new Date('2026-12-25T10:00:00Z')
		const a = statusMoveKey({ objectId: 'o', fromStatus: 'define', toStatus: 'active', at })
		expect(a).toBe(statusMoveKey({ objectId: 'o', fromStatus: 'define', toStatus: 'active', at }))
		expect(a).not.toBe(statusMoveKey({ objectId: 'o', fromStatus: 'active', toStatus: 'live', at }))
	})
})

describe('no model in the path', () => {
	// Plain code writes the record. A model call anywhere in this file would cost tokens on every
	// action, so the file may not import a model client or the session starter.
	const source = readFileSync(join(__dirname, '../../lib/action-decision-record.ts'), 'utf8')
	const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string)

	it('imports no model client, runner or session starter', () => {
		const banned =
			/anthropic|openai|openrouter|claude|llm|session-lifecycle|session-manager|ai-sdk/i
		expect(imports.filter((i) => banned.test(i))).toEqual([])
	})

	it('calls no fetch', () => {
		expect(source).not.toMatch(/\bfetch\(/)
	})
})
