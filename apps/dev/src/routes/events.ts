import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	files,
	messages,
	objects,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import {
	ANSWER_REASONS,
	createCommentSchema,
	eventQuerySchema,
	isSkipOrHoldLabel,
	parseCommentDecision,
	updateCommentSchema,
	validateDecisionProse,
	withAskExpiry,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, notInArray, or, sql } from 'drizzle-orm'
import { streamSSE } from 'hono/streaming'
import {
	type AccessCardTap,
	recordAccessCardAnswer,
	resolveAccessCardTap,
} from '../lib/access-cards/access-card'
import { applyCancelCardTap, resolveCancelCardTap } from '../lib/access-cards/cancel-card'
import { applyPutBackCardTap, resolvePutBackCardTap } from '../lib/access-cards/put-back-card'
import { applySentReceiptTap, resolveSentReceiptTap } from '../lib/access-cards/sent-receipt-card'
import {
	type CardGrantChange,
	CardGrantError,
	type RowRungChange,
	captureGrantChanged,
	captureRowRungChanged,
	setGrantFromCard,
} from '../lib/access-cards/set-grant'
import {
	applyToolChangeCardTap,
	recordToolChangeCardAnswer,
	resolveToolChangeCardTap,
} from '../lib/access-cards/tool-change-card'
import {
	findAgentDeletionViolations,
	recordAgentDeletionApproval,
	resolveAgentDeletionTap,
} from '../lib/agent-deletion-approval'
import { isActorHumanPaused } from '../lib/agent-pause'
import { trackAgentCommentPosted } from '../lib/analytics/comment-events'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import { maybeTrackOnboardingResearchAnswered } from '../lib/analytics/onboarding-events'
import { checkCardAgainstRules, kindOf } from '../lib/ask-settlement'
import { recordShadowForApproval } from '../lib/check/shadow'
import {
	COMMENT_AMENDMENT_ACTIONS,
	COMMENT_ANSWER_REASON_ACTION,
	COMMENT_EDITED_ACTION,
	foldCommentAmendment,
	foldCommentAmendments,
} from '../lib/comment-amendments'
import {
	claimCommentResponder,
	releaseCommentResponderClaim,
} from '../lib/comment-responder-claims'
import { postComment } from '../lib/comments'
import { findDecisionCardAsker } from '../lib/decision-card-asker'
import {
	DoneWhenError,
	approveDraftDoneWhen,
	hasApprovedDoneWhen,
	resolveDoneWhenTap,
	writeDraftDoneWhen,
} from '../lib/done-when'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../lib/feature-flags'
import { approvedSendHashFor } from '../lib/integrations/providers/gmail/approval-hash'
import { logger } from '../lib/logger'
import { applyLessonTap, resolveLessonTap } from '../lib/mandates/lessons'
import { recordObjectApproval } from '../lib/object-delivery'
import {
	createCommentResponseSchema,
	errorSchema,
	eventResponseSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { findAnswerForAgent, recordFlowCallAnswer, resolveFlowCallTap } from '../lib/pilot-hold'
import { resolveReplyApprovals } from '../lib/reply-approvals'
import { type AfterCommit, runAfterCommit, systemDbOf } from '../lib/request-scope'
import { alreadySentMessage, settleDraftsAlreadySent } from '../lib/sent-folder-check'
import { serializeArray } from '../lib/serialize'
import { canReadSession } from '../lib/session-access'
import { registerStream } from '../lib/sse-registry'
import { applyStatusTap, prepareStatusActions, resolveStatusTap } from '../lib/status-actions'
import { SuccessEventRefusedError } from '../lib/success-event'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'
import { decideYoutubeAction } from '../lib/youtube/actions'
import { resolveYoutubeActionTap } from '../lib/youtube/approval'
import { scheduleYoutubeExecution } from '../lib/youtube/executor'
import type { AgentStorageManager } from '../services/agent-storage'
import {
	type CommentRoutingPlan,
	deliverRoutedComment,
	planCommentRouting,
} from '../services/chat-origin-routing'
import { startSession } from '../services/session-lifecycle'
import type { SessionManager } from '../services/session-manager'
import { loadSessionStateChangeFrame } from '../services/spawned-sessions'
import { autoSubscribe } from '../services/subscriptions'
import { isCommentFallbackDriverEligible } from '../services/trigger-runner'
import { commentPromptHeadline } from '../services/workspace-briefing'

type Env = {
	Variables: {
		db: Database
		actorId: string
		/** Caller's role in the X-Workspace-Id workspace, set by authMiddleware. */
		workspaceRole?: string
		actorType: string
		notifyBridge: PgNotifyBridge
		sessionManager: SessionManager
		maskinSessionId?: string
		storageProvider?: StorageProvider
		agentStorage: AgentStorageManager
		/** The owner connection and the after-commit queue on the runtime login; see lib/request-scope.ts. */
		systemDb?: Database
		afterCommit?: AfterCommit
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

/**
 * How often the events stream writes a keep-alive comment frame. Must stay
 * comfortably below the shortest idle timeout of any proxy in front of us
 * (60s is the common default) — and below the client's silence watchdog in
 * `apps/web/src/lib/sse.ts`, which force-reconnects if it goes this long
 * without hearing anything.
 */
const SSE_HEARTBEAT_MS = 15_000

// GET /api/events - SSE stream (plain Hono, not OpenAPI)
app.get('/', async (c) => {
	const db = c.get('db')
	const bridge = c.get('notifyBridge')
	const workspaceId = c.req.header('X-Workspace-Id')
	if (!workspaceId)
		return c.json(
			createApiError('BAD_REQUEST', 'X-Workspace-Id header required', [
				{ field: 'x-workspace-id', message: 'Required header is missing', expected: 'UUID string' },
			]),
			400,
		)

	const lastEventId = c.req.header('Last-Event-ID')

	// Disable proxy response buffering (nginx / Traefik). Without this an
	// intermediary can hold our frames until its buffer fills, which both
	// delays events and defeats the heartbeat below.
	c.header('X-Accel-Buffering', 'no')

	return streamSSE(c, async (stream) => {
		const callerId = c.get('actorId')
		const workspaceRole = c.get('workspaceRole')

		// Session events follow the same read rule as the session pages and logs.
		// Fails closed: a session that is gone, or in another workspace, is skipped.
		const callerCanReadSession = async (sessionId: string): Promise<boolean> => {
			const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
			if (!session || session.workspaceId !== workspaceId) return false
			return canReadSession(db, session, callerId, workspaceRole)
		}

		// Every frame goes through this serialized chain. It exists for the
		// session gate and the `session.state_changed` frame below: both need a DB
		// read, but the live bridge callback is synchronous, so a fire-and-forget
		// await there would let two events' frames interleave and land out of order.
		// Chaining also guarantees the generic frame is on the wire before the
		// delegation-strip frame for the same event.
		let chain: Promise<void> = Promise.resolve()
		const writeFrame = (
			id: string,
			action: string,
			payload: unknown,
			sessionEntityId: string | null,
		): Promise<void> => {
			chain = chain
				.then(async () => {
					// Nothing about a session the caller cannot read goes on the wire,
					// neither the generic frame nor the delegation-strip frame.
					if (sessionEntityId && !(await callerCanReadSession(sessionEntityId))) return
					await stream.writeSSE({ id, event: action, data: JSON.stringify(payload) })
					if (!sessionEntityId) return
					// Entitlement gate on the emission path: `loadSessionStateChangeFrame`
					// returns null unless the caller is a participant of the owning
					// conversation, so a non-participant never receives this frame.
					const frame = await loadSessionStateChangeFrame(db, {
						sessionId: sessionEntityId,
						workspaceId,
						actorId: callerId,
					})
					if (!frame) return
					await stream.writeSSE({
						id,
						event: 'session.state_changed',
						data: JSON.stringify(frame),
					})
				})
				.catch((err) => {
					logger.warn('events SSE frame write failed', { error: String(err) })
				})
			return chain
		}

		// Replay missed events if Last-Event-ID is provided
		const parsedId = Number(lastEventId)
		if (lastEventId && !Number.isNaN(parsedId)) {
			// The workspace is bounded by >= and <= (same rows as =) and ordered by
			// (workspace_id, id). With a plain equality Postgres treats the order as just "by
			// id", picks the primary key and walks every other workspace's rows from an old
			// cursor onward, throwing them away (migration 0166 adds the index that avoids
			// it, but the planner only uses it for this shape). The 100 row cap is unchanged.
			const missed = await db
				.select()
				.from(events)
				.where(
					and(
						gte(events.workspaceId, workspaceId),
						lte(events.workspaceId, workspaceId),
						gt(events.id, parsedId),
					),
				)
				.orderBy(asc(events.workspaceId), asc(events.id))
				.limit(100)

			for (const event of missed) {
				await writeFrame(
					String(event.id),
					event.action,
					event,
					event.entityType === 'session' ? event.entityId : null,
				)
			}
		}

		// Listen for new events
		const handler = (event: PgEvent) => {
			if (event.workspace_id !== workspaceId) return

			void writeFrame(
				event.event_id,
				event.action,
				event,
				event.entity_type === 'session' ? event.entity_id : null,
			)
		}

		bridge.on('event', handler)

		let aborted = false
		// A copy of the app that is stopping ends this stream; the client reconnects with its
		// Last-Event-ID to the new copy (see lib/sse-registry.ts).
		const unregister = registerStream(() => {
			aborted = true
			bridge.off('event', handler)
			void stream.close()
		})
		stream.onAbort(() => {
			aborted = true
			bridge.off('event', handler)
			unregister()
		})

		// Heartbeat. This loop used to only `sleep()`, writing nothing — an
		// idle stream sent zero bytes indefinitely, so any intermediary
		// (Traefik, LB, mobile NAT) reaped it as idle. When the drop is
		// half-open the browser's fetch never errors, so the client sat
		// "connected" receiving nothing until the user reloaded the page.
		// Writing a comment frame well inside the typical 60s idle timeout
		// keeps the connection provably alive, and gives the client's own
		// liveness watchdog (see apps/web/src/lib/sse.ts) a signal to
		// measure against.
		while (!aborted) {
			await stream.sleep(SSE_HEARTBEAT_MS)
			if (aborted) break
			try {
				// A bare comment line: ignored by the EventSource protocol,
				// but it's real bytes on the wire, which is the whole point.
				await stream.write(': ping\n\n')
			} catch {
				// Peer is gone — the write failed rather than onAbort firing.
				break
			}
		}
		unregister()
	})
})

// GET /api/events/history - Paginated event history
const eventHistoryRoute = createRoute({
	method: 'get',
	path: '/history',
	tags: ['events'],
	summary: 'Paginated event history',
	request: {
		headers: workspaceIdHeader,
		query: eventQuerySchema,
	},
	responses: {
		200: {
			description: 'List of events',
			content: { 'application/json': { schema: z.array(eventResponseSchema) } },
		},
		400: {
			description: 'Missing workspace ID',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(eventHistoryRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const conditions = [eq(events.workspaceId, workspaceId)]
	if (query.id) conditions.push(eq(events.id, query.id))
	if (query.entity_type) conditions.push(eq(events.entityType, query.entity_type))
	if (query.entity_id) conditions.push(eq(events.entityId, query.entity_id))
	if (query.action) conditions.push(eq(events.action, query.action))
	// Comment edits and answer reasons are folded into their comment, not listed as events of their
	// own, unless asked for by name.
	else conditions.push(notInArray(events.action, COMMENT_AMENDMENT_ACTIONS))
	if (query.since) conditions.push(gt(events.id, query.since))
	if (query.after) conditions.push(gte(events.createdAt, new Date(query.after)))
	if (query.before) conditions.push(lt(events.createdAt, new Date(query.before)))

	const results = await db
		.select()
		.from(events)
		.where(and(...conditions))
		.limit(query.limit)
		.offset(query.offset)
		.orderBy(desc(events.createdAt), desc(events.id))

	const folded = await foldCommentAmendments(db, results)
	return c.json(serializeArray(folded) as z.infer<typeof eventResponseSchema>[])
}) as RouteHandler<typeof eventHistoryRoute, Env>)

// POST /api/events - Create a comment event
const createCommentRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['events'],
	summary: 'Create a comment on an object',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: createCommentSchema,
				},
			},
		},
	},
	responses: {
		201: {
			description: 'Comment event created',
			content: { 'application/json': { schema: createCommentResponseSchema } },
		},
		400: {
			description: 'Invalid request',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(createCommentRoute, (async (c) => {
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const body = c.req.valid('json')

	// Validate the target object exists and belongs to this workspace
	const [object] = await db
		.select({
			id: objects.id,
			workspaceId: objects.workspaceId,
			title: objects.title,
			type: objects.type,
			status: objects.status,
		})
		.from(objects)
		.where(eq(objects.id, body.entity_id))
		.limit(1)

	if (!object || object.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404 as never)
	}

	// A decision block renders as the buttons a human taps on their For You
	// card, so a malformed one is a broken control rather than merely untidy
	// prose. Reject it — but report every violated rule at once, each quoting
	// the offending value, so the agent fixes it in one retry instead of
	// burning a turn per nit. Comments without a decision never reach here.
	let decision = body.decision
	if (body.decision) {
		const violations = validateDecisionProse(body.decision)
		// A card that asks to change a status needs a button that does it, or it outlives the
		// change. Checked here because it needs the object's status names.
		const statusCheck =
			violations.length === 0
				? await prepareStatusActions(db, { workspaceId, object, decision: body.decision })
				: undefined
		if (statusCheck && 'decision' in statusCheck) decision = statusCheck.decision
		violations.push(...(statusCheck && 'violations' in statusCheck ? statusCheck.violations : []))
		// An approved done-when list can no longer be rewritten by an agent: it raises a normal card
		// with its reason instead.
		if (body.decision.done_when && (await hasApprovedDoneWhen(db, body.entity_id))) {
			violations.push({
				path: 'done_when',
				message:
					'This job already has an approved done-when list, and only a person can change it. If a line is wrong, post a card with a decision and your reason, and no done_when block.',
			})
		}
		// A delete_agent option names an agent that must exist here. Checked here for the same reason.
		if (violations.length === 0) {
			violations.push(
				...(await findAgentDeletionViolations(db, {
					workspaceId,
					authorId: actorId,
					decision: body.decision,
				})),
			)
		}
		if (violations.length > 0) {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					`The decision block breaks ${violations.length} of the house style rules. Fix all of them and post again.`,
					violations.map((violation) => ({
						field: `decision.${violation.path}`,
						message: violation.message,
					})),
				),
				400,
			)
		}
		// The settle order: a card for a person is refused when a rule, the checker or the owning
		// agent could have settled it. Only an agent's card is held to it, a person posting a
		// decision is the person.
		if (c.get('actorType') === 'agent') {
			// A draft the person already sent from Gmail must not be offered again.
			const alreadySent = await settleDraftsAlreadySent(db, {
				workspaceId,
				actorId,
				decision: body.decision,
			})
			if (alreadySent.length > 0) {
				const message = alreadySentMessage(alreadySent)
				return c.json(
					createApiError('BAD_REQUEST', message, [{ field: 'decision', message }]),
					400 as never,
				)
			}
			const settle = await checkCardAgainstRules(db, {
				workspaceId,
				askerId: actorId,
				objectId: object.id,
				objectType: object.type,
				decision: body.decision,
				mentions: body.mentions ?? [],
			})
			if (settle.refuse) {
				return c.json(
					createApiError('BAD_REQUEST', settle.message, [
						{ field: 'decision', message: settle.message },
					]),
					400,
				)
			}
		}
		// Every card carries its kind. A card posted without one is a decision.
		const posted = decision ?? body.decision
		decision = { ...posted, kind: kindOf(posted) }
		// An ask to a person always runs out: an agent's card with no deadline gets one, and a card
		// that could not send, spend, delete or move a status names its recommended option as the
		// default on silence.
		if (
			c.get('actorType') === 'agent' &&
			isFlagEnabledForWorkspace(workspaceId, FLAGS.ASK_EXPIRY)
		) {
			decision = withAskExpiry(decision, {
				allowDefault: true,
			}).decision
		}
	}

	// Validate any attached file IDs belong to this workspace before we
	// commit them onto the event row. Without this check an attacker could
	// store IDs of files they cannot read, and the renderer would still
	// resolve and link them for any workspace member who can see the comment.
	if (body.attachment_file_ids?.length) {
		const found = await db
			.select({ id: files.id })
			.from(files)
			.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, body.attachment_file_ids)))

		if (found.length !== body.attachment_file_ids.length) {
			const foundIds = new Set(found.map((f) => f.id))
			const missing = body.attachment_file_ids.filter((id) => !foundIds.has(id))
			return c.json(
				createApiError('BAD_REQUEST', 'One or more attached files do not exist in this workspace', [
					{ field: 'attachment_file_ids', message: `Unknown file ids: ${missing.join(', ')}` },
				]),
				400,
			)
		}
	}

	// Collapse reply chains to the thread root. The comment model only supports
	// one level of threading, so a reply to a reply must attach to the root
	// instead — otherwise the UI silently drops the comment (it has nowhere to
	// place a child-of-a-child). Walk up parentEventId until we find a comment
	// with no parent of its own. Each step requires the ancestor to be a
	// `commented` event on the same object; if the chain is broken (parent
	// missing, on a different object, not a comment, or cyclic), drop
	// parentEventId so the comment posts at top level rather than becoming an
	// un-renderable orphan.
	const { parentEventId, opActorId } = await resolveRootParentEventId(
		db,
		workspaceId,
		body.entity_id,
		body.parent_event_id,
	)

	// Work a person started in a 1-1 chat answers in that chat: a routed human's
	// mention is dropped from the stored comment and the text goes to their chat.
	// If planning fails the comment posts untouched, so the human is still reached.
	let routing: CommentRoutingPlan | null = null
	try {
		routing = await planCommentRouting(db, {
			workspaceId,
			commenterId: actorId,
			commenterType: c.get('actorType'),
			sessionId: c.get('maskinSessionId'),
			mentions: body.mentions,
			hasDecision: !!body.decision,
			attention: body.attention,
		})
	} catch (err) {
		logger.warn('Comment routing failed, posting without it', {
			actorId,
			entityId: body.entity_id,
			error: String(err),
		})
	}
	const storedMentions = routing ? routing.storedMentions : body.mentions

	// A person choosing the send option on a decision card approves the draft behind it. It is
	// written in the same transaction as the reply, so the agent that the reply wakes always
	// finds the approval. Only a person's own client counts: an agent, or anything posting
	// through MCP (where a model holds the person's key), never approves by replying.
	const mayApprove = c.get('actorType') !== 'agent' && c.req.header(CLIENT_SOURCE_HEADER) !== 'mcp'
	const replyApprovals = mayApprove
		? await resolveReplyApprovals(db, {
				workspaceId,
				actorId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: []

	// A person's answer to an email approval card pins the text they were looking at.
	const approvedSendHash =
		c.get('actorType') === 'human' && parentEventId !== undefined
			? await approvedSendHashFor(db, workspaceId, parentEventId, body.content)
			: undefined

	// A person tapping a status button on a card changes that status as themselves, in the same
	// transaction as their reply. Like draft approval, only a person's own client counts.
	const statusTap = mayApprove
		? await resolveStatusTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	let statusAction = undefined as Awaited<ReturnType<typeof applyStatusTap>> | undefined

	// A person tapping a delete_agent option approves the deleting agent's request. It only records
	// the yes; the agent deletes after it is woken by this reply.
	const deletionTap = mayApprove
		? await resolveAgentDeletionTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null

	// A person answering a pilot hold card approves or rejects that exact call. It only records the
	// answer; the agent repeats its call after it is woken by this reply.
	const flowCallTap = mayApprove
		? await resolveFlowCallTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null

	// A person tapping one of the three buttons of a lesson card sends that lesson to its home, as
	// themselves, in the same transaction as their reply. Only a person's own client counts, as above.
	const lessonTap = mayApprove
		? await resolveLessonTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null

	// A person tapping Approve on a done-when card approves the draft as themselves, in the same
	// transaction as their reply. Only a person's own client counts, as above.
	const doneWhenTap = mayApprove
		? await resolveDoneWhenTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	const doneWhenDraft = decision?.done_when

	// A person tapping Approve or Reject on a YouTube change card decides that stored action as
	// themselves, in the same transaction as their reply. Only a person's own client counts, as
	// above: an agent replying with the same word decides nothing.
	const youtubeTap = mayApprove
		? await resolveYoutubeActionTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	let youtubeDecision: Awaited<ReturnType<typeof decideYoutubeAction>> | undefined
	let grantChange: CardGrantChange | undefined

	// A person tapping Allow it on an access card gives that agent that access, as themselves, in
	// the same transaction as their reply. Not now only records the answer.
	const accessCardTap: AccessCardTap | null = mayApprove
		? await resolveAccessCardTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null

	// A person tapping Cancel it or Send now on a cancel card acts on that held send, and Put it back
	// on the card a cancel offered restores the dropped row. Both run inside the reply transaction
	// below, so the tap and the answer commit together or not at all. A send that already went, or
	// a row that changed, answers with a plain line and keeps the card.
	const cancelCardTap = mayApprove
		? await resolveCancelCardTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	const putBackTap = mayApprove
		? await resolvePutBackCardTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	const sentReceiptTap = mayApprove
		? await resolveSentReceiptTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	// Approve the change, Flag the tool or Keep paused on the card a changed tool server raised. It
	// runs before the reply is written: approving reads the server again and can fail, and then the
	// card stays and the person is told why.
	const toolChangeTap = mayApprove
		? await resolveToolChangeCardTap(db, {
				workspaceId,
				entityId: body.entity_id,
				parentEventId: body.parent_event_id,
				content: body.content,
			})
		: null
	if (toolChangeTap) {
		const outcome = await applyToolChangeCardTap(db, {
			workspaceId,
			personId: actorId,
			tap: toolChangeTap,
		})
		if (!outcome.ok) {
			return c.json(
				createApiError(outcome.code, outcome.message),
				(outcome.code === 'FORBIDDEN' ? 403 : 409) as never,
			)
		}
	}
	let cardTapRefusal: { code: 'FORBIDDEN' | 'CONFLICT'; message: string } | undefined
	let rowRungChange: RowRungChange | undefined

	const post = (writer: typeof db) =>
		postComment(writer, {
			workspaceId,
			actorId,
			entityId: body.entity_id,
			content: body.content,
			mentions: storedMentions,
			parentEventId,
			attachmentFileIds: body.attachment_file_ids,
			metadata: body.metadata,
			decision,
			attention: body.attention,
			authorSessionId: c.get('maskinSessionId'),
			approvedSendHash,
		})
	const delivery = routing?.delivery
	let result: Awaited<ReturnType<typeof post>> | null
	try {
		result =
			replyApprovals.length === 0 &&
			!delivery &&
			!statusTap &&
			!deletionTap &&
			!flowCallTap &&
			!accessCardTap &&
			!cancelCardTap &&
			!putBackTap &&
			!sentReceiptTap &&
			!toolChangeTap &&
			!doneWhenTap &&
			!youtubeTap &&
			!lessonTap &&
			!doneWhenDraft
				? await post(db)
				: await db.transaction(async (tx) => {
						if (cancelCardTap) {
							const outcome = await applyCancelCardTap(tx as unknown as typeof db, {
								workspaceId,
								personId: actorId,
								tap: cancelCardTap,
							})
							if (!outcome.ok) {
								cardTapRefusal = outcome
								return null
							}
							rowRungChange = outcome.change
						}
						if (putBackTap) {
							const outcome = await applyPutBackCardTap(tx as unknown as typeof db, {
								workspaceId,
								personId: actorId,
								tap: putBackTap,
							})
							if (!outcome.ok) {
								cardTapRefusal = outcome
								return null
							}
							rowRungChange = outcome.change
						}
						if (sentReceiptTap) {
							const outcome = await applySentReceiptTap(tx as unknown as typeof db, {
								workspaceId,
								personId: actorId,
								tap: sentReceiptTap,
							})
							if (!outcome.ok) {
								cardTapRefusal = outcome
								return null
							}
							rowRungChange = outcome.change
						}
						if (toolChangeTap) {
							await recordToolChangeCardAnswer(tx, {
								workspaceId,
								personId: actorId,
								tap: toolChangeTap,
							})
						}
						if (deletionTap) {
							await recordAgentDeletionApproval(tx, {
								workspaceId,
								approverId: actorId,
								tap: deletionTap,
							})
						}
						if (flowCallTap) {
							await recordFlowCallAnswer(tx, {
								workspaceId,
								approverId: actorId,
								tap: flowCallTap,
							})
							// Make it automatic moves the row in the same transaction as the answer, so the
							// two commit together or not at all.
							if (flowCallTap.automateIntegrationId) {
								grantChange = await setGrantFromCard(db, tx, {
									workspaceId,
									integrationId: flowCallTap.automateIntegrationId,
									agentId: flowCallTap.requestedBy,
									access: 'read_write',
									personId: actorId,
									via: 'ask_card',
								})
							}
						}
						if (accessCardTap) {
							await recordAccessCardAnswer(tx, {
								workspaceId,
								personId: actorId,
								tap: accessCardTap,
							})
							if (accessCardTap.answer === 'allow') {
								grantChange = await setGrantFromCard(db, tx, {
									workspaceId,
									integrationId: accessCardTap.integrationId,
									agentId: accessCardTap.agentId,
									access: accessCardTap.access,
									personId: actorId,
									via: 'access_card',
								})
							}
						}
						if (doneWhenTap) {
							await approveDraftDoneWhen(tx, {
								objectId: doneWhenTap.objectId,
								actorId,
								cardEventId: doneWhenTap.cardEventId,
							})
						}
						if (youtubeTap) {
							youtubeDecision = await decideYoutubeAction(tx, {
								workspaceId,
								actionId: youtubeTap.actionId,
								actor: { id: actorId, type: c.get('actorType') },
								decision: youtubeTap.decision,
								expectedHash: youtubeTap.payloadHash,
							})
							// A refused decision posts no reply, so the card stays and the person is told why.
							// The transaction still commits, so the refusal's audit row is kept.
							if (!youtubeDecision.ok) return null
						}
						if (lessonTap) {
							await applyLessonTap(tx, {
								tap: lessonTap,
								workspaceId,
								personId: actorId,
								storage: c.get('agentStorage'),
							})
						}
						if (statusTap) {
							statusAction = await applyStatusTap(tx, {
								tap: statusTap,
								workspaceId,
								actorId,
								sessionId: c.get('maskinSessionId'),
							})
						}
						for (const approval of replyApprovals) {
							await recordObjectApproval(tx, {
								workspaceId,
								actorId,
								objectId: approval.objectId,
								objectType: approval.objectType,
								preview: approval.preview,
								via: 'reply',
								replyToEventId: approval.cardEventId,
							})
						}
						const posted = await post(tx as unknown as typeof db)
						// The draft carries the id of the card that proposes it, so it is written after the card.
						if (doneWhenDraft) {
							await writeDraftDoneWhen(tx, {
								workspaceId,
								objectId: body.entity_id,
								actorId,
								cardEventId: Number(posted.comment.id),
								block: doneWhenDraft,
							})
						}
						if (delivery) {
							await deliverRoutedComment(tx, {
								delivery,
								workspaceId,
								commenterId: actorId,
								object: { id: body.entity_id, title: object.title ?? '', type: object.type },
								commentEventId: posted.comment.id,
								body: body.content,
							})
						}
						return posted
					})
	} catch (err) {
		// Make it automatic could not move the row: the answer rolled back with it, so the card stays.
		if (err instanceof CardGrantError) {
			const status = err.reason === 'forbidden' ? 403 : err.reason === 'not_found' ? 404 : 400
			return c.json(
				createApiError(err.reason === 'forbidden' ? 'FORBIDDEN' : 'BAD_REQUEST', err.message),
				status as never,
			)
		}
		// A status tap on a bet that has no countable success event changes nothing and says why.
		if (err instanceof SuccessEventRefusedError) {
			return c.json(createApiError('BAD_REQUEST', err.message), 400)
		}
		// A tap on a card the agent has since replaced approves nothing and says so.
		if (err instanceof DoneWhenError) {
			const status = err.code === 'FORBIDDEN' ? 403 : err.code === 'NOT_FOUND' ? 404 : 400
			return c.json(createApiError(err.code, err.message), status as never)
		}
		throw err
	}
	if (!result && cardTapRefusal) {
		return c.json(
			createApiError(cardTapRefusal.code, cardTapRefusal.message),
			(cardTapRefusal.code === 'FORBIDDEN' ? 403 : 409) as never,
		)
	}
	if (!result) {
		const refusal = youtubeDecision && !youtubeDecision.ok ? youtubeDecision.reason : 'not_pending'
		const refused = YOUTUBE_TAP_REFUSALS[refusal]
		return c.json(createApiError(refused.code, refused.message), refused.status as never)
	}
	const { comment, unresolvedMentions } = result
	if (rowRungChange) {
		captureRowRungChanged({ workspaceId, personId: actorId, change: rowRungChange })
	}
	const grantedAgentId = flowCallTap?.requestedBy ?? accessCardTap?.agentId
	if (grantChange && grantedAgentId) {
		captureGrantChanged({
			workspaceId,
			personId: actorId,
			agentId: grantedAgentId,
			change: grantChange,
		})
	}

	// The approvals have committed: store what the checker would have said about each (shadow check).
	for (const approval of replyApprovals) {
		await recordShadowForApproval(db, {
			workspaceId,
			objectId: approval.objectId,
			kind: approval.preview.kind,
			actorId,
		})
	}

	// The approval has committed: run the approved change from the server, once.
	if (youtubeTap && youtubeDecision?.ok && youtubeDecision.decision === 'approve') {
		const { actionId } = youtubeTap
		const storage = c.get('storageProvider')
		// Once the approval has committed, on the owner connection (the request's own is closed by then).
		runAfterCommit(c.get('afterCommit'), () =>
			scheduleYoutubeExecution(systemDbOf(c, db), actionId, storage),
		)
	}

	// Auto-subscribe the thread OP when this is a reply, so they're notified of
	// all follow-up messages — Slack participant model. Skip when the OP is the
	// same as the current commenter (already subscribed by postComment).
	if (parentEventId !== undefined && opActorId && opActorId !== actorId) {
		await autoSubscribe(db, {
			workspaceId,
			actorId: opActorId,
			entityType: comment.entityType,
			entityId: comment.entityId,
			source: 'commenter',
		})
		logger.info('Auto-subscribed thread OP to commented object', {
			objectId: body.entity_id,
			commentEventId: comment.id,
			opActorId,
		})
	}

	const unresolvedSet = new Set(unresolvedMentions)
	const uniqueMentionedCount = storedMentions?.length
		? Array.from(new Set(storedMentions)).filter((id) => id !== actorId && !unresolvedSet.has(id))
				.length
		: 0
	if (uniqueMentionedCount > 0) {
		logger.info('Auto-subscribed @-mentioned actors to commented object', {
			objectId: body.entity_id,
			commentEventId: comment.id,
			mentionedSubscriberCount: uniqueMentionedCount,
		})
	}

	// Case-1 mention dispatch (@-mention → agent session, human notification)
	// has moved to `CommentDispatcher` in `services/trigger-runner.ts`. The
	// subscriber picks the `commented` event off `PgNotifyBridge` once this
	// transaction commits, so nothing in this handler needs to spawn a session
	// per mention any more — one code path, one log stream (Magnus-locked).

	// Thread-scoped auto-replies: when this comment is a reply, also fire a
	// session for any agent who previously participated in the thread (posted
	// a comment OR was @mentioned), so threaded conversations flow without
	// requiring an explicit @mention on every message. The 5-in-a-row cap
	// inside the helper bounds runaway agent-to-agent ping-pong.
	//
	// `excludedAgentIds` keeps this in sync with the mention path: any agent
	// the `CommentDispatcher` will handle via the @-mention branch is excluded
	// here so the thread-reply auto-spawn doesn't double up on the same agent
	// for the same comment.
	//
	// An agent's reply wakes nobody here. Agents @mention whoever they need, and the
	// `CommentDispatcher` wakes those; waking every other participant too started sessions
	// for replies that were addressed to someone else or only said 'noted, no ask'.
	if (parentEventId !== undefined && c.get('actorType') !== 'agent') {
		const excludedAgentIds = await resolveMentionedAgentIds(db, storedMentions)
		// A person's answer to a decision card starts only the agent that asked it. The fallback
		// ladder (the driver, the Chief of Staff) stands down for it, see CommentDispatcher.
		const cardAskerId = await findDecisionCardAsker(db, {
			workspaceId,
			objectId: body.entity_id,
			threadRootEventId: parentEventId,
		})
		// The `CommentDispatcher` fallback ladder dispatches the object's driver
		// for any mention-free comment. When it will dispatch this driver, exclude
		// them here as well — otherwise one reply queues two sessions for the same
		// agent (`comment_fallback` + `thread_reply`), which is the doubling the
		// 8515a7d8 insight measured as 9 comments → 18 sessions.
		const fallbackDriverId = cardAskerId
			? null
			: await resolveFallbackDriverId(db, {
					commenterId: actorId,
					mentionCount: storedMentions?.length ?? 0,
					parentAuthorId: opActorId,
					objectId: body.entity_id,
				})
		if (fallbackDriverId) excludedAgentIds.add(fallbackDriverId)
		spawnThreadReplySessions({
			db,
			sessionManager,
			workspaceId,
			actorId,
			objectId: body.entity_id,
			threadRootEventId: parentEventId,
			newCommentEventId: comment.id,
			newCommentContent: body.content,
			excludedAgentIds,
			cardAskerId,
		}).catch((err) =>
			logger.error('Failed to spawn thread-reply sessions', {
				objectId: body.entity_id,
				threadRootEventId: parentEventId,
				error: String(err),
			}),
		)
	}

	// Ship-metric for the minimal-redesign bet: emit agent_comment_posted to
	// PostHog when the commenter is an agent, capturing reply length + whether
	// the comment used the inline-visual / task-list channels. Fire-and-forget;
	// the helper itself never throws.
	const actorType = c.get('actorType')
	if (actorType === 'agent') {
		const metadata = (body.metadata ?? {}) as Record<string, unknown>
		const tasks = Array.isArray(metadata.tasks) ? metadata.tasks : []
		trackAgentCommentPosted({
			workspaceId,
			actorId,
			entityId: body.entity_id,
			entityType: 'object',
			content: body.content,
			hasTaskList: tasks.length > 0,
			...(routing
				? {
						sessionOrigin: routing.sessionOrigin,
						hasDecisionBlock: routing.hasDecisionBlock,
						routedTo: routing.routedTo,
						routeReason: routing.routeReason,
					}
				: {}),
		}).catch((err) =>
			logger.warn('trackAgentCommentPosted failed', {
				actorId,
				entityId: body.entity_id,
				error: String(err),
			}),
		)
	}

	if (actorType === 'human' && parentEventId !== undefined) {
		void maybeTrackOnboardingResearchAnswered(db, {
			workspaceId,
			actorId,
			objectId: body.entity_id,
			parentEventId,
			content: body.content,
		})
	}

	const serialized = serializeArray([comment])[0] as z.infer<typeof createCommentResponseSchema>

	// Tell the caller when a mention resolved to nothing. Agents posting over
	// MCP frequently transcribe an actor UUID out of their system prompt and
	// fumble a character; without this the comment posts, the mention silently
	// evaporates, and nobody learns the human was never reached.
	if (unresolvedMentions.length > 0) {
		logger.warn('Comment mentioned actor ids that do not exist', {
			objectId: body.entity_id,
			commentEventId: comment.id,
			actorId,
			unresolvedMentions,
		})
		serialized.unresolved_mentions = unresolvedMentions
		serialized.warning = `The comment was posted, but ${unresolvedMentions.length} @mention id(s) matched no actor and were ignored, so nobody was notified for them: ${unresolvedMentions.join(', ')}. Do not retype actor UUIDs from memory or from your system prompt — call list_actors to look up the correct id, then post a follow-up comment with the corrected mention.`
	}

	if (statusAction) serialized.status_action = statusAction

	return c.json(serialized, 201)
}) as RouteHandler<typeof createCommentRoute, Env>)

