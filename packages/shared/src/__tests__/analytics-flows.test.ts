import { describe, expect, it } from 'vitest'
import {
	FLOW_ERROR_CATEGORIES,
	FLOW_STEPS,
	buildFlowErrorProps,
	buildFlowStepProps,
	createFlowClock,
	isFlowStep,
} from '../analytics-flows'

describe('FLOW_STEPS', () => {
	it('has no repeated step within a flow', () => {
		for (const steps of Object.values(FLOW_STEPS)) {
			expect(new Set(steps).size).toBe(steps.length)
		}
	})
})

describe('signup_to_first_result', () => {
	it('has the welcome chat steps beside the agent intro steps', () => {
		expect(isFlowStep('signup_to_first_result', 'welcome_shown')).toBe(true)
		expect(isFlowStep('signup_to_first_result', 'welcome_replied')).toBe(true)
		expect(isFlowStep('signup_to_first_result', 'intro_shown')).toBe(true)
		expect(isFlowStep('signup_to_first_result', 'intro_clicked')).toBe(true)
	})

	it('has the card steps before the first run', () => {
		expect(isFlowStep('signup_to_first_result', 'card_shown')).toBe(true)
		expect(isFlowStep('signup_to_first_result', 'card_saved')).toBe(true)
		expect(FLOW_STEPS.signup_to_first_result.indexOf('card_saved')).toBeLessThan(
			FLOW_STEPS.signup_to_first_result.indexOf('first_run_started'),
		)
	})
})

describe('integration_connect', () => {
	it('has the four connect steps, in order, and carries the provider when given', () => {
		expect(FLOW_STEPS.integration_connect).toEqual([
			'connect_started',
			'redirected_out',
			'returned',
			'connected',
		])
		const base = {
			flow: 'integration_connect',
			step: 'returned',
			flowId: 'f1',
			surface: 'backend' as const,
		}
		expect(buildFlowStepProps({ ...base, durationMs: 3, provider: 'notion' })?.provider).toBe(
			'notion',
		)
		expect(
			buildFlowErrorProps({ ...base, errorCategory: 'timeout', provider: 'notion' })?.provider,
		).toBe('notion')
	})

	it('leaves the provider key out when none is given', () => {
		const props = buildFlowStepProps({
			flow: 'integration_connect',
			step: 'returned',
			flowId: 'f1',
			surface: 'backend',
			durationMs: null,
		})
		expect(props).not.toHaveProperty('provider')
	})
})

describe('buildFlowStepProps', () => {
	it('adds via and step_index only when the detail has them', () => {
		const base = {
			flow: 'signup_to_first_result',
			step: 'intro_clicked',
			flowId: 'p-1',
			surface: 'backend' as const,
			durationMs: null,
		}
		expect(buildFlowStepProps({ ...base, detail: { via: 'button', step_index: 1 } })).toMatchObject(
			{
				via: 'button',
				step_index: 1,
			},
		)
		const typed = buildFlowStepProps({ ...base, detail: { via: 'typed' } })
		expect(typed).toMatchObject({ via: 'typed' })
		expect(typed).not.toHaveProperty('step_index')
		expect(buildFlowStepProps(base)).not.toHaveProperty('via')
	})

	it('adds trial_state only when the detail has it', () => {
		const base = {
			flow: 'signup_to_first_result',
			step: 'first_run_started',
			flowId: 'p-1',
			surface: 'backend' as const,
			durationMs: null,
		}
		expect(buildFlowStepProps({ ...base, detail: { trial_state: 'awaiting_card' } })).toMatchObject(
			{ trial_state: 'awaiting_card' },
		)
		expect(buildFlowStepProps(base)).not.toHaveProperty('trial_state')
	})

	it('returns exactly flow, step, flow_id, surface and duration_ms', () => {
		expect(
			buildFlowStepProps({
				flow: 'agent_computer',
				step: 'view_opened',
				flowId: 'f1',
				surface: 'web',
				durationMs: null,
			}),
		).toEqual({
			flow: 'agent_computer',
			step: 'view_opened',
			flow_id: 'f1',
			surface: 'web',
			duration_ms: null,
		})
	})

	it('adds from only when the step says where the flow started', () => {
		const base = {
			flow: 'agent_computer',
			step: 'view_opened',
			flowId: 'f1',
			surface: 'web' as const,
			durationMs: null,
		}
		expect(buildFlowStepProps({ ...base, from: 'agent_page' })).toMatchObject({
			from: 'agent_page',
		})
		expect(buildFlowStepProps(base)).not.toHaveProperty('from')
		expect(buildFlowStepProps({ ...base, from: '' })).not.toHaveProperty('from')
	})

	it('drops a step that is not in the vocabulary, or has no flow_id', () => {
		const base = { surface: 'web' as const, durationMs: 5 }
		expect(
			buildFlowStepProps({ ...base, flow: 'nope', step: 'view_opened', flowId: 'f1' }),
		).toBeNull()
		expect(
			buildFlowStepProps({ ...base, flow: 'agent_computer', step: 'first_launch', flowId: 'f1' }),
		).toBeNull()
		expect(
			buildFlowStepProps({ ...base, flow: 'agent_computer', step: 'view_opened', flowId: '' }),
		).toBeNull()
	})
})

