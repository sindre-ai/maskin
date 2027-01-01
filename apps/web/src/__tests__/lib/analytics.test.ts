import {
	cameFromEmail,
	chatListPositionBucket,
	chatListResultCountBucket,
	commentShape,
	deriveEntryAgentRole,
	deriveSidebarViewport,
	emailAnswerHint,
	secondsSince,
	trackAgentCreated,
	trackAgentOpened,
	trackAgentSessionStarted,
	trackAppActive,
	trackAskBannerDecideClicked,
	trackBetArchived,
	trackBetCreated,
	trackBetStatusChanged,
	trackBriefingViewed,
	trackChatFirstReplyReceived,
	trackChatImageUpload,
	trackChatLeft,
	trackChatListSearchUsed,
	trackChatMessageResent,
	trackChatOpenedFromList,
	trackChatRowAction,
	trackChatSessionStarted,
	trackChatStopClicked,
	trackCommentPosted,
	trackCreditLowShown,
	trackEmailReturn,
	trackEvent,
	trackFileViewerCommentResolved,
	trackFileViewerPageNavigated,
	trackFileViewerPinPlaced,
	trackFileViewerRoundSent,
	trackFileViewerZoomUsed,
	trackFirstResultOpened,
	trackFlowError,
	trackFlowItemOpened,
	trackFlowStep,
	trackForyouCardAction,
	trackForyouCardShown,
	trackKnowledgePageViewed,
	trackLoopResultOpened,
	trackLoopViewCardAction,
	trackLoopViewed,
	trackMiniAppFileViewed,
	trackNavItemClicked,
	trackNotificationOpened,
	trackNpsSurveyDue,
	trackObjectAttachedFile,
	trackObjectCreated,
	trackObjectOpened,
	trackObjectUpdated,
	trackObjectViewed,
	trackObjectsListArrived,
	trackObjectsListGroupToggled,
	trackPeriodPickerChanged,
	trackQuestionAnswered,
	trackRelationshipCreated,
	trackScrollToTop,
	trackSearchFilterChanged,
	trackSidebarToggle,
	trackSidebarWorkspaceSwitcherDismissedImmediately,
	trackSidebarWorkspaceSwitcherOpenAttempted,
	trackSidebarWorkspaceSwitcherOpened,
	trackSindreMessageReceived,
	trackSindreMessageSent,
	trackSpecialistSummonedManually,
	trackTriggerUpdated,
	trackUpgradeClicked,
} from '@/lib/analytics'
import { setStoredActor } from '@/lib/auth'
import { __setInitializedForTesting } from '@/lib/posthog'
import posthog from 'posthog-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

