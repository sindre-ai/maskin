import type { Database } from '@maskin/db'
import { deletePostInputShape, editPostInputShape, linkedInMentionsField } from '@maskin/mcp'
import type { LinkedInMcpInstanceConfig, LinkedInVerb } from '@maskin/mcp/linkedin'
import { toolName, toolsForIdentity } from '@maskin/mcp/linkedin'
import type { StorageProvider } from '@maskin/storage'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { trackSendExecuted } from '../../../analytics/send-events'
import { HeldForWindowError, holdOrThrow } from '../../../held-sends/window'
import { logger } from '../../../logger'
import type { AudienceFacts } from '../../../mandates/audience'
import { checkReleaseAtDraft, refusalFromRules } from '../../../mandates/release-rules'
import { decideSend, deniedMessage, pilotIsReason, withPilotReason } from '../../../send-gate'
import {
	type ActionFields,
	type ActionLogContext,
	type ActionRecorder,
	LinkedInActionRefusal,
	type LinkedInToolKind,
	withActionLog,
} from './action-log'
import type { CapSpec } from './caps'
import { LinkedInIntegrationError, isLinkedInIntegrationError } from './errors'
import {
	REINVITE_LOCK_DAYS,
	WITHDRAW_DAILY_CAP,
	addDays,
	findRecentWithdrawalOfPerson,
} from './invitation-withdrawal'
import {
	ATTACHMENTS_REFUSED_MESSAGE,
	commentOnLinkedInPost,
	deleteLinkedInPost,
	editLinkedInPost,
	getLinkedInInmailBalance,
	getLinkedInPostEngagement,
	getLinkedInProfile,
	listLinkedInConnections,
	listLinkedInConversations,
	listLinkedInMessages,
	listLinkedInSentInvitations,
	publishLinkedInPost,
	readLinkedInPostComments,
	replyToLinkedInComment,
	replyToLinkedInThread,
	searchLinkedInPeople,
	sendLinkedInConnectionRequest,
	sendLinkedInMessage,
	withdrawLinkedInInvitation,
} from './operations'
import { POST_ID_DESCRIPTION } from './post-id'
import { getLinkedInCompany, listLinkedInUserPosts } from './posts-operations'
import { PROFILE_VIEW_CAP, type PostsToolDeps } from './posts-tools'
import {
	commentOnApprovedLinkedInPost,
	editApprovedLinkedInPost,
	publishApprovedLinkedInPost,
	replyToApprovedLinkedInComment,
	sendApprovedLinkedInConnectionRequest,
	sendApprovedLinkedInObject,
} from './send-object'

/**
 * In-process MCP server for the LinkedIn (LinkedIn-backed) provider, served
 * over Streamable HTTP at `/api/integrations/linkedin-unipile/mcp/{instanceSlug}`
 * (one endpoint per connected LinkedIn identity). The un-slugged aggregate
 * `/api/integrations/linkedin-unipile/mcp` path is a deprecated, empty-tool
 * endpoint kept live for backwards compatibility — see
 * `routes/integrations-linkedin-unipile-mcp.ts`.
 *
 * R11-A rebuilds this file around the fan-out identity model — see
 * linkedin-mcp-phase2-technical-spec.md §1 and §2. The old flat
 * `linkedin_*` global namespace (a single set of 13 tools per connected
 * credential, with the connected personal profile as the only ever author)
 * is gone. Each connected LinkedIn identity — the human profile plus every
 * admined company page — is its own MCP instance registered under
 * `linkedin-{unipileAccSlug}-{identitySlug}`, and every tool on that
 * instance is pre-scoped to that identity's URN. There is no `post_as` /
 * `comment_as` / `send_as` input on any tool — cross-identity confusion is
 * eliminated by construction.
 *
 * `registerLinkedInMcpInstance(server, cfg, deps)` is the one entry-point
 * this file exposes for that. The `/mcp` route handler iterates the
 * connected credentials for the calling workspace, reads their instances
 * from `packages/mcp/src/lib/registry.ts` (populated by the connect-callback
 * path and the admin refresh-identities endpoint), and calls this function
 * once per instance to attach its fan-out tools. Nothing else registers
 * tools here.
 */
export interface LinkedInMcpContext {
	db: Database
	/** Calling actor — used as the ledger key by the operations layer. */
	actorId: string
	workspaceId: string
	/** The Maskin session making the call (X-Maskin-Session-Id), for the tool-call event only. */
	sessionId?: string | null
	/** Where workspace files are read from, for an approved message that carries one. */
	storage?: StorageProvider
}

/**
 * Surface a terminal `LinkedInIntegrationError` as an MCP tool error carrying
 * the wire code, rather than throwing. The six classes drive agent behaviour
 * (retry, escalate to a human, pause the send loop for 24h), so the code has
 * to survive into the text the agent reads — `CREDENTIAL_NOT_CONNECTED` tells
 * it to ask for a reconnect, while `RATE_LIMITED_LINKEDIN` tells it to wait.
 * A bare thrown exception would collapse all six into one opaque failure.
 */
function toolError(operation: string, err: unknown) {
	// Allowed on a row alone: the send waits for the undo window instead of going now. A normal
	// result, so the agent knows it was held and does not look for another way to send it.
	if (err instanceof HeldForWindowError) {
		return jsonResult({ held: true, message: err.message })
	}
	if (isLinkedInIntegrationError(err)) {
		logger.warn('LinkedIn MCP tool returned a terminal error', {
			operation,
			code: err.code,
			retryable: err.retryable,
		})
		return {
			isError: true as const,
			content: [{ type: 'text' as const, text: `${err.code}: ${err.message}` }],
		}
	}
	logger.error('LinkedIn MCP tool unexpected error', {
		operation,
		error: err instanceof Error ? err.message : String(err),
	})
	return {
		isError: true as const,
		content: [
			{
				type: 'text' as const,
				text: `LINKEDIN_UNAVAILABLE: Unexpected upstream error in ${operation}`,
			},
		],
	}
}

function jsonResult(payload: unknown) {
	return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] }
}