describe('buildFlowErrorProps', () => {
	const base = {
		flow: 'agent_computer',
		step: 'view_opened',
		flowId: 'f1',
		surface: 'backend' as const,
	}

	it('returns exactly flow, step, flow_id, surface and error_category', () => {
		expect(buildFlowErrorProps({ ...base, errorCategory: 'timeout' })).toEqual({
			flow: 'agent_computer',
			step: 'view_opened',
			flow_id: 'f1',
			surface: 'backend',
			error_category: 'timeout',
		})
	})

	it('sends anything outside the fixed list as unknown, so message text never goes out', () => {
		const props = buildFlowErrorProps({
			...base,
			errorCategory: 'Cannot read secret of alice@x.com',
		})
		expect(props?.error_category).toBe('unknown')
		expect(FLOW_ERROR_CATEGORIES).toContain('unknown')
	})

	it('adds trial_state only when given', () => {
		const first = { ...base, flow: 'signup_to_first_result', step: 'first_run_completed' }
		expect(
			buildFlowErrorProps({ ...first, errorCategory: 'timeout', trialState: 'started' }),
		).toMatchObject({ trial_state: 'started' })
		expect(buildFlowErrorProps({ ...first, errorCategory: 'timeout' })).not.toHaveProperty(
			'trial_state',
		)
	})

	it('drops an unknown step', () => {
		expect(buildFlowErrorProps({ ...base, step: 'nope', errorCategory: 'timeout' })).toBeNull()
	})
})

describe('isFlowStep', () => {
	it('is false for a prototype key used as a flow', () => {
		expect(isFlowStep('toString', 'x')).toBe(false)
	})
})

describe('createFlowClock', () => {
	it('is null on the first tick and the gap since the previous one after that, per flow_id', () => {
		let t = 1000
		const clock = createFlowClock(() => t)
		expect(clock.tick('a')).toBeNull()
		t = 1400
		expect(clock.tick('a')).toBe(400)
		expect(clock.tick('b')).toBeNull()
		t = 1500
		expect(clock.tick('a')).toBe(100)
	})

	it('forgets the oldest flow_ids past its cap', () => {
		const clock = createFlowClock(() => 1)
		for (let i = 0; i < 501; i++) clock.tick(`f${i}`)
		expect(clock.tick('f0')).toBeNull()
		expect(clock.tick('f500')).toBe(0)
	})
})

describe('FLOW_ERROR_CATEGORIES', () => {
	it('lists missing_model_key and keeps it when building a flow_error', () => {
		expect(FLOW_ERROR_CATEGORIES).toContain('missing_model_key')
		expect(
			buildFlowErrorProps({
				flow: 'signup_to_first_result',
				step: 'first_run_completed',
				flowId: 'p-1',
				surface: 'backend',
				errorCategory: 'missing_model_key',
			})?.error_category,
		).toBe('missing_model_key')
	})
})

describe('product_compliance', () => {
	it('has the two steps for a draft declaration a person accepts or turns down', () => {
		expect(FLOW_STEPS.product_compliance).toEqual(['draft_accepted', 'draft_rejected'])
		expect(isFlowStep('product_compliance', 'draft_accepted')).toBe(true)
		expect(isFlowStep('product_compliance', 'draft_rejected')).toBe(true)
		expect(isFlowStep('product_compliance', 'result_opened')).toBe(false)
	})
})