beforeEach(() => {
	localStorage.clear()
	vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(() => {
	__setInitializedForTesting(false)
	vi.restoreAllMocks()
})

describe('trackEvent', () => {
	it('always forwards to posthog.capture — even before posthog is initialised', () => {
		// Regression guard: prior versions silently dropped events when the
		// module-local `initialized` flag was false, which is exactly how the
		// For You onboarding prompt's ship-metric events were lost in prod.
		// posthog-js is safe to call before init; do it anyway.
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackEvent('objects_control_changed', { source: 'objects-page', control: 'status_filter' })

		expect(capture).toHaveBeenCalledTimes(1)
		expect(capture).toHaveBeenCalledWith('objects_control_changed', {
			source: 'objects-page',
			control: 'status_filter',
		})
	})

	it('also emits a console.info line tagged [analytics] when posthog is not initialised, for local dev diagnostics', () => {
		trackEvent('objects_control_changed', { source: 'objects-page', control: 'status_filter' })

		expect(console.info).toHaveBeenCalledTimes(1)
		const [tag, payload] = vi.mocked(console.info).mock.calls[0]
		expect(tag).toBe('[analytics]')
		expect(payload).toMatchObject({
			name: 'objects_control_changed',
			source: 'objects-page',
			control: 'status_filter',
			actorId: null,
		})
		expect(typeof (payload as { ts: string }).ts).toBe('string')
	})

	it('includes the stored actor id when authenticated', () => {
		setStoredActor({ id: 'actor-42', name: 'Sebastian', type: 'human', email: null })

		trackEvent('objects_control_changed', { control: 'sort_by' })

		const [, payload] = vi.mocked(console.info).mock.calls[0]
		expect((payload as { actorId: string | null }).actorId).toBe('actor-42')
	})

	it('never throws even if the actor lookup fails', () => {
		// Force localStorage.getItem to throw, simulating a broken environment
		const original = Storage.prototype.getItem
		Storage.prototype.getItem = () => {
			throw new Error('boom')
		}

		expect(() => trackEvent('objects_control_changed', {})).not.toThrow()

		Storage.prototype.getItem = original
	})

	it('routes through posthog.capture and skips the console fallback once posthog is initialised', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		__setInitializedForTesting(true)

		trackEvent('objects_control_changed', { source: 'objects-page' })

		expect(capture).toHaveBeenCalledTimes(1)
		expect(capture).toHaveBeenCalledWith('objects_control_changed', { source: 'objects-page' })
		// The console fallback only fires when posthog isn't ready.
		expect(console.info).not.toHaveBeenCalled()
	})
})

describe('v1 taxonomy helpers', () => {
	function captureSpy() {
		__setInitializedForTesting(true)
		return vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
	}

	it('bet_created carries the fixed property contract with web source', () => {
		const capture = captureSpy()

		trackBetCreated({ entity_id: 'bet-1', entity_type: 'bet' })

		expect(capture).toHaveBeenCalledWith('bet_created', {
			entity_id: 'bet-1',
			entity_type: 'bet',
			source: 'web',
			flow_id: null,
		})
	})

	it('bet_status_changed includes from/to alongside the property contract', () => {
		const capture = captureSpy()

		trackBetStatusChanged({
			entity_id: 'bet-1',
			entity_type: 'bet',
			from: 'define',
			to: 'active',
		})

		expect(capture).toHaveBeenCalledWith('bet_status_changed', {
			entity_id: 'bet-1',
			entity_type: 'bet',
			source: 'web',
			flow_id: null,
			from: 'define',
			to: 'active',
		})
	})

	it('bet_archived fires for bets only via its typed signature', () => {
		const capture = captureSpy()

		trackBetArchived({ entity_id: 'bet-9', entity_type: 'bet' })

		expect(capture).toHaveBeenCalledWith('bet_archived', expect.objectContaining({ source: 'web' }))
	})

	it('agent_session_started uses entity_type=session', () => {
		const capture = captureSpy()

		trackAgentSessionStarted({ entity_id: 'sess-1', entity_type: 'session' })

		expect(capture).toHaveBeenCalledWith(
			'agent_session_started',
			expect.objectContaining({ entity_id: 'sess-1', entity_type: 'session' }),
		)
	})

	it('chat_session_started carries the entry point + entry_agent_role + participant_count', () => {
		const capture = captureSpy()

		trackChatSessionStarted({
			entity_id: 'sess-7',
			entity_type: 'session',
			entry_point: 'sindre_session',
			entry_agent_role: 'chief-of-staff',
			participant_count: 1,
		})
		trackChatSessionStarted({
			entity_id: 'sess-8',
			entity_type: 'session',
			entry_point: 'agent_one_shot',
			entry_agent_role: 'workspace-coach',
			participant_count: 3,
		})
		trackChatSessionStarted({
			entity_id: 'sess-9',
			entity_type: 'session',
			entry_point: 'sindre_session',
			entry_agent_role: null,
			participant_count: 2,
		})

		expect(capture).toHaveBeenNthCalledWith(1, 'chat_session_started', {
			entity_id: 'sess-7',
			entity_type: 'session',
			source: 'web',
			flow_id: null,
			entry_point: 'sindre_session',
			entry_agent_role: 'chief-of-staff',
			participant_count: 1,
		})
		expect(capture).toHaveBeenNthCalledWith(2, 'chat_session_started', {
			entity_id: 'sess-8',
			entity_type: 'session',
			source: 'web',
			flow_id: null,
			entry_point: 'agent_one_shot',
			entry_agent_role: 'workspace-coach',
			participant_count: 3,
		})
		expect(capture).toHaveBeenNthCalledWith(3, 'chat_session_started', {
			entity_id: 'sess-9',
			entity_type: 'session',
			source: 'web',
			flow_id: null,
			entry_point: 'sindre_session',
			entry_agent_role: null,
			participant_count: 2,
		})
	})

	it('chat_session_started accepts the two person Message entry points', () => {
		const capture = captureSpy()

		for (const entry_point of ['person_message_row', 'person_message_page'] as const) {
			trackChatSessionStarted({
				entity_id: `sess-${entry_point}`,
				entity_type: 'session',
				entry_point,
				entry_agent_role: null,
				participant_count: 1,
			})
			expect(capture).toHaveBeenLastCalledWith(
				'chat_session_started',
				expect.objectContaining({ entry_point, participant_count: 1 }),
			)
		}
	})

	it('sindre_message_sent carries the session id and nothing else', () => {
		const capture = captureSpy()

		trackSindreMessageSent({ session_id: 'sess-42' })

		expect(capture).toHaveBeenCalledWith('sindre_message_sent', {
			session_id: 'sess-42',
		})
	})

	it('sindre_message_received carries session_id, model, and tokens', () => {
		const capture = captureSpy()

		trackSindreMessageReceived({
			session_id: 'sess-42',
			model: 'claude-sonnet-5-5',
			tokens: 128,
		})

		expect(capture).toHaveBeenCalledWith('sindre_message_received', {
			session_id: 'sess-42',
			model: 'claude-sonnet-5-5',
			tokens: 128,
		})
	})

	it('sindre_message_received serialises missing model/tokens as null', () => {
		const capture = captureSpy()

		trackSindreMessageReceived({ session_id: 'sess-7', model: null, tokens: null })

		expect(capture).toHaveBeenCalledWith('sindre_message_received', {
			session_id: 'sess-7',
			model: null,
			tokens: null,
		})
	})

	it('specialist_summoned_manually names the picked agent and its kebab role', () => {
		const capture = captureSpy()

		trackSpecialistSummonedManually({
			entity_id: 'agent-42',
			entity_type: 'agent',
			agent_role: 'growth-strategist',
		})

		expect(capture).toHaveBeenCalledWith('specialist_summoned_manually', {
			entity_id: 'agent-42',
			entity_type: 'agent',
			source: 'web',
			flow_id: null,
			agent_role: 'growth-strategist',
		})
	})

	it('deriveEntryAgentRole kebab-cases actor names and squashes edge cases', () => {
		expect(deriveEntryAgentRole('Chief of Staff')).toBe('chief-of-staff')
		expect(deriveEntryAgentRole('Workspace Coach')).toBe('workspace-coach')
		expect(deriveEntryAgentRole('  Growth-Strategist  ')).toBe('growth-strategist')
		expect(deriveEntryAgentRole('Ops&Ledger')).toBe('ops-ledger')
		expect(deriveEntryAgentRole('')).toBeNull()
		expect(deriveEntryAgentRole('   ')).toBeNull()
		expect(deriveEntryAgentRole(null)).toBeNull()
		expect(deriveEntryAgentRole(undefined)).toBeNull()
	})

	it('comment_posted captures is_reply, attachment_count, is_multiline and length_bucket, never the text', () => {
		const capture = captureSpy()

		trackCommentPosted({
			entity_id: 'task-1',
			entity_type: 'task',
			is_reply: true,
			attachment_count: 2,
			...commentShape('first line\nsecond line'),
			flow_id: 'draft-99',
		})

		expect(capture).toHaveBeenCalledWith('comment_posted', {
			entity_id: 'task-1',
			entity_type: 'task',
			source: 'web',
			is_reply: true,
			attachment_count: 2,
			is_multiline: true,
			length_bucket: '1-50',
			flow_id: 'draft-99',
		})
	})

	it('commentShape buckets the length and flags a line break, ignoring surrounding whitespace', () => {
		expect(commentShape('one line')).toEqual({ is_multiline: false, length_bucket: '1-50' })
		expect(commentShape('a\nb')).toEqual({ is_multiline: true, length_bucket: '1-50' })
		expect(commentShape('line\n')).toEqual({ is_multiline: false, length_bucket: '1-50' })
		expect(commentShape('x'.repeat(51)).length_bucket).toBe('51-200')
		expect(commentShape('x'.repeat(201)).length_bucket).toBe('201-1000')
		expect(commentShape('x'.repeat(1001)).length_bucket).toBe('1000+')
	})

	it('search_filter_changed never sends the participant value (an actor id)', () => {
		const capture = captureSpy()

		trackSearchFilterChanged({
			surface: 'search_view',
			dimension: 'participant',
			action: 'add',
			value: 'actor-uuid-1',
			kind: 'chip',
			via: 'click',
		})
		trackSearchFilterChanged({
			surface: 'search_view',
			dimension: 'status',
			action: 'add',
			value: 'in_progress',
			kind: 'chip',
			via: 'click',
		})

		const [participant, status] = capture.mock.calls.map((c) => c[1] as Record<string, unknown>)
		expect(participant.dimension).toBe('participant')
		expect(participant.value).toBeUndefined()
		expect(JSON.stringify(participant)).not.toContain('actor-uuid-1')
		expect(status.value).toBe('in_progress')
	})

	it('app_active sends once per UTC day for the browser, then again the next day', () => {
		const capture = captureSpy()

		expect(trackAppActive(new Date('2026-11-02T08:00:00Z'))).toBe(true)
		expect(trackAppActive(new Date('2026-11-02T23:59:00Z'))).toBe(false)
		expect(trackAppActive(new Date('2026-11-03T00:01:00Z'))).toBe(true)

		expect(capture).toHaveBeenCalledTimes(2)
		expect(capture).toHaveBeenNthCalledWith(1, 'app_active', { utc_day: '2026-11-02' })
	})

	it('app_active skips a day already stored by an earlier page load', () => {
		const capture = captureSpy()
		localStorage.setItem('maskin-app-active-day', '2026-11-04')

		expect(trackAppActive(new Date('2026-11-04T10:00:00Z'))).toBe(false)
		expect(capture).not.toHaveBeenCalled()
	})

	it('app_active still sends once when storage is unavailable', () => {
		const capture = captureSpy()
		vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
			throw new Error('SecurityError')
		})
		const now = new Date('2026-11-05T10:00:00Z')

		expect(trackAppActive(now)).toBe(true)
		expect(trackAppActive(now)).toBe(false)
		expect(capture).toHaveBeenCalledTimes(1)
	})

	it('nps_survey_due sends once per UTC day for the browser, with no properties', () => {
		const capture = captureSpy()

		expect(trackNpsSurveyDue(new Date('2026-11-20T08:00:00Z'))).toBe(true)
		expect(trackNpsSurveyDue(new Date('2026-11-20T23:59:00Z'))).toBe(false)
		expect(trackNpsSurveyDue(new Date('2026-11-21T00:01:00Z'))).toBe(true)

		expect(capture).toHaveBeenCalledTimes(2)
		expect(capture).toHaveBeenNthCalledWith(1, 'nps_survey_due', {})
	})

	it('nps_survey_due skips a day already stored by an earlier page load', () => {
		const capture = captureSpy()
		localStorage.setItem('maskin-nps-survey-due-day', '2026-11-22')

		expect(trackNpsSurveyDue(new Date('2026-11-22T10:00:00Z'))).toBe(false)
		expect(capture).not.toHaveBeenCalled()
	})

	it('relationship_created records the edge type as a custom prop', () => {
		const capture = captureSpy()

		trackRelationshipCreated({
			entity_id: 'rel-1',
			entity_type: 'relationship',
			relationship_type: 'informs',
		})

		expect(capture).toHaveBeenCalledWith(
			'relationship_created',
			expect.objectContaining({ relationship_type: 'informs' }),
		)
	})

	describe('object_updated (Bulk-select ship-metric event)', () => {
		it('carries object_id + the four bespoke props for a single status change', () => {
			const capture = captureSpy()

			trackObjectUpdated({
				object_id: 'obj-1',
				mutation_type: 'status',
				via: 'single',
				bulk_batch_size: 1,
			})

			expect(capture).toHaveBeenCalledWith('object_updated', {
				object_id: 'obj-1',
				mutation_type: 'status',
				via: 'single',
				bulk_batch_size: 1,
			})
		})

		it('records via=bulk with the selected count for a bulk mutation', () => {
			const capture = captureSpy()

			trackObjectUpdated({
				object_id: 'obj-9',
				mutation_type: 'field',
				via: 'bulk',
				bulk_batch_size: 12,
			})

			expect(capture).toHaveBeenCalledWith('object_updated', {
				object_id: 'obj-9',
				mutation_type: 'field',
				via: 'bulk',
				bulk_batch_size: 12,
			})
		})

		it('accepts mutation_type=delete for a single-object delete', () => {
			const capture = captureSpy()

			trackObjectUpdated({
				object_id: 'obj-3',
				mutation_type: 'delete',
				via: 'single',
				bulk_batch_size: 1,
			})

			expect(capture).toHaveBeenCalledWith(
				'object_updated',
				expect.objectContaining({ mutation_type: 'delete', via: 'single' }),
			)
		})
	})

	it('object_created carries object_subtype and the shared base contract', () => {
		const capture = captureSpy()

		trackObjectCreated({
			entity_id: 'obj-42',
			entity_type: 'object',
			object_subtype: 'bet',
		})

		expect(capture).toHaveBeenCalledWith(
			'object_created',
			expect.objectContaining({
				entity_id: 'obj-42',
				entity_type: 'object',
				object_subtype: 'bet',
				source: 'web',
			}),
		)
	})

	it('agent_created fires under its fixed entity type', () => {
		const capture = captureSpy()

		trackAgentCreated({ entity_id: 'agent-5', entity_type: 'agent' })

		expect(capture).toHaveBeenCalledWith(
			'agent_created',
			expect.objectContaining({ entity_id: 'agent-5', entity_type: 'agent' }),
		)
	})

	it('trigger_updated fires the standalone-trigger save success metric', () => {
		const capture = captureSpy()

		trackTriggerUpdated({ entity_id: 'trg-2', entity_type: 'trigger' })

		expect(capture).toHaveBeenCalledWith(
			'trigger_updated',
			expect.objectContaining({ entity_id: 'trg-2', entity_type: 'trigger', source: 'web' }),
		)
	})

	it('ask_banner_decide_clicked carries {loopId, pendingCount} for the loops-v4-polish falsification metric', () => {
		const capture = captureSpy()

		trackAskBannerDecideClicked({ loopId: 'loop-42', pendingCount: 3 })

		expect(capture).toHaveBeenCalledWith('ask_banner_decide_clicked', {
			loopId: 'loop-42',
			pendingCount: 3,
		})
	})

	it('object_attached_file carries file_id and parent entity type', () => {
		const capture = captureSpy()

		trackObjectAttachedFile({
			entity_id: 'bet-1',
			entity_type: 'bet',
			file_id: 'file-1',
			parent_entity_type: 'bet',
		})

		expect(capture).toHaveBeenCalledWith(
			'object_attached_file',
			expect.objectContaining({
				entity_id: 'bet-1',
				file_id: 'file-1',
				parent_entity_type: 'bet',
			}),
		)
	})

	it('knowledge_page_viewed carries ids only', () => {
		const capture = captureSpy()

		trackKnowledgePageViewed({ entity_id: 'k-1', entity_type: 'knowledge' })

		expect(capture).toHaveBeenCalledWith('knowledge_page_viewed', {
			entity_id: 'k-1',
			entity_type: 'knowledge',
			source: 'web',
			flow_id: null,
		})
	})

	it('briefing_viewed says which kind of briefing was opened', () => {
		const capture = captureSpy()

		trackBriefingViewed({ entity_id: 'file-9', entity_type: 'file', kind: 'story' })

		expect(capture).toHaveBeenCalledWith('briefing_viewed', {
			entity_id: 'file-9',
			entity_type: 'file',
			source: 'web',
			flow_id: null,
			kind: 'story',
		})
	})

	it('object_viewed carries the object type and the objects feature area, ids only', () => {
		const capture = captureSpy()

		trackObjectViewed({ entity_id: 'k-1', object_type: 'knowledge' })

		expect(capture).toHaveBeenCalledWith('object_viewed', {
			entity_id: 'k-1',
			entity_type: 'object',
			source: 'web',
			flow_id: null,
			object_type: 'knowledge',
			feature_area: 'objects',
		})
	})

	it('object_opened carries the source run and the maker type, ids and categories only', () => {
		const capture = captureSpy()

		trackObjectOpened({
			entity_id: 'o-1',
			object_subtype: 'insight',
			source_session_id: 's-1',
			created_by_actor_type: 'agent',
		})

		expect(capture).toHaveBeenCalledWith('object_opened', {
			entity_id: 'o-1',
			entity_type: 'object',
			source: 'web',
			flow_id: null,
			object_subtype: 'insight',
			source_session_id: 's-1',
			created_by_actor_type: 'agent',
			feature_area: 'objects',
		})
	})

	it('flow_item_opened carries the flow and the run that made the result', () => {
		const capture = captureSpy()

		trackFlowItemOpened({
			entity_id: 'o-1',
			loop_id: 'l-1',
			object_subtype: 'task',
			source_session_id: 's-1',
			created_by_actor_type: 'agent',
		})

		expect(capture).toHaveBeenCalledWith('flow_item_opened', {
			entity_id: 'o-1',
			entity_type: 'object',
			source: 'web',
			flow_id: null,
			loop_id: 'l-1',
			object_subtype: 'task',
			source_session_id: 's-1',
			created_by_actor_type: 'agent',
			feature_area: 'loops',
		})
	})

	it('trackLoopViewCardAction sends the surface, the actor type, the action and ids only', () => {
		const capture = captureSpy()

		trackLoopViewCardAction({
			entity_id: 'o-1',
			object_type: 'bet',
			loop_id: 'l-1',
			action: 'status_change',
		})

		expect(capture).toHaveBeenCalledWith('loop_view_card_action', {
			entity_id: 'o-1',
			entity_type: 'object',
			source: 'web',
			flow_id: null,
			surface: 'loop_view',
			actor_type: 'human',
			action: 'status_change',
			object_type: 'bet',
			loop_id: 'l-1',
		})
	})

	it('period_picker_changed carries the flow, the period name and where it was picked, no dates', () => {
		const capture = captureSpy()

		trackPeriodPickerChanged({ flow_id: 'l-1', period: 'last_week', location: 'targets' })

		expect(capture).toHaveBeenCalledWith('period_picker_changed', {
			flow_id: 'l-1',
			period: 'last_week',
			location: 'targets',
			feature_area: 'loops_triggers',
		})
	})

	it('loop_result_opened carries ids and the kind of result only', () => {
		const capture = captureSpy()

		trackLoopResultOpened({ entity_id: 'l-1', result_kind: 'briefing' })

		expect(capture).toHaveBeenCalledWith('loop_result_opened', {
			entity_id: 'l-1',
			entity_type: 'loop',
			source: 'web',
			flow_id: null,
			result_kind: 'briefing',
			feature_area: 'loops_triggers',
		})
	})
	it('loop_viewed and agent_opened carry their feature area', () => {
		const capture = captureSpy()

		trackLoopViewed({ entity_id: 'l-1' })
		trackAgentOpened({ entity_id: 'a-1' })

		expect(capture).toHaveBeenNthCalledWith(1, 'loop_viewed', {
			entity_id: 'l-1',
			entity_type: 'loop',
			source: 'web',
			flow_id: null,
			feature_area: 'loops_triggers',
		})
		expect(capture).toHaveBeenNthCalledWith(2, 'agent_opened', {
			entity_id: 'a-1',
			entity_type: 'agent',
			source: 'web',
			flow_id: null,
			feature_area: 'agents',
		})
	})

	it('chat_first_reply_received and chat_left carry the conversation id and the chats feature area', () => {
		const capture = captureSpy()

		trackChatFirstReplyReceived({ entity_id: 'c-1', latency_ms: 1200 })
		trackChatLeft({ entity_id: 'c-1', outcome: 'abandoned' })

		expect(capture).toHaveBeenNthCalledWith(1, 'chat_first_reply_received', {
			entity_id: 'c-1',
			entity_type: 'conversation',
			source: 'web',
			flow_id: null,
			latency_ms: 1200,
			session_id: null,
			feature_area: 'chats',
		})
		expect(capture).toHaveBeenNthCalledWith(2, 'chat_left', {
			entity_id: 'c-1',
			entity_type: 'conversation',
			source: 'web',
			flow_id: null,
			outcome: 'abandoned',
			feature_area: 'chats',
		})
	})

	it('chat_stop_clicked names the run that was stopped and how long it had been going', () => {
		const capture = captureSpy()

		trackChatStopClicked({ session_id: 's-1', seconds_running: 42 })

		expect(capture).toHaveBeenCalledWith('chat_stop_clicked', {
			entity_id: 's-1',
			entity_type: 'session',
			source: 'web',
			flow_id: null,
			session_id: 's-1',
			seconds_running: 42,
			feature_area: 'chats',
		})
	})

	it('chat_message_resent carries the conversation id and the gap in seconds', () => {
		const capture = captureSpy()

		trackChatMessageResent({ entity_id: 'c-1', seconds_since_previous: 20 })

		expect(capture).toHaveBeenCalledWith('chat_message_resent', {
			entity_id: 'c-1',
			entity_type: 'conversation',
			source: 'web',
			flow_id: null,
			seconds_since_previous: 20,
			feature_area: 'chats',
		})
	})

	it('credit_low_shown fires once per notice and plan per page load', () => {
		const capture = captureSpy()

		trackCreditLowShown({ placement: 'banner', plan: 'trial' })
		trackCreditLowShown({ placement: 'banner', plan: 'trial' })
		trackCreditLowShown({ placement: 'object_chip', plan: 'trial' })

		expect(capture).toHaveBeenCalledTimes(2)
		expect(capture).toHaveBeenCalledWith('credit_low_shown', {
			placement: 'object_chip',
			plan: 'trial',
			feature_area: 'billing',
		})
	})

	it('upgrade_clicked says where the button was and which plan it asked for', () => {
		const capture = captureSpy()

		trackUpgradeClicked({ source: 'billing_settings', target_plan: 'pro', current_plan: 'trial' })

		expect(capture).toHaveBeenCalledWith('upgrade_clicked', {
			source: 'billing_settings',
			target_plan: 'pro',
			current_plan: 'trial',
			feature_area: 'billing',
		})
	})

	it('upgrade_clicked says cap_notice when the click came from the plan-used-up mail', () => {
		const capture = captureSpy()

		trackUpgradeClicked({ source: 'cap_notice', target_plan: 'pro', current_plan: 'trial' })

		expect(capture).toHaveBeenCalledWith('upgrade_clicked', {
			source: 'cap_notice',
			target_plan: 'pro',
			current_plan: 'trial',
			feature_area: 'billing',
		})
	})

	it('mini_app_file_viewed carries the fixed property contract for a file open', () => {
		const capture = captureSpy()

		trackMiniAppFileViewed({
			entity_id: 'file-1',
			entity_type: 'file',
		})

		expect(capture).toHaveBeenCalledWith('mini_app_file_viewed', {
			entity_id: 'file-1',
			entity_type: 'file',
			source: 'web',
			flow_id: null,
		})
	})

	it('mini_app_file_viewed defaults source to web and flow_id to null when omitted', () => {
		const capture = captureSpy()

		trackMiniAppFileViewed({ entity_id: 'file-2', entity_type: 'file' })

		expect(capture).toHaveBeenCalledWith('mini_app_file_viewed', {
			entity_id: 'file-2',
			entity_type: 'file',
			source: 'web',
			flow_id: null,
		})
	})

	it('sidebar.workspace_switcher.opened carries the workspaceId and pointerType', () => {
		const capture = captureSpy()

		trackSidebarWorkspaceSwitcherOpened({ workspaceId: 'ws-42', pointerType: 'touch' })

		expect(capture).toHaveBeenCalledWith('sidebar.workspace_switcher.opened', {
			workspaceId: 'ws-42',
			pointerType: 'touch',
		})
	})

	it('sidebar.workspace_switcher.open_attempted carries the workspaceId and pointerType', () => {
		const capture = captureSpy()

		trackSidebarWorkspaceSwitcherOpenAttempted({ workspaceId: 'ws-42', pointerType: 'touch' })

		expect(capture).toHaveBeenCalledWith('sidebar.workspace_switcher.open_attempted', {
			workspaceId: 'ws-42',
			pointerType: 'touch',
		})
	})

	it('sidebar.workspace_switcher.dismissed_immediately carries the workspaceId and openMs', () => {
		const capture = captureSpy()

		trackSidebarWorkspaceSwitcherDismissedImmediately({ workspaceId: 'ws-42', openMs: 12 })

		expect(capture).toHaveBeenCalledWith('sidebar.workspace_switcher.dismissed_immediately', {
			workspaceId: 'ws-42',
			openMs: 12,
		})
	})

	it('sidebar_toggle carries state, viewport, and object_id for the exit-gate query', () => {
		const capture = captureSpy()

		trackSidebarToggle({ state: 'open', viewport: 'desktop', object_id: 'obj-1' })
		trackSidebarToggle({ state: 'closed', viewport: 'mobile', object_id: 'obj-1' })

		expect(capture).toHaveBeenNthCalledWith(1, 'sidebar_toggle', {
			state: 'open',
			viewport: 'desktop',
			object_id: 'obj-1',
		})
		expect(capture).toHaveBeenNthCalledWith(2, 'sidebar_toggle', {
			state: 'closed',
			viewport: 'mobile',
			object_id: 'obj-1',
		})
	})

	it('deriveSidebarViewport maps widths onto the bet breakpoints', () => {
		expect(deriveSidebarViewport(320)).toBe('mobile')
		expect(deriveSidebarViewport(767)).toBe('mobile')
		expect(deriveSidebarViewport(768)).toBe('tablet')
		expect(deriveSidebarViewport(1023)).toBe('tablet')
		expect(deriveSidebarViewport(1024)).toBe('desktop')
		expect(deriveSidebarViewport(1920)).toBe('desktop')
	})

	it('nav_item_clicked carries the stable item_key and top-nav source', () => {
		const capture = captureSpy()

		trackNavItemClicked({ item_key: 'marketplace', source: 'top-nav' })

		expect(capture).toHaveBeenCalledWith('nav_item_clicked', {
			item_key: 'marketplace',
			source: 'top-nav',
		})
	})

	it('nav_item_clicked flips the source to footer when emitted from a footer nav entry', () => {
		const capture = captureSpy()

		trackNavItemClicked({ item_key: 'marketplace', source: 'footer' })

		expect(capture).toHaveBeenCalledWith('nav_item_clicked', {
			item_key: 'marketplace',
			source: 'footer',
		})
	})

	it('scroll_to_top carries entity_id/entity_type/object_subtype so the correlation join runs without aliasing', () => {
		const capture = captureSpy()

		trackScrollToTop({
			entity_id: 'bet-42',
			entity_type: 'object',
			object_subtype: 'bet',
			scroll_depth_at_start_px: 1600,
			viewports_scrolled: 2,
		})

		expect(capture).toHaveBeenCalledWith('scroll_to_top', {
			entity_id: 'bet-42',
			entity_type: 'object',
			source: 'web',
			flow_id: null,
			object_subtype: 'bet',
			scroll_depth_at_start_px: 1600,
			viewports_scrolled: 2,
		})
	})

	it('objects_list_arrived carries nav_type and objectType for the bet denominator', () => {
		const capture = captureSpy()

		trackObjectsListArrived({ nav_type: 'back', objectType: 'bet' })

		expect(capture).toHaveBeenCalledWith('objects_list_arrived', {
			nav_type: 'back',
			objectType: 'bet',
		})
	})

	it('objects_list_arrived carries duration_ms when given, and omits it otherwise', () => {
		const capture = captureSpy()

		trackObjectsListArrived({ nav_type: 'direct', objectType: 'bet', duration_ms: 420 })
		trackObjectsListArrived({ nav_type: 'direct', objectType: 'bet' })

		expect(capture).toHaveBeenNthCalledWith(1, 'objects_list_arrived', {
			nav_type: 'direct',
			objectType: 'bet',
			duration_ms: 420,
		})
		expect(capture).toHaveBeenNthCalledWith(2, 'objects_list_arrived', {
			nav_type: 'direct',
			objectType: 'bet',
		})
	})

	it('objects_list_arrived accepts direct and link for the always-emit path', () => {
		const capture = captureSpy()

		trackObjectsListArrived({ nav_type: 'direct', objectType: null })
		trackObjectsListArrived({ nav_type: 'link', objectType: 'task' })

		expect(capture).toHaveBeenNthCalledWith(1, 'objects_list_arrived', {
			nav_type: 'direct',
			objectType: null,
		})
		expect(capture).toHaveBeenNthCalledWith(2, 'objects_list_arrived', {
			nav_type: 'link',
			objectType: 'task',
		})
	})

	it('objects_list_group_toggled carries source, expanded, and objectType for the bet numerator', () => {
		const capture = captureSpy()

		trackObjectsListGroupToggled({ source: 'user', expanded: true, objectType: 'bet' })

		expect(capture).toHaveBeenCalledWith('objects_list_group_toggled', {
			source: 'user',
			expanded: true,
			objectType: 'bet',
		})
	})

	it('objects_list_group_toggled accepts the system source for restore wire-verification', () => {
		const capture = captureSpy()

		trackObjectsListGroupToggled({ source: 'system', expanded: false, objectType: null })

		expect(capture).toHaveBeenCalledWith('objects_list_group_toggled', {
			source: 'system',
			expanded: false,
			objectType: null,
		})
	})

	describe('foryou_card_shown / foryou_card_action (Direction A instrumentation)', () => {
		it('foryou_card_shown carries card_kind + card_id for the denominator', () => {
			const capture = captureSpy()

			trackForyouCardShown({ card_kind: 'decision', card_id: 'bet-1' })

			expect(capture).toHaveBeenCalledWith('foryou_card_shown', {
				card_kind: 'decision',
				card_id: 'bet-1',
			})
		})

		it('foryou_card_action carries card_kind + card_id + action_id for the numerator', () => {
			const capture = captureSpy()

			trackForyouCardAction({
				card_kind: 'decision',
				card_id: 'bet-1',
				action_id: 'quick_reply:approved',
			})

			expect(capture).toHaveBeenCalledWith('foryou_card_action', {
				card_kind: 'decision',
				card_id: 'bet-1',
				action_id: 'quick_reply:approved',
				seconds_to_action: null,
				session_id: null,
				answered_by_default: false,
			})
		})

		it('foryou_card_action adds the seconds since the card was raised and the run that raised it', () => {
			const capture = captureSpy()

			trackForyouCardAction({
				card_kind: 'decision',
				card_id: 'bet-1',
				action_id: 'quick_reply:approved',
				seconds_to_action: 95,
				session_id: 'run-1',
			})

			expect(capture).toHaveBeenCalledWith('foryou_card_action', {
				card_kind: 'decision',
				card_id: 'bet-1',
				action_id: 'quick_reply:approved',
				seconds_to_action: 95,
				session_id: 'run-1',
				answered_by_default: false,
			})
		})

		it('secondsSince rounds to whole seconds, never goes negative and is null without a time', () => {
			const now = Date.parse('2026-11-11T10:02:00Z')

			expect(secondsSince('2026-11-11T10:00:30.400Z', now)).toBe(90)
			expect(secondsSince('2026-11-11T10:05:00Z', now)).toBe(0)
			expect(secondsSince(null, now)).toBeNull()
			expect(secondsSince('not a date', now)).toBeNull()
		})
	})
})