const YOUTUBE_TAP_REFUSALS = {
	not_found: { status: 404, code: 'NOT_FOUND', message: 'That YouTube change no longer exists.' },
	agent_actor: { status: 403, code: 'FORBIDDEN', message: 'Only a person can decide this.' },
	not_pending: {
		status: 409,
		code: 'CONFLICT',
		message: 'That YouTube change has already been decided.',
	},
	expired: { status: 409, code: 'CONFLICT', message: 'That YouTube change has expired.' },
	payload_changed: {
		status: 409,
		code: 'CONFLICT',
		message: 'That YouTube change no longer matches what the card showed, so it was not approved.',
	},
} as const

// PATCH /api/events/:id - Edit the text of a comment you wrote
const updateCommentRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['events'],
	summary: 'Edit the text of your own comment on an object',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: updateCommentSchema } } },
	},
	responses: {
		200: {
			description: 'Comment updated',
			content: { 'application/json': { schema: eventResponseSchema } },
		},
		400: {
			description: 'Invalid request, or a comment that cannot be edited',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Only the author can edit a comment',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Comment not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(updateCommentRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { content } = c.req.valid('json')

	const [existing] = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.id, id),
				eq(events.workspaceId, workspaceId),
				eq(events.action, 'commented'),
				eq(events.entityType, 'object'),
			),
		)
		.limit(1)
	if (!existing) return c.json(createApiError('NOT_FOUND', 'Comment not found'), 404 as never)
	if (existing.actorId !== actorId) {
		return c.json(
			createApiError('FORBIDDEN', 'Only the author can edit this comment'),
			403 as never,
		)
	}

	const data = (existing.data ?? {}) as Record<string, unknown>
	// A decision card is a set of buttons a person already tapped or may tap; its words are fixed.
	if (data.decision) {
		return c.json(createApiError('BAD_REQUEST', 'A decision card cannot be edited'), 400 as never)
	}

	// History is append-only, so the edit is a new row that points at the comment. The comment row
	// itself never changes, which also means the insert-time dispatch (mentions, agent sessions,
	// notifications) cannot run again, and the stored mentions, attachments and parent stay exactly
	// as they were. Reads fold the latest edit back into the comment (lib/comment-amendments.ts).
	const editedAt = new Date()
	await recordEvent(db, {
		workspaceId,
		actorId,
		action: COMMENT_EDITED_ACTION,
		entityType: 'object',
		entityId: existing.entityId,
		data: { commentEventId: id, content },
	})

	// The same comment shown in the object's chat follows the edit. Best effort: the comment is
	// the record, the chat message is its mirror.
	try {
		await db
			.update(messages)
			.set({ content, editedAt })
			.where(sql`(${messages.metadata}->>'comment_event_id') = ${String(id)}`)
	} catch (err) {
		logger.warn('Failed to carry a comment edit into the object chat', {
			commentEventId: id,
			error: String(err),
		})
	}

	const updated = await foldCommentAmendment(db, existing)
	return c.json(serializeArray([updated])[0] as z.infer<typeof eventResponseSchema>, 200)
}) as RouteHandler<typeof updateCommentRoute, Env>)

