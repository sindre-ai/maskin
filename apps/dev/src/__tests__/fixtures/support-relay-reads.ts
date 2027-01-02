// The list behind the support-chat relay's "never counted as a person" rule (bet "Message us from
// inside Maskin", task 1). Two lists, each checked against the source by
// __tests__/lib/support-relay-reads.test.ts, which fails when a file is added that reads
// workspace_members or conversation_participants and is not on the list, or when a listed file no
// longer reads them. A new reader must be read and marked here in the same change.
//
// A relay actor has no workspace_members row, so every reader of that table is "fine" by
// construction (the integration test support-relay.test.ts proves the row never exists). The chat
// participant readers are where a relay actor (a real participant of its one chat) could be
// mistaken for a person: those are marked must-exclude and carry a before and after test.

export type ReadVerdict = 'fine' | 'must-exclude'

/** Files (repo-relative) that read the workspace_members table. All fine: the relay actor has no row there. */
export const WORKSPACE_MEMBER_READS: readonly string[] = [
	'apps/dev/src/handlers/posthog-signup-sync.ts',
	'apps/dev/src/lib/account-integrations.ts',
	'apps/dev/src/lib/actor-tools-redaction.ts',
	'apps/dev/src/lib/agent-delete-references.ts',
	'apps/dev/src/lib/analytics/team-member.ts',
	'apps/dev/src/lib/billing-people.ts',
	'apps/dev/src/lib/capabilities/holders.ts',
	'apps/dev/src/lib/check/checker-role.ts',
	'apps/dev/src/lib/chief-of-staff.ts',
	'apps/dev/src/lib/comments.ts',
	'apps/dev/src/lib/desktop-access.ts',
	'apps/dev/src/lib/dev-bootstrap.ts',
	'apps/dev/src/lib/first-routine-window.ts',
	'apps/dev/src/lib/go-aheads.ts',
	'apps/dev/src/lib/integrations/agent-access.ts',
	'apps/dev/src/lib/integrations/extensions-db.ts',
	'apps/dev/src/lib/integrations/keychain-lift.ts',
	'apps/dev/src/lib/integrations/mcp-detach.ts',
	'apps/dev/src/lib/integrations/migrate-agent-tool-servers.ts',
	'apps/dev/src/lib/integrations/move-copies-to-integrations.ts',
	'apps/dev/src/lib/integrations/providers/icloud/send-rule.ts',
	'apps/dev/src/lib/integrations/providers/slack/account-link.ts',
	'apps/dev/src/lib/integrations/providers/slack/default-triggers.ts',
	'apps/dev/src/lib/integrations/providers/slack/interactive.ts',
	'apps/dev/src/lib/integrations/providers/slack/mention.ts',
	'apps/dev/src/lib/integrations/providers/slack/unfurl.ts',
	'apps/dev/src/lib/integrations/tool-use-seed.ts',
	'apps/dev/src/lib/mandates/overview.ts',
	'apps/dev/src/lib/mandates/send-rules.ts',
	'apps/dev/src/lib/membership-facts.ts',
	'apps/dev/src/lib/next-steps.ts',
	'apps/dev/src/lib/oauth-server/grants.ts',
	'apps/dev/src/lib/oauth-server/token.ts',
	'apps/dev/src/lib/onboarding/signup-welcome.ts',
	'apps/dev/src/lib/pilot-hold.ts',
	'apps/dev/src/lib/relationships-endpoint-kind.ts',
	'apps/dev/src/lib/workspace-auth.ts',
	'apps/dev/src/lib/workspace-capacity.ts',
	'apps/dev/src/lib/workspace-purge.ts',
	'apps/dev/src/lib/workspace-scope.ts',
	'apps/dev/src/lib/youtube/propose.ts',
	'apps/dev/src/routes/account.ts',
	'apps/dev/src/routes/actors.ts',
	'apps/dev/src/routes/agent-skill-attachments.ts',
	'apps/dev/src/routes/agent-skills.ts',
	'apps/dev/src/routes/claude-oauth.ts',
	'apps/dev/src/routes/conversations.ts',
	'apps/dev/src/routes/desktop-teach.ts',
	'apps/dev/src/routes/devices.ts',
	'apps/dev/src/routes/events.ts',
	'apps/dev/src/routes/extensions.ts',
	'apps/dev/src/routes/file-comments.ts',
	'apps/dev/src/routes/guardrails.ts',
	'apps/dev/src/routes/installed-loops.ts',
	'apps/dev/src/routes/integrations-skjald-connect.ts',
	'apps/dev/src/routes/integrations.ts',
	'apps/dev/src/routes/loops.ts',
	'apps/dev/src/routes/marketplace-loops.ts',
	'apps/dev/src/routes/notifications.ts',
	'apps/dev/src/routes/oauth.ts',
	'apps/dev/src/routes/objects.ts',
	'apps/dev/src/routes/saved-views.ts',
	'apps/dev/src/routes/sessions.ts',
	'apps/dev/src/routes/stripe-webhook.ts',
	'apps/dev/src/routes/voice-sessions.ts',
	'apps/dev/src/routes/workspace-invitations.ts',
	'apps/dev/src/routes/workspace-skills.ts',
	'apps/dev/src/routes/workspaces.ts',
	'apps/dev/src/services/agent-intro.ts',
	'apps/dev/src/services/ask-escalation.ts',
	'apps/dev/src/services/blocked-login.ts',
	'apps/dev/src/services/briefing-email-scheduler.ts',
	'apps/dev/src/services/briefing-push-scheduler.ts',
	'apps/dev/src/services/capability-digest.ts',
	'apps/dev/src/services/chat-notifications.ts',
	'apps/dev/src/services/chief-of-staff-chat.ts',
	'apps/dev/src/services/daily-budget-card-scheduler.ts',
	'apps/dev/src/services/default-heartbeat.ts',
	'apps/dev/src/services/digest-email-data.ts',
	'apps/dev/src/services/direct-chat.ts',
	'apps/dev/src/services/email-preferences.ts',
	'apps/dev/src/services/first-routine-result.ts',
	'apps/dev/src/services/flow-activity.ts',
	'apps/dev/src/services/lifecycle-push-scheduler.ts',
	'apps/dev/src/services/live-activity-push.ts',
	'apps/dev/src/services/loop-install.ts',
	'apps/dev/src/services/loop-provisioning.ts',
	'apps/dev/src/services/loop-version-pusher.ts',
	'apps/dev/src/services/object-chat-sync.ts',
	'apps/dev/src/services/plan-limit-email.ts',
	'apps/dev/src/services/posthog-account-sync.ts',
	'apps/dev/src/services/proactive-message.ts',
	'apps/dev/src/services/push-schedule-shared.ts',
	'apps/dev/src/services/run-death-alerts.ts',
	'apps/dev/src/services/search.ts',
	'apps/dev/src/services/seeded-skill-sync.ts',
	'apps/dev/src/services/self-start-limits.ts',
	'apps/dev/src/services/spoken-brief.ts',
	'apps/dev/src/services/stage-tasks.ts',
	'apps/dev/src/services/stalled-work.ts',
	'apps/dev/src/services/trigger-runner.ts',
	'apps/dev/src/services/work-budget.ts',
	'apps/dev/src/services/workspace-bootstrap.ts',
	'packages/auth/src/middleware.ts',
	'packages/auth/src/oauth-middleware.ts',
	'packages/auth/src/oauth-route-allowlist.ts',
	'packages/db/src/seed.ts',
	'packages/mcp/src/server.ts',
]