describe('trackChatImageUpload', () => {
	const originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
	const originalMaxTouchDescriptor = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints')

	function setUserAgent(value: string) {
		Object.defineProperty(navigator, 'userAgent', { value, configurable: true })
	}

	function setMaxTouchPoints(value: number) {
		Object.defineProperty(navigator, 'maxTouchPoints', { value, configurable: true })
	}

	afterEach(() => {
		if (originalUserAgentDescriptor) {
			Object.defineProperty(navigator, 'userAgent', originalUserAgentDescriptor)
		}
		if (originalMaxTouchDescriptor) {
			Object.defineProperty(navigator, 'maxTouchPoints', originalMaxTouchDescriptor)
		}
	})

	function captureSpy() {
		__setInitializedForTesting(true)
		return vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
	}

	it('emits platform=ios for an iPhone user-agent', () => {
		const capture = captureSpy()
		setUserAgent(
			'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
		)

		trackChatImageUpload({ outcome: 'success' })

		expect(capture).toHaveBeenCalledWith('chat_image_upload', {
			platform: 'ios',
			outcome: 'success',
		})
	})

	it('emits platform=ios for an iPadOS 13+ user-agent that masquerades as Macintosh', () => {
		const capture = captureSpy()
		setUserAgent(
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
		)
		setMaxTouchPoints(5)

		trackChatImageUpload({ outcome: 'failure' })

		expect(capture).toHaveBeenCalledWith('chat_image_upload', {
			platform: 'ios',
			outcome: 'failure',
		})
	})

	it('emits platform=web for desktop Chrome on Windows', () => {
		const capture = captureSpy()
		setUserAgent(
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
		)
		setMaxTouchPoints(0)

		trackChatImageUpload({ outcome: 'success' })

		expect(capture).toHaveBeenCalledWith('chat_image_upload', {
			platform: 'web',
			outcome: 'success',
		})
	})

	it('emits platform=web for Android Chrome (not conflated with iOS)', () => {
		const capture = captureSpy()
		setUserAgent(
			'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
		)
		setMaxTouchPoints(5)

		trackChatImageUpload({ outcome: 'success' })

		expect(capture).toHaveBeenCalledWith('chat_image_upload', {
			platform: 'web',
			outcome: 'success',
		})
	})
})