/** What a caller gets for passing the removed raw `attachments` to publish_post. */
const PUBLISH_ATTACHMENTS_REFUSED_MESSAGE =
	'publish_post does not take raw attachments. Pass attachment_file_ids instead: workspace file ids of PNG or JPEG images, or one MP4 or MOV video, which the server reads. Nothing was posted.'

const sendObjectIdSchema = z
	.string()
	.uuid()
	.optional()
	.describe(
		'Optional. A task or draft this send carries out. Once LinkedIn accepts it, the server records the send on the object and moves a task to done, so do not update it yourself. Required when this agent has Draft access: then the text, recipient and files are read from the object and nothing goes out until a person has approved it, again after any edit, and once it was sent. Refused, with nothing sent, if the object was already sent.',
	)

/** What the records can say about who a LinkedIn send reaches, by kind. */
function linkedInAudienceFacts(kind: string): AudienceFacts {
	if (kind === 'linkedin_post' || kind === 'linkedin_post_edit') return { public: true }
	if (kind === 'linkedin_comment' || kind === 'linkedin_comment_reply') return { public: true }
	if (kind === 'linkedin_connection_request' || kind === 'linkedin_inmail') {
		return { isConnectionRequest: true }
	}
	return {}
}

/**
 * What a caller gets for a send, post or invitation with no `object_id` when this agent is set
 * to Draft. The person approves a draft from its card (editing first if they
 * want) or by saying yes in the chat.
 */
function heldForApproval(what: string, kind: string, pilot: boolean): LinkedInActionRefusal {
	return new LinkedInActionRefusal(
		'refused_rule',
		'INVALID_INPUT',
		withPilotReason(
			`${what} from this agent waits for a person. Put the draft on a task or object (kind ${kind}) and show it to the person: link it in the chat or put it on a decision card. They can edit the text before approving, or just say yes in the chat (then call approve_draft_from_chat). Once it is approved, call this again with only object_id. Nothing was sent.`,
			pilot,
		),
	)
}

/**
 * Refuses a call that passes anything but `object_id`: what is sent is what is on the object
 * (and, for an agent on Draft, what a person approved), so a field next to it that
 * would change the send is an error, not ignored.
 */
function refuseExtraFields(args: Record<string, unknown>, what: string): void {
	const extra = Object.keys(args).filter((key) => key !== 'object_id')
	if (extra.length > 0) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			`Do not pass ${extra.join(', ')} with object_id: ${what}`,
		)
	}
}

/**
 * Per-identity description templating. `displayName` and `identitySlug` land
 * into every description at register-time so `tools/list` names the identity
 * the tool is scoped to — no cross-identity confusion at read-time either.
 * The wording is the "AS {displayName} ({identitySlug})" pattern from spec
 * §3.1 and §10 R12, and the regex-matched shape the fan-out-shape test pins.
 */
function scopedDescription(base: string, cfg: LinkedInMcpInstanceConfig): string {
	return `${base} AS ${cfg.displayName} (${cfg.identitySlug}). This tool always acts as this identity — there is no post_as / comment_as / send_as selector.`
}

/**
 * Register the Phase 1 verbs allowed on `cfg`'s identity (per spec §2's
 * filter table via `toolsForIdentity(cfg)`) as fan-out tools on `server`.
 * Every tool's handler pulls `cfg.identityUrn` from this closure and passes
 * it down to the operations layer via `LinkedInOperationContext.identity`
 * — never from a per-call arg.
 *
 * Idempotent per (server, cfg): calling twice with the same cfg would try
 * to re-register the same tool name on the same server and the MCP SDK
 * would throw. The registry above guarantees single-registration per
 * `(integrationId, identitySlug)`, and the /mcp route builds a fresh
 * server per request, so this idempotency is implicit at the caller layer.
 */
