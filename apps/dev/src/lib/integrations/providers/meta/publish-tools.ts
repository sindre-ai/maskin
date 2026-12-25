import { files as filesTable, objects } from '@maskin/db/schema'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { findCurrentApproval, hasDelivered } from '../../../object-delivery'
import { buildApprovalPreview } from '../../../object-preview'
import { recordSendOutcome } from '../../../send-closure'
import { decideSend, recordAutoSent } from '../../../send-gate'
import { type GraphRequest, graphRequest } from './graph'
import { type MetaMcpContext, metaToken } from './mcp-server'
import {
	INSTAGRAM_POSTS_PER_DAY,
	type InstagramFormat,
	type PageFormat,
	type PostFile,
	checkInstagramPost,
	checkPagePost,
	isFetchableByMeta,
} from './publish-rules'
import { type MetaToolOutcome, metaError, ok, refused, runMetaTool } from './tool-call'

/**
 * Publishing: instagram_publish (photo, carousel, reel) and page_publish (post, photo, video,
 * reel). Tech spec: Tools, Guards, Assumed-working surfaces.
 *
 * The text and the files come from the approved draft (a task or object of kind instagram_post or
 * facebook_post), never from the caller, so what goes live is what a person approved. Both tools
 * sit at Draft: the send gate decides per call. Draft sends only a draft a person approved
 * (an edit to the text or the files withdraws it), Full sends as given and records that no person
 * was in between. Our own guards (publish-rules.ts) refuse a bad file, and Instagram's 100 posts
 * per 24 hours is read from Meta's own counter, before anything is uploaded.
 *
 * Files are workspace files. Meta fetches them from a presigned address, so the address must be
 * public https; storage that only answers on a private address is refused with a plain message.
 */

const DOWNLOAD_URL_TTL_SECONDS = 60 * 60
const DEFAULT_POLL_MS = 3_000
const DEFAULT_MAX_WAIT_MS = 90_000

const objectId = z
	.string()
	.uuid()
	.describe('The task or object holding the approved post: its text and its files.')
const pageId = z
	.string()
	.trim()
	.regex(/^\d{5,25}$/, 'A Page id is a number')
	.describe('The Facebook Page id.')

interface ApprovedPost {
	object: { id: string; type: string; status: string }
	text: string
	files: (PostFile & { storageKey: string })[]
	contentHash: string
	approved: boolean
}