// POST /api/events/:id/answer-reason - Say why you skipped or held a decision card
const answerReasonRoute = createRoute({
	method: 'post',
	path: '/{id}/answer-reason',
	'x-viewer-policy': 'writer',
	tags: ['events'],
	summary: 'Store the one-tap reason for a Skip or Hold you gave on a decision card',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.coerce.number().int().positive() }),
		body: {
			content: { 'application/json': { schema: z.object({ reason: z.enum(ANSWER_REASONS) }) } },
		},
	},
	responses: {
		200: {
			description: 'Reason stored on your answer',
			content: { 'application/json': { schema: eventResponseSchema } },
		},
		400: {
			description: 'The comment is not your Skip or Hold on a decision card',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Only the person who answered can give the reason',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Comment not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(answerReasonRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { reason } = c.req.valid('json')

	const [answer] = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.id, id),
				eq(events.workspaceId, workspaceId),
				eq(events.action, 'commented'),
				eq(events.entityType, 'object'),
			),
		)
		.limit(1)
	if (!answer) return c.json(createApiError('NOT_FOUND', 'Comment not found'), 404 as never)
	if (answer.actorId !== actorId || c.get('actorType') === 'agent') {
		return c.json(
			createApiError('FORBIDDEN', 'Only the person who answered can give the reason'),
			403 as never,
		)
	}

	const data = (answer.data ?? {}) as Record<string, unknown>
	const parentId = Number(data.parentEventId)
	const [card] = Number.isFinite(parentId)
		? await db
				.select({ data: events.data })
				.from(events)
				.where(
					and(
						eq(events.id, parentId),
						eq(events.workspaceId, workspaceId),
						eq(events.entityId, answer.entityId),
						eq(events.action, 'commented'),
					),
				)
				.limit(1)
		: []
	const decision = parseCommentDecision((card?.data as { decision?: unknown } | null)?.decision)
	const content = typeof data.content === 'string' ? data.content : ''
	const chosen = decision?.options.find((option) => option.label.trim() === content.trim())
	if (!decision || !chosen || !isSkipOrHoldLabel(chosen.label)) {
		return c.json(
			createApiError('BAD_REQUEST', 'A reason can only be given for a Skip or Hold on a card'),
			400 as never,
		)
	}

	// A new row that points at the answer: the reply is not posted again, so the agent is not woken
	// twice. Reads fold the reason into the answer (lib/comment-amendments.ts).
	await recordEvent(db, {
		workspaceId,
		actorId,
		action: COMMENT_ANSWER_REASON_ACTION,
		entityType: 'object',
		entityId: answer.entityId,
		data: { commentEventId: id, reason },
	})
	const updated = await foldCommentAmendment(db, answer)
	return c.json(serializeArray([updated])[0] as z.infer<typeof eventResponseSchema>, 200)
}) as RouteHandler<typeof answerReasonRoute, Env>)

