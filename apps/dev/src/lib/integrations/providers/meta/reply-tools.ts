import { events, objects } from '@maskin/db/schema'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { findCurrentApproval, hasDelivered } from '../../../object-delivery'
import { buildApprovalPreview } from '../../../object-preview'
import { recordSendOutcome } from '../../../send-closure'
import { decideSend, recordAutoSent } from '../../../send-gate'
import { type GraphRequest, type MetaApiError, graphRequest } from './graph'
import { type MetaMcpContext, metaToken } from './mcp-server'
import {
	type MetaClaimRef,
	claimMetaSend,
	metaClaimKey,
	metaClaimRefusal,
	metaSendState,
	settleMetaSend,
} from './send-claim'
import { type MetaToolOutcome, metaError, ok, refused, runMetaTool } from './tool-call'
import { type ReplyChannel, decideWindow } from './window'

/**
 * Answering customers: Messenger and Instagram direct messages, WhatsApp text and templates,
 * and comments on the Page and on Instagram (list, reply, hide, delete). Tech spec: Tools, Guards.
 *
 * Replies (a direct message, a WhatsApp message, a comment reply) come from an approved draft of
 * kind meta_dm or meta_comment_reply, never from the call: the text, the channel, who it goes to
 * and the account it goes from are on the card a person approved. They sit at Draft; the send
 * gate decides per call (Draft sends only what a person approved, Full sends as given and records
 * that no person was in between).
 *
 * Our own window guard (window.ts) runs before Meta is asked. When the customer's last message is
 * not in our events (the webhook may not reach non-role customers, live test 1), Messenger and
 * Instagram fall back to reading the conversation from Meta (the polling fallback in the spec).
 *
 * Hide and delete are moderation, not text: they stay at Full.
 */

const objectId = z.string().uuid().describe('The task or object holding the approved reply.')
const pageId = z
	.string()
	.trim()
	.regex(/^\d{5,25}$/, 'A Page id is a number')
	.describe('The Facebook Page id.')
const commentId = z.string().trim().min(3).max(100).describe('The comment id.')
const after = z.string().optional().describe('Paging cursor from next_after of the last answer.')

const listOf = (res: {
	data?: unknown
	paging?: { next?: string; cursors?: { after?: string } }
}) => ({
	items: Array.isArray(res.data) ? res.data : [],
	has_more: Boolean(res.paging?.next),
	next_after: res.paging?.cursors?.after ?? null,
})

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '')

type Called<T> = Promise<
	{ ok: true; data: T } | { ok: false; outcome: MetaToolOutcome; error: MetaApiError }
>