/** Files under apps/dev/src that read conversation_participants, and what each does about the relay actor. */
export const CHAT_PARTICIPANT_READS: Readonly<
	Record<string, { verdict: ReadVerdict; why: string }>
> = {
	'lib/agent-delete-references.ts': {
		verdict: 'fine',
		why: 'lists tables that point at an agent when it is deleted; no people logic',
	},
	'lib/chat-approval.ts': {
		verdict: 'fine',
		why: 'checks the caller is in the chat; a relay actor never calls the API',
	},
	'lib/chat-yes.ts': {
		verdict: 'fine',
		why: 'checks the caller is in the chat; a relay actor never calls the API',
	},
	'lib/file-round-receivers.ts': {
		verdict: 'fine',
		why: 'finds the chat a design file was made in, and needs the sender and the agent that wrote the file to be in it; the relay is human-type (never the agent) and never calls the API (never the sender), so it is neither',
	},
	'lib/integrations/chat-capture.ts': {
		verdict: 'fine',
		why: 'checks the caller is in the chat; a relay actor never calls the API',
	},
	'lib/invite-result-chat.ts': {
		verdict: 'fine',
		why: 'checks the person sending an invite is in the chat (a relay actor never calls the API) and adds the person who accepted; it picks no "first person" and counts none',
	},
	'lib/openapi-schemas.ts': { verdict: 'fine', why: 'response shapes only' },
	'lib/person-timezone.ts': {
		verdict: 'must-exclude',
		why: 'findChatPersonId picks the first person in a chat: the relay is excluded so it is never "the person"',
	},
	'lib/session-access.ts': {
		verdict: 'fine',
		why: 'who may read a session: the caller must be in a chat the session belongs to; a relay actor never calls the API',
	},
	'lib/session-frame-cache.ts': {
		verdict: 'fine',
		why: 'answers whether this actor is in the chat, per caller; it grants nothing to anyone else',
	},
	'lib/workspace-counts.ts': { verdict: 'fine', why: "counts the caller's own chats" },
	'lib/workspace-purge.ts': {
		verdict: 'fine',
		why: 'deletes chats; purgeSupportChatsForWorkspace removes the relay actor',
	},
	'routes/account.ts': {
		verdict: 'fine',
		why: "account delete removes the deleting person's own participant rows; a relay actor never calls the API",
	},
	'routes/actors.ts': { verdict: 'fine', why: 'deleting an agent clears its participant rows' },
	'routes/conversations.ts': {
		verdict: 'fine',
		why: 'the chat routes: the participant list shows the relay in the one chat it belongs to (it is a real participant there); agents cannot be added to the customer copy and the relay cannot be removed',
	},
	'routes/installed-loops.ts': {
		verdict: 'fine',
		why: 'removes participant rows of removed agents',
	},
	'routes/marketplace-loops.ts': {
		verdict: 'fine',
		why: 'removes participant rows of removed agents',
	},
	'routes/saved-views.ts': { verdict: 'fine', why: "the caller's own chats" },
	'services/capability-digest.ts': { verdict: 'fine', why: "reads the caller's read marker" },
	'services/chat-attention.ts': { verdict: 'fine', why: "the caller's own chats" },
	'services/chat-card-wake.ts': {
		verdict: 'fine',
		why: 'finds the agent and the caller in the chat; the relay is neither',
	},
	'services/chat-list-visibility.ts': {
		verdict: 'fine',
		why: 'counts participants for the quiet rule, which also needs an agent in the chat: a customer copy has none, our copy has more than two people',
	},
	'services/chat-needs-person.ts': { verdict: 'fine', why: 'reopens chats a person marked Done' },
	'services/chat-notifications.ts': {
		verdict: 'must-exclude',
		why: 'humanParticipants and directChatPeer decide who is notified: a relay actor is skipped in both (isNotSupportRelayActor)',
	},
	'services/chat-origin-routing.ts': {
		verdict: 'must-exclude',
		why: 'directChatState counts participants to tell a direct chat from a group: the relay is excluded',
	},
	'services/conversation-messages.ts': {
		verdict: 'must-exclude',
		why: 'mirrorAsObjectComment skips the copy to the object when a person is in the chat: a relay actor is not counted as a person (isNotSupportRelayActor)',
	},
	'services/conversation-responder.ts': {
		verdict: 'fine',
		why: 'wakes agent participants only (type agent); the relay is human-type and never woken',
	},
	'services/conversation-titler.ts': {
		verdict: 'fine',
		why: 'titles are set to manual on support chats, so the titler never runs on them',
	},
	'services/direct-chat.ts': {
		verdict: 'fine',
		why: 'direct chats are made between workspace members; the relay is not one',
	},
	'services/interactive-turn-finalizer.ts': {
		verdict: 'fine',
		why: 'counts the agent participants (type agent) to decide whether a long reply is split into a thread: the relay is human-type, so it is never counted',
	},
	'services/loop-personalization-chat.ts': {
		verdict: 'fine',
		why: 'inserts participants of a new chat',
	},
	'services/loop-version-pusher.ts': {
		verdict: 'fine',
		why: 'removes participant rows of removed agents',
	},
	'services/message-threads.ts': { verdict: 'fine', why: "the caller's own threads" },
	'services/notification-push.ts': { verdict: 'fine', why: "reads the target's read marker" },
	'services/object-chat-sync.ts': {
		verdict: 'fine',
		why: 'chats about objects, never support chats',
	},
	'services/proactive-message.ts': { verdict: 'fine', why: "reads the target's read marker" },
	'services/search.ts': { verdict: 'fine', why: "search over the caller's own chats" },
	'services/session-chat.ts': {
		verdict: 'fine',
		why: 'inserts participants of a chat made from a session',
	},
	'services/session-origin.ts': {
		verdict: 'must-exclude',
		why: "humanInChat picks the chat's single human: the relay is excluded so a chat with one customer still has one human",
	},
	'services/signup-welcome-chat.ts': {
		verdict: 'fine',
		why: 'inserts participants of the welcome chat',
	},
	'services/spawned-sessions.ts': { verdict: 'fine', why: 'checks the caller is in the chat' },
	'services/support-chat-email-scheduler.ts': {
		verdict: 'fine',
		why: 'mails customer people only (human actors with an email and no support_relay mark), so the relay actor is never picked',
	},
	'services/support-chat-wake.ts': {
		verdict: 'fine',
		why: 'looks up the Customer Success agent among the participants (type agent, by name): the relay is human-type and never picked',
	},
	'services/voice-chat-history.ts': { verdict: 'fine', why: "the caller's own chats" },
	'services/voice-transcript.ts': { verdict: 'fine', why: 'inserts participants of a voice chat' },
}