describe('file_viewer events', () => {
	function captureSpy() {
		__setInitializedForTesting(true)
		return vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
	}

	// The `source` enum on comment_posted was extended to include 'file_viewer'
	// so the "≥40% comment-after-view within 24h" success criterion can attribute
	// review-viewer comments correctly. Without this the source lands as `web`
	// and the numerator on that funnel is unmeasurable.
	it('comment_posted accepts source="file_viewer" (enum extension)', () => {
		const capture = captureSpy()

		trackCommentPosted({
			entity_id: 'file-1',
			entity_type: 'file',
			is_reply: false,
			attachment_count: 0,
			...commentShape('centered logo drifts on scroll'),
			source: 'file_viewer',
		})

		expect(capture).toHaveBeenCalledWith(
			'comment_posted',
			expect.objectContaining({
				entity_id: 'file-1',
				entity_type: 'file',
				source: 'file_viewer',
			}),
		)
	})

	it('file_viewer_zoom_used carries mode, zoom_level, file_id', () => {
		const capture = captureSpy()

		trackFileViewerZoomUsed({ file_id: 'file-1', mode: 'fit', zoom_level: 0.85 })

		expect(capture).toHaveBeenCalledWith('file_viewer_zoom_used', {
			file_id: 'file-1',
			mode: 'fit',
			zoom_level: 0.85,
		})
	})

	it('file_viewer_page_navigated carries to_page, from_page, file_id, total_pages', () => {
		const capture = captureSpy()

		trackFileViewerPageNavigated({
			file_id: 'file-1',
			from_page: 3,
			to_page: 4,
			total_pages: 12,
		})

		expect(capture).toHaveBeenCalledWith('file_viewer_page_navigated', {
			file_id: 'file-1',
			from_page: 3,
			to_page: 4,
			total_pages: 12,
		})
	})

	it('file_viewer_pin_placed carries file_id, page, variant', () => {
		const capture = captureSpy()

		trackFileViewerPinPlaced({ file_id: 'file-1', page: 2, variant: 'deck' })

		expect(capture).toHaveBeenCalledWith('file_viewer_pin_placed', {
			file_id: 'file-1',
			page: 2,
			variant: 'deck',
		})
	})

	it('file_viewer_round_sent carries file_id, comment_count, attaching_object_id, driver_id, round_id', () => {
		const capture = captureSpy()

		trackFileViewerRoundSent({
			file_id: 'file-1',
			comment_count: 5,
			attaching_object_id: 'bet-42',
			driver_id: 'actor-99',
			round_id: 'round-abc',
		})

		expect(capture).toHaveBeenCalledWith('file_viewer_round_sent', {
			file_id: 'file-1',
			comment_count: 5,
			attaching_object_id: 'bet-42',
			driver_id: 'actor-99',
			round_id: 'round-abc',
		})
	})

	it('file_viewer_comment_resolved carries file_id, comment_id, resolved_by', () => {
		const capture = captureSpy()

		trackFileViewerCommentResolved({
			file_id: 'file-1',
			comment_id: 'cmt-1',
			resolved_by: 'actor-99',
		})

		expect(capture).toHaveBeenCalledWith('file_viewer_comment_resolved', {
			file_id: 'file-1',
			comment_id: 'cmt-1',
			resolved_by: 'actor-99',
		})
	})
})

