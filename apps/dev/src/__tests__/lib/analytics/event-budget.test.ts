import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	__resetPosthogEventBudgetForTesting,
	admitPosthogEvent,
} from '../../../lib/analytics/event-budget'
import { logger } from '../../../lib/logger'

describe('admitPosthogEvent', () => {
	beforeEach(() => {
		__resetPosthogEventBudgetForTesting()
		vi.stubEnv('POSTHOG_EVENT_DAILY_CAP', '3')
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it('sends an event until its daily cap, then drops it and warns once', () => {
		const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
		const results = Array.from({ length: 5 }, () => admitPosthogEvent('file_saved').send)
		expect(results).toEqual([true, true, true, false, false])
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('daily cap'),
			expect.objectContaining({ event: 'file_saved', dailyCap: 3 }),
		)
	})

	it('keeps a separate count per event name', () => {
		for (let i = 0; i < 3; i++) admitPosthogEvent('file_saved')
		expect(admitPosthogEvent('file_saved').send).toBe(false)
		expect(admitPosthogEvent('loop_installed').send).toBe(true)
	})

	it('never caps tier 1 events', () => {
		for (const event of [
			'agent_session_started',
			'trigger_skipped',
			'plan_limit_reached',
			'cap_notice_sent',
			'chat_session_started',
			'question_answered',
			'chat_session_seeded',
			'integration_connect_started',
			'integration_disconnected',
			'integration_tool_called',
			'receipt_draft_booked',
			'foryou_card_action',
			'signup_completed',
			'workspace_created',
			'checkout_session_completed',
			'checkout_started',
			'checkout_completed',
			'subscription_started',
			'subscription_changed',
			'subscription_cancelled',
			'renewal_paid',
			'refund_issued',
			'trial_converted',
			'trial_started',
			'trial_card_rejected_duplicate',
			'support_item_opened',
			'support_item_resolved',
			'notification_sent',
		]) {
			for (let i = 0; i < 10; i++) expect(admitPosthogEvent(event)).toEqual({ send: true })
		}
	})

	it('turns the cap off at 0 and falls back to the default on a bad value', () => {
		vi.stubEnv('POSTHOG_EVENT_DAILY_CAP', '0')
		for (let i = 0; i < 50; i++) expect(admitPosthogEvent('file_saved').send).toBe(true)
		vi.stubEnv('POSTHOG_EVENT_DAILY_CAP', 'lots')
		for (let i = 0; i < 50; i++) expect(admitPosthogEvent('loop_installed').send).toBe(true)
	})

	it('resets the count on a new UTC day and logs the previous day once', () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-10-30T23:59:00Z'))
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
		vi.spyOn(logger, 'warn').mockImplementation(() => {})
		for (let i = 0; i < 4; i++) admitPosthogEvent('file_saved')
		expect(admitPosthogEvent('file_saved').send).toBe(false)

		vi.setSystemTime(new Date('2026-10-31T00:01:00Z'))
		expect(admitPosthogEvent('file_saved').send).toBe(true)
		expect(info).toHaveBeenCalledTimes(1)
		expect(info).toHaveBeenCalledWith(
			expect.stringContaining('previous UTC day'),
			expect.objectContaining({
				day: '2026-10-30',
				sentTotal: 3,
				events: { file_saved: { seen: 5, sent: 3, sampledOut: 0, capped: 2 } },
			}),
		)
	})

	describe('sampling', () => {
		it.each(['provenance_edge_written', 'mcp_rate_limit_summary'])('drops %s outright', (event) => {
			vi.spyOn(Math, 'random').mockReturnValue(0)
			expect(admitPosthogEvent(event).send).toBe(false)
		})

		it('sends a sampled event with its rate when the draw is under the rate', () => {
			vi.spyOn(Math, 'random').mockReturnValue(0.01)
			expect(admitPosthogEvent('mcp_tool_call_response_size')).toEqual({
				send: true,
				sampleRate: 0.02,
			})
		})

		it('drops a sampled event when the draw is at or over the rate', () => {
			vi.spyOn(Math, 'random').mockReturnValue(0.5)
			expect(admitPosthogEvent('mcp_handshake').send).toBe(false)
		})

		it.each([
			['agent_session_completed', 0.25],
			['mcp_tool_call', 0.03],
			['runtime_session_ended', 0.02],
			['mcp_tool_call_response_size', 0.02],
			['trigger_match_failed', 0.02],
			['keychain_credential_accessed', 0.02],
			['agent_session_started_with_prompt', 0.25],
			['mcp_misfire_schema_validation_error', 0.25],
			['mcp_alias_use', 0.1],
			['comment_responder_resolved', 0.1],
			['agent_comment_posted', 0.1],
			['relationship_created', 0.1],
			['mention_guard_decision', 0.1],
			['helper_return_skipped', 0.1],
			['orphan_thread_detected', 0.1],
			['knowledge_object_read', 0.1],
			['driver_woken', 0.1],
			['trigger_fired', 0.25],
		])('samples %s at %s', (event, rate) => {
			vi.spyOn(Math, 'random').mockReturnValue(0)
			expect(admitPosthogEvent(event)).toEqual({ send: true, sampleRate: rate })
			vi.spyOn(Math, 'random').mockReturnValue(0.99)
			expect(admitPosthogEvent(event).send).toBe(false)
		})

		it('counts a sampled-out knowledge_object_read as seen for the daily log line', () => {
			vi.useFakeTimers()
			vi.setSystemTime(new Date('2026-12-03T23:59:00Z'))
			const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
			vi.spyOn(Math, 'random').mockReturnValue(0.99)
			for (let i = 0; i < 3; i++) admitPosthogEvent('knowledge_object_read')

			vi.setSystemTime(new Date('2026-12-04T00:01:00Z'))
			admitPosthogEvent('file_saved')
			expect(info).toHaveBeenCalledWith(
				expect.stringContaining('previous UTC day'),
				expect.objectContaining({
					day: '2026-12-03',
					events: { knowledge_object_read: { seen: 3, sent: 0, sampledOut: 3, capped: 0 } },
				}),
			)
		})

		it('does not use up the cap on events that were sampled out', () => {
			vi.spyOn(Math, 'random').mockReturnValue(0.5)
			for (let i = 0; i < 20; i++) admitPosthogEvent('trigger_match_failed')
			vi.spyOn(Math, 'random').mockReturnValue(0)
			expect(admitPosthogEvent('trigger_match_failed').send).toBe(true)
		})
	})
})
