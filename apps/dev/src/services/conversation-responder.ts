import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversationPendingTurns,
	files,
	messages,
	sessions,
} from '@maskin/db/schema'
import { HUMAN_MESSAGE_STYLE_SHORT, decideWakes } from '@maskin/shared'
import { and, count, desc, eq, inArray, isNull, lt, lte, ne, notInArray, sql } from 'drizzle-orm'
import { isHumanPaused } from '../lib/agent-pause'
import { trackChatSessionSeeded } from '../lib/analytics/chat-session-events'
import {
	type AgentRoutingOutcome,
	type GroupChatDelivery,
	type GroupChatRoutingRule,
	type GroupChatRoutingTrigger,
	trackGroupChatMessageRouted,
} from '../lib/analytics/group-chat-routing-events'
import { trackFirstRunRefused } from '../lib/analytics/onboarding-funnel'
import { requestedModelConfig } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { readDeviceLanguages } from '../lib/person-language'
import {
	DEFAULT_AGENT_TIMEZONE,
	findChatPersonId,
	formatPersonClockLine,
	resolvePersonTimezone,
} from '../lib/person-timezone'
import {
	type ThreadSeed,
	loadChatFilesList,
	loadSiblingSessionsNote,
	loadThreadSeed,
	takeEditNotes,
	takeSessionDigests,
} from './chat-session-context'
import { computerHandbackForMessage } from './computer-handback'
import { attachedFileIds, insertConversationMessage } from './conversation-messages'
import { startSession } from './session-lifecycle'
import { type SessionManager, matchThread } from './session-manager'
import { loadActiveSessionsNote } from './spawned-sessions'

// Cap on consecutive agent-authored messages at the tail of a conversation —
// same purpose as MAX_CONSECUTIVE_AGENT_REPLIES in routes/events.ts (thread-reply
// auto-spawn): prevent runaway agent-to-agent ping-pong. Its own constant, tuned
// separately (here 20, there 5).
const MAX_CONSECUTIVE_AGENT_REPLIES = 20
const LOOKBACK_LIMIT = 50
const HISTORY_CONTEXT_MESSAGES = 15

/**
 * Why an agent was handed a turn, as the chat prompts word it. `legacy` is the plain wording
 * for a turn that was not an explicit tag or a wake-rule pick (a direct chat, or a redo of an
 * untagged reply); the other three come from an explicit tag or from the wake rule.
 */
export type ConversationWakeReason =
	| 'tagged'
	| 'last_speaker'
	| 'first_message_lone_agent'
	| 'legacy'

// Wording for the wake reasons the group-chat wake rule adds.
const LAST_SPEAKER_WAKE_TEXT =
	'This looks like a follow-up to your last reply, so it was routed to you. Reply unless it clearly was not meant for you.'
const LONE_AGENT_WAKE_TEXT = 'You are the only agent in this chat and this is its first message.'
const THREAD_SESSION_HINT_TAIL =
	'Your reply is posted in that thread, and later turns here are messages from the same thread. The main chat and other threads have their own sessions.'

/** Names the message the thread starts from, so the session knows which topic is its own. */
function threadSessionHint(root: { actorName: string; content: string } | null): string {
	if (!root) return `This session is for one thread of the chat. ${THREAD_SESSION_HINT_TAIL}`
	const flat = root.content.replace(/\s+/g, ' ').trim()
	const snippet = flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
	return `This session is for one thread of the chat: the thread under the message from ${root.actorName}: "${snippet}". ${THREAD_SESSION_HINT_TAIL}`
}
const GROUP_REPLY_SHAPE_HINT =
	'This is a group chat: open your reply with the answer in a few sentences, then a blank line, then any detail. A long reply is cut there: the answer stays in the chat and the detail moves to a thread under it.'
const GROUP_HANDOFF_HINT =
	'To hand something to another agent, post with the chat tool and tag them; tagging in your final reply wakes nobody.'

/**
 * Fire-and-forget entry point called after a message is committed. For every
 * active agent participant (other than the message's own author), decides
 * whether that agent should respond: in a group chat by the plain wake rule
 * (no model call), in a direct chat always. Agents that respond reuse their
 * existing running interactive session for this conversation if one exists
 * (a stdin write via writeInput), or spawn a fresh interactive session
 * seeded with the recent conversation history otherwise — covers both the
 * first-ever reply and recovery after the previous session died (timeout,
 * crash, manual stop). Never throws; in a group chat every failure mode
 * degrades to "stay silent" so a broken rule input can't spam a conversation.
 *
 * Returns 'agent_cap' when the turn is dropped because the conversation already
 * ends in 20 agent messages in a row, so a caller that cannot afford a silent
 * drop can record it. Every other path returns nothing.
 */