type ResolvedParent = { parentEventId: number | undefined; opActorId: string | null }

async function resolveRootParentEventId(
	db: Database,
	workspaceId: string,
	entityId: string,
	parentEventId: number | undefined,
): Promise<ResolvedParent> {
	if (parentEventId === undefined) return { parentEventId: undefined, opActorId: null }

	const seen = new Set<number>()
	let current: number = parentEventId
	while (!seen.has(current)) {
		seen.add(current)
		const rows: Array<{ id: number; actorId: string; data: unknown }> = await db
			.select({ id: events.id, actorId: events.actorId, data: events.data })
			.from(events)
			.where(
				and(
					eq(events.id, current),
					eq(events.workspaceId, workspaceId),
					eq(events.entityType, 'object'),
					eq(events.entityId, entityId),
					eq(events.action, 'commented'),
				),
			)
			.limit(1)
		const parent = rows[0]
		if (!parent) return { parentEventId: undefined, opActorId: null }
		const parentData = parent.data as { parentEventId?: number | null } | null
		const nextId = parentData?.parentEventId
		if (nextId === undefined || nextId === null)
			return { parentEventId: parent.id, opActorId: parent.actorId ?? null }
		current = nextId
	}
	return { parentEventId: undefined, opActorId: null }
}

/**
 * Resolve the caller-supplied `mentions` array to the subset that are agent
 * actors — used by the thread-reply spawn below to skip agents that the
 * `CommentDispatcher` (`services/trigger-runner.ts`) will already handle via
 * the mention branch, so a mention + thread-reply on the same comment doesn't
 * double-dispatch the same agent.
 */
