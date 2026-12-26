import { describe, expect, it } from 'vitest'
import { buildTriggerUpdate } from '../../services/loop-version-pusher'
import {
	type DedupScopeTrigger,
	findSiblingGroups,
	planDedupScopeChanges,
	transitionKey,
} from '../../services/trigger-dedup-scope'

const WS = 'ws-1'
const AGENT_A = 'agent-a'
const AGENT_B = 'agent-b'

function trigger(over: Partial<DedupScopeTrigger> & { id: string }): DedupScopeTrigger {
	return {
		workspaceId: WS,
		name: over.id,
		type: 'event',
		enabled: true,
		targetActorId: AGENT_A,
		config: { entity_type: 'task', action: 'status_changed', to_status: 'in_review' },
		dedupScope: null,
		...over,
	}
}

describe('transitionKey', () => {
	it('is null for crons and for event triggers with no entity or action', () => {
		expect(transitionKey({ type: 'cron', config: { cron: '0 * * * *' } })).toBeNull()
		expect(transitionKey({ type: 'event', config: {} })).toBeNull()
	})

	it('separates different target statuses', () => {
		const a = transitionKey({
			type: 'event',
			config: { entity_type: 'task', action: 'status_changed', to_status: 'todo' },
		})
		const b = transitionKey({
			type: 'event',
			config: { entity_type: 'task', action: 'status_changed', to_status: 'in_review' },
		})
		expect(a).not.toBe(b)
	})
})

describe('planDedupScopeChanges', () => {
	it('flags both triggers of one agent on the same transition', () => {
		const changes = planDedupScopeChanges([trigger({ id: 't1' }), trigger({ id: 't2' })])
		expect(changes.map((c) => c.triggerId).sort()).toEqual(['t1', 't2'])
	})

	it('leaves a lone trigger, a different agent and a different transition alone', () => {
		const changes = planDedupScopeChanges([
			trigger({ id: 'lone' }),
			trigger({
				id: 'other-status',
				targetActorId: AGENT_B,
				config: { entity_type: 'task', action: 'status_changed', to_status: 'todo' },
			}),
			trigger({
				id: 'other-agent',
				targetActorId: AGENT_B,
				config: { entity_type: 'task', action: 'status_changed', to_status: 'done' },
			}),
		])
		expect(changes).toEqual([])
	})

	it('does not group across workspaces', () => {
		expect(
			planDedupScopeChanges([trigger({ id: 't1' }), trigger({ id: 't2', workspaceId: 'ws-2' })]),
		).toEqual([])
	})

	it('ignores disabled triggers and crons', () => {
		const rows = [
			trigger({ id: 't1' }),
			trigger({ id: 't2', enabled: false }),
			trigger({ id: 'c1', type: 'cron', config: { cron: '0 * * * *' } }),
			trigger({ id: 'c2', type: 'cron', config: { cron: '0 * * * *' } }),
		]
		expect(findSiblingGroups(rows)).toEqual([])
	})

	it('skips triggers already on scope trigger, so a re-run changes nothing', () => {
		const rows = [
			trigger({ id: 't1', dedupScope: 'trigger' }),
			trigger({ id: 't2', dedupScope: 'trigger' }),
		]
		expect(planDedupScopeChanges(rows)).toEqual([])
	})
})

describe('buildTriggerUpdate', () => {
	it('never writes enabled or the dedup settings, so a template push cannot reset them', () => {
		const update = buildTriggerUpdate({
			name: 'T',
			type: 'event',
			config: {},
			actionPrompt: 'p',
			targetActorId: AGENT_A,
			enabled: true,
		})
		for (const key of [
			'enabled',
			'dedupScope',
			'staleAfterMs',
			'waitForBlockers',
			'backfillPolicy',
			'concurrency',
		]) {
			expect(update).not.toHaveProperty(key)
		}
	})
})