export async function evaluateAndRespond(ctx: {
	db: Database
	sessionManager: SessionManager
	workspaceId: string
	conversationId: string
	messageId: number
	options?: {
		/**
		 * Treat every candidate agent as responding — set by an explicit human
		 * retry, where "should I reply?"
		 * has already been answered by the user clicking the button.
		 */
		forceRespond?: boolean
		/**
		 * The message is an edit of an already-posted message — prefix the
		 * agent-facing turn so the agent knows it replaces the earlier version
		 * rather than being a brand-new message.
		 */
		isEdit?: boolean
		/**
		 * An edit that sent its tagged ids: in a group chat only these ids count as tagged, so
		 * ids the message already carried wake nobody again and an empty list wakes nobody.
		 * A direct chat answers as it always did.
		 */
		wakeOnlyIds?: string[]
		/**
		 * Restrict the run to this one agent — set by "Redo this response",
		 * where re-running every participant would post duplicate replies from
		 * agents whose answers the user didn't ask to regenerate.
		 */
		targetAgentId?: string
		/**
		 * Agents that already have this message by another route (a thread reply written into
		 * their sub-chat), so the chat must not wake them a second time.
		 */
		skipAgentIds?: string[]
		/**
		 * Do not apply the consecutive-agent-messages cap. Set for a finished sub-chat's result,
		 * which must always wake the agent that started it: it is one message, not a ping-pong.
		 */
		skipAgentCap?: boolean
	}
}): Promise<'agent_cap' | undefined> {
	const { db, sessionManager, workspaceId, conversationId, messageId, options } = ctx

	const [message] = await db
		.select({
			id: messages.id,
			actorId: messages.actorId,
			content: messages.content,
			metadata: messages.metadata,
			threadRootId: messages.threadRootId,
			authorName: actors.name,
			authorType: actors.type,
		})
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(eq(messages.id, messageId))
		.limit(1)
	if (!message) return undefined

	const participants = await db
		.select({
			id: actors.id,
			name: actors.name,
			description: actors.description,
			systemPrompt: actors.systemPrompt,
			llmProvider: actors.llmProvider,
			llmConfig: actors.llmConfig,
			agentState: actors.agentState,
			metadata: actors.metadata,
		})
		.from(conversationParticipants)
		.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
		.where(
			and(
				eq(conversationParticipants.conversationId, conversationId),
				isNull(conversationParticipants.leftAt),
				eq(actors.type, 'agent'),
				ne(conversationParticipants.actorId, message.actorId),
				options?.targetAgentId
					? eq(conversationParticipants.actorId, options.targetAgentId)
					: undefined,
				options?.skipAgentIds?.length
					? notInArray(conversationParticipants.actorId, options.skipAgentIds)
					: undefined,
			),
		)
	// A person's Pause holds against chat: the message stays in the conversation but wakes
	// nobody. The idle watcher's auto-pause is not a person's, so those agents still wake.
	const candidates = participants.filter((a) => !isHumanPaused(a))
	const pausedAgents = participants.filter((a) => isHumanPaused(a))
	if (pausedAgents.length > 0) {
		await announceHumanPaused({
			db,
			workspaceId,
			conversationId,
			message,
			pausedAgents,
			addressed: Boolean(options?.targetAgentId),
		})
	}
	if (candidates.length === 0) return undefined

	// A conversation with exactly two active participants total (the author
	// + this one agent) is a direct 1:1 — the user has nobody else to expect
	// a reply from, so the "silence is fine" framing below should be much
	// weaker than in a group chat where relevance was only inferred.
	const totalParticipantsRow = await db
		.select({ value: count() })
		.from(conversationParticipants)
		.where(
			and(
				eq(conversationParticipants.conversationId, conversationId),
				isNull(conversationParticipants.leftAt),
			),
		)
	const participantCount = totalParticipantsRow[0]?.value ?? 0
	const isDirectConversation = participantCount === 2
	const emitsRoutingEvent = participantCount >= 3
	const trigger: GroupChatRoutingTrigger = options?.isEdit
		? 'edit'
		: options?.forceRespond
			? options.targetAgentId
				? 'redo'
				: 'retry'
			: 'new_message'

	// Loop-prevention cap: walk from the most recent message back, count
	// consecutive agent-authored messages at the tail (the new message is
	// included, since it's already inserted at this point).
	//
	// Auto-posted end-of-turn output is excluded. The cap exists to bound
	// responder-triggered agent-to-agent chains, and a final_output message
	// cannot start one — the finalizer never calls evaluateAndRespond. Every
	// agent turn can yield two rows (a mid-turn MCP post plus the
	// automatic final output), so counting both would halve the effective cap
	// and mute a conversation after ~3 turns.
	const recent = await db
		.select({ actorType: actors.type })
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(
			and(
				eq(messages.conversationId, conversationId),
				sql`${messages.metadata}->>'source' IS DISTINCT FROM 'final_output'`,
			),
		)
		.orderBy(desc(messages.id))
		.limit(LOOKBACK_LIMIT)
	let consecutiveAgents = 0
	for (const row of recent) {
		if (row.actorType === 'agent') consecutiveAgents++
		else break
	}
	if (!options?.skipAgentCap && consecutiveAgents >= MAX_CONSECUTIVE_AGENT_REPLIES) {
		logger.info('Skipping conversation responder (consecutive agent cap reached)', {
			conversationId,
			consecutiveAgents,
		})
		if (emitsRoutingEvent) {
			emitGroupChatRouting({
				db,
				workspaceId,
				conversationId,
				message,
				participantCount,
				trigger,
				flagOn: true,
				rule: 'agent_cap',
				candidateCount: candidates.length,
				outcomes: candidates.map((a) => ({
					agentId: a.id,
					decision: 'skip' as const,
					reason: 'dropped_agent_cap' as const,
					delivery: 'none' as const,
				})),
				capHit: true,
			})
		}
		return 'agent_cap'
	}

	const metadata = message.metadata as {
		mentions?: string[]
		context_objects?: Array<{ id: string; title?: string; type?: string }>
		context_notifications?: Array<{ id: string; title?: string }>
		attachments?: Array<{ file_id: string; name?: string; mime_type?: string }>
	} | null
	const mentioned = new Set(metadata?.mentions ?? [])
	// An edit that sent its tagged ids wakes only the new ones in a group chat, through the same
	// wake rule as a new message from the editor. Nothing new to wake: nothing to route.
	const wakeMentions = options?.wakeOnlyIds && emitsRoutingEvent ? options.wakeOnlyIds : undefined
	if (wakeMentions?.length === 0) return undefined
	// The composer sends attached objects/notifications/files as structured
	// metadata (rendered as chips in the UI) rather than inlined into
	// `content` — rebuild a compact context block here so the agent's prompt
	// still carries it.
	const promptContent = appendContextBlock(message.content, metadata)
	const messageForPrompt = {
		...message,
		content: options?.isEdit
			? `[${message.authorName} edited an earlier message — the corrected version below replaces what they wrote before.]\n${promptContent}`
			: promptContent,
	}

	const historyRows = await db
		.select({
			actorName: actors.name,
			content: messages.content,
			metadata: messages.metadata,
			editedAt: messages.editedAt,
		})
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(and(eq(messages.conversationId, conversationId), eq(messages.kind, 'message')))
		.orderBy(desc(messages.id))
		.limit(HISTORY_CONTEXT_MESSAGES)
	const conversationHistory = await historyEntries(db, workspaceId, historyRows.slice().reverse())

	// Group chat (3 or more active participants): a plain rule decides, never the model.
	if (emitsRoutingEvent) {
		await routeByWakeRule({
			db,
			sessionManager,
			workspaceId,
			conversationId,
			messageId,
			message,
			messageForPrompt,
			mentions: wakeMentions ?? [...mentioned],
			candidates,
			participantCount,
			trigger,
			consecutiveAgents,
			retryTargetId: options?.forceRespond ? options.targetAgentId : undefined,
			conversationHistory,
		})
		return undefined
	}

	// A direct chat: the user has nobody else to expect a reply from, so every candidate
	// responds. An explicit tag or a retry is unambiguous too.
	await Promise.allSettled(
		candidates.map((agent) =>
			deliverTurnToAgent({
				db,
				sessionManager,
				workspaceId,
				conversationId,
				messageId,
				threadRootId: message.threadRootId,
				agentId: agent.id,
				message: messageForPrompt,
				conversationHistory,
				isDirectConversation,
				wakeReason: mentioned.has(agent.id) ? 'tagged' : 'legacy',
			}),
		),
	)
	return undefined
}

/**
 * Tells the chat that a person-paused agent will not reply, as a plain system line. Only said
 * where the sender expects an answer from that agent: a direct chat, a tag, or an explicit
 * retry. Otherwise every message in a group chat would add a line for each paused member.
 * Never throws: the message is already in the chat, the line is only a courtesy.
 */
async function announceHumanPaused(ctx: {
	db: Database
	workspaceId: string
	conversationId: string
	message: { actorId: string; metadata: unknown }
	pausedAgents: Array<{ id: string; name: string }>
	addressed: boolean
}): Promise<void> {
	const { db, workspaceId, conversationId, message } = ctx
	try {
		const [total] = await db
			.select({ value: count() })
			.from(conversationParticipants)
			.where(
				and(
					eq(conversationParticipants.conversationId, conversationId),
					isNull(conversationParticipants.leftAt),
				),
			)
		const isDirect = (total?.value ?? 0) === 2
		const mentions = new Set((message.metadata as { mentions?: string[] } | null)?.mentions ?? [])
		for (const agent of ctx.pausedAgents) {
			if (!isDirect && !ctx.addressed && !mentions.has(agent.id)) continue
			// Authored by the sender, not the agent: a line from the agent would count
			// toward the consecutive-agent-messages cap.
			await insertConversationMessage(db, {
				conversationId,
				workspaceId,
				actorId: message.actorId,
				content: `${agent.name} is paused, resume to reply`,
				metadata: null,
				sessionId: null,
				kind: 'system',
			})
		}
	} catch (err) {
		logger.warn('Failed to post the paused-agent line', { conversationId, error: String(err) })
	}
}