async function resolveMentionedAgentIds(
	db: Database,
	mentionIds: string[] | undefined,
): Promise<Set<string>> {
	if (!mentionIds?.length) return new Set()
	const rows = await db
		.select({ id: actors.id })
		.from(actors)
		.where(and(inArray(actors.id, mentionIds), eq(actors.type, 'agent')))
	return new Set(rows.map((r) => r.id))
}

/**
 * The actor the `CommentDispatcher` fallback ladder will dispatch for this
 * comment, or `null` when the ladder won't reach case 2.
 *
 * `spawnThreadReplySessions` consults this so the thread-reply auto-spawn does
 * not queue a second session for an agent the driver-fallback is already
 * handling. Both this and the ladder's own branch go through
 * `isCommentFallbackDriverEligible`, so changing the ladder's conditions can't
 * silently reintroduce the double-dispatch.
 *
 * `parentAuthorId` is the ROOT comment's author: `postComment` writes the
 * collapsed root id as the stored `parentEventId`, and that is the value the
 * subscriber reads back when it resolves the comment's parent author.
 */
async function resolveFallbackDriverId(
	db: Database,
	ctx: {
		commenterId: string
		mentionCount: number
		parentAuthorId: string | null
		objectId: string
	},
): Promise<string | null> {
	const [obj] = await db
		.select({ driver: objects.driver })
		.from(objects)
		.where(eq(objects.id, ctx.objectId))
		.limit(1)
	const driverId = obj?.driver ?? null
	return isCommentFallbackDriverEligible({
		driverId,
		commenterId: ctx.commenterId,
		parentAuthorId: ctx.parentAuthorId,
		mentionCount: ctx.mentionCount,
	})
		? driverId
		: null
}