describe('email_return', () => {
	beforeEach(() => {
		sessionStorage.clear()
		__setInitializedForTesting(true)
	})

	it('fires once on the first app_active after arriving with surface=email', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackEmailReturn('app_active', '?surface=email')).toBe(true)
		expect(trackEmailReturn('foryou_card_shown')).toBe(false)
		expect(capture).toHaveBeenCalledTimes(1)
		expect(capture).toHaveBeenCalledWith('email_return', { via: 'app_active' })
	})

	it('fires on a For You event when that comes first', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackEmailReturn('foryou_card_action', '?surface=email')).toBe(true)
		expect(capture).toHaveBeenCalledWith('email_return', { via: 'foryou_card_action' })
	})

	it('carries the block of the mail the button sat in, and drops an unknown one', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackEmailReturn('app_active', '?surface=email&block=pick')).toBe(true)
		expect(capture).toHaveBeenCalledWith('email_return', { via: 'app_active', block: 'pick' })
		sessionStorage.clear()
		expect(trackEmailReturn('app_active', '?surface=email&block=junk')).toBe(true)
		expect(capture).toHaveBeenLastCalledWith('email_return', { via: 'app_active' })
	})

	it('accepts the block names the daily mail uses', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		for (const block of ['security', 'new', 'waiting', 'more', 'footer', 'summary']) {
			sessionStorage.clear()
			expect(trackEmailReturn('app_active', `?surface=email&block=${block}`)).toBe(true)
			expect(capture).toHaveBeenLastCalledWith('email_return', { via: 'app_active', block })
		}
	})

	it('does not fire without the email tag', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackEmailReturn('app_active', '?surface=web')).toBe(false)
		expect(trackEmailReturn('app_active', '')).toBe(false)
		expect(capture).not.toHaveBeenCalled()
	})
})