/** Fire-and-forget, never throws: its lookups and the capture can never delay a wake. */
function emitGroupChatRouting(ctx: {
	db: Database
	workspaceId: string
	conversationId: string
	message: {
		id: number
		actorId: string
		authorType: string
		metadata: unknown
		threadRootId: number | null
	}
	participantCount: number
	trigger: GroupChatRoutingTrigger
	flagOn: boolean
	rule: GroupChatRoutingRule
	candidateCount: number
	outcomes: AgentRoutingOutcome[]
	capHit: boolean
}): void {
	const { db, message, conversationId } = ctx
	const run = async () => {
		const rawMentions = (message.metadata as { mentions?: unknown } | null)?.mentions
		const taggedActorIds = Array.isArray(rawMentions)
			? [...new Set(rawMentions.filter((m): m is string => typeof m === 'string'))]
			: []
		const taggedRows =
			taggedActorIds.length > 0
				? await db
						.select({ id: actors.id, type: actors.type })
						.from(actors)
						.where(inArray(actors.id, taggedActorIds))
				: []
		const [agentParticipants] = await db
			.select({ value: count() })
			.from(conversationParticipants)
			.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
			.where(
				and(
					eq(conversationParticipants.conversationId, conversationId),
					isNull(conversationParticipants.leftAt),
					eq(actors.type, 'agent'),
				),
			)
		const previous = await loadPreviousOther(db, conversationId, message.id, message.actorId)

		await trackGroupChatMessageRouted({
			workspaceId: ctx.workspaceId,
			conversationId,
			messageId: message.id,
			threadRootId: message.threadRootId,
			trigger: ctx.trigger,
			flagOn: ctx.flagOn,
			rule: ctx.rule,
			authorActorId: message.actorId,
			authorType: message.authorType === 'agent' ? 'agent' : 'human',
			participantCount: ctx.participantCount,
			agentParticipantCount: agentParticipants?.value ?? 0,
			candidateCount: ctx.candidateCount,
			taggedActorIds,
			taggedAgentIds: taggedRows.filter((r) => r.type === 'agent').map((r) => r.id),
			taggedHumanCount: taggedRows.filter((r) => r.type === 'human').length,
			previousOtherActorId: previous?.actorId ?? '',
			outcomes: ctx.outcomes,
			capHit: ctx.capHit,
		})
	}
	run().catch((err: unknown) =>
		logger.warn('Failed to assemble group_chat_message_routed', {
			conversationId,
			messageId: message.id,
			error: String(err),
		}),
	)
}

/** Latest real message before this one by someone other than the author (an auto-posted end-of-turn reply counts). */
async function loadPreviousOther(
	db: Database,
	conversationId: string,
	messageId: number,
	authorId: string,
): Promise<{ actorId: string; actorType: 'human' | 'agent' } | null> {
	const [previous] = await db
		.select({ actorId: messages.actorId, actorType: actors.type })
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(
			and(
				eq(messages.conversationId, conversationId),
				eq(messages.kind, 'message'),
				lt(messages.id, messageId),
				ne(messages.actorId, authorId),
			),
		)
		.orderBy(desc(messages.id))
		.limit(1)
	return previous
		? { actorId: previous.actorId, actorType: previous.actorType === 'agent' ? 'agent' : 'human' }
		: null
}

/** Whether the chat has no earlier real message than this one. */
async function isFirstChatMessage(
	db: Database,
	conversationId: string,
	messageId: number,
): Promise<boolean> {
	const [earlier] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, conversationId),
				eq(messages.kind, 'message'),
				lt(messages.id, messageId),
			),
		)
		.limit(1)
	return !earlier
}

/**
 * Group-chat routing with the wake rule on: decideWakes says who is woken, no model is called,
 * and anything that cannot be worked out wakes nobody (skip_resolver_error, logged at error
 * level). Emits the routing event.
 */
async function routeByWakeRule(ctx: {
	db: Database
	sessionManager: SessionManager
	workspaceId: string
	conversationId: string
	messageId: number
	message: {
		id: number
		actorId: string
		authorType: string
		authorName: string
		metadata: unknown
		content: string
		threadRootId: number | null
	}
	messageForPrompt: { actorId: string; content: string; authorName: string; authorType: string }
	mentions: string[]
	candidates: Array<{ id: string }>
	participantCount: number
	trigger: GroupChatRoutingTrigger
	consecutiveAgents: number
	retryTargetId: string | undefined
	conversationHistory: Array<{ actorName: string; content: string }>
}): Promise<void> {
	const { db, workspaceId, conversationId, messageId, message, candidates } = ctx
	const emit = (rule: GroupChatRoutingRule, outcomes: AgentRoutingOutcome[]) =>
		emitGroupChatRouting({
			db,
			workspaceId,
			conversationId,
			message,
			participantCount: ctx.participantCount,
			trigger: ctx.trigger,
			flagOn: true,
			rule,
			candidateCount: candidates.length,
			outcomes,
			capHit: false,
		})

	let decision: ReturnType<typeof decideWakes>
	try {
		const [participantRows, previousOther, isFirstMessage] = await Promise.all([
			db
				.select({ id: actors.id, type: actors.type })
				.from(conversationParticipants)
				.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
				.where(
					and(
						eq(conversationParticipants.conversationId, conversationId),
						isNull(conversationParticipants.leftAt),
					),
				),
			loadPreviousOther(db, conversationId, message.id, message.actorId),
			isFirstChatMessage(db, conversationId, message.id),
		])
		decision = decideWakes({
			author: { id: message.actorId, type: message.authorType === 'agent' ? 'agent' : 'human' },
			mentions: ctx.mentions,
			participants: participantRows.map((p) => ({
				id: p.id,
				type: p.type === 'agent' ? 'agent' : 'human',
			})),
			previousOther: previousOther
				? { authorId: previousOther.actorId, authorType: previousOther.actorType }
				: null,
			isFirstMessage,
			consecutiveAgentTail: ctx.consecutiveAgents,
			maxConsecutiveAgents: MAX_CONSECUTIVE_AGENT_REPLIES,
			retryTargetId: ctx.retryTargetId,
		})
	} catch (err) {
		logger.error('Group chat wake rule could not read its inputs — waking nobody', {
			conversationId,
			messageId,
			error: String(err),
		})
		emit(
			'resolver_error',
			candidates.map((a) => ({
				agentId: a.id,
				decision: 'skip' as const,
				reason: 'skip_resolver_error' as const,
				delivery: 'none' as const,
			})),
		)
		return
	}

	const candidateIds = new Set(candidates.map((a) => a.id))
	const mentioned = new Set(ctx.mentions)
	const wakes = decision.wakes.filter((w) => candidateIds.has(w.agentId))
	const woken = new Map(wakes.map((w) => [w.agentId, w.reason]))
	const settled = await Promise.allSettled(
		wakes.map(
			async (wake): Promise<GroupChatDelivery> =>
				deliverTurnToAgent({
					db,
					sessionManager: ctx.sessionManager,
					workspaceId,
					conversationId,
					messageId,
					threadRootId: message.threadRootId,
					agentId: wake.agentId,
					message: ctx.messageForPrompt,
					conversationHistory: ctx.conversationHistory,
					isDirectConversation: false,
					wakeReason: wakeReasonForRule(wake.reason, mentioned.has(wake.agentId)),
					groupWakeRule: true,
				}),
		),
	)
	const deliveries = new Map<string, GroupChatDelivery>(
		wakes.map((w, i) => {
			const result = settled[i]
			return [w.agentId, result?.status === 'fulfilled' ? result.value : 'start_failed']
		}),
	)

	emit(decision.rule, [
		...wakes.map(
			(w): AgentRoutingOutcome => ({
				agentId: w.agentId,
				decision: 'wake',
				reason: w.reason,
				delivery: deliveries.get(w.agentId) ?? 'start_failed',
			}),
		),
		...decision.skips
			.filter((s) => candidateIds.has(s.agentId) && !woken.has(s.agentId))
			.map(
				(s): AgentRoutingOutcome => ({
					agentId: s.agentId,
					decision: 'skip',
					reason: s.reason,
					delivery: 'none',
				}),
			),
	])
}