// Cap on consecutive agent-authored comments at the tail of a thread. Once a
// thread has this many agent replies in a row (including the comment that just
// landed), the auto-reply trigger goes silent until a human comment breaks the
// chain — preventing runaway agent-to-agent ping-pong.
const MAX_CONSECUTIVE_AGENT_REPLIES = 5

// Upper bound on how many recent thread comments we scan when deciding who to
// auto-spawn. The consecutive-agent cap only inspects the tail and active
// participants almost always sit within the most recent comments — past this
// horizon, an agent who participated very early in a long thread may not be
// re-triggered. Bounds worst-case scan cost on huge threads.
const THREAD_LOOKBACK_LIMIT = 200

async function spawnThreadReplySessions(ctx: {
	db: Database
	sessionManager: SessionManager
	workspaceId: string
	actorId: string
	objectId: string
	threadRootEventId: number
	newCommentEventId: number
	newCommentContent: string
	excludedAgentIds: Set<string>
	/** The agent that asked the decision card this comment answers; it is then the only one started. */
	cardAskerId: string | null
}): Promise<void> {
	const threadComments = await ctx.db
		.select({
			id: events.id,
			actorId: events.actorId,
			actorType: actors.type,
			data: events.data,
		})
		.from(events)
		.innerJoin(actors, eq(actors.id, events.actorId))
		.where(
			and(
				eq(events.workspaceId, ctx.workspaceId),
				eq(events.entityType, 'object'),
				eq(events.entityId, ctx.objectId),
				eq(events.action, 'commented'),
				or(
					eq(events.id, ctx.threadRootEventId),
					// Compare as text rather than casting `(data->>'parentEventId')::int`:
					// the cast throws on any row with a non-numeric value in the JSON
					// field, which would tank the entire thread-reply spawn for every
					// agent in the thread. Text comparison degrades to "no match" on
					// malformed rows instead.
					sql`${events.data}->>'parentEventId' = ${String(ctx.threadRootEventId)}`,
				),
			),
		)
		.orderBy(desc(events.id))
		.limit(THREAD_LOOKBACK_LIMIT)

	// 5-in-a-row cap: walk from the most recent comment back, count how many
	// consecutive agent-authored comments sit at the tail (the new comment is
	// included since it's already inserted at this point). Stop spawning once
	// the cap is reached.
	let consecutiveAgents = 0
	for (const row of threadComments) {
		if (row.actorType === 'agent') consecutiveAgents++
		else break
	}
	if (consecutiveAgents >= MAX_CONSECUTIVE_AGENT_REPLIES) {
		logger.info('Skipping thread-reply auto-spawn (consecutive agent cap reached)', {
			objectId: ctx.objectId,
			threadRootEventId: ctx.threadRootEventId,
			consecutiveAgents,
		})
		return
	}

	// Collect candidate agents from two sources: actors who posted a comment in
	// the thread, and actors who were @mentioned in any comment in the thread.
	const agentParticipantIds = new Set<string>()
	const mentionedCandidateIds = new Set<string>()
	for (const row of threadComments) {
		if (row.actorType === 'agent' && row.actorId !== ctx.actorId) {
			agentParticipantIds.add(row.actorId)
		}
		const data = row.data as { mentions?: string[] | null } | null
		if (data?.mentions) {
			for (const id of data.mentions) {
				if (id !== ctx.actorId) mentionedCandidateIds.add(id)
			}
		}
	}

	// Resolve any mentioned candidates that aren't already confirmed as agents
	// (commenters were filtered by type at the join, mentions weren't).
	const toResolve = Array.from(mentionedCandidateIds).filter((id) => !agentParticipantIds.has(id))
	if (toResolve.length > 0) {
		// Members of this workspace only: an actor named from another workspace
		// never joins the fan-out.
		const resolved = await ctx.db
			.select({ id: actors.id, type: actors.type })
			.from(actors)
			.innerJoin(
				workspaceMembers,
				and(
					eq(workspaceMembers.actorId, actors.id),
					eq(workspaceMembers.workspaceId, ctx.workspaceId),
				),
			)
			.where(inArray(actors.id, toResolve))
		for (const a of resolved) {
			if (a.type === 'agent') agentParticipantIds.add(a.id)
		}
	}

	// Drop any agent already being spawned via the @mention path for this
	// same comment — the mention session carries a notification id and takes
	// precedence over the implicit thread-reply trigger.
	const threadReplyAgentIds = ctx.cardAskerId
		? ctx.excludedAgentIds.has(ctx.cardAskerId)
			? []
			: [ctx.cardAskerId]
		: Array.from(agentParticipantIds).filter((id) => !ctx.excludedAgentIds.has(id))

	// Resolve the object type once for the whole thread-reply fanout — a
	// thread-reply spawn is on a first-class object by construction (the
	// `commented` event's entity_type is 'object'), so a single PK read
	// per commented event is cheap even for a big fanout.
	const [obj] = await ctx.db
		.select({ id: objects.id })
		.from(objects)
		.where(eq(objects.id, ctx.objectId))
		.limit(1)
	const initiatedFromObjectId = obj ? ctx.objectId : null

	for (const agentId of threadReplyAgentIds) {
		// A person's Pause holds against the thread-reply auto-spawn too. The idle watcher's
		// auto-pause is not a person's, so those agents still wake.
		if (await isActorHumanPaused(ctx.db, agentId)) {
			logger.info('Thread-reply auto-spawn held: agent is paused by a person', {
				source_comment_event_id: ctx.newCommentEventId,
				actor_id: agentId,
				object_id: ctx.objectId,
			})
			continue
		}
		// Claim (comment, agent) before starting: the CommentDispatcher fallback ladder (case 3
		// Chief of Staff in particular) can pick the same agent for the same comment from the PG
		// NOTIFY subscriber ~50ms away. The claim row's primary key lets exactly one path start a
		// session; see lib/comment-responder-claims.ts.
		const claimed = await claimCommentResponder(ctx.db, {
			sourceCommentEventId: ctx.newCommentEventId,
			actorId: agentId,
			claimedBy: 'thread_reply',
		})
		if (!claimed) {
			logger.info('Thread-reply auto-spawn stood down: another responder holds the claim', {
				source_comment_event_id: ctx.newCommentEventId,
				actor_id: agentId,
				object_id: ctx.objectId,
			})
			continue
		}
		// A person's answer on a pilot hold card this agent's call was refused with: say what to
		// do next, so the agent repeats the call (or stops) and does not read it as optional.
		const heldCallAnswer = await findAnswerForAgent(ctx.db, {
			workspaceId: ctx.workspaceId,
			entityId: ctx.objectId,
			cardEventId: ctx.threadRootEventId,
			agentId,
		}).catch(() => null)
		startSession({
			workspaceId: ctx.workspaceId,
			actorId: agentId,
			callerKind: 'trigger',
			actionPrompt: heldCallAnswer
				? buildHeldCallAnswerPrompt({
						objectId: ctx.objectId,
						commenterActorId: ctx.actorId,
						threadRootEventId: ctx.threadRootEventId,
						...heldCallAnswer,
					})
				: buildThreadReplyPrompt({
						objectId: ctx.objectId,
						commenterActorId: ctx.actorId,
						content: ctx.newCommentContent,
						threadRootEventId: ctx.threadRootEventId,
					}),
			config: {
				// Who asked: launch puts the sender line above the prompt, so the stored
				// prompt (and the session's title) starts with what the work is.
				sent_by_actor_id: ctx.actorId,
				...(ctx.cardAskerId ? { card_answer: { by_actor_id: ctx.actorId } } : {}),
				thread_reply: {
					object_id: ctx.objectId,
					comment_event_id: ctx.newCommentEventId,
					thread_root_event_id: ctx.threadRootEventId,
					commenter_actor_id: ctx.actorId,
				},
			},
			createdBy: ctx.actorId,
			initiatedFromObjectId,
			await: 'none',
		}).catch((err) => {
			logger.error('Failed to create thread-reply session', {
				agentId,
				objectId: ctx.objectId,
				threadRootEventId: ctx.threadRootEventId,
				error: String(err),
			})
			return releaseCommentResponderClaim(ctx.db, {
				sourceCommentEventId: ctx.newCommentEventId,
				actorId: agentId,
			})
		})
	}
}