describe('answers that come from the daily mail', () => {
	const CARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
	const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

	beforeEach(() => {
		sessionStorage.clear()
		__setInitializedForTesting(true)
	})

	it('a card answer says surface email after arriving with the mail marker', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		trackEmailReturn('app_active', '?surface=email&block=waiting')
		trackForyouCardAction({ card_kind: 'decision', card_id: CARD, action_id: 'send_all_9' })
		expect(capture).toHaveBeenCalledWith(
			'foryou_card_action',
			expect.objectContaining({ card_id: CARD, surface: 'email' }),
		)
	})

	it('a card answer without the marker has no surface of its own, so the client keeps web', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		trackForyouCardAction({ card_kind: 'decision', card_id: CARD, action_id: 'send_all_9' })
		const props = capture.mock.calls.find(([name]) => name === 'foryou_card_action')?.[1]
		expect(props).not.toHaveProperty('surface')
	})

	it('when the link opened one card, only that card counts as answered from the mail', () => {
		sessionStorage.setItem('maskin-email-arrival', 'sent')
		sessionStorage.setItem('maskin-email-arrival-object', CARD)
		expect(cameFromEmail(CARD)).toBe(true)
		expect(cameFromEmail(CARD.toUpperCase())).toBe(true)
		expect(cameFromEmail(OTHER)).toBe(false)
	})

	it('when the link opened the workspace home, any card answered after it counts', () => {
		sessionStorage.setItem('maskin-email-arrival', 'sent')
		expect(cameFromEmail(OTHER)).toBe(true)
	})

	it('reads the answer a mail button chose, only with the mail marker and a plain id', () => {
		expect(emailAnswerHint('?surface=email&block=waiting&answer=send_all_9')).toBe('send_all_9')
		expect(emailAnswerHint('?answer=send_all_9')).toBeNull()
		expect(emailAnswerHint('?surface=email&answer=Send%20all')).toBeNull()
		expect(emailAnswerHint('?surface=email')).toBeNull()
	})
})