/** The prompt wording for a wake from the rule. A redo keeps today's wording unless the agent was tagged. */
function wakeReasonForRule(
	reason:
		| 'rule_tagged'
		| 'rule_retry_target'
		| 'rule_last_speaker'
		| 'rule_first_message_lone_agent',
	wasTagged: boolean,
): ConversationWakeReason {
	switch (reason) {
		case 'rule_tagged':
			return 'tagged'
		case 'rule_last_speaker':
			return 'last_speaker'
		case 'rule_first_message_lone_agent':
			return 'first_message_lone_agent'
		case 'rule_retry_target':
			return wasTagged ? 'tagged' : 'legacy'
	}
}

/**
 * Hands one turn to an agent in a conversation: written into its running session, buffered
 * while that session boots, or seeding a fresh session when there is none. `messageId` is
 * the chat message the turn answers; the agent's reply is anchored after it.
 *
 * Shared by the responder (a turn for a message just posted) and a chat card's approve or
 * status change, which tells the agent without posting a message (see chat-card-wake.ts).
 *
 * A message in a thread, from a person, goes to a session of its own for that thread (see
 * pickSessionThread); everything else goes to the agent's one main-chat session.
 */
export async function deliverTurnToAgent(params: {
	db: Database
	sessionManager: SessionManager
	workspaceId: string
	conversationId: string
	messageId: number
	/** The thread `messageId` sits in; null or omitted for a message in the main chat. */
	threadRootId?: number | null
	agentId: string
	message: { actorId: string; content: string; authorName: string; authorType: string }
	conversationHistory: Array<{ actorName: string; content: string }>
	isDirectConversation: boolean
	wakeReason: ConversationWakeReason
	/** A group-chat wake: the seed prompt explains how to hand off to another agent. */
	groupWakeRule?: boolean
}): Promise<GroupChatDelivery> {
	const {
		db,
		sessionManager,
		workspaceId,
		conversationId,
		messageId,
		agentId,
		message,
		conversationHistory,
		isDirectConversation,
		wakeReason,
		groupWakeRule,
	} = params

	const sessionThreadRootId = await pickSessionThread({
		sessionManager,
		workspaceId,
		conversationId,
		agentId,
		message,
		threadRootId: params.threadRootId ?? null,
	})
	const activeSessionsNote = await loadActiveSessionsNote(db, { conversationId, workspaceId })
	const turnPayload = {
		type: 'user' as const,
		message: {
			role: 'user' as const,
			content: buildConversationTurnPrompt({
				authorName: message.authorName,
				authorType: message.authorType,
				authorActorId: message.actorId,
				newMessageContent: message.content,
				isDirectConversation,
				wakeReason,
				activeSessionsNote,
			}),
		},
	}

	const existing = await sessionManager.findConversationSessionAnyActive(
		conversationId,
		agentId,
		sessionThreadRootId,
	)
	if (existing) {
		// What the agent's other sessions in this chat replied since this one last spoke. It rides on
		// this turn, which the message started anyway, and is never delivered on its own.
		const digest = takeSessionDigests(existing.id)
		if (digest) turnPayload.message.content += `\n\n${digest}`
		const editNotes = takeEditNotes(existing.id)
		if (editNotes) turnPayload.message.content += `\n\n${editNotes}`
	}
	if (existing && existing.status !== 'running') {
		// The agent's session is still booting (pending/starting/queued) —
		// its stdin isn't attached yet, so a writeInput would fail and a
		// second createSession would lose to sessions_conversation_actor_
		// thread_active_uniq. Buffer the turn; drainPendingConversationTurns
		// delivers it once the session comes up.
		await bufferPendingTurn(db, {
			conversationId,
			agentId,
			messageId,
			threadRootId: sessionThreadRootId,
			payload: turnPayload,
		})
		// Close the race: the session may have reached `running` (and
		// already drained) between the lookup above and the buffer insert —
		// nothing would ever drain this row, so re-check and drain now.
		const nowRunning = await sessionManager.findActiveConversationSession(
			conversationId,
			agentId,
			sessionThreadRootId,
		)
		if (nowRunning) await sessionManager.drainPendingConversationTurns(nowRunning.id)
		return 'buffered_for_booting_session'
	}
	if (existing) {
		try {
			// A Done on this agent's computer card: its next turn starts with a screenshot taken now.
			const handback = await computerHandbackForMessage(db, {
				workspaceId,
				conversationId,
				messageId,
				agentId,
			}).catch((err: unknown) => {
				logger.warn('Could not check the turn for a computer handback', {
					conversationId,
					messageId,
					error: String(err),
				})
				return null
			})
			if (handback) turnPayload.message.content += `\n\n${handback.note}`
			await sessionManager.writeInput(
				existing.id,
				turnPayload,
				undefined,
				messageId,
				undefined,
				handback?.images,
			)
			return 'wrote_to_running_session'
		} catch (err) {
			logger.warn(
				'writeInput to existing interactive conversation session failed — spawning a fresh one',
				{ agentId, conversationId, sessionId: existing.id, error: String(err) },
			)
			// The old session is dead (detached stdin, container gone), not
			// just momentarily busy. Mark it failed now — otherwise it keeps
			// satisfying sessions_conversation_actor_thread_active_uniq and the
			// fresh createSession() below collides with its own zombie.
			await sessionManager
				.markSessionFailedAfterContainerLoss(existing.id, existing.workspaceId)
				.catch((markErr: unknown) =>
					logger.warn('Failed to mark dead conversation session as failed', {
						agentId,
						conversationId,
						sessionId: existing.id,
						error: String(markErr),
					}),
				)
			// Fall through to spawn fresh below.
		}
	}

	return spawnOrJoinConversationSession({
		db,
		sessionManager,
		workspaceId,
		conversationId,
		messageId,
		threadRootId: sessionThreadRootId,
		agentId,
		message,
		conversationHistory,
		isDirectConversation,
		wakeReason,
		groupWakeRule,
		activeSessionsNote,
	})
}