function buildHeldCallAnswerPrompt(ctx: {
	objectId: string
	commenterActorId: string
	threadRootEventId: number
	answer: 'approve' | 'reject'
	tool: string
}): string {
	const step = ctx.tool.replace(/_/g, ' ')
	return [
		commentPromptHeadline(
			ctx.answer === 'approve'
				? 'A person approved your held call'
				: 'A person rejected your held call',
			ctx.answer === 'approve' ? 'Approve' : 'Reject',
		),
		'',
		ctx.answer === 'approve'
			? `A flow in pilot held your call to ${ctx.tool} and a person approved that exact call. This is not optional: repeat the same ${ctx.tool} call now, with the same arguments, and it goes through once. Then carry on with the work you were doing. If you change any argument it needs a new approval.`
			: `A flow in pilot held your call to ${ctx.tool} and a person rejected that exact call (${step}). Do not repeat it or look for another way to do it. Carry on with the rest of your work, or say in a short reply what you could not do.`,
		'',
		`Object ID: ${ctx.objectId}`,
		`Thread root comment event ID: ${ctx.threadRootEventId}`,
		`Answered by actor ID: ${ctx.commenterActorId}`,
	].join('\n')
}

function buildThreadReplyPrompt(ctx: {
	senderLine?: string
	objectId: string
	commenterActorId: string
	content: string
	threadRootEventId: number
}): string {
	return [
		...(ctx.senderLine ? [ctx.senderLine, ''] : []),
		commentPromptHeadline('New reply in a comment thread', ctx.content),
		'',
		'A new comment was added to a comment thread you previously participated in. You were NOT @mentioned — you are being notified because you commented or were @mentioned earlier in this thread.',
		'',
		'Read the thread context (use the MCP tools to fetch comments on this object) and assess whether a reply from you adds value. If a reply is helpful, post it as a reply in the same thread. If not, take no action — silence is a valid outcome.',
		'',
		`Object ID: ${ctx.objectId}`,
		`Thread root comment event ID: ${ctx.threadRootEventId}`,
		`Commenter actor ID: ${ctx.commenterActorId}`,
		'New comment content:',
		'"""',
		ctx.content,
		'"""',
	].join('\n')
}

export default app