export function registerReplyTools(server: McpServer, ctx: MetaMcpContext) {
	async function call<T>(
		token: string,
		appSecret: string,
		input: Omit<GraphRequest, 'token' | 'appSecret' | 'fetchImpl'>,
	): Called<T> {
		const res = await graphRequest<T>({ ...input, token, appSecret, fetchImpl: ctx.fetchImpl })
		return res.ok
			? { ok: true, data: res.data }
			: { ok: false, outcome: metaError(res.error), error: res.error }
	}

	/** A Page token made from the system token. Page comments and Messenger need one. */
	async function pageToken(system: string, secret: string, page: string) {
		const res = await call<{ access_token?: string }>(system, secret, {
			path: page,
			query: { fields: 'access_token' },
		})
		if (!res.ok) return res
		if (!res.data.access_token) {
			return {
				ok: false as const,
				outcome: refused(
					'NO_PAGE_ACCESS',
					'The system user has no access to this Page. A person must assign the Page to it in Meta Business settings.',
				),
			}
		}
		return { ok: true as const, token: res.data.access_token }
	}

	/** When the customer last wrote: our own events first, then (Messenger, Instagram) Meta's conversation. */
	async function lastCustomerMessageAt(
		channel: ReplyChannel,
		recipient: string,
		accountId: string,
		system: string,
		secret: string,
	): Promise<Date | null> {
		if (ctx.lastCustomerMessage) return ctx.lastCustomerMessage(channel, recipient)
		const [row] = await ctx.db
			.select({ createdAt: events.createdAt })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, ctx.workspaceId),
					ctx.integrationId ? eq(events.entityId, ctx.integrationId) : sql`true`,
					eq(events.action, 'received'),
					eq(events.entityType, 'meta.message'),
					sql`${events.data}->>'channel' = ${channel}`,
					sql`${events.data}->>'conversation_key' = ${recipient}`,
				),
			)
			.orderBy(desc(events.id))
			.limit(1)
		if (row?.createdAt) return row.createdAt
		if (channel === 'whatsapp') return null
		// Polling fallback: Meta's own conversation list for this person.
		const page = await pageToken(system, secret, accountId)
		if (!page.ok) return null
		const res = await call<{
			data?: { messages?: { data?: { created_time?: string; from?: { id?: string } }[] } }[]
		}>(page.token, secret, {
			path: `${accountId}/conversations`,
			query: {
				platform: channel,
				user_id: recipient,
				fields: 'messages.limit(10){created_time,from}',
			},
		})
		if (!res.ok) return null
		const fromCustomer = (res.data.data?.[0]?.messages?.data ?? []).find(
			(m) => m.from?.id === recipient,
		)
		return fromCustomer?.created_time ? new Date(fromCustomer.created_time) : null
	}

	type Draft = {
		object: { id: string; type: string; status: string }
		text: string
		meta: Record<string, unknown>
		contentHash: string
		approved: boolean
		/** What a send claim is taken under: the person's approval, or the content for Full. */
		claimKey: string
	}

	/** Loads the draft, checks it is complete, approved as the send gate demands and not sent. */
	async function approvedDraft(
		id: string,
		kind: 'meta_dm' | 'meta_comment_reply',
		tool: string,
	): Promise<{ ok: true; draft: Draft } | { ok: false; outcome: MetaToolOutcome }> {
		const [object] = await ctx.db
			.select()
			.from(objects)
			.where(and(eq(objects.id, id), eq(objects.workspaceId, ctx.workspaceId)))
			.limit(1)
		if (!object)
			return {
				ok: false,
				outcome: refused('NO_OBJECT', 'That object does not exist here. Nothing was sent.'),
			}
		const preview = await buildApprovalPreview(ctx.db, object)
		if (preview?.kind !== kind) {
			return {
				ok: false,
				outcome: refused(
					'WRONG_KIND',
					`That object is not a ${kind} draft. File it with metadata.kind ${kind}.`,
				),
			}
		}
		if (preview.missing.length > 0) {
			return {
				ok: false,
				outcome: refused(
					'DRAFT_INCOMPLETE',
					`The draft is not complete. Missing: ${preview.missing.join(', ')}. Nothing was sent.`,
				),
			}
		}
		if (await hasDelivered(ctx.db, ctx.workspaceId, object.id)) {
			return {
				ok: false,
				outcome: refused('ALREADY_SENT', 'This text has already been sent. Do not send it again.'),
			}
		}
		const decision = ctx.integrationId
			? await decideSend(ctx.db, {
					workspaceId: ctx.workspaceId,
					agentId: ctx.actorId,
					integrationId: ctx.integrationId,
					tool,
					sessionId: ctx.sessionId ?? null,
				})
			: 'needs_approval'
		if (decision === 'denied') {
			return {
				ok: false,
				outcome: refused(
					'NOT_ALLOWED',
					'Your access to Meta does not let you send. Ask for Draft access.',
				),
			}
		}
		const approval = await findCurrentApproval(
			ctx.db,
			ctx.workspaceId,
			object.id,
			preview.content_hash,
		)
		if (!approval) {
			if (decision === 'needs_approval') {
				return {
					ok: false,
					outcome: refused(
						'NOT_APPROVED',
						'No person has approved this exact text. Do not send it. Ask them to approve it from the card, or to say yes in the chat (an edit needs approving again), then call this again.',
					),
				}
			}
		}
		return {
			ok: true,
			draft: {
				object: { id: object.id, type: object.type, status: object.status },
				text: preview.body,
				meta: (object.metadata ?? {}) as Record<string, unknown>,
				contentHash: preview.content_hash,
				approved: Boolean(approval),
				claimKey: metaClaimKey({ approval, contentHash: preview.content_hash }),
			},
		}
	}

	/**
	 * Sends once per approval. Meta has no idempotency key, so the claim is taken after every
	 * guard has passed and right before the send: a second call, or a retry after a timeout,
	 * cannot send the same reply again. A clean refusal by Meta frees the claim; a timeout,
	 * network failure or 5xx keeps it locked as unknown, because Meta may have delivered.
	 * The audit row for an agent on Full is written only once the claim is won.
	 */
	async function sendOnce<T>(
		draft: Draft,
		kind: 'meta_dm' | 'meta_comment_reply',
		send: () => Called<T>,
	): Promise<{ ok: true; data: T } | { ok: false; outcome: MetaToolOutcome }> {
		const ref: MetaClaimRef = {
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			object: { id: draft.object.id, type: draft.object.type },
			key: draft.claimKey,
		}
		if (!(await claimMetaSend(ctx.db, ref))) {
			return {
				ok: false,
				outcome: refused('SEND_CLAIMED', metaClaimRefusal(await metaSendState(ctx.db, ref))),
			}
		}
		if (!draft.approved) {
			await recordAutoSent(ctx.db, {
				workspaceId: ctx.workspaceId,
				agentId: ctx.actorId,
				object: draft.object,
				kind,
				contentHash: draft.contentHash,
			})
		}
		let sent: Awaited<Called<T>>
		try {
			sent = await send()
		} catch (err) {
			// Anything thrown after the claim: Meta may have been reached, so stay locked.
			await settleMetaSend(ctx.db, ref, 'unknown')
			throw err
		}
		if (sent.ok) return sent
		const unclear = sent.error.kind === 'unavailable' || sent.error.kind === 'other'
		await settleMetaSend(ctx.db, ref, unclear ? 'unknown' : 'released')
		return {
			ok: false,
			outcome: unclear
				? metaError({
						...sent.error,
						message: `${sent.error.message} Meta may or may not have delivered it. Do not send this draft again; a person has to check the conversation.`,
					})
				: sent.outcome,
		}
	}

	async function recordSent(draft: Draft, data: Record<string, unknown>) {
		const closure = await recordSendOutcome(ctx.db, {
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			target: draft.object,
			provider: 'meta',
			sent: { kind: 'meta', approved: draft.approved },
			data: { content_hash: draft.contentHash, ...data },
		})
		return { id: draft.object.id, ...closure }
	}

	/** Messenger and Instagram direct messages: same Send API on the Page, different channel. */
	function registerDmReply(
		tool: 'messenger_reply' | 'instagram_dm_reply',
		channel: 'messenger' | 'instagram',
		label: string,
	) {
		server.registerTool(
			tool,
			{
				description: `Send an approved reply to a customer's ${label} message. The text, the customer and the account come from the draft (object_id, kind meta_dm, channel ${channel}), never from the call. Refused outside the reply window: 24 hours, or up to 7 days with the Human Agent tag. Draft access sends only a reply a person approved.`,
				inputSchema: { object_id: objectId },
				annotations: { destructiveHint: true },
			},
			async ({ object_id }: { object_id: string }) =>
				runMetaTool(ctx, tool, async () => {
					const resolved = await approvedDraft(object_id, 'meta_dm', tool)
					if (!resolved.ok) return resolved.outcome
					const { draft } = resolved
					if (str(draft.meta.channel).toLowerCase() !== channel) {
						return refused(
							'WRONG_CHANNEL',
							`This draft is for ${str(draft.meta.channel) || 'no channel'}, not ${channel}. Use the tool for its channel.`,
						)
					}
					const recipient = str(draft.meta.recipient)
					const account = str(draft.meta.account_id)

					const loaded = await metaToken(ctx, 'system')
					if (!loaded.ok) return loaded.outcome
					const secret = loaded.credentials.appSecret

					const windowRule = decideWindow(
						channel,
						await lastCustomerMessageAt(channel, recipient, account, loaded.token, secret),
					)
					if (windowRule.kind === 'closed') return refused(windowRule.code, windowRule.message)
					if (windowRule.kind === 'template_only')
						return refused('WINDOW_CLOSED', windowRule.message)

					const page = await pageToken(loaded.token, secret, account)
					if (!page.ok) return page.outcome
					const body =
						windowRule.kind === 'human_agent'
							? {
									recipient: { id: recipient },
									message: { text: draft.text },
									messaging_type: 'MESSAGE_TAG',
									tag: windowRule.tag,
								}
							: {
									recipient: { id: recipient },
									message: { text: draft.text },
									messaging_type: 'RESPONSE',
								}
					const sent = await sendOnce(draft, 'meta_dm', () =>
						call<{ message_id?: string }>(page.token, secret, {
							method: 'POST',
							path: `${account}/messages`,
							body,
						}),
					)
					if (!sent.ok) return sent.outcome
					const object = await recordSent(draft, {
						surface: channel,
						message_id: sent.data.message_id ?? null,
						human_agent: windowRule.kind === 'human_agent',
					})
					return ok({
						message_id: sent.data.message_id ?? null,
						used_human_agent_tag: windowRule.kind === 'human_agent',
						object,
					})
				}),
		)
	}
	registerDmReply('messenger_reply', 'messenger', 'Messenger')
	registerDmReply('instagram_dm_reply', 'instagram', 'Instagram')

	server.registerTool(
		'whatsapp_send',
		{
			description:
				'Send an approved WhatsApp message. Free text only inside the 24-hour window after the customer last wrote; outside it only an approved template (the draft carries template_name, template_language and template_variables separated by |). Text, customer and sending number come from the draft (object_id, kind meta_dm, channel whatsapp). Draft access sends only what a person approved.',
			inputSchema: { object_id: objectId },
			annotations: { destructiveHint: true },
		},
		async ({ object_id }: { object_id: string }) =>
			runMetaTool(ctx, 'whatsapp_send', async () => {
				const resolved = await approvedDraft(object_id, 'meta_dm', 'whatsapp_send')
				if (!resolved.ok) return resolved.outcome
				const { draft } = resolved
				if (str(draft.meta.channel).toLowerCase() !== 'whatsapp') {
					return refused(
						'WRONG_CHANNEL',
						`This draft is for ${str(draft.meta.channel) || 'no channel'}, not whatsapp.`,
					)
				}
				const to = str(draft.meta.recipient)
				const phoneNumberId = str(draft.meta.account_id)
				const template = str(draft.meta.template_name)

				const loaded = await metaToken(ctx, 'system')
				if (!loaded.ok) return loaded.outcome
				const secret = loaded.credentials.appSecret

				let message: Record<string, unknown>
				if (template) {
					const variables = str(draft.meta.template_variables)
						.split('|')
						.map((v) => v.trim())
						.filter(Boolean)
					message = {
						type: 'template',
						template: {
							name: template,
							language: { code: str(draft.meta.template_language) || 'en' },
							...(variables.length
								? {
										components: [
											{
												type: 'body',
												parameters: variables.map((text) => ({ type: 'text', text })),
											},
										],
									}
								: {}),
						},
					}
				} else {
					const windowRule = decideWindow(
						'whatsapp',
						await lastCustomerMessageAt('whatsapp', to, phoneNumberId, loaded.token, secret),
					)
					if (windowRule.kind === 'template_only' || windowRule.kind === 'closed') {
						return refused('WINDOW_CLOSED', windowRule.message)
					}
					message = { type: 'text', text: { body: draft.text, preview_url: false } }
				}
				const sent = await sendOnce(draft, 'meta_dm', () =>
					call<{ messages?: { id?: string }[] }>(loaded.token, secret, {
						method: 'POST',
						path: `${phoneNumberId}/messages`,
						body: { messaging_product: 'whatsapp', to, ...message },
					}),
				)
				if (!sent.ok) return sent.outcome
				const messageId = sent.data.messages?.[0]?.id ?? null
				const object = await recordSent(draft, {
					surface: 'whatsapp',
					message_id: messageId,
					template: Boolean(template),
				})
				return ok({ message_id: messageId, template: Boolean(template), object })
			}),
	)

	server.registerTool(
		'whatsapp_templates_list',
		{
			description:
				'List the message templates of a WhatsApp Business account with their status, language and category. Only APPROVED templates can be sent. Read only.',
			inputSchema: {
				waba_id: z
					.string()
					.trim()
					.regex(/^\d{5,25}$/, 'A WhatsApp Business account id is a number'),
				after,
			},
			annotations: { readOnlyHint: true },
		},
		async ({ waba_id, after: cursor }: { waba_id: string; after?: string }) =>
			runMetaTool(ctx, 'whatsapp_templates_list', async () => {
				const loaded = await metaToken(ctx, 'system')
				if (!loaded.ok) return loaded.outcome
				const res = await call<Parameters<typeof listOf>[0]>(
					loaded.token,
					loaded.credentials.appSecret,
					{
						path: `${waba_id}/message_templates`,
						query: { fields: 'name,language,status,category,components', after: cursor },
					},
				)
				return res.ok ? ok(listOf(res.data)) : res.outcome
			}),
	)

	/** Conversations as Meta lists them, newest first, with the last messages. Read only. */
	for (const [tool, channel] of [
		['messenger_conversations_list', 'messenger'],
		['instagram_conversations_list', 'instagram'],
	] as const) {
		server.registerTool(
			tool,
			{
				description: `List recent ${channel === 'messenger' ? 'Messenger' : 'Instagram'} conversations of a Page with their last messages, newest first. Read only.`,
				inputSchema: { page_id: pageId, after },
				annotations: { readOnlyHint: true },
			},
			async ({ page_id, after: cursor }: { page_id: string; after?: string }) =>
				runMetaTool(ctx, tool, async () => {
					const loaded = await metaToken(ctx, 'system')
					if (!loaded.ok) return loaded.outcome
					const secret = loaded.credentials.appSecret
					const page = await pageToken(loaded.token, secret, page_id)
					if (!page.ok) return page.outcome
					const res = await call<Parameters<typeof listOf>[0]>(page.token, secret, {
						path: `${page_id}/conversations`,
						query: {
							platform: channel,
							fields:
								'id,updated_time,participants,messages.limit(3){id,created_time,from,message}',
							after: cursor,
						},
					})
					return res.ok ? ok(listOf(res.data)) : res.outcome
				}),
		)
	}

	// Comments. Instagram comments use the system token; Page comments need a Page token.
	const SURFACES = [
		{
			key: 'instagram',
			parent: 'media_id',
			listEdge: 'comments',
			replyEdge: 'replies',
			hide: { hide: true },
			unhide: { hide: false },
			needsPage: false,
		},
		{
			key: 'page',
			parent: 'post_id',
			listEdge: 'comments',
			replyEdge: 'comments',
			hide: { is_hidden: true },
			unhide: { is_hidden: false },
			needsPage: true,
		},
	] as const

	for (const s of SURFACES) {
		const label = s.key === 'page' ? 'Facebook Page' : 'Instagram'
		/** The token a comment call needs: the system token, or for the Page a Page token from it. */
		const tokenFor = async (page?: string) => {
			const loaded = await metaToken(ctx, 'system')
			if (!loaded.ok) return { ok: false as const, outcome: loaded.outcome }
			if (!s.needsPage)
				return { ok: true as const, token: loaded.token, secret: loaded.credentials.appSecret }
			if (!page)
				return {
					ok: false as const,
					outcome: refused(
						'PAGE_ID_NEEDED',
						'Pass page_id: a Page comment needs the Page it is on.',
					),
				}
			const t = await pageToken(loaded.token, loaded.credentials.appSecret, page)
			return t.ok
				? { ok: true as const, token: t.token, secret: loaded.credentials.appSecret }
				: { ok: false as const, outcome: t.outcome }
		}
		const pageField = s.needsPage ? { page_id: pageId } : { page_id: pageId.optional() }

		server.registerTool(
			`${s.key}_comments_list`,
			{
				description: `List the comments on a ${label} ${s.parent === 'media_id' ? 'media item' : 'post'}, newest first, with who wrote them. Read only.`,
				inputSchema: { [s.parent]: z.string().trim().min(3).max(100), ...pageField, after },
				annotations: { readOnlyHint: true },
			},
			async (input: Record<string, string | undefined>) =>
				runMetaTool(ctx, `${s.key}_comments_list`, async () => {
					const t = await tokenFor(input.page_id)
					if (!t.ok) return t.outcome
					const res = await call<Parameters<typeof listOf>[0]>(t.token, t.secret, {
						path: `${input[s.parent]}/${s.listEdge}`,
						query: {
							fields:
								s.key === 'page'
									? 'id,message,from,created_time,is_hidden'
									: 'id,text,username,timestamp,hidden',
							after: input.after,
						},
					})
					return res.ok ? ok(listOf(res.data)) : res.outcome
				}),
		)

		server.registerTool(
			`${s.key}_comment_reply`,
			{
				description: `Reply publicly to a ${label} comment with an approved reply. The text and the comment come from the draft (object_id, kind meta_comment_reply), never from the call. Draft access sends only a reply a person approved.`,
				inputSchema: { object_id: objectId, ...pageField },
				annotations: { destructiveHint: true },
			},
			async (input: { object_id: string; page_id?: string }) =>
				runMetaTool(ctx, `${s.key}_comment_reply`, async () => {
					const resolved = await approvedDraft(
						input.object_id,
						'meta_comment_reply',
						`${s.key}_comment_reply`,
					)
					if (!resolved.ok) return resolved.outcome
					const { draft } = resolved
					const channel = str(draft.meta.channel).toLowerCase()
					const wanted = s.key === 'page' ? ['page', 'facebook', 'facebook_page'] : ['instagram']
					if (!wanted.includes(channel)) {
						return refused(
							'WRONG_CHANNEL',
							`This draft is for ${channel || 'no channel'}, not ${s.key}. Use the tool for its channel.`,
						)
					}
					const t = await tokenFor(input.page_id)
					if (!t.ok) return t.outcome
					const comment = str(draft.meta.comment_id)
					const sent = await sendOnce(draft, 'meta_comment_reply', () =>
						call<{ id?: string }>(t.token, t.secret, {
							method: 'POST',
							path: `${comment}/${s.replyEdge}`,
							body: { message: draft.text },
						}),
					)
					if (!sent.ok) return sent.outcome
					const object = await recordSent(draft, {
						surface: s.key,
						reply_id: sent.data.id ?? null,
						comment_id: comment,
					})
					return ok({ reply_id: sent.data.id ?? null, object })
				}),
		)

		server.registerTool(
			`${s.key}_comment_hide`,
			{
				description: `Hide a ${label} comment from the public, or show it again with hidden false. The author still sees it. Moderation, so it needs Full access.`,
				inputSchema: { comment_id: commentId, hidden: z.boolean().default(true), ...pageField },
				annotations: { destructiveHint: true },
			},
			async (input: { comment_id: string; hidden?: boolean; page_id?: string }) =>
				runMetaTool(ctx, `${s.key}_comment_hide`, async () => {
					const t = await tokenFor(input.page_id)
					if (!t.ok) return t.outcome
					const hidden = input.hidden !== false
					const res = await call<{ success?: boolean }>(t.token, t.secret, {
						method: 'POST',
						path: input.comment_id,
						body: hidden ? s.hide : s.unhide,
					})
					return res.ok ? ok({ hidden, success: res.data.success ?? true }) : res.outcome
				}),
		)

		server.registerTool(
			`${s.key}_comment_delete`,
			{
				description: `Delete a ${label} comment for good. It cannot be undone. Moderation, so it needs Full access.`,
				inputSchema: { comment_id: commentId, ...pageField },
				annotations: { destructiveHint: true },
			},
			async (input: { comment_id: string; page_id?: string }) =>
				runMetaTool(ctx, `${s.key}_comment_delete`, async () => {
					const t = await tokenFor(input.page_id)
					if (!t.ok) return t.outcome
					const res = await call<{ success?: boolean }>(t.token, t.secret, {
						method: 'DELETE',
						path: input.comment_id,
					})
					return res.ok ? ok({ deleted: true, success: res.data.success ?? true }) : res.outcome
				}),
		)
	}
}
