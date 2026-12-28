import {
	HOUSEKEEPING_WAKE_REASONS,
	WAKE_ALWAYS_ON_SKILLS,
	attachedSkillFilter,
	isWakeSession,
	promptNamesSkill,
} from '../../lib/wake-skills'

describe('isWakeSession', () => {
	it.each(['sweep', 'self_wakeup'])('is true for start_reason %s', (reason) => {
		expect(isWakeSession({ start_reason: reason })).toBe(true)
	})

	it.each(HOUSEKEEPING_WAKE_REASONS)('is true for a driver wake with only reason %s', (reason) => {
		expect(isWakeSession({ start_reason: 'driver_wake', driver_wake: { reasons: [reason] } })).toBe(
			true,
		)
	})

	it('is true for a driver wake whose reasons are all housekeeping', () => {
		expect(
			isWakeSession({
				start_reason: 'driver_wake',
				driver_wake: { reasons: ['step_overdue', 'new_evidence'] },
			}),
		).toBe(true)
	})

	it('is true for a driver wake that took a decision default', () => {
		expect(
			isWakeSession({ start_reason: 'driver_wake', decision_default: { card_id: 'c1' } }),
		).toBe(true)
	})

	it.each(['task_ready', 'status_changed', 'child_tasks_closed', 'blocker_cleared'])(
		'is false for a driver wake with reason %s, so every skill is staged',
		(reason) => {
			expect(
				isWakeSession({ start_reason: 'driver_wake', driver_wake: { reasons: [reason] } }),
			).toBe(false)
		},
	)

	it('is false when one reason in a mixed wake is not housekeeping', () => {
		expect(
			isWakeSession({
				start_reason: 'driver_wake',
				driver_wake: { reasons: ['step_overdue', 'task_ready'] },
			}),
		).toBe(false)
	})

	it('is false for a sweep that carries a non-housekeeping reason', () => {
		expect(isWakeSession({ start_reason: 'sweep', driver_wake: { reasons: ['task_ready'] } })).toBe(
			false,
		)
	})

	it('is false for a driver wake with no readable reasons', () => {
		expect(isWakeSession({ start_reason: 'driver_wake' })).toBe(false)
		expect(isWakeSession({ start_reason: 'driver_wake', driver_wake: { reasons: [] } })).toBe(false)
	})

	it.each(['person', 'trigger_cron', 'trigger_event', 'agent_request', 'internal'])(
		'is false for start_reason %s',
		(reason) => {
			expect(isWakeSession({ start_reason: reason })).toBe(false)
		},
	)

	it('is false with no config or no start_reason', () => {
		expect(isWakeSession(null)).toBe(false)
		expect(isWakeSession({})).toBe(false)
	})
})

describe('promptNamesSkill', () => {
	it('matches a whole skill name', () => {
		expect(promptNamesSkill('Load the coding-discipline skill first.', 'coding-discipline')).toBe(
			true,
		)
	})

	it('does not match a longer name that contains it', () => {
		expect(promptNamesSkill('Use gmail-mail-extra here', 'gmail-mail')).toBe(false)
		expect(promptNamesSkill('Use pre-gmail-mail here', 'gmail-mail')).toBe(false)
	})
})

describe('attachedSkillFilter', () => {
	const wake = {
		config: { start_reason: 'driver_wake', driver_wake: { reasons: ['step_overdue'] } },
		actionPrompt: 'Load stay-current-with-main.',
	}

	it('returns null for a task_ready wake, so every skill is staged', () => {
		expect(
			attachedSkillFilter({
				config: { start_reason: 'driver_wake', driver_wake: { reasons: ['task_ready'] } },
				actionPrompt: 'Drive the task.',
			}),
		).toBeNull()
	})

	it('returns null for a session that is not a wake, so every skill is staged', () => {
		expect(
			attachedSkillFilter({ config: { start_reason: 'person' }, actionPrompt: 'hi' }),
		).toBeNull()
	})

	it('keeps the always-on skills and the ones the prompt names, and drops the rest', () => {
		const keep = attachedSkillFilter(wake)
		expect(keep).not.toBeNull()
		for (const name of WAKE_ALWAYS_ON_SKILLS) expect(keep?.(name)).toBe(true)
		expect(keep?.('stay-current-with-main')).toBe(true)
		expect(keep?.('coding-discipline')).toBe(false)
	})

	it('keeps only the always-on skills when the prompt names none', () => {
		const keep = attachedSkillFilter({ ...wake, actionPrompt: null })
		expect(keep?.('finish-every-session')).toBe(true)
		expect(keep?.('plain-english-voice')).toBe(false)
	})
})