describe('notification_opened', () => {
	beforeEach(() => {
		sessionStorage.clear()
		__setInitializedForTesting(true)
	})

	it('fires once with the id, type and source after arriving from a browser notification', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackNotificationOpened('?notification=n-1&notification_type=needs_input')).toBe(true)
		expect(capture).toHaveBeenCalledWith('notification_opened', {
			notification_id: 'n-1',
			type: 'needs_input',
			source: 'web_push',
		})
	})

	it('does not fire a second time for a reload of the same link, but does for another notification', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackNotificationOpened('?notification=n-1&notification_type=message')).toBe(true)
		expect(trackNotificationOpened('?notification=n-1&notification_type=message')).toBe(false)
		expect(trackNotificationOpened()).toBe(false)
		expect(trackNotificationOpened('?notification=n-2&notification_type=message')).toBe(true)
		expect(capture).toHaveBeenCalledTimes(2)
	})

	it('drops a type that is not a plain category and sends nothing for a malformed id', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		expect(trackNotificationOpened('?notification=n-3&notification_type=Hello%20there')).toBe(true)
		expect(capture).toHaveBeenLastCalledWith('notification_opened', {
			notification_id: 'n-3',
			source: 'web_push',
		})
		sessionStorage.clear()
		expect(trackNotificationOpened('?notification=a%20b%20c')).toBe(false)
		expect(trackNotificationOpened('?surface=web')).toBe(false)
		expect(capture).toHaveBeenCalledTimes(1)
	})
})

