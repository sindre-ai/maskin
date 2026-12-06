import { TRIGGER_HANDLER_NAMES } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { TRIGGER_HANDLERS, parseCronAction } from '../../services/trigger-handlers'

const flow = '550e8400-e29b-41d4-a716-446655440001'

describe('parseCronAction', () => {
	it('is a session when the config says nothing, so existing triggers are unchanged', () => {
		expect(parseCronAction({ expression: '0 * * * *' })).toEqual({ kind: 'session' })
		expect(parseCronAction({ expression: '0 * * * *', action_kind: 'session' })).toEqual({
			kind: 'session',
		})
	})

	it('reads a handler action and the parsed settings', () => {
		const action = parseCronAction({
			action_kind: 'handler_then_session',
			handler: 'link_flow_pool',
			handler_settings: { flow_id: flow, entity_type: 'company' },
		})
		expect(action).toMatchObject({
			kind: 'handler_then_session',
			settings: { flow_id: flow, entity_type: 'company' },
		})
	})

	it('throws instead of falling back to a session', () => {
		expect(() => parseCronAction({ action_kind: 'handler', handler: 'nope' })).toThrow(
			/Unknown handler/,
		)
		expect(() => parseCronAction({ action_kind: 'handler' })).toThrow(/Unknown handler/)
		expect(() => parseCronAction({ action_kind: 'script' })).toThrow(/Unknown action_kind/)
		expect(() =>
			parseCronAction({ action_kind: 'handler', handler: 'link_flow_pool', handler_settings: {} }),
		).toThrow(/Invalid settings/)
	})

	it('does not treat inherited object keys as handlers', () => {
		expect(() => parseCronAction({ action_kind: 'handler', handler: 'constructor' })).toThrow(
			/Unknown handler/,
		)
	})
})

describe('TRIGGER_HANDLERS', () => {
	it('has code for every name in the shared list, under its own name', () => {
		for (const name of TRIGGER_HANDLER_NAMES) expect(TRIGGER_HANDLERS[name].name).toBe(name)
		expect(Object.keys(TRIGGER_HANDLERS).sort()).toEqual([...TRIGGER_HANDLER_NAMES].sort())
	})
})