type Resolved = { ok: true; post: ApprovedPost } | { ok: false; outcome: MetaToolOutcome }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function registerPublishTools(server: McpServer, ctx: MetaMcpContext) {
	/** Loads the draft, checks it is complete, approved as the send gate demands and not sent. */
	async function approvedPost(
		id: string,
		kind: 'instagram_post' | 'facebook_post',
		tool: string,
	): Promise<Resolved> {
		const [object] = await ctx.db
			.select()
			.from(objects)
			.where(and(eq(objects.id, id), eq(objects.workspaceId, ctx.workspaceId)))
			.limit(1)
		if (!object)
			return {
				ok: false,
				outcome: refused('NO_OBJECT', 'That object does not exist here. Nothing was posted.'),
			}
		const preview = await buildApprovalPreview(ctx.db, object)
		if (preview?.kind !== kind) {
			return {
				ok: false,
				outcome: refused(
					'WRONG_KIND',
					`That object is not a ${kind === 'instagram_post' ? 'Instagram' : 'Facebook'} post draft. File it with metadata.kind ${kind}.`,
				),
			}
		}
		if (preview.missing.length > 0) {
			return {
				ok: false,
				outcome: refused(
					'DRAFT_INCOMPLETE',
					`The draft is not complete. Missing: ${preview.missing.join(', ')}. Nothing was posted.`,
				),
			}
		}
		if (await hasDelivered(ctx.db, ctx.workspaceId, object.id)) {
			return {
				ok: false,
				outcome: refused(
					'ALREADY_POSTED',
					'This text has already been posted. Do not post it again.',
				),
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
					'Your access to Meta does not let you post. Ask for Draft access.',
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
						'No person has approved this exact post. Do not post it. Ask them to approve it from the card, or to say yes in the chat (an edit to the text or the files needs approving again), then call this again.',
					),
				}
			}
			await recordAutoSent(ctx.db, {
				workspaceId: ctx.workspaceId,
				agentId: ctx.actorId,
				object,
				kind: preview.kind,
				contentHash: preview.content_hash,
			})
		}

		const ids = (preview.media ?? []).map((m) => m.file_id)
		const rows = ids.length
			? await ctx.db
					.select({
						id: filesTable.id,
						name: filesTable.name,
						mimeType: filesTable.mimeType,
						sizeBytes: filesTable.sizeBytes,
						storageKey: filesTable.storageKey,
						updatedAt: filesTable.updatedAt,
					})
					.from(filesTable)
					.where(and(eq(filesTable.workspaceId, ctx.workspaceId), inArray(filesTable.id, ids)))
			: []
		const byId = new Map(rows.map((r) => [r.id, r]))
		const ordered = ids.flatMap((fileId) => {
			const row = byId.get(fileId)
			return row ? [row] : []
		})
		// An approval covers the file ids, not what the files hold. A file written after the
		// approval, or an approval with no time, cannot show the file is unchanged, so it does not
		// pass (same rule as the LinkedIn post). Full has no approval to protect.
		if (approval) {
			const changed = ordered.find(
				(f) => !approval.createdAt || f.updatedAt.getTime() > approval.createdAt.getTime(),
			)
			if (changed) {
				return {
					ok: false,
					outcome: refused(
						'FILE_CHANGED',
						`File "${changed.name}" changed after it was approved. Ask a person to approve it again. Nothing was posted.`,
					),
				}
			}
		}
		return {
			ok: true,
			post: {
				object: { id: object.id, type: object.type, status: object.status },
				text: preview.body,
				files: ordered,
				contentHash: preview.content_hash,
				approved: Boolean(approval),
			},
		}
	}

	/** Presigned addresses Meta can fetch, in the order of the draft. Refused when storage is private. */
	async function publicUrls(
		post: ApprovedPost,
	): Promise<{ ok: true; urls: string[] } | { ok: false; outcome: MetaToolOutcome }> {
		if (!ctx.storage) {
			return {
				ok: false,
				outcome: refused(
					'NO_STORAGE',
					'File storage is not available to this tool. Nothing was posted.',
				),
			}
		}
		const urls: string[] = []
		for (const file of post.files) {
			const url = await ctx.storage.presignDownload(file.storageKey, {
				expiresInSeconds: DOWNLOAD_URL_TTL_SECONDS,
				contentType: file.mimeType,
			})
			if (!isFetchableByMeta(url)) {
				return {
					ok: false,
					outcome: refused(
						'FILE_NOT_PUBLIC',
						'Meta must fetch the file from a public https address, and file storage here does not give one. A person must expose storage on a public address. Nothing was posted.',
					),
				}
			}
			urls.push(url)
		}
		return { ok: true, urls }
	}

	/** One Graph call with the chosen token. Returns the data or the outcome the tool should return. */
	async function call<T>(
		token: string,
		appSecret: string,
		input: Omit<GraphRequest, 'token' | 'appSecret' | 'fetchImpl'>,
	): Promise<{ ok: true; data: T } | { ok: false; outcome: MetaToolOutcome }> {
		const res = await graphRequest<T>({ ...input, token, appSecret, fetchImpl: ctx.fetchImpl })
		return res.ok ? { ok: true, data: res.data } : { ok: false, outcome: metaError(res.error) }
	}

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
					'The system user has no access to this Page, or no CREATE_CONTENT task on it. A person must assign the Page to the system user in Meta Business settings.',
				),
			}
		}
		return { ok: true as const, token: res.data.access_token }
	}

	async function waitForContainer(
		system: string,
		secret: string,
		container: string,
	): Promise<MetaToolOutcome | null> {
		const wait = ctx.sleep ?? sleep
		const pollMs = ctx.pollMs ?? DEFAULT_POLL_MS
		const maxMs = ctx.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
		for (let waited = 0; waited <= maxMs; waited += pollMs) {
			const res = await call<{ status_code?: string; status?: string }>(system, secret, {
				path: container,
				query: { fields: 'status_code,status' },
			})
			if (!res.ok) return res.outcome
			const code = res.data.status_code
			if (code === 'FINISHED') return null
			if (code === 'ERROR' || code === 'EXPIRED') {
				return refused(
					'MEDIA_REJECTED',
					`Instagram could not process the media (${code}${res.data.status ? `: ${String(res.data.status).slice(0, 200)}` : ''}). Check the file type, size and length against Instagram's limits. Nothing was posted.`,
				)
			}
			await wait(pollMs)
		}
		return refused(
			'MEDIA_NOT_READY',
			'Instagram is still processing the media. Nothing was posted. Wait a few minutes and call again.',
		)
	}

	server.registerTool(
		'instagram_publish',
		{
			description:
				'Publish an approved Instagram post: one photo (JPEG), a carousel of 2 to 20 items, or a reel (one video up to 300 MB). The caption and files come from the draft (object_id, kind instagram_post), never from the call. Draft access sends only a post a person approved. 100 posts per 24 hours per account.',
			inputSchema: {
				object_id: objectId,
				page_id: pageId.describe(
					'The Facebook Page the Instagram professional account is connected to.',
				),
				format: z.enum(['photo', 'carousel', 'reel']),
			},
			annotations: { destructiveHint: true },
		},
		async (input: { object_id: string; page_id: string; format: InstagramFormat }) =>
			runMetaTool(ctx, 'instagram_publish', async () => {
				const resolved = await approvedPost(input.object_id, 'instagram_post', 'instagram_publish')
				if (!resolved.ok) return resolved.outcome
				const { post } = resolved
				const rule = checkInstagramPost(input.format, post.text, post.files)
				if (!rule.ok) return refused(rule.code, `${rule.message} Nothing was posted.`)

				const loaded = await metaToken(ctx, 'system')
				if (!loaded.ok) return loaded.outcome
				const system = loaded.token
				const secret = loaded.credentials.appSecret

				const account = await call<{ instagram_business_account?: { id?: string } }>(
					system,
					secret,
					{
						path: input.page_id,
						query: { fields: 'instagram_business_account' },
					},
				)
				if (!account.ok) return account.outcome
				const igId = account.data.instagram_business_account?.id
				if (!igId) {
					return refused(
						'NO_INSTAGRAM_ACCOUNT',
						'This Page has no Instagram professional account connected. Nothing was posted.',
					)
				}

				// Instagram's own counter, read before anything is uploaded. A carousel counts as one post.
				const limit = await call<{
					data?: { quota_usage?: number; config?: { quota_total?: number } }[]
				}>(system, secret, {
					path: `${igId}/content_publishing_limit`,
					query: { fields: 'quota_usage,config' },
				})
				if (limit.ok) {
					const row = limit.data.data?.[0]
					const total = row?.config?.quota_total ?? INSTAGRAM_POSTS_PER_DAY
					if ((row?.quota_usage ?? 0) >= total) {
						return refused(
							'DAILY_POST_LIMIT',
							`This Instagram account has used its ${total} API posts for the last 24 hours. Nothing was posted. Try again later.`,
						)
					}
				}

				const urls = await publicUrls(post)
				if (!urls.ok) return urls.outcome

				const container = async (body: Record<string, unknown>) => {
					const res = await call<{ id?: string }>(system, secret, {
						method: 'POST',
						path: `${igId}/media`,
						body,
					})
					if (!res.ok) return res
					if (!res.data.id)
						return {
							ok: false as const,
							outcome: refused(
								'NO_CONTAINER',
								'Instagram did not return a media container. Nothing was posted.',
							),
						}
					return { ok: true as const, id: res.data.id }
				}

				let creationId: string
				if (input.format === 'carousel') {
					const children: string[] = []
					for (const [i, file] of post.files.entries()) {
						const isVideo = file.mimeType.startsWith('video/')
						const child = await container({
							is_carousel_item: true,
							...(isVideo
								? { media_type: 'VIDEO', video_url: urls.urls[i] }
								: { image_url: urls.urls[i] }),
						})
						if (!child.ok) return child.outcome
						const not = await waitForContainer(system, secret, child.id)
						if (not) return not
						children.push(child.id)
					}
					const parent = await container({ media_type: 'CAROUSEL', children, caption: post.text })
					if (!parent.ok) return parent.outcome
					creationId = parent.id
				} else if (input.format === 'reel') {
					const reel = await container({
						media_type: 'REELS',
						video_url: urls.urls[0],
						caption: post.text,
					})
					if (!reel.ok) return reel.outcome
					creationId = reel.id
				} else {
					const photo = await container({ image_url: urls.urls[0], caption: post.text })
					if (!photo.ok) return photo.outcome
					creationId = photo.id
				}
				const notReady = await waitForContainer(system, secret, creationId)
				if (notReady) return notReady

				const published = await call<{ id?: string }>(system, secret, {
					method: 'POST',
					path: `${igId}/media_publish`,
					body: { creation_id: creationId },
				})
				if (!published.ok) return published.outcome

				const closure = await recordSendOutcome(ctx.db, {
					workspaceId: ctx.workspaceId,
					actorId: ctx.actorId,
					target: post.object,
					provider: 'meta',
					sent: { kind: 'meta', approved: post.approved },
					data: {
						content_hash: post.contentHash,
						surface: 'instagram',
						format: input.format,
						media_id: published.data.id ?? null,
					},
				})
				return ok({
					media_id: published.data.id ?? null,
					format: input.format,
					object: { id: post.object.id, ...closure },
				})
			}),
	)

	server.registerTool(
		'page_publish',
		{
			description:
				'Publish an approved post on a Facebook Page: a text post, a photo, a video or a reel. The text and file come from the draft (object_id, kind facebook_post), never from the call. Draft access sends only a post a person approved. Needs a system user with the CREATE_CONTENT task on the Page.',
			inputSchema: {
				object_id: objectId,
				page_id: pageId,
				format: z.enum(['post', 'photo', 'video', 'reel']),
			},
			annotations: { destructiveHint: true },
		},
		async (input: { object_id: string; page_id: string; format: PageFormat }) =>
			runMetaTool(ctx, 'page_publish', async () => {
				const resolved = await approvedPost(input.object_id, 'facebook_post', 'page_publish')
				if (!resolved.ok) return resolved.outcome
				const { post } = resolved
				const rule = checkPagePost(input.format, post.text, post.files)
				if (!rule.ok) return refused(rule.code, `${rule.message} Nothing was posted.`)

				const loaded = await metaToken(ctx, 'system')
				if (!loaded.ok) return loaded.outcome
				const secret = loaded.credentials.appSecret
				const page = await pageToken(loaded.token, secret, input.page_id)
				if (!page.ok) return page.outcome

				let postId: string | null = null
				if (input.format === 'post') {
					const res = await call<{ id?: string }>(page.token, secret, {
						method: 'POST',
						path: `${input.page_id}/feed`,
						body: { message: post.text },
					})
					if (!res.ok) return res.outcome
					postId = res.data.id ?? null
				} else {
					const urls = await publicUrls(post)
					if (!urls.ok) return urls.outcome
					const url = urls.urls[0] as string
					if (input.format === 'photo') {
						const res = await call<{ id?: string; post_id?: string }>(page.token, secret, {
							method: 'POST',
							path: `${input.page_id}/photos`,
							body: { url, caption: post.text, published: true },
						})
						if (!res.ok) return res.outcome
						postId = res.data.post_id ?? res.data.id ?? null
					} else if (input.format === 'video') {
						const res = await call<{ id?: string }>(page.token, secret, {
							method: 'POST',
							path: `${input.page_id}/videos`,
							body: { file_url: url, description: post.text },
						})
						if (!res.ok) return res.outcome
						postId = res.data.id ?? null
					} else {
						// Reels upload in three steps: start, hand Meta the file address, finish and publish.
						const start = await call<{ video_id?: string; upload_url?: string }>(
							page.token,
							secret,
							{
								method: 'POST',
								path: `${input.page_id}/video_reels`,
								body: { upload_phase: 'start' },
							},
						)
						if (!start.ok) return start.outcome
						const { video_id: videoId, upload_url: uploadUrl } = start.data
						if (!videoId || !uploadUrl) {
							return refused(
								'NO_UPLOAD_SESSION',
								'Facebook did not open a reel upload. Nothing was posted.',
							)
						}
						let uploaded: Response
						try {
							uploaded = await (ctx.fetchImpl ?? fetch)(uploadUrl, {
								method: 'POST',
								headers: { Authorization: `OAuth ${page.token}`, file_url: url },
								signal: AbortSignal.timeout(60_000),
							})
						} catch {
							return refused(
								'UPLOAD_FAILED',
								'The reel upload to Facebook did not complete. Nothing was posted.',
							)
						}
						if (!uploaded.ok) {
							return refused(
								'UPLOAD_FAILED',
								`Facebook did not accept the reel file (status ${uploaded.status}). Nothing was posted.`,
							)
						}
						const finish = await call<{ success?: boolean }>(page.token, secret, {
							method: 'POST',
							path: `${input.page_id}/video_reels`,
							body: {
								upload_phase: 'finish',
								video_id: videoId,
								video_state: 'PUBLISHED',
								description: post.text,
							},
						})
						if (!finish.ok) return finish.outcome
						postId = videoId
					}
				}

				const closure = await recordSendOutcome(ctx.db, {
					workspaceId: ctx.workspaceId,
					actorId: ctx.actorId,
					target: post.object,
					provider: 'meta',
					sent: { kind: 'meta', approved: post.approved },
					data: {
						content_hash: post.contentHash,
						surface: 'page',
						format: input.format,
						post_id: postId,
					},
				})
				return ok({
					post_id: postId,
					format: input.format,
					object: { id: post.object.id, ...closure },
				})
			}),
	)
}