/**
 * The thread whose own session should take this turn, or null for the main-chat session.
 *
 * A thread gets its own session only when the message is in a thread and was written by a person
 * (never judged by the agent), and then: a live session for that thread is reused as is,
 * otherwise a new one starts, however many other threads the agent has going. Only when the
 * workspace has no chat capacity does the turn fall back to the main-chat session rather than
 * queueing, because a queued thread reply is slower than the main session answering it.
 */
async function pickSessionThread(ctx: {
	sessionManager: SessionManager
	workspaceId: string
	conversationId: string
	agentId: string
	message: { actorId: string; authorType: string }
	threadRootId: number | null
}): Promise<number | null> {
	const { sessionManager, conversationId, agentId, threadRootId } = ctx
	if (threadRootId === null) return null
	if (ctx.message.authorType !== 'human') return null

	if (
		await sessionManager.findConversationSessionAnyActive(conversationId, agentId, threadRootId)
	) {
		return threadRootId
	}
	if (!(await sessionManager.hasChatCapacity(ctx.workspaceId))) return null
	return threadRootId
}

/**
 * Spawns a fresh interactive session for (conversationId, agentId), seeded
 * with the recent conversation history as its first turn. If two replies for
 * the same agent race (both found no existing running session and both try
 * to spawn), the DB's sessions_conversation_actor_thread_active_uniq partial unique
 * index rejects the loser's insert — on that specific failure, look up the
 * race winner's session and join it: via writeInput when it is already
 * `running`, or by buffering the turn in conversation_pending_turns when it
 * is still booting (drainPendingConversationTurns delivers it once the
 * session's stdin attaches). No reply is dropped on this path any more.
 */
async function spawnOrJoinConversationSession(params: {
	db: Database
	sessionManager: SessionManager
	workspaceId: string
	conversationId: string
	messageId: number
	/** The thread this session is for; null for the agent's main-chat session. */
	threadRootId: number | null
	agentId: string
	message: { actorId: string; content: string; authorName: string; authorType: string }
	conversationHistory: Array<{ actorName: string; content: string }>
	/** A group-chat wake: the seed prompt explains how to hand off to another agent. */
	groupWakeRule?: boolean
	isDirectConversation: boolean
	wakeReason: ConversationWakeReason
	/** Sessions already on the way for this chat's agents, from loadActiveSessionsNote. */
	activeSessionsNote: string
}): Promise<GroupChatDelivery> {
	const {
		db,
		sessionManager,
		workspaceId,
		conversationId,
		messageId,
		threadRootId,
		agentId,
		message,
		conversationHistory,
		isDirectConversation,
		wakeReason,
		groupWakeRule,
		activeSessionsNote,
	} = params

	// The chat's files, rebuilt from the database on every fresh session: the history above is
	// text only, so an upload from an early message would otherwise be out of sight.
	const chatFiles = await loadChatFilesList(db, { conversationId, workspaceId })

	// A thread session starts from its thread: the parent message and the replies, then links and
	// files, then a window of the main chat around the parent as background. It is told about the
	// agent's other sessions in this chat.
	let threadSeed: ThreadSeedBlock | null = null
	let siblingSessionsNote = ''
	if (threadRootId !== null) {
		try {
			const seed = await loadThreadSeed(db, {
				conversationId,
				workspaceId,
				threadRootId,
				excludeMessageId: messageId,
				reservedChars: chatFiles.note.length,
			})
			threadSeed = seed
			logger.info('Seeding a thread session', {
				conversationId,
				threadRootId,
				threadReplies: seed.replies.length,
				omittedReplies: seed.omittedReplies,
				links: seed.links.length,
				windowMessages: seed.windowBefore.length + seed.windowAfter.length,
				approxSeedTokens: seed.approxTokens,
			})
		} catch (err) {
			logger.warn('Could not build a thread seed — using the recent history instead', {
				conversationId,
				threadRootId,
				error: String(err),
			})
		}
		siblingSessionsNote = await loadSiblingSessionsNote(db, {
			conversationId,
			agentId,
			threadRootId,
		})
	}

	// The person's local time, so the agent speaks in their zone and not in UTC. A lookup that
	// fails costs the line, not the session: the default zone is used.
	let timezone = DEFAULT_AGENT_TIMEZONE
	try {
		const personId = await findChatPersonId(db, {
			conversationId,
			authorActorId: message.actorId,
			authorType: message.authorType,
		})
		timezone = await resolvePersonTimezone(db, personId)
	} catch (err) {
		logger.warn('Could not resolve the chat person timezone — using the default', {
			conversationId,
			error: String(err),
		})
	}

	// A chat whose last session was closed for being too big starts from its handoff note.
	const rotated = await loadRotationHandoff(db, { conversationId, agentId, threadRootId })

	const requestedModel = await loadMessageModel(db, messageId)
	const deviceLanguages = await loadMessageDeviceLanguages(db, messageId)

	try {
		await startSession({
			workspaceId,
			actorId: agentId,
			callerKind: 'chat',
			actionPrompt: buildConversationReplyPrompt({
				conversationId,
				conversationHistory,
				newMessageContent: message.content,
				authorName: message.authorName,
				authorActorId: message.actorId,
				isDirectConversation,
				wakeReason,
				groupWakeRule,
				activeSessionsNote,
				siblingSessionsNote,
				filesNote: chatFiles.note,
				clockLine: formatPersonClockLine(new Date(), timezone),
				threadRootId,
				threadSeed,
				handoffNote: rotated?.note ?? null,
			}),
			config: {
				interactive: true,
				conversation: {
					conversation_id: conversationId,
					message_id: messageId,
					...(threadRootId !== null ? { thread_root_id: threadRootId } : {}),
				},
				// The model named on the message that starts this session, if any.
				...requestedModelConfig(requestedModel, 'session'),
				// The device languages of the person who wrote the message, for a person who has not
				// chosen a language: the system prompt line is built from them at every launch.
				...(deviceLanguages.length > 0 ? { person_device_languages: deviceLanguages } : {}),
			},
			createdBy: message.actorId,
			// Chat-only spawn: the conversation_id column on the session row
			// already carries the linkage a UI needs. Explicit null/null per spec
			// §3.3 (conversation responder branch).
			initiatedFromObjectId: null,
			await: 'first-response',
		})
		// The seed prompt above inlines recent history up to and including this
		// message — any turn still buffered for this pair from a previous, dead
		// session is already covered by it. Clear those rows so the post-boot
		// drain doesn't re-deliver them as duplicates. A thread session's seed holds no thread
		// replies, so a turn buffered for its thread is not covered and stays for the drain.
		if (threadRootId === null) {
			try {
				await db
					.delete(conversationPendingTurns)
					.where(
						and(
							eq(conversationPendingTurns.conversationId, conversationId),
							eq(conversationPendingTurns.actorId, agentId),
							matchThread(conversationPendingTurns.threadRootId, threadRootId),
							lte(conversationPendingTurns.messageId, messageId),
						),
					)
			} catch (err) {
				logger.warn('Failed to clear seed-covered pending turns', {
					agentId,
					conversationId,
					error: String(err),
				})
			}
		}
		void trackChatSessionSeeded({
			workspaceId,
			conversationId,
			agentId,
			threadRootId,
			filesListedCount: chatFiles.listedCount,
		})
		if (rotated) await announceContinuedInFreshSession(db, { workspaceId, conversationId, message })
		return 'started_new_session'
	} catch (err) {
		if (!isConversationSessionRaceViolation(err)) {
			logger.error('Failed to create conversation-responder session', {
				agentId,
				conversationId,
				error: String(err),
			})
			// A person's reply that started no run, with no run before it (no card, no key): the
			// funnel would otherwise show nothing for the person stopped here.
			if (message.authorType === 'human') {
				void trackFirstRunRefused(db, { workspaceId, humanId: message.actorId, err })
			}
			return 'start_failed'
		}
	}

	const turnPayload = {
		type: 'user' as const,
		message: {
			role: 'user' as const,
			content: buildConversationTurnPrompt({
				authorName: message.authorName,
				authorType: message.authorType,
				authorActorId: message.actorId,
				newMessageContent: message.content,
				isDirectConversation,
				wakeReason,
				activeSessionsNote,
			}),
		},
	}

	const winner = await sessionManager.findConversationSessionAnyActive(
		conversationId,
		agentId,
		threadRootId,
	)
	if (!winner) {
		// The race winner already died between rejecting our insert and this
		// lookup — vanishingly rare. The next message spawns a fresh session
		// whose seed history covers this one.
		logger.warn('Conversation session race: no winner visible — deferring to next spawn', {
			agentId,
			conversationId,
		})
		return 'start_failed'
	}
	if (winner.status !== 'running') {
		// Winner is still booting — same buffer-and-recheck as the primary path.
		await bufferPendingTurn(db, {
			conversationId,
			agentId,
			messageId,
			threadRootId,
			payload: turnPayload,
		})
		const nowRunning = await sessionManager.findActiveConversationSession(
			conversationId,
			agentId,
			threadRootId,
		)
		if (nowRunning) await sessionManager.drainPendingConversationTurns(nowRunning.id)
		return 'joined_race_winner'
	}
	let delivery: GroupChatDelivery = 'joined_race_winner'
	await sessionManager
		.writeInput(winner.id, turnPayload, undefined, messageId)
		.catch(async (err: unknown) => {
			// The turn never reached the winner.
			delivery = 'start_failed'
			logger.warn('Failed to join winning conversation session after race', {
				agentId,
				conversationId,
				sessionId: winner.id,
				error: String(err),
			})
			// The "winner" is itself dead (same self-heal as the primary reuse
			// path above) — mark it failed so it stops blocking the unique index
			// for the *next* message, instead of wedging the conversation until
			// the 2h timeout reaper catches it.
			await sessionManager
				.markSessionFailedAfterContainerLoss(winner.id, winner.workspaceId)
				.catch((markErr: unknown) =>
					logger.warn('Failed to mark dead race-winner conversation session as failed', {
						agentId,
						conversationId,
						sessionId: winner.id,
						error: String(markErr),
					}),
				)
		})
	return delivery
}

