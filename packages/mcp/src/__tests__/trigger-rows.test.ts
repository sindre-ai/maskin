import { describe, expect, it } from 'vitest'
import {
	type TriggerRowSource,
	compactTrigger,
	triggerKind,
	triggerNextRun,
	triggerPurpose,
	triggerSchedule,
} from '../trigger-rows'

const NOW = new Date('2026-11-11T07:30:00.000Z')
const AGENT = { id: 'agent-1', name: 'Rune Værk' }

const row = (overrides: Partial<TriggerRowSource> = {}): TriggerRowSource => ({
	id: 't-1',
	name: 'Calling run',
	type: 'cron',
	config: { expression: '0 * * * *' },
	enabled: true,
	targetActorId: 'agent-1',
	actionPrompt: 'Call the next qualified contact.\nSecond line that should not show.',
	...overrides,
})

describe('trigger rows', () => {
	it('names the kind a person would: recurring, one-time or event', () => {
		expect(triggerKind('cron')).toBe('recurring')
		expect(triggerKind('reminder')).toBe('one-time')
		expect(triggerKind('event')).toBe('event')
	})

	it('shows the schedule for each kind', () => {
		expect(triggerSchedule(row(), NOW)).toBe('every hour at minute 0')
		expect(
			triggerSchedule(
				row({ type: 'reminder', config: { scheduled_at: '2026-11-12T09:00:00.000Z' } }),
			),
		).toBe('once at 2026-11-12 10:00')
		expect(
			triggerSchedule(row({ type: 'event', config: { entity_type: 'task', action: 'created' } })),
		).toBe('on created task')
	})

	it('shows a cron in Copenhagen time: 20:00 UTC is 21:00 in winter and 22:00 in summer', () => {
		const daily = row({ config: { expression: '0 20 * * *' } })
		expect(triggerSchedule(daily, NOW)).toBe('every day at 21:00')
		expect(triggerSchedule(daily, new Date('2026-07-11T07:30:00.000Z'))).toBe('every day at 22:00')
		expect(triggerSchedule(daily, NOW)).not.toMatch(/UTC|CET|CEST/)
	})

	it('keeps a cron it cannot convert as written and says which clock it runs on', () => {
		expect(triggerSchedule(row({ config: { expression: '*/15 9-17 * * 1-5' } }), NOW)).toBe(
			'*/15 9-17 * * 1-5 (UTC)',
		)
	})

	it('gives the next run for an enabled recurring or one-time trigger, otherwise null', () => {
		expect(triggerNextRun(row(), NOW)).toBe('2026-11-11T08:00:00.000Z')
		expect(triggerNextRun(row({ enabled: false }), NOW)).toBeNull()
		expect(
			triggerNextRun(
				row({ type: 'reminder', config: { scheduled_at: '2026-11-12T09:00:00.000Z' } }),
				NOW,
			),
		).toBe('2026-11-12T09:00:00.000Z')
		expect(
			triggerNextRun(
				row({ type: 'event', config: { entity_type: 'task', action: 'created' } }),
				NOW,
			),
		).toBeNull()
	})

	it('survives a cron expression it cannot read', () => {
		expect(triggerNextRun(row({ config: { expression: 'not a cron' } }), NOW)).toBeNull()
	})

	it('cuts the purpose to the first line and a short length', () => {
		expect(triggerPurpose('First line\nSecond')).toBe('First line')
		expect(triggerPurpose('\n\n  spaced   out  ')).toBe('spaced out')
		expect(triggerPurpose(null)).toBe('')
		const long = triggerPurpose('x'.repeat(500))
		expect(long).toHaveLength(140)
		expect(long.endsWith('…')).toBe(true)
	})

	it('builds a compact row with no prompt and no config', () => {
		const compact = compactTrigger(row({ lastRunAt: '2026-11-11T07:00:00.000Z' }), AGENT, NOW)
		expect(compact).toEqual({
			id: 't-1',
			name: 'Calling run',
			status: 'enabled',
			kind: 'recurring',
			schedule: 'every hour at minute 0',
			cron: '0 * * * *',
			next_run: '2026-11-11T08:00:00.000Z',
			last_run: '2026-11-11T07:00:00.000Z',
			agent: AGENT,
			purpose: 'Call the next qualified contact.',
		})
		expect(JSON.stringify(compact)).not.toContain('Second line')
	})

	it('shows an enabled trigger in backoff as in_backoff, with when it ends', () => {
		const backoff = { until: '2026-11-12T00:00:00.000Z', failureCount: 3, reason: null }
		const compact = compactTrigger(row({ backoff }), AGENT, NOW)
		expect(compact.status).toBe('in_backoff')
		expect(compact.backoff_until).toBe('2026-11-12T00:00:00.000Z')
		expect(compactTrigger(row({ backoff: null }), AGENT, NOW).status).toBe('enabled')
		expect(compactTrigger(row({ backoff, enabled: false }), AGENT, NOW)).toMatchObject({
			status: 'disabled',
		})
	})

	it('shows an enabled cron whose schedule failed to register as registration_failed', () => {
		const registrationFailure = { at: '2026-11-12T00:00:00.000Z', error: 'bad expression' }
		expect(compactTrigger(row({ registrationFailure }), AGENT, NOW).status).toBe(
			'registration_failed',
		)
		expect(compactTrigger(row({ registrationFailure, enabled: false }), AGENT, NOW).status).toBe(
			'disabled',
		)
	})

	it('leaves last_run out when it is not known and keeps null when it never ran', () => {
		expect(compactTrigger(row(), AGENT, NOW)).not.toHaveProperty('last_run')
		expect(compactTrigger(row({ lastRunAt: null }), AGENT, NOW).last_run).toBeNull()
	})

	it('shows the action kind and handler of a cron trigger that runs server code', () => {
		const handler = compactTrigger(
			row({
				config: { expression: '0 * * * *', action_kind: 'handler', handler: 'link_flow_pool' },
			}),
			AGENT,
			NOW,
		)
		expect(handler.action_kind).toBe('handler')
		expect(handler.handler).toBe('link_flow_pool')
	})

	it('leaves them out for a trigger that starts its agent', () => {
		const plain = compactTrigger(row(), AGENT, NOW)
		expect(plain).not.toHaveProperty('action_kind')
		expect(plain).not.toHaveProperty('handler')
		const explicit = compactTrigger(
			row({ config: { expression: '0 * * * *', action_kind: 'session' } }),
			AGENT,
			NOW,
		)
		expect(explicit).not.toHaveProperty('action_kind')
	})
})
