import { describe, expect, it } from 'vitest'
import { FEATURE_AREAS, featureAreaForEvent } from '../analytics-feature-area'

describe('featureAreaForEvent', () => {
	it.each([
		['chat_session_started', 'chats'],
		['chat_session_seeded', 'chats'],
		['chat_reply_posted', 'chats'],
		['turn_sent_back', 'chats'],
		['composer_expanded', 'chats'],
		['composer_expanded_send', 'chats'],
		['turn_check_cap_hit', 'chats'],
		['question_answered', 'chats'],
		['agent_chat_started_message', 'chats'],
		['foryou_card_shown', 'for_you'],
		['foryou_card_action', 'for_you'],
		['foryou_card_default_applied', 'for_you'],
		['push_sent', 'for_you'],
		['sheet_line_answered', 'for_you'],
		['autonomous_action_undone', 'for_you'],
		['ask_reposted', 'for_you'],
		['object_updated', 'objects'],
		['related_map_toggled', 'objects'],
		['bet_status_changed', 'objects'],
		['knowledge_page_viewed', 'objects'],
		['loop_installed', 'loops_triggers'],
		['loop_result_opened', 'loops_triggers'],
		['period_picker_changed', 'loops_triggers'],
		['trigger_updated', 'loops_triggers'],
		['agent_created', 'agents'],
		['agent_session_started', 'agents'],
		['workspace_skill_uploaded', 'agents'],
		['file_saved', 'files_briefings'],
		['desktop_file_moved', 'files_briefings'],
		['file_viewer_page_navigated', 'files_briefings'],
		['integration_connected', 'integrations'],
		['keychain_credential_created', 'integrations'],
		['youtube_tool_called', 'integrations'],
		['youtube_action_decided', 'integrations'],
		['slack.message.posted', 'integrations'],
		['search_performed', 'search'],
		['command_palette_opened', 'search'],
		['voice_session_started', 'voice'],
		['checkout_session_completed', 'billing'],
		['trial_started', 'billing'],
		['trial_converted', 'billing'],
		['subscription_started', 'billing'],
		['subscription_cancelled', 'billing'],
		['renewal_paid', 'billing'],
		['refund_issued', 'billing'],
		['trial_card_rejected_duplicate', 'billing'],
		['workspace_member_joined', 'settings'],
	])('puts %s in %s', (event, area) => {
		expect(featureAreaForEvent(event)).toBe(area)
	})

	it('keeps the narrow agent_chat_ prefix ahead of agent_', () => {
		expect(featureAreaForEvent('agent_chat_message_refused')).toBe('chats')
		expect(featureAreaForEvent('agent_comment_posted')).toBe('agents')
	})

	it('leaves events with no product area without one', () => {
		for (const event of ['$pageview', 'signup_completed', 'workspace_created', 'mcp_tool_call']) {
			expect(featureAreaForEvent(event)).toBeUndefined()
		}
	})

	it('only ever returns a value from the plan list', () => {
		for (const event of ['chat_x', 'foryou_x', 'trigger_x', 'drive_x', 'stripe_x', 'voice_x']) {
			expect(FEATURE_AREAS).toContain(featureAreaForEvent(event))
		}
	})
})