/**
 * Buffers one turn for a (conversation, agent) pair whose session is still
 * booting. Idempotent per (conversation, agent, message) via the table's
 * unique index — a duplicate insert (e.g. a retried message) updates the
 * payload in place so an edited message replaces its stale buffered turn.
 * Never throws: a buffering failure degrades to the pre-buffer behaviour
 * (the turn is covered by the next spawn's seed history).
 */
/** The model named on a message (metadata.model), for the session that message starts. */
/** The device languages the server saved on a person's message; none when it has none. */
async function loadMessageDeviceLanguages(db: Database, messageId: number): Promise<string[]> {
	try {
		const [row] = await db
			.select({ languages: sql<unknown>`${messages.metadata}->'device_languages'` })
			.from(messages)
			.where(eq(messages.id, messageId))
			.limit(1)
		return readDeviceLanguages(row?.languages)
	} catch (err) {
		logger.warn('Could not read the device languages of a chat message', {
			messageId,
			error: String(err),
		})
		return []
	}
}

async function loadMessageModel(db: Database, messageId: number): Promise<string | null> {
	const [row] = await db
		.select({ model: sql<string | null>`${messages.metadata}->>'model'` })
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1)
	const model = row?.model?.trim()
	return model ? model : null
}

async function bufferPendingTurn(
	db: Database,
	params: {
		conversationId: string
		agentId: string
		messageId: number
		/** The thread the buffered session is for; null for the main-chat session. */
		threadRootId: number | null
		payload: { type: 'user'; message: { role: 'user'; content: string } }
	},
): Promise<void> {
	try {
		await db
			.insert(conversationPendingTurns)
			.values({
				conversationId: params.conversationId,
				actorId: params.agentId,
				messageId: params.messageId,
				threadRootId: params.threadRootId,
				payload: params.payload,
			})
			// Upsert, not DO NOTHING: an edit re-buffers the same
			// (conversation, agent, message) key and the newest payload —
			// the edited content — must win over the stale one.
			.onConflictDoUpdate({
				target: [
					conversationPendingTurns.conversationId,
					conversationPendingTurns.actorId,
					conversationPendingTurns.messageId,
				],
				set: { payload: params.payload },
			})
		logger.info('Buffered conversation turn while agent session boots', {
			agentId: params.agentId,
			conversationId: params.conversationId,
			messageId: params.messageId,
		})
	} catch (err) {
		logger.error('Failed to buffer conversation turn', {
			agentId: params.agentId,
			conversationId: params.conversationId,
			messageId: params.messageId,
			error: String(err),
		})
	}
}

/** The unique index that rejects a second live session for the same chat, agent and thread (the main chat counts as thread 0). */
const SESSION_RACE_CONSTRAINT = 'sessions_conversation_actor_thread_active_uniq'

/** Walks err.cause chain for a unique violation (23505) on the session index named by SESSION_RACE_CONSTRAINT. */
function isConversationSessionRaceViolation(err: unknown): boolean {
	for (let cur: unknown = err; cur && typeof cur === 'object'; ) {
		const e = cur as {
			code?: string
			constraint_name?: string
			constraint?: string
			message?: string
			cause?: unknown
		}
		if (e.code === '23505') {
			const name = e.constraint_name ?? e.constraint
			if (name === SESSION_RACE_CONSTRAINT) return true
			const message = e.message
			if (typeof message === 'string' && message.includes(SESSION_RACE_CONSTRAINT)) return true
		}
		cur = e.cause
	}
	return false
}

/**
 * Rebuilds the compact "Context objects:" / "Context notifications:" /
 * "Attached files:" block the composer used to inline directly into message
 * content — now that the composer sends this as structured metadata (so the
 * UI can render chips instead of literal text), the agent-facing prompt has
 * to reconstruct it. Attached files are listed by id + name only; the agent
 * has to call the `get_file` MCP tool to actually read the content.
 */