describe('flow_step and flow_error', () => {
	it('flow_step carries where the flow started and a timed duration when given', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackFlowStep({
			flow: 'agent_computer',
			step: 'first_frame',
			flowId: 'flow-e',
			durationMs: 812.6,
			from: 'agent_page',
		})

		expect(capture).toHaveBeenCalledWith('flow_step', {
			flow: 'agent_computer',
			step: 'first_frame',
			flow_id: 'flow-e',
			surface: 'web',
			duration_ms: 813,
			from: 'agent_page',
		})
	})

	it('flow_step carries flow, step, flow_id, surface and a null duration on the first step', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackFlowStep({ flow: 'agent_computer', step: 'view_opened', flowId: 'flow-a' })

		expect(capture).toHaveBeenCalledWith('flow_step', {
			flow: 'agent_computer',
			step: 'view_opened',
			flow_id: 'flow-a',
			surface: 'web',
			duration_ms: null,
		})
	})

	it('flow_step sets duration_ms from the previous step of the same flow_id', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackFlowStep({ flow: 'agent_computer', step: 'view_opened', flowId: 'flow-b' })
		trackFlowStep({ flow: 'agent_computer', step: 'take_over_started', flowId: 'flow-b' })

		const second = capture.mock.calls[1][1] as { duration_ms: unknown }
		expect(typeof second.duration_ms).toBe('number')
	})

	it('flow_step sends nothing for a step outside the vocabulary', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		// @ts-expect-error unknown step names fail the type check
		trackFlowStep({ flow: 'agent_computer', step: 'not_a_step', flowId: 'flow-c' })

		expect(capture).not.toHaveBeenCalled()
	})

	it('flow_error carries a category and nothing else free-form', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackFlowError({
			flow: 'agent_computer',
			step: 'view_opened',
			flowId: 'flow-d',
			errorCategory: 'connection_lost',
		})

		expect(capture).toHaveBeenCalledWith('flow_error', {
			flow: 'agent_computer',
			step: 'view_opened',
			flow_id: 'flow-d',
			surface: 'web',
			error_category: 'connection_lost',
		})
	})
})

describe('chat list use', () => {
	it('chat_opened_from_list carries the source, section and a position bucket, nothing else', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackChatOpenedFromList({ source: 'list', section: 'unread', position: 7 })

		expect(capture).toHaveBeenCalledWith('chat_opened_from_list', {
			source: 'list',
			section: 'unread',
			position_bucket: '4_10',
			platform: 'web',
			feature_area: 'chats',
		})
	})

	it('chat_list_search_used carries a result count bucket and no text', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackChatListSearchUsed({ result_count: 0 })

		expect(capture).toHaveBeenCalledWith('chat_list_search_used', {
			result_count_bucket: '0',
			feature_area: 'chats',
		})
	})

	it('chat_opened_from_list adds marker, filter and group_by when the v2 list sends them', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackChatOpenedFromList({
			source: 'list',
			section: 'earlier',
			position: 1,
			marker: 'error',
			filter: 'unread',
			group_by: 'type',
		})

		expect(capture).toHaveBeenCalledWith('chat_opened_from_list', {
			source: 'list',
			section: 'earlier',
			position_bucket: '1',
			marker: 'error',
			filter: 'unread',
			group_by: 'type',
			platform: 'web',
			feature_area: 'chats',
		})
	})

	it('question_answered carries whole seconds since the card was shown, nothing else', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackQuestionAnswered({ seconds_since_shown: 12.6 })

		expect(capture).toHaveBeenCalledWith('question_answered', {
			seconds_since_shown: 13,
			feature_area: 'chats',
		})
	})

	it('chat_row_action carries the action and how it was reached, nothing else', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackChatRowAction({ action: 'retry', via: 'hover' })

		expect(capture).toHaveBeenCalledWith('chat_row_action', {
			action: 'retry',
			via: 'hover',
			feature_area: 'chats',
		})
	})

	it('chat_list_search_used carries the operators used and no text', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)

		trackChatListSearchUsed({ result_count: 3, operators: ['from', 'is'] })

		expect(capture).toHaveBeenCalledWith('chat_list_search_used', {
			result_count_bucket: '2_5',
			operators: 'from,is',
			feature_area: 'chats',
		})
	})

	it('buckets positions and result counts at their edges', () => {
		expect([1, 2, 3, 4, 10, 11, 25, 26].map(chatListPositionBucket)).toEqual([
			'1',
			'2_3',
			'2_3',
			'4_10',
			'4_10',
			'11_25',
			'11_25',
			'26_plus',
		])
		expect([0, 1, 2, 5, 6, 20, 21].map(chatListResultCountBucket)).toEqual([
			'0',
			'1',
			'2_5',
			'2_5',
			'6_20',
			'6_20',
			'21_plus',
		])
	})
})

describe('trackFirstResultOpened', () => {
	it('sends result_opened once per person, on the person id as the flow_id', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		setStoredActor({ id: 'actor-result-1', name: 'Sam', type: 'human', email: null })

		expect(trackFirstResultOpened()).toBe(true)
		expect(trackFirstResultOpened()).toBe(false)

		expect(capture).toHaveBeenCalledTimes(1)
		expect(capture).toHaveBeenCalledWith('flow_step', {
			flow: 'signup_to_first_result',
			step: 'result_opened',
			flow_id: 'actor-result-1',
			surface: 'web',
			duration_ms: null,
		})
	})

	it('sends nothing when nobody is signed in', () => {
		const capture = vi.spyOn(posthog, 'capture').mockImplementation((() => {}) as never)
		localStorage.clear()
		expect(trackFirstResultOpened()).toBe(false)
		expect(capture).not.toHaveBeenCalled()
	})
})