export function registerLinkedInMcpInstance(
	server: McpServer,
	cfg: LinkedInMcpInstanceConfig,
	ctx: LinkedInMcpContext,
): void {
	const allowed = new Set<LinkedInVerb>(toolsForIdentity(cfg))
	// Set by sendDecision: whether pilot is why the send in hand waits, read only to word a
	// refusal. The check release holds on its own for a session under a flow in pilot.
	let pilotHeld = false
	const opCtx = {
		db: ctx.db,
		actorId: ctx.actorId,
		workspaceId: ctx.workspaceId,
		identity: cfg,
		storage: ctx.storage,
		beforeAutoRelease: (
			draft: {
				objectId: string
				kind: string
				text: string
				contentHash: string
				authorActorId: string | null
			},
			mode: 'always_allow' | 'ask_first',
		) =>
			// applyRules holds on its own when the session runs under a flow in pilot, so a pilot
			// send waits for a person, never a check.
			applyRules(
				draft.kind,
				{
					text: draft.text,
					objectId: draft.objectId,
					contentHash: draft.contentHash,
					authorActorId: draft.authorActorId,
				},
				mode,
			),
	}
	/**
	 * What this agent's level on LinkedIn says for a send, read now: Full sends at once, Draft
	 * drafts and gets a person's approval first. Read refuses the call. The kind only words the
	 * refusal. `tool` is the tool's own name (its verb), so the group it is in (posts, messages) and
	 * that group's level decide.
	 */
	const sendDecision = async (
		tool: string,
		what: string,
	): Promise<'send_now' | 'needs_approval'> => {
		const params = {
			workspaceId: ctx.workspaceId,
			agentId: ctx.actorId,
			integrationId: cfg.integrationId,
			tool,
			sessionId: ctx.sessionId,
		}
		const decision = await decideSend(ctx.db, params)
		if (decision === 'denied') {
			throw new LinkedInActionRefusal('refused_rule', 'INVALID_INPUT', deniedMessage(what))
		}
		pilotHeld = decision === 'needs_approval' && (await pilotIsReason(ctx.db, params))
		return decision
	}
	/**
	 * The mandate rules for a send that goes out with no person's yes on the exact text: a direct call
	 * with text, or a saved draft with no approval. Throws the refusal when a row or a hard floor holds
	 * it. `mode` is the agent's send setting: at Draft (ask_first) a Check then do row is the owner's
	 * standing approval, so it returns true only when that row's result passed; at Full (always_allow)
	 * the rules can only tighten. A post or a comment is public, an InMail is a first contact whatever
	 * the records say, and a message is first contact until the records can show the person wrote first.
	 * An invitation is first contact too, but at Full the first contact floor is waived for it (the
	 * owner set the Connection requests group to Full); at Draft it stays.
	 */
	const applyRules = async (
		kind: string,
		send: {
			text: string
			objectId?: string | null
			contentHash?: string
			authorActorId?: string | null
		},
		mode: 'always_allow' | 'ask_first' = 'always_allow',
	): Promise<boolean> => {
		const call = {
			workspaceId: ctx.workspaceId,
			agentId: ctx.actorId,
			sessionId: ctx.sessionId,
			kind,
			text: send.text,
			viaDraft: Boolean(send.objectId),
			objectId: send.objectId ?? null,
			facts: linkedInAudienceFacts(kind),
			...(send.objectId && send.contentHash
				? {
						check: {
							objectId: send.objectId,
							contentHash: send.contentHash,
							authorActorId: send.authorActorId ?? null,
						},
					}
				: {}),
		}
		if (mode === 'ask_first') {
			const release = await checkReleaseAtDraft(ctx.db, call)
			if (release.refusal) {
				throw new LinkedInActionRefusal('refused_rule', 'INVALID_INPUT', release.refusal)
			}
			if (release.hold) {
				await holdOrThrow(ctx.db, {
					workspaceId: ctx.workspaceId,
					agentId: ctx.actorId,
					kind,
					hold: release.hold,
					sessionId: ctx.sessionId,
					integrationId: cfg.integrationId,
					identitySlug: cfg.identitySlug,
				})
			}
			return release.released
		}
		const answer = await refusalFromRules(ctx.db, call)
		if (answer.refusal) {
			throw new LinkedInActionRefusal('refused_rule', 'INVALID_INPUT', answer.refusal.text)
		}
		if (answer.hold) {
			await holdOrThrow(ctx.db, {
				workspaceId: ctx.workspaceId,
				agentId: ctx.actorId,
				kind,
				hold: answer.hold,
				sessionId: ctx.sessionId,
				integrationId: cfg.integrationId,
				identitySlug: cfg.identitySlug,
			})
		}
		return true
	}
	const logCtx: ActionLogContext = {
		db: ctx.db,
		workspaceId: ctx.workspaceId,
		actorId: ctx.actorId,
		integrationId: cfg.integrationId,
		identityType: cfg.identityType,
		sessionId: ctx.sessionId,
	}
	/**
	 * Every handler below runs inside this: one linkedin_actions row and one linkedin_tool_called
	 * event per call, whatever the outcome. `target` is the person or company known before the
	 * call; `run` adds what the call learns through the recorder.
	 */
	const logged = <T>(
		verb: LinkedInVerb,
		kind: LinkedInToolKind,
		target: string | undefined,
		run: (rec: ActionRecorder) => Promise<T>,
		cap?: CapSpec,
	) => withActionLog(logCtx, { tool: verb, kind, targetProviderId: target, cap }, run)
	/**
	 * A handle or slug that list_user_posts must turn into a provider id is a profile view of its
	 * own: it takes a slot from the same daily budget and is logged as a get_profile or
	 * get_company row.
	 */
	const viewLookup: PostsToolDeps['lookup'] = (tool, run) =>
		withActionLog(logCtx, { tool, kind: 'read', cap: PROFILE_VIEW_CAP }, async (rec) => {
			const author = await run()
			rec.set({ targetProviderId: author.provider_id })
			return author
		})
	/** Records what a finished call learned, and that a replay or already-gone result changed nothing. */
	const learned = <T extends object>(rec: ActionRecorder, result: T, fields: ActionFields): T => {
		rec.set(fields)
		const flags = result as { replayed?: unknown; already_deleted?: unknown }
		if (flags.replayed === true || flags.already_deleted === true) rec.markNoop()
		return result
	}
	/**
	 * A send an agent made with no draft on an object: no `recordSendOutcome` runs for it, so the
	 * `send_executed` event is fired here, after LinkedIn accepted it. Fired once per send that
	 * actually went out, so a replay of the same content sent nothing and fires nothing. Always
	 * `approved: false`: a send that needs a person's yes is held, and goes out through the
	 * object path, which fires its own event with the approval on it.
	 */
	const sentDirect = (result: object) => {
		if ((result as { replayed?: unknown }).replayed === true) return
		void trackSendExecuted({
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			kind: 'linkedin',
			approved: false,
		})
	}

	if (allowed.has('publish_post')) {
		server.registerTool(
			toolName(cfg, 'publish_post'),
			{
				description: scopedDescription(
					'Publish a LinkedIn post. Pass text (and optionally attachment_file_ids: workspace file ids of up to 9 PNG or JPEG images, shown as a carousel, or exactly one MP4 or MOV video of up to 64 MB) and it posts. With Draft access, pass only object_id instead: the task or object that holds a linkedin_post draft; it is refused until a person has approved it, again after any edit, and once it has been posted. The server reads the files; never send file bytes. A video post can take about 30 seconds to come back, so wait for the answer and do not call again: the same call is never posted twice. Documents are not supported. To tag a person or company, put {{0}} in the text where the tag goes and pass mentions: [{name, profile_id}]; a typed @name tags nobody. Get profile_id from search_people, get_profile or list_connections (recipient_urn) for a person, or get_company (company_id) for a company. Tags work on direct calls only, not with object_id',
					cfg,
				),
				// Passthrough so a call that still sends the removed `attachments` reaches the handler and
				// is refused by name, instead of the field being dropped and the post going out text-only.
				inputSchema: z
					.object({
						object_id: sendObjectIdSchema,
						text: z
							.string()
							.min(1)
							.max(3000)
							.optional()
							.describe(
								'Post body. Max 3000 chars (LinkedIn hard limit). Not used with object_id.',
							),
						attachment_file_ids: z
							.array(z.string().uuid())
							.max(9)
							.optional()
							.describe(
								'Optional media for the post: workspace file ids of either up to 9 PNG or JPEG images (max 10 MB each, shown as a carousel) or exactly one MP4 or MOV video (max 64 MB), never both. Save a video from your computer first (desktop_save_file) to get its file id. The server reads the files; never send file bytes. Example: ["0d3c5b7e-2f4a-4c1e-9a67-1b2c3d4e5f60"]. A file that is not in this workspace, not a PNG, JPEG, MP4 or MOV, or over its size limit fails with nothing posted. Documents are not supported. Not used with object_id (list them on the draft instead).',
							),
						can_read: z
							.string()
							.optional()
							.describe('Post visibility, e.g. "connections", "public".'),
						can_comment: z
							.string()
							.optional()
							.describe('Who can comment, e.g. "connections", "anyone", "none".'),
						quoted_post_id: z.string().optional().describe('Post id to quote-share.'),
						mentions: linkedInMentionsField,
					})
					.passthrough(),
			},
			async (args) => {
				try {
					return await logged('publish_post', 'write', undefined, async (rec) => {
						if ((args as { attachments?: unknown }).attachments !== undefined) {
							throw new LinkedInIntegrationError(
								'INVALID_INPUT',
								PUBLISH_ATTACHMENTS_REFUSED_MESSAGE,
							)
						}
						const decision = await sendDecision('publish_post', 'LinkedIn posts')
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							const extra = Object.keys(args).filter((key) => key !== 'object_id')
							if (extra.length > 0) {
								throw new LinkedInIntegrationError(
									'INVALID_INPUT',
									`Do not pass ${extra.join(', ')} with object_id: the text and images posted are the ones on the object.`,
								)
							}
							const published = await publishApprovedLinkedInPost(opCtx, {
								object_id: args.object_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
							})
							return jsonResult(learned(rec, published, { refId: published.post_id }))
						}
						if (decision === 'needs_approval')
							throw heldForApproval('A post', 'linkedin_post', pilotHeld)
						if (!args.text) {
							throw new LinkedInIntegrationError(
								'INVALID_INPUT',
								'Give text, or object_id for a draft.',
							)
						}
						await applyRules('linkedin_post', { text: args.text })
						const result = await publishLinkedInPost(opCtx, { ...args, text: args.text })
						sentDirect(result)
						return jsonResult(learned(rec, result, { refId: result.post_id }))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'publish_post'), err)
				}
			},
		)
	}

	if (allowed.has('read_post_comments')) {
		server.registerTool(
			toolName(cfg, 'read_post_comments'),
			{
				description: scopedDescription('Read comments on a LinkedIn post', cfg),
				inputSchema: {
					post_id: z.string().min(1).describe(POST_ID_DESCRIPTION),
					limit: z.number().int().min(1).max(100).optional(),
					cursor: z.string().optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('read_post_comments', 'read', undefined, () =>
							readLinkedInPostComments(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'read_post_comments'), err)
				}
			},
		)
	}

	if (allowed.has('comment_on_post')) {
		server.registerTool(
			toolName(cfg, 'comment_on_post'),
			{
				description: scopedDescription(
					'Post a top-level comment on a LinkedIn post. Pass post_id and text and it posts. If this agent has Draft access, pass only object_id instead: the task or object that holds a linkedin_comment draft (the comment is its text, the post is its post_id); it is refused until a person has approved it, again after any edit, and once it has been posted. To tag a person or company in a direct comment, put {{0}} in the text where the tag goes and pass mentions: [{name, profile_id}] (profile_id from search_people, get_profile or list_connections recipient_urn, or get_company company_id); tags are not used with object_id',
					cfg,
				),
				// Passthrough so a stray field reaches the handler and is refused by name with object_id.
				inputSchema: z
					.object({
						object_id: sendObjectIdSchema,
						post_id: z.string().min(1).optional(),
						text: z.string().min(1).max(3000).optional(),
						mentions: linkedInMentionsField,
					})
					.passthrough(),
			},
			async (args) => {
				try {
					return await logged('comment_on_post', 'write', undefined, async (rec) => {
						const decision = await sendDecision('comment_on_post', 'LinkedIn comments')
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							refuseExtraFields(args, 'the comment and the post are the ones on the object.')
							const posted = await commentOnApprovedLinkedInPost(opCtx, {
								object_id: args.object_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
							})
							return jsonResult(learned(rec, posted, { refId: posted.comment_id }))
						}
						if (decision === 'needs_approval')
							throw heldForApproval('A comment', 'linkedin_comment', pilotHeld)
						if (!args.post_id || !args.text) {
							throw new LinkedInIntegrationError(
								'INVALID_INPUT',
								'Give post_id and text, or object_id for a draft.',
							)
						}
						await applyRules('linkedin_comment', { text: args.text })
						const result = await commentOnLinkedInPost(opCtx, {
							post_id: args.post_id,
							text: args.text,
							mentions: args.mentions,
						})
						sentDirect(result)
						return jsonResult(learned(rec, result, { refId: result.comment_id }))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'comment_on_post'), err)
				}
			},
		)
	}

	if (allowed.has('reply_to_comment')) {
		server.registerTool(
			toolName(cfg, 'reply_to_comment'),
			{
				description: scopedDescription(
					'Reply to an existing LinkedIn comment. Pass comment_id and text and it posts. If this agent has Draft access, pass only object_id instead: the task or object that holds a linkedin_comment_reply draft (the reply is its text; the post is its post_id and the comment answered is its comment_id; reply_to holds the comment text, shown above the draft); it is refused until a person has approved it, again after any edit, and once it has been posted. To tag a person or company in a direct reply, put {{0}} in the text where the tag goes and pass mentions: [{name, profile_id}] (profile_id from search_people, get_profile or list_connections recipient_urn, or get_company company_id); tags are not used with object_id',
					cfg,
				),
				inputSchema: z
					.object({
						object_id: sendObjectIdSchema,
						comment_id: z.string().min(1).optional(),
						text: z.string().min(1).max(3000).optional(),
						mentions: linkedInMentionsField,
					})
					.passthrough(),
			},
			async (args) => {
				try {
					return await logged('reply_to_comment', 'write', undefined, async (rec) => {
						const decision = await sendDecision('reply_to_comment', 'LinkedIn comment replies')
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							refuseExtraFields(
								args,
								'the reply and the comment answered are the ones on the object.',
							)
							const posted = await replyToApprovedLinkedInComment(opCtx, {
								object_id: args.object_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
							})
							return jsonResult(learned(rec, posted, { refId: posted.comment_id }))
						}
						if (decision === 'needs_approval') {
							throw heldForApproval('A comment reply', 'linkedin_comment_reply', pilotHeld)
						}
						if (!args.comment_id || !args.text) {
							throw new LinkedInIntegrationError(
								'INVALID_INPUT',
								'Give comment_id and text, or object_id for a draft.',
							)
						}
						await applyRules('linkedin_comment_reply', { text: args.text })
						const result = await replyToLinkedInComment(opCtx, {
							comment_id: args.comment_id,
							text: args.text,
							mentions: args.mentions,
						})
						sentDirect(result)
						return jsonResult(learned(rec, result, { refId: result.comment_id }))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'reply_to_comment'), err)
				}
			},
		)
	}

	if (allowed.has('edit_post')) {
		server.registerTool(
			toolName(cfg, 'edit_post'),
			{
				description: scopedDescription(
					'Edit the text or commenting permissions of a LinkedIn post this identity already published. Pass post_id and text (or can_comment) and it edits. If this agent has Draft access, pass only object_id instead: the task or object that holds a linkedin_post_edit draft (the new post text is its text, the post is its post_id); it is refused until a person has approved it, again after any edit, and once it has been applied, and only the text changes. To tag a person or company in a direct edit, put {{0}} in the new text where the tag goes and pass mentions: [{name, profile_id}] for every tag in the new text (profile_id from search_people, get_profile or list_connections recipient_urn, or get_company company_id); tags are not used with object_id. Does NOT accept attachments: LinkedIn only allows a text edit (attachments are frozen at publish time). Fails with POST_NOT_FOUND if this identity is not the post author. LinkedIn shows an "edited" marker on the post after this call. Two identical edits of the same post_id within 24h dedup on the linkedin_tool_calls ledger keyed on (actor_id, tool_name, target_id).',
					cfg,
				),
				inputSchema: z
					.object({
						object_id: sendObjectIdSchema,
						...editPostInputShape,
						post_id: editPostInputShape.post_id.optional(),
					})
					.passthrough(),
			},
			async (args) => {
				try {
					// No ref id: the same post can be edited many times and each edit is a real action,
					// so it must not collide on the one-ok-row-per-ref index.
					return await logged('edit_post', 'write', undefined, async (rec) => {
						const decision = await sendDecision('edit_post', 'LinkedIn post edits')
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							refuseExtraFields(args, 'the new text and the post are the ones on the object.')
							const edited = await editApprovedLinkedInPost(opCtx, {
								object_id: args.object_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
							})
							return jsonResult(learned(rec, edited, {}))
						}
						if (decision === 'needs_approval')
							throw heldForApproval('A post edit', 'linkedin_post_edit', pilotHeld)
						if (!args.post_id || (args.text === undefined && args.can_comment === undefined)) {
							throw new LinkedInIntegrationError(
								'INVALID_INPUT',
								'Give post_id and text or can_comment, or object_id for a draft.',
							)
						}
						await applyRules('linkedin_post_edit', { text: args.text ?? '' })
						const edited = await editLinkedInPost(opCtx, { ...args, post_id: args.post_id })
						return jsonResult(learned(rec, edited, {}))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'edit_post'), err)
				}
			},
		)
	}

	if (allowed.has('delete_post')) {
		server.registerTool(
			toolName(cfg, 'delete_post'),
			{
				description: scopedDescription(
					'Delete a LinkedIn post this identity already published. Irreversible. Fails with POST_NOT_FOUND if this identity is not the post author. LinkedIn returns 204 on success; a SECOND call for the same post_id returns POST_NOT_FOUND — treat that as a successful no-op (the response envelope reports `already_deleted: true`). Two identical deletes within 24h dedup on the linkedin_tool_calls ledger.',
					cfg,
				),
				inputSchema: deletePostInputShape,
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('delete_post', 'write', undefined, async (rec) => {
							const result = await deleteLinkedInPost(opCtx, args)
							return learned(rec, result, { refId: result.post_id })
						}),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'delete_post'), err)
				}
			},
		)
	}

	if (allowed.has('get_post_engagement')) {
		server.registerTool(
			toolName(cfg, 'get_post_engagement'),
			{
				description: scopedDescription(
					'Fetch engagement metrics (reactions + comments) for a LinkedIn post',
					cfg,
				),
				inputSchema: { post_id: z.string().min(1).describe(POST_ID_DESCRIPTION) },
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('get_post_engagement', 'read', undefined, () =>
							getLinkedInPostEngagement(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'get_post_engagement'), err)
				}
			},
		)
	}

	if (allowed.has('send_message')) {
		server.registerTool(
			toolName(cfg, 'send_message'),
			{
				description: scopedDescription(
					'Send a LinkedIn direct message. Pass recipient_urn, body and idempotency_key and it sends; plain text only, this tool takes no attachments. If this agent has Draft access, pass only object_id instead (the task or object that holds the draft): the text sent is the approved text read from the object, and it is refused until a person has approved it. The recipient (recipient_provider_id) is filed on the object, and a message with a thread_id on the object goes into that conversation. Files on messages are no longer sent: a draft that carries an attachment_file_id is refused. Then recipient_urn, body and idempotency_key are not used. A message that opens with Hej or Hi and a first name is refused, and nothing is sent, when that name is not on the profile it goes to',
					cfg,
				),
				// Passthrough so a call that still sends the removed `attachments` reaches the handler and
				// is refused by name, instead of the field being dropped and the text going out alone.
				inputSchema: z
					.object({
						recipient_urn: z.string().min(1).optional(),
						body: z.string().min(1).max(8000).optional(),
						idempotency_key: z.string().min(1).max(128).optional(),
						object_id: sendObjectIdSchema,
					})
					.passthrough(),
			},
			async (args) => {
				try {
					return await logged('send_message', 'send', args.recipient_urn, async (rec) => {
						if ((args as { attachments?: unknown }).attachments !== undefined) {
							throw new LinkedInIntegrationError('INVALID_INPUT', ATTACHMENTS_REFUSED_MESSAGE)
						}
						const decision = await sendDecision('send_message', 'LinkedIn messages')
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							if (args.body !== undefined || args.recipient_urn !== undefined) {
								throw new LinkedInIntegrationError(
									'INVALID_INPUT',
									'Do not pass body or recipient_urn with object_id: the text and the recipient sent are the ones on the object.',
								)
							}
							const sent = await sendApprovedLinkedInObject(opCtx, {
								object_id: args.object_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
							})
							return jsonResult(learned(rec, sent, { refId: sent.message_id }))
						}
						if (decision === 'needs_approval')
							throw heldForApproval('A message', 'linkedin_message', pilotHeld)
						await applyRules('linkedin_message', { text: args.body ?? '' })
						const sent = await sendLinkedInMessage(opCtx, args)
						sentDirect(sent)
						return jsonResult(learned(rec, sent, { refId: sent.message_id }))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'send_message'), err)
				}
			},
		)
	}

	if (allowed.has('reply')) {
		server.registerTool(
			toolName(cfg, 'reply'),
			{
				description: scopedDescription(
					'Reply in an existing LinkedIn conversation thread. Pass thread_id, body and in_reply_to_message_id and it sends. If this agent has Draft access, pass object_id instead (the task or object that holds the draft): the text sent is the approved text read from the object, and it is refused until a person has approved it. thread_id is optional when the object has metadata.thread_id. body, in_reply_to_message_id and idempotency_key are not used with object_id. A message that opens with Hej or Hi and a first name is refused, and nothing is sent, when the one person on the other side of the thread has a different name',
					cfg,
				),
				inputSchema: {
					object_id: sendObjectIdSchema,
					thread_id: z.string().min(1).optional(),
					body: z.string().min(1).max(8000).optional(),
					in_reply_to_message_id: z
						.string()
						.min(1)
						.optional()
						.describe(
							'Id of the inbound message you are answering. The server builds the idempotency key from the thread and this id, so a webhook reply and a sweep reply to the same message send once. On the webhook path this is message_id from the event data; on the sweep path it is the last inbound message id from list_messages. Any idempotency_key you also pass is ignored. Not used with object_id.',
						),
					idempotency_key: z
						.string()
						.min(1)
						.max(128)
						.optional()
						.describe(
							'Legacy. Only used when in_reply_to_message_id is absent, and logs a warning. Prefer in_reply_to_message_id.',
						),
				},
			},
			async (args) => {
				try {
					return await logged('reply', 'send', undefined, async (rec) => {
						const decision = await sendDecision('reply', 'LinkedIn messages')
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							if (args.body !== undefined) {
								throw new LinkedInIntegrationError(
									'INVALID_INPUT',
									'Do not pass body with object_id: the text sent is the text on the object.',
								)
							}
							const sent = await sendApprovedLinkedInObject(opCtx, {
								object_id: args.object_id,
								thread_id: args.thread_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
							})
							return jsonResult(learned(rec, sent, { refId: sent.message_id }))
						}
						if (decision === 'needs_approval')
							throw heldForApproval('A reply', 'linkedin_message', pilotHeld)
						await applyRules('linkedin_message', { text: args.body ?? '' })
						const sent = await replyToLinkedInThread(opCtx, args)
						sentDirect(sent)
						return jsonResult(learned(rec, sent, { refId: sent.message_id }))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'reply'), err)
				}
			},
		)
	}

	if (allowed.has('list_conversations')) {
		server.registerTool(
			toolName(cfg, 'list_conversations'),
			{
				description: scopedDescription(
					"List LinkedIn conversations, newest first, up to 25 per page (a larger limit is cut to 25). Pass next_cursor back as cursor for the next page. To open the chat with one person, pass person instead of paging: a linkedin.com/in/ profile link, a handle, a provider id or a full name. It returns that person's thread_id (read it with list_messages). A name that matches several people returns candidates and looks nothing up: retry with one profile_url. person ignores limit and cursor. unread_count is LinkedIn's own figure and is not reliable: it can be above zero when the newest message is ours. Do not use it to decide whether a reply is owed. Read the thread with list_messages and check from_me on the newest message",
					cfg,
				),
				inputSchema: {
					limit: z.number().int().min(1).optional(),
					cursor: z.string().optional(),
					person: z.string().min(1).max(300).optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('list_conversations', 'read', undefined, () =>
							listLinkedInConversations(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'list_conversations'), err)
				}
			},
		)
	}

	if (allowed.has('list_messages')) {
		server.registerTool(
			toolName(cfg, 'list_messages'),
			{
				description: scopedDescription('Read messages in one LinkedIn conversation', cfg),
				inputSchema: {
					thread_id: z.string().min(1),
					limit: z.number().int().min(1).max(100).optional(),
					cursor: z.string().optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('list_messages', 'read', undefined, () =>
							listLinkedInMessages(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'list_messages'), err)
				}
			},
		)
	}

	if (allowed.has('list_connections')) {
		server.registerTool(
			toolName(cfg, 'list_connections'),
			{
				description: scopedDescription("List the LinkedIn account's first-degree connections", cfg),
				inputSchema: {
					limit: z.number().int().min(1).max(100).optional(),
					cursor: z.string().optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('list_connections', 'read', undefined, () =>
							listLinkedInConnections(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'list_connections'), err)
				}
			},
		)
	}

	if (allowed.has('list_sent_invitations')) {
		server.registerTool(
			toolName(cfg, 'list_sent_invitations'),
			{
				description: scopedDescription(
					"List the connection invitations this account sent that are still pending, in the order LinkedIn lists them. Each row has invitation_id, recipient_provider_id, public_identifier, name, headline, sent_at, age_days and message. sent_at and age_days are null when LinkedIn gave no date. older_than_days keeps rows at least that many days old and never matches a row with no date; rows_without_date says how many rows on the page had none. Page with next_offset (null on the last page): it counts rows on LinkedIn's list, so it moves the same with or without older_than_days. total_pending is null when LinkedIn gave no total.",
					cfg,
				),
				inputSchema: {
					limit: z.number().int().min(1).max(100).optional(),
					offset: z.number().int().min(0).optional(),
					older_than_days: z.number().int().min(0).max(3650).optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('list_sent_invitations', 'read', undefined, () =>
							listLinkedInSentInvitations(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'list_sent_invitations'), err)
				}
			},
		)
	}

	if (allowed.has('withdraw_invitation')) {
		server.registerTool(
			toolName(cfg, 'withdraw_invitation'),
			{
				description: scopedDescription(
					"Withdraw one pending connection invitation this account sent. Pass the invitation_id from list_sent_invitations. Only an invitation that is in this account's sent list and at least 14 days old can be withdrawn; where LinkedIn gave no send date, the age counts from the first time list_sent_invitations showed it. Anything else is refused with INVALID_INPUT and nothing is withdrawn. At most 30 withdrawals per rolling 24 hours (RATE_LIMITED_LINKEDIN, with the time a slot frees up). Returns invitation_id, recipient_provider_id, withdrawn, already_withdrawn (true when it was withdrawn before or is already gone; that costs nothing against the limit) and can_reinvite_after: LinkedIn blocks a new invitation to the same person for up to 21 days after a withdrawal, and send_connection_request refuses until then.",
					cfg,
				),
				inputSchema: { invitation_id: z.string().min(1) },
			},
			async (args) => {
				try {
					return jsonResult(
						await logged(
							'withdraw_invitation',
							'write',
							undefined,
							(rec) =>
								withdrawLinkedInInvitation(opCtx, args, {
									integrationId: cfg.integrationId,
									recorder: rec,
								}),
							WITHDRAW_DAILY_CAP,
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'withdraw_invitation'), err)
				}
			},
		)
	}

	if (allowed.has('search_people')) {
		server.registerTool(
			toolName(cfg, 'search_people'),
			{
				description: scopedDescription(
					'Search LinkedIn for people by keywords. The recipient_urn of each result is the person provider id: use it as profile_id to tag them in a post or comment. Every result carries search_url, the LinkedIn search that was run, so you can open it and compare. An empty people list with empty_reason upstream_returned_no_rows means the call worked and LinkedIn returned nothing; dropped_rows with is_partial true means LinkedIn returned rows we could not read. Long keyword strings (many words, non-English) can return nothing where a short one finds people: if a long query comes back empty, retry with two or three key words',
					cfg,
				),
				inputSchema: {
					keywords: z.string().min(1).optional(),
					search_url: z.string().optional(),
					limit: z.number().int().min(1).max(50).optional(),
					cursor: z.string().optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged('search_people', 'read', undefined, () =>
							searchLinkedInPeople(opCtx, args),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'search_people'), err)
				}
			},
		)
	}

	if (allowed.has('send_connection_request')) {
		server.registerTool(
			toolName(cfg, 'send_connection_request'),
			{
				description: scopedDescription(
					'Send a LinkedIn connection invitation. Pass user_id and an optional message and it sends. If this agent has Draft access, pass only object_id instead: the task or object that holds a linkedin_connection_request draft (the note is its text, the person is its recipient_provider_id); it is refused until a person has approved it, again after any edit, and once it has been sent. user_id and message are not used with object_id. A note that opens with Hej or Hi and a first name is refused, and nothing is sent, when that name is not on the profile it goes to',
					cfg,
				),
				inputSchema: {
					object_id: sendObjectIdSchema,
					user_id: z.string().min(1).optional(),
					message: z.string().optional(),
				},
			},
			async (args) => {
				try {
					return await logged('send_connection_request', 'send', args.user_id, async (rec) => {
						const decision = await sendDecision(
							'send_connection_request',
							'LinkedIn connection requests',
						)
						// LinkedIn blocks a new invite to someone whose invite was withdrawn, and the
						// sweep that withdraws is automated, so the rule is enforced here, not in prompts.
						const assertNotRecentlyWithdrawn = async (person: string) => {
							const withdrawnAt = await findRecentWithdrawalOfPerson(
								ctx.db,
								cfg.integrationId,
								person,
								new Date(),
							)
							if (withdrawnAt) {
								throw new LinkedInActionRefusal(
									'refused_rule',
									'INVALID_INPUT',
									`This account withdrew its invitation to this person on ${withdrawnAt.toISOString()}. LinkedIn blocks a new invitation to the same person for up to ${REINVITE_LOCK_DAYS} days after a withdrawal, so nothing was sent. Invite again after ${addDays(withdrawnAt, REINVITE_LOCK_DAYS).toISOString()}.`,
								)
							}
						}
						if (args.object_id) {
							rec.set({ objectId: args.object_id })
							if (args.user_id !== undefined || args.message !== undefined) {
								throw new LinkedInIntegrationError(
									'INVALID_INPUT',
									'Do not pass user_id or message with object_id: the person and the note sent are the ones on the object.',
								)
							}
							const sent = await sendApprovedLinkedInConnectionRequest(opCtx, {
								object_id: args.object_id,
								requireApproval: decision === 'needs_approval',
								onResolved: (resolved) => rec.set(resolved),
								beforeSend: assertNotRecentlyWithdrawn,
							})
							return jsonResult(learned(rec, sent, { refId: sent.invitation_id }))
						}
						if (decision === 'needs_approval') {
							throw heldForApproval('An invitation', 'linkedin_connection_request', pilotHeld)
						}
						if (!args.user_id) {
							throw new LinkedInIntegrationError(
								'INVALID_INPUT',
								'Give user_id, or object_id for a draft.',
							)
						}
						await assertNotRecentlyWithdrawn(args.user_id.trim())
						await applyRules('linkedin_connection_request', { text: args.message ?? '' })
						const sent = await sendLinkedInConnectionRequest(opCtx, {
							user_id: args.user_id,
							message: args.message,
						})
						sentDirect(sent)
						return jsonResult(learned(rec, sent, { refId: sent.invitation_id }))
					})
				} catch (err) {
					return toolError(toolName(cfg, 'send_connection_request'), err)
				}
			},
		)
	}

	if (allowed.has('get_profile')) {
		server.registerTool(
			toolName(cfg, 'get_profile'),
			{
				description: scopedDescription(
					'Fetch one LinkedIn profile (recipient_urn in the answer is the provider id to use as profile_id when tagging) by public handle, provider id, or the recipient_urn a prior search_people / list_connections result surfaced (a urn:li:... member URN is accepted and reduced to its bare provider id). Pass sections: ["experience"] to also get dated job history (company, title, start and end as ISO dates, current); it is off by default and only that value is supported. An experience pull is a heavier LinkedIn view that may be throttled: Unipile suggests staying under about 100 profile views per account per day. If the pull is throttled or rejected you still get the base profile plus experience_unavailable: true, never an empty list that looks like no jobs.',
					cfg,
				),
				inputSchema: {
					identifier: z.string().min(1),
					sections: z.array(z.enum(['experience'])).optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged(
							'get_profile',
							'read',
							undefined,
							async (rec) => {
								const profile = await getLinkedInProfile(opCtx, args)
								return learned(rec, profile, { targetProviderId: profile.recipient_urn })
							},
							PROFILE_VIEW_CAP,
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'get_profile'), err)
				}
			},
		)
	}

	if (allowed.has('list_user_posts')) {
		server.registerTool(
			toolName(cfg, 'list_user_posts'),
			{
				description: scopedDescription(
					'List the recent posts of one person or one company. Pass exactly one of person (public handle, provider id or member URN) or company (numeric id, slug or company URL). Returns author (provider_id, type, name, public_identifier), posts (post_id, posted_at, text cut to 500 characters, is_repost, reactions, comments, already_liked, url) and next_cursor. Use post_id exactly as returned for read_post_comments. A handle or slug costs two profile views, a provider id or numeric company id costs one; profile views share a budget of 100 a day with get_profile and get_company.',
					cfg,
				),
				inputSchema: {
					person: z.string().min(1).optional(),
					company: z.string().min(1).optional(),
					limit: z.number().int().min(1).max(20).optional(),
					cursor: z.string().optional(),
				},
			},
			async (args) => {
				try {
					return jsonResult(
						await logged(
							'list_user_posts',
							'read',
							undefined,
							async (rec) => {
								const result = await listLinkedInUserPosts(opCtx, args, viewLookup)
								return learned(rec, result, { targetProviderId: result.author.provider_id })
							},
							PROFILE_VIEW_CAP,
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'list_user_posts'), err)
				}
			},
		)
	}

	if (allowed.has('get_company')) {
		server.registerTool(
			toolName(cfg, 'get_company'),
			{
				description: scopedDescription(
					'Look up one LinkedIn company: company_id, name, public_identifier, industry, size_band, headcount, headquarters, website, follower_count, description (cut to 500 characters) and url. company_id is also the provider id to use as profile_id when tagging the company in a post or comment. Pass company as a numeric id, a slug or a linkedin.com/company URL. Costs one profile view of the 100 a day shared with get_profile and list_user_posts.',
					cfg,
				),
				inputSchema: { company: z.string().min(1) },
			},
			async (args) => {
				try {
					return jsonResult(
						await logged(
							'get_company',
							'read',
							undefined,
							async (rec) => {
								const company = await getLinkedInCompany(opCtx, args)
								return learned(rec, company, { targetProviderId: company.company_id })
							},
							PROFILE_VIEW_CAP,
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'get_company'), err)
				}
			},
		)
	}

	if (allowed.has('get_inmail_balance')) {
		server.registerTool(
			toolName(cfg, 'get_inmail_balance'),
			{
				description: scopedDescription(
					'Read the InMail credits of this account. Returns seat (premium, sales_navigator, recruiter, free or unknown when the credits call failed), credits_classic, credits_sales_navigator, and sendable_now: classic credits above the 2 we always keep back, never below 0. Check it before drafting an InMail; at sendable_now 0 do not draft one.',
					cfg,
				),
				inputSchema: {},
			},
			async () => {
				try {
					return jsonResult(
						await logged('get_inmail_balance', 'read', undefined, () =>
							getLinkedInInmailBalance(opCtx),
						),
					)
				} catch (err) {
					return toolError(toolName(cfg, 'get_inmail_balance'), err)
				}
			},
		)
	}
}

/**
 * Build a per-request LinkedIn MCP server whose tools are the fan-out
 * instances registered for `ctx`'s workspace. Empty-tool server if the
 * caller's workspace has no linkedin-unipile credential or no identities
 * enumerated yet — an agent hitting `tools/list` on an unconnected workspace
 * sees an empty list rather than a 4xx, matching the `github-*` MCP surface's
 * behaviour and letting `list_marketplace`-driven onboarding proceed.
 */
export function createLinkedInMcpServer(
	ctx: LinkedInMcpContext,
	instances: LinkedInMcpInstanceConfig[],
	/** Called before any tool is registered, e.g. to gate tools on the caller's access. */
	onServer?: (server: McpServer) => void,
): McpServer {
	const server = new McpServer({ name: 'maskin-linkedin', version: '0.2.0' })
	onServer?.(server)
	for (const cfg of instances) {
		registerLinkedInMcpInstance(server, cfg, ctx)
	}
	return server
}