function appendContextBlock(
	content: string,
	metadata: {
		context_objects?: Array<{ id: string; title?: string; type?: string }>
		context_notifications?: Array<{ id: string; title?: string }>
		attachments?: Array<{ file_id: string; name?: string; mime_type?: string }>
	} | null,
): string {
	const objects = metadata?.context_objects ?? []
	const notifications = metadata?.context_notifications ?? []
	const attachments = metadata?.attachments ?? []
	if (objects.length === 0 && notifications.length === 0 && attachments.length === 0) return content
	const lines: string[] = [content, '', '---']
	if (objects.length > 0) {
		lines.push('Context objects:')
		for (const o of objects) {
			const label = o.title?.trim() || o.id
			const typeTag = o.type ? ` (${o.type})` : ''
			lines.push(`- ${label}${typeTag} — id: ${o.id}`)
		}
	}
	if (notifications.length > 0) {
		if (objects.length > 0) lines.push('')
		lines.push('Context notifications:')
		for (const n of notifications) {
			const label = n.title?.trim() || n.id
			lines.push(`- ${label} — id: ${n.id}`)
		}
	}
	if (attachments.length > 0) {
		if (objects.length > 0 || notifications.length > 0) lines.push('')
		lines.push('Attached files (call the get_file MCP tool with the file id to read the content):')
		for (const f of attachments) {
			const label = f.name?.trim() || f.file_id
			const mimeTag = f.mime_type ? ` (${f.mime_type})` : ''
			lines.push(`- ${label}${mimeTag} — file id: ${f.file_id}`)
		}
	}
	return lines.join('\n')
}

type HistoryRow = {
	actorName: string
	content: string
	metadata: unknown
	editedAt: Date | null
}

/**
 * One chat message as the agent's history block shows it: the text, then the same context and
 * file lines the live prompt carries, and an edited marker. Without these a message that is only
 * chips or files reads as empty, and an edited one looks like it never changed. Only files in
 * liveFileIds are listed, so a deleted file or one from another workspace never shows its name.
 */
export function historyEntry(
	row: HistoryRow,
	liveFileIds: Set<string>,
): { actorName: string; content: string } {
	const metadata = row.metadata as Parameters<typeof appendContextBlock>[1]
	const content = appendContextBlock(
		row.content,
		metadata?.attachments
			? { ...metadata, attachments: metadata.attachments.filter((a) => liveFileIds.has(a.file_id)) }
			: metadata,
	)
	return { actorName: row.actorName, content: row.editedAt ? `[edited] ${content}` : content }
}

/** historyEntry for a whole history block, looking up which attached files still exist here. */
export async function historyEntries(
	db: Database,
	workspaceId: string,
	rows: HistoryRow[],
): Promise<Array<{ actorName: string; content: string }>> {
	const ids = [...new Set(rows.flatMap((r) => attachedFileIds(r.metadata)))]
	const live =
		ids.length === 0
			? []
			: await db
					.select({ id: files.id })
					.from(files)
					.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, ids)))
	const liveFileIds = new Set(live.map((f) => f.id))
	return rows.map((r) => historyEntry(r, liveFileIds))
}

/** Shared `{actorName}: {content}` transcript join, used by the seed prompt and the auto-titler. */
export function formatConversationTranscript(
	history: Array<{ actorName: string; content: string }>,
): string {
	return history.map((m) => `${m.actorName}: ${m.content}`).join('\n')
}

/**
 * Builds the seed prompt for a freshly-spawned interactive conversation
 * session — sent as the first stdin turn (see launchContainer in
 * session-manager.ts). Unlike the old one-shot prompt, history is inlined
 * directly rather than telling the agent to go fetch it via MCP tools, since
 * this only runs once per session (not once per reply).
 */
/**
 * What the agent's newest session in this chat left behind when it was closed for being too
 * big (sessions.config.rotation), or null when it was not. Only the newest session counts: a
 * later session that was not rotated ends the chain. A fallback rotation has no note.
 */
export async function loadRotationHandoff(
	db: Database,
	ctx: { conversationId: string; agentId: string; threadRootId: number | null },
): Promise<{ note: string | null } | null> {
	try {
		const [latest] = await db
			.select({ config: sessions.config })
			.from(sessions)
			.where(
				and(
					eq(sessions.conversationId, ctx.conversationId),
					eq(sessions.actorId, ctx.agentId),
					matchThread(sessions.threadRootId, ctx.threadRootId),
					eq(sessions.interactive, true),
				),
			)
			.orderBy(desc(sessions.createdAt))
			.limit(1)
		const rotation = (latest?.config as { rotation?: { note?: unknown } } | null)?.rotation
		if (!rotation || typeof rotation !== 'object') return null
		return { note: typeof rotation.note === 'string' && rotation.note ? rotation.note : null }
	} catch (err) {
		logger.warn('Could not read the rotation handoff, seeding without a note', {
			conversationId: ctx.conversationId,
			error: String(err),
		})
		return null
	}
}

/**
 * The one line a chat shows when its session restarted on a handoff note. Authored by the sender
 * and not the agent, like the paused-agent line: an agent-authored line would count toward the
 * consecutive-agent-messages cap. Never throws: the new session is already running.
 */
async function announceContinuedInFreshSession(
	db: Database,
	ctx: { workspaceId: string; conversationId: string; message: { actorId: string } },
): Promise<void> {
	try {
		await insertConversationMessage(db, {
			conversationId: ctx.conversationId,
			workspaceId: ctx.workspaceId,
			actorId: ctx.message.actorId,
			content: 'Continued in a fresh session',
			metadata: null,
			sessionId: null,
			kind: 'system',
		})
	} catch (err) {
		logger.warn('Failed to post the continued-in-a-fresh-session line', {
			conversationId: ctx.conversationId,
			error: String(err),
		})
	}
}

/** What a thread session is told about its thread, from loadThreadSeed. */
type ThreadSeedBlock = Pick<
	ThreadSeed,
	'root' | 'replies' | 'omittedReplies' | 'links' | 'windowBefore' | 'windowAfter'
>

/**
 * The thread is the main context of a thread session, so it goes first and is marked as such: the
 * message the thread starts from, then its replies, then links and files, and last the main chat
 * around the parent message as background. The new message below is the latest reply in the thread.
 */
function buildThreadSeedLines(seed: ThreadSeedBlock, filesNote: string): string[] {
	const window = [...seed.windowBefore, ...seed.windowAfter]
	return [
		'',
		'THE THREAD YOU ARE ANSWERING IN. This is your main context: the new message below is a reply in this thread, so answer about its topic, not about whatever else was posted in the chat.',
		'The message this thread starts from:',
		'"""',
		seed.root
			? `${seed.root.actorName}: ${seed.root.content}`
			: '(the parent message is no longer available)',
		'"""',
		...(seed.replies.length > 0
			? [
					seed.omittedReplies > 0
						? `Replies in the thread so far (oldest first). ${seed.omittedReplies} older ${seed.omittedReplies === 1 ? 'reply is' : 'replies are'} left out; read the chat messages if you need them:`
						: 'Replies in the thread so far (oldest first):',
					'"""',
					formatConversationTranscript(seed.replies),
					'"""',
				]
			: seed.omittedReplies > 0
				? [
						`No replies fit here: ${seed.omittedReplies} replies in the thread are left out; read the chat messages if you need them.`,
					]
				: ['No replies in the thread yet besides the new message.']),
		...(seed.links.length > 0
			? [
					'',
					"Links (the chat's subject first, then links in the thread and around it; open what you need):",
					...seed.links.map((l) => `- [${l.title}](${l.url})`),
				]
			: []),
		...(filesNote ? ['', filesNote] : []),
		'',
		window.length > 0
			? 'Main chat around the parent message, background only (oldest first). Do not answer about this unless the thread asks:'
			: 'No other messages around the parent message.',
		...(window.length > 0
			? [
					'"""',
					formatConversationTranscript(seed.windowBefore),
					'[the parent message of your thread sits here]',
					...(seed.windowAfter.length > 0 ? [formatConversationTranscript(seed.windowAfter)] : []),
					'"""',
				]
			: []),
	]
}

function buildConversationReplyPrompt(ctx: {
	conversationId: string
	conversationHistory: Array<{ actorName: string; content: string }>
	newMessageContent: string
	authorName: string
	authorActorId: string
	isDirectConversation: boolean
	wakeReason: ConversationWakeReason
	groupWakeRule?: boolean
	activeSessionsNote: string
	/** A thread session's note on the agent's other live sessions in this chat; '' for none. */
	siblingSessionsNote: string
	/** The chat's files from loadChatFilesList; '' for none. */
	filesNote: string
	/** The person's local date, time and zone, from formatPersonClockLine. */
	clockLine: string
	threadRootId: number | null
	/** For a thread session: the thread first, then links, files and the window around the parent. */
	threadSeed?: ThreadSeedBlock | null
	/** The handoff note of the session this one replaces after a rotation; null for none. */
	handoffNote?: string | null
}): string {
	return [
		'A new message was posted in a conversation you are a participant in. This session stays open for the rest of this conversation — later messages will arrive as further turns, not new prompts.',
		...(ctx.threadRootId !== null ? [threadSessionHint(ctx.threadSeed?.root ?? null)] : []),
		...(ctx.threadSeed
			? buildThreadSeedLines(ctx.threadSeed, ctx.filesNote)
			: [
					'',
					'Recent conversation history (oldest first):',
					'"""',
					formatConversationTranscript(ctx.conversationHistory) || '(no prior messages)',
					'"""',
				]),
		...(ctx.handoffNote
			? [
					'',
					'You are carrying on this chat in a fresh session: the earlier session grew too large and was closed. Its handoff note follows. Every standing rule in it still holds, and every decision in it still stands.',
					'"""',
					ctx.handoffNote,
					'"""',
				]
			: []),
		'',
		`Your reply is whatever you write at the end of this turn — it is posted into the chat automatically, so finish with the actual response to them. ${HUMAN_MESSAGE_STYLE_SHORT} ${describeReplyExpectation(ctx)}`,
		'Do not post progress notes while you work, however long this turn takes: no acknowledgement, no line on what you are about to do, no note that you are still on it. The chat already shows them that you are working, so your reply is the only message they should get. Use post_conversation_message mid-turn only when you cannot go on without something from them, or to bring another agent in.',
		...(!ctx.isDirectConversation && ctx.threadRootId === null ? [GROUP_REPLY_SHAPE_HINT] : []),
		...(ctx.groupWakeRule && !ctx.isDirectConversation ? [GROUP_HANDOFF_HINT] : []),
		...(ctx.activeSessionsNote ? ['', ctx.activeSessionsNote] : []),
		...(ctx.siblingSessionsNote ? ['', ctx.siblingSessionsNote] : []),
		...(ctx.filesNote && !ctx.threadSeed ? ['', ctx.filesNote] : []),
		'',
		ctx.clockLine,
		'',
		`Conversation ID: ${ctx.conversationId}`,
		`Author of the new message: ${ctx.authorName} (actor ID: ${ctx.authorActorId})`,
		'New message content:',
		'"""',
		ctx.newMessageContent,
		'"""',
	].join('\n')
}

/**
 * Calibrates how strongly the seed/turn prompt should push toward an actual
 * reply. Silence is always technically available, but it means something
 * different depending on context: in a 1:1 with the user, or when directly
 * @mentioned, there's no one else to answer — silence reads as being ignored,
 * not as "someone else has it." In a group chat where relevance was only
 * inferred, silence is a normal, frequent outcome.
 */
function describeReplyExpectation(ctx: {
	isDirectConversation: boolean
	wakeReason: ConversationWakeReason
}): string {
	if (ctx.isDirectConversation) {
		return "This conversation is just you and the user — there's no one else for them to hear back from, so they are expecting a reply from you. Only stay silent if the message truly needs no response (e.g. a plain 'thanks')."
	}
	if (ctx.wakeReason === 'tagged') {
		return 'The user @mentioned you directly, which is an explicit, unambiguous request for your reply — silence here reads as being ignored. Reply unless you have a clear reason not to.'
	}
	if (ctx.wakeReason === 'last_speaker') return LAST_SPEAKER_WAKE_TEXT
	if (ctx.wakeReason === 'first_message_lone_agent') return LONE_AGENT_WAKE_TEXT
	return "This message wasn't addressed to you directly, but it touched on something within your area, so it was routed to you as plausibly worth a response — lean toward replying. Doing nothing is still valid if, on reflection, a response from you doesn't actually add anything — but don't default to silence just because it's an option."
}

/**
 * Builds a follow-up turn for an already-running interactive session.
 * Deliberately minimal — the live CLI process already has every prior turn
 * in its own context, this only needs to carry the new message and who sent
 * it (a multi-party room isn't guaranteed to have the same sender turn after
 * turn). Tags fellow-agent authors explicitly: without it, a peer agent's
 * reply reads as indistinguishable from the human's, and the model infers
 * "someone already answered" from mere proximity in the transcript — even
 * when that peer's message is itself a question waiting on the human.
 *
 * Carries the sender's stable actor ID alongside their display name so the
 * receiving agent can attribute the message reliably — names collide, change,
 * and don't distinguish a human from an agent. The fresh-session seed prompt
 * (buildConversationReplyPrompt) already does this.
 */
function buildConversationTurnPrompt(ctx: {
	authorName: string
	authorType: string
	authorActorId: string
	newMessageContent: string
	isDirectConversation: boolean
	wakeReason: ConversationWakeReason
	activeSessionsNote: string
}): string {
	const speaker =
		ctx.authorType === 'agent'
			? `${ctx.authorName} (fellow agent, not the user — their reply doesn't mean the user's message has been handled; actor ID: ${ctx.authorActorId})`
			: `${ctx.authorName} (actor ID: ${ctx.authorActorId})`
	const reminder = ctx.isDirectConversation
		? " (it's just the two of you here — they're expecting a reply)"
		: ctx.wakeReason === 'tagged'
			? ' (they @mentioned you directly — expecting a reply)'
			: ctx.wakeReason === 'last_speaker'
				? ` (${LAST_SPEAKER_WAKE_TEXT})`
				: ctx.wakeReason === 'first_message_lone_agent'
					? ` (${LONE_AGENT_WAKE_TEXT})`
					: ''
	const sessionsNote = ctx.activeSessionsNote ? `\n\n${ctx.activeSessionsNote}` : ''
	return `${speaker}: ${ctx.newMessageContent}${reminder}${sessionsNote}`
}
