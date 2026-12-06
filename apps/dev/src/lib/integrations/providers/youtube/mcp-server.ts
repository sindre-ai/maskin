import type { Database } from '@maskin/db'
import { sessions } from '@maskin/db/schema'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import {
	type YoutubeOutcome,
	type YoutubeToolName,
	trackYoutubeToolCalled,
} from '../../../analytics/youtube-events'
import { logger } from '../../../logger'
import {
	type ProposeCommon,
	type ProposeContext,
	type ProposeInput,
	proposeYoutubeWrite,
} from '../../../youtube/propose'
import {
	ANALYTICS_DIMENSIONS,
	ANALYTICS_MAX_RANGE_DAYS,
	ANALYTICS_MAX_ROWS,
	ANALYTICS_METRICS,
	getAnalytics,
} from './analytics'
import { getOwnCaptions } from './captions'
import { parseChannelRef } from './channel-ref'
import { type YoutubeClientContext, youtubeRead } from './client'
import {
	COMMENTS_MAX_PAGES,
	COMMENTS_MAX_PER_PAGE,
	listComments,
	listHeldComments,
} from './comments'
import { YoutubeError, type YoutubeErrorCode, isYoutubeError } from './errors'
import {
	prepareUpload,
	prepareVisibilityChange,
	publishVideoInput,
	readUploadStatus,
	uploadStatusInput,
	uploadVideoInput,
} from './upload-tools'

/**
 * In-process MCP server for the YouTube integration, served over Streamable HTTP at
 * /api/integrations/youtube/mcp (mounted in app-factory.ts). Same shape as the Google Meet
 * factory: built per request, so the caller's workspace id and actor id cannot leak across
 * concurrent requests through a shared closure.
 */
export interface YoutubeMcpContext {
	db: Database
	workspaceId: string
	actorId: string
	/** The Maskin session making the call (X-Maskin-Session-Id), for the tool-called event only. */
	sessionId?: string | null
}

const MAX_SEARCH_RESULTS = 10
const MAX_VIDEO_IDS = 50
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/

const OUTCOME_BY_CODE: Partial<Record<YoutubeErrorCode, YoutubeOutcome>> = {
	QUOTA_EXHAUSTED: 'quota_blocked',
	WORKSPACE_QUOTA_EXHAUSTED: 'quota_blocked',
	CAP_REACHED: 'quota_blocked',
	INVALID_INPUT: 'invalid_input',
	NOT_CONNECTED: 'not_connected',
	RECONSENT_REQUIRED: 'not_connected',
	INTEGRATION_REQUIRED: 'invalid_input',
}

/** A session a flow trigger started, as opposed to a person's chat. Best-effort: false on any failure. */
async function startedByTrigger(db: Database, sessionId: string | null | undefined) {
	if (!sessionId) return false
	try {
		const [row] = await db
			.select({ triggerId: sessions.triggerId })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		return Boolean(row?.triggerId)
	} catch {
		return false
	}
}

function jsonResult(payload: unknown) {
	return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] }
}

function toolError(tool: string, err: unknown) {
	if (isYoutubeError(err)) {
		logger.info('YouTube MCP tool returned a normalized error', { tool, code: err.code })
		return {
			isError: true as const,
			content: [{ type: 'text' as const, text: JSON.stringify({ error: err.toPayload() }) }],
		}
	}
	// Never put the raw error text in the result or the log: it can carry response content.
	logger.error('YouTube MCP tool unexpected error', { tool })
	return {
		isError: true as const,
		content: [
			{
				type: 'text' as const,
				text: JSON.stringify({
					error: { code: 'PROVIDER_ERROR', message: 'Unexpected upstream error.' },
				}),
			},
		],
	}
}

export function createYoutubeMcpServer(
	ctx: YoutubeMcpContext,
	/** Called before any tool is registered, e.g. to gate tools on the caller's access. */
	onServer?: (server: McpServer) => void,
): McpServer {
	const server = new McpServer(
		{ name: 'maskin-youtube', version: '0.1.0' },
		{ capabilities: { tools: {} } },
	)
	onServer?.(server)
	registerTools(server, ctx)
	return server
}

/**
 * Every tool goes through this one wrapper, so anything that must happen on every youtube__ call
 * has one place to live. It emits one youtube_tool_called event per call, on a cache hit and on a
 * quota refusal too. The event never throws and carries a category, never an error string.
 *
 * It also gives every tool the optional integration_id argument. With several connected Google
 * accounts a call without it is refused with the list of connections (see getYoutubeIntegrationId),
 * so no tool can answer for a channel the caller did not name. `run` receives the client context
 * with that id in it: pass that client on to youtubeRead.
 */
function registerTool<Shape extends z.ZodRawShape>(
	server: McpServer,
	ctx: YoutubeMcpContext,
	name: YoutubeToolName,
	description: string,
	inputSchema: Shape,
	run: (
		args: z.infer<z.ZodObject<Shape>>,
		client: YoutubeClientContext & { sessionId?: string | null },
	) => Promise<unknown>,
	/** A write tool only asks: it holds the change for a person and says so in its event. */
	options: { write?: boolean } = {},
) {
	const toolName = `youtube__${name}`
	server.registerTool(
		toolName,
		{
			description: `${description} Optional integration_id picks one connected YouTube account; needed only when several are connected.`,
			inputSchema: { ...inputSchema, integration_id: z.string().uuid().optional() },
			annotations: { readOnlyHint: !options.write },
		},
		// The SDK types this callback from the schema shape, which is generic here, so TypeScript
		// cannot resolve it. run() above is what keeps each tool's arguments typed.
		(async (input: Record<string, unknown> & { integration_id?: string }) => {
			const { integration_id, ...args } = input
			let outcome: YoutubeOutcome = options.write ? 'pending_approval' : 'ok'
			let result: ReturnType<typeof jsonResult> | ReturnType<typeof toolError>
			try {
				result = jsonResult(
					await run(args as unknown as z.infer<z.ZodObject<Shape>>, {
						...ctx,
						integrationId: integration_id,
					}),
				)
			} catch (err) {
				outcome = (isYoutubeError(err) && OUTCOME_BY_CODE[err.code]) || 'upstream_error'
				result = toolError(toolName, err)
			}
			await trackYoutubeToolCalled({
				workspaceId: ctx.workspaceId,
				agentId: ctx.actorId,
				sessionId: ctx.sessionId ?? null,
				tool: name,
				outcome,
				viaLoop: await startedByTrigger(ctx.db, ctx.sessionId),
			})
			return result
		}) as never,
	)
}

const MAX_PAGE_SIZE = 50
const GET_CHANNEL_PARAMS = { part: 'snippet,statistics,contentDetails', mine: 'true' }

/**
 * The uploads playlist id comes from the channel's contentDetails, so the caller never supplies
 * it. The channel read uses the same tool name and arguments as get_channel, so it shares that
 * tool's cache entry: when the channel was read in the last 15 minutes this costs nothing.
 */
async function getUploadsPlaylistId(client: YoutubeClientContext): Promise<string> {
	const channels = await youtubeRead<{
		items?: Array<{ contentDetails?: { relatedPlaylists?: { uploads?: string } } }>
	}>(client, {
		tool: 'youtube__get_channel',
		path: 'channels',
		params: GET_CHANNEL_PARAMS,
		units: 1,
	})
	const uploads = channels.items?.[0]?.contentDetails?.relatedPlaylists?.uploads
	if (!uploads) {
		throw new YoutubeError({
			code: 'PROVIDER_ERROR',
			message: 'The connected Google account has no YouTube channel with an uploads playlist.',
		})
	}
	return uploads
}

function registerTools(server: McpServer, ctx: YoutubeMcpContext): void {
	registerTool(
		server,
		ctx,
		'get_channel',
		'Get the connected YouTube channel: title, description, subscriber, view and video counts, and the id of its uploads playlist. Returns the channel as the YouTube Data API returns it. Costs 1 quota unit; repeat reads within 15 minutes are served from a cache at no cost. If the Google account owns several channels, the one chosen at connect time is returned.',
		{},
		(_args, client) =>
			youtubeRead(client, {
				tool: 'youtube__get_channel',
				path: 'channels',
				params: GET_CHANNEL_PARAMS,
				units: 1,
			}),
	)

	registerTool(
		server,
		ctx,
		'get_video_stats',
		'Get details and statistics for up to 50 videos by id: title, description, publish time, view, like and comment counts, and duration. Returns the videos as the YouTube Data API returns them, with no computed rates or rankings. Costs 1 quota unit per call whatever the number of ids; repeat reads of the same ids within 15 minutes are served from a cache at no cost.',
		{
			video_ids: z
				.array(z.string())
				.describe(
					`1 to ${MAX_VIDEO_IDS} YouTube video ids, for example from youtube__list_recent_videos.`,
				),
		},
		({ video_ids }, client) => {
			// Checked here, not in the schema, so a bad call still emits the tool-called event, and
			// before the client so it never costs quota.
			if (video_ids.length === 0 || video_ids.some((id) => id.trim() === '')) {
				throw new YoutubeError({
					code: 'INVALID_INPUT',
					message: 'video_ids must hold at least one non-empty video id.',
				})
			}
			if (video_ids.length > MAX_VIDEO_IDS) {
				throw new YoutubeError({
					code: 'INVALID_INPUT',
					message: `video_ids holds ${video_ids.length} ids; the most one call takes is ${MAX_VIDEO_IDS}. Split the list and call again.`,
				})
			}
			return youtubeRead(client, {
				tool: 'youtube__get_video_stats',
				path: 'videos',
				params: { part: 'snippet,statistics,contentDetails', id: video_ids.join(',') },
				units: 1,
			})
		},
	)

	registerTool(
		server,
		ctx,
		'list_recent_videos',
		'List the newest uploads of the connected YouTube channel, newest first, as playlist items as the YouTube Data API returns them (video id, title, publish time). Use the video ids with get_video_stats. Returns up to 50 items per page; when more exist the response carries nextPageToken, pass it back as page_token for the next page. Costs 1 quota unit, plus 1 more when the channel itself is not cached; repeat reads within 15 minutes are served from a cache at no cost.',
		{
			max_results: z
				.number()
				.int()
				.min(1)
				.max(MAX_PAGE_SIZE)
				.optional()
				.describe(`How many items to return, 1 to ${MAX_PAGE_SIZE}. Default ${MAX_PAGE_SIZE}.`),
			page_token: z
				.string()
				.optional()
				.describe('The nextPageToken from a previous response, to get the next page.'),
		},
		async ({ max_results, page_token }, client) => {
			const uploadsPlaylistId = await getUploadsPlaylistId(client)
			const params: Record<string, string> = {
				part: 'snippet,contentDetails',
				playlistId: uploadsPlaylistId,
				maxResults: String(max_results ?? MAX_PAGE_SIZE),
			}
			if (page_token) params.pageToken = page_token
			return youtubeRead(client, {
				tool: 'youtube__list_recent_videos',
				path: 'playlistItems',
				params,
				units: 1,
			})
		},
	)

	registerTool(
		server,
		ctx,
		'get_analytics',
		`Run one YouTube Analytics report for the connected channel and get it back as the Analytics API returns it (columnHeaders and rows), with no computed rates or scores. Own channel only, never revenue. Allowed metrics: ${ANALYTICS_METRICS.join(', ')}. Allowed dimensions: ${ANALYTICS_DIMENSIONS.join(', ')}. The date range is at most ${ANALYTICS_MAX_RANGE_DAYS} days and a report has at most ${ANALYTICS_MAX_ROWS} rows. Retention is the elapsedVideoTimeRatio dimension with the audienceWatchRatio metric and a video_id: it is refused without a video_id. Traffic sources are the insightTrafficSourceType dimension. Anything outside these limits is refused before any call. Each call uses one of a small daily Analytics allowance shared by the whole product, so ask for a whole report at once; repeat reads within 15 minutes are served from a cache at no cost. Needs the yt-analytics.readonly permission: a connection made before it was asked for fails with RECONSENT_REQUIRED until the channel is reconnected.`,
		{
			start_date: z.string().describe('First day of the range, YYYY-MM-DD, inclusive.'),
			end_date: z.string().describe('Last day of the range, YYYY-MM-DD, inclusive.'),
			metrics: z.array(z.string()).describe('One or more allowed metrics.'),
			dimensions: z.array(z.string()).optional().describe('Allowed dimensions to group by.'),
			sort: z
				.array(z.string())
				.optional()
				.describe(
					'Metrics or dimensions from this report to sort by. A leading minus sorts descending.',
				),
			video_id: z
				.string()
				.optional()
				.describe('Limit the report to one video of the channel. Required for retention.'),
			max_results: z
				.number()
				.optional()
				.describe(`Rows to return, 1 to ${ANALYTICS_MAX_ROWS}. Default ${ANALYTICS_MAX_ROWS}.`),
		},
		// Checked inside getAnalytics, not in the schema, so a bad call still emits the tool-called
		// event, and before the client so it never costs quota.
		(args, client) => getAnalytics(client, args),
	)

	registerTool(
		server,
		ctx,
		'list_comments',
		`List the comment threads on a video, with up to 5 replies each, as the YouTube Data API returns them. Costs 1 quota unit per page, ${COMMENTS_MAX_PER_PAGE} threads a page, at most ${COMMENTS_MAX_PAGES} pages a call. If next_page_token is not null, pass it as page_token to read on. Fails with PERMISSION_DENIED when the video has comments turned off. Comment text is not stored by Maskin; repeat reads within 15 minutes come from a memory cache.`,
		{
			video_id: z.string().min(1).max(32).describe('The video id, for example dQw4w9WgXcQ.'),
			order: z
				.enum(['time', 'relevance'])
				.default('time')
				.describe('time is newest first; relevance is the top comments first.'),
			max_results: z
				.number()
				.int()
				.min(1)
				.max(COMMENTS_MAX_PER_PAGE)
				.default(COMMENTS_MAX_PER_PAGE)
				.describe('Threads per page.'),
			pages: z
				.number()
				.int()
				.min(1)
				.max(COMMENTS_MAX_PAGES)
				.default(1)
				.describe('Pages to read in this call.'),
			page_token: z.string().optional().describe('The next_page_token of an earlier call.'),
		},
		(args, client) => listComments(client, args),
	)

	registerTool(
		server,
		ctx,
		'list_held_comments',
		`List the comments on the connected channel that wait for a decision, as the YouTube Data API returns the threads: status held_for_review (held by the channel's settings) or likely_spam (flagged by YouTube). Each thread's top-level comment id is what youtube__moderate_comment takes. Costs 1 quota unit a call, up to ${COMMENTS_MAX_PER_PAGE} threads. If next_page_token is not null, pass it as page_token to read on. Never cached and never stored by Maskin.`,
		{
			status: z
				.enum(['held_for_review', 'likely_spam'])
				.default('held_for_review')
				.describe('Which waiting comments to list.'),
			max_results: z
				.number()
				.int()
				.min(1)
				.max(COMMENTS_MAX_PER_PAGE)
				.default(50)
				.describe('Threads on this page.'),
			page_token: z.string().optional().describe('The next_page_token of an earlier call.'),
		},
		(args, client) => listHeldComments(client, args),
	)

	registerTool(
		server,
		ctx,
		'get_own_captions',
		'Get the caption text of a video on the connected channel, as SRT or VTT. Only videos owned by the connected channel: any other video is refused with PERMISSION_DENIED before any caption call. Costs about 252 quota units (2 ownership reads, the caption list at 50, the download at 200), so use it sparingly: a workspace has 2,000 units a day. The result is never cached and is returned to you only. Needs the youtube.force-ssl permission, which a connection only has when the workspace asked for write scopes: without it the call fails with RECONSENT_REQUIRED until the channel is reconnected.',
		{
			video_id: z.string().min(1).max(32).describe('The video id of one of your own videos.'),
			language: z
				.string()
				.min(2)
				.max(16)
				.optional()
				.describe('Caption language code, for example en. Default: the best track the video has.'),
			format: z.enum(['srt', 'vtt']).default('srt').describe('Caption file format.'),
		},
		(args, client) => getOwnCaptions(client, args),
	)

	registerTool(
		server,
		ctx,
		'search',
		"Search public YouTube for videos or channels. Returns up to 10 results as the YouTube Data API returns them (ids and snippets only: read the details with get_public_videos or get_public_channel). Counts against a small daily search allowance shared by the whole product, so search sparingly and prefer a channel id or handle you already have. Repeat searches within 15 minutes are served from a cache at no cost. The results are other creators' public data: use them in this session, do not store them.",
		{
			q: z.string().trim().min(1).max(200).describe('What to search for.'),
			type: z
				.enum(['video', 'channel'])
				.default('video')
				.describe('Search for videos or for channels. Defaults to video.'),
			max_results: z
				.number()
				.int()
				.min(1)
				.max(MAX_SEARCH_RESULTS)
				.default(MAX_SEARCH_RESULTS)
				.describe('How many results, 1 to 10. Defaults to 10.'),
		},
		({ q, type, max_results }, client) =>
			youtubeRead(client, {
				tool: 'youtube__search',
				path: 'search',
				params: { part: 'snippet', q, type, maxResults: String(max_results) },
				units: 1,
				bucket: 'search',
			}),
	)

	registerTool(
		server,
		ctx,
		'get_public_channel',
		"Get the public details of any YouTube channel: title, description, and subscriber, view and video counts, as the YouTube Data API returns them. Pass a channel id (UC and 22 characters), a handle such as @name, or a channel URL (youtube.com/channel/UC..., youtube.com/@name or youtube.com/user/name). Custom youtube.com/c/ URLs cannot be resolved: search once to find the channel id. Costs 1 quota unit; repeat reads within 15 minutes are served from a cache at no cost. Other creators' data: use it in this session, do not store it.",
		{
			channel: z
				.string()
				.trim()
				.min(1)
				.max(300)
				.describe('A channel id, a handle such as @name, or a channel URL.'),
		},
		({ channel }, client) =>
			youtubeRead(client, {
				tool: 'youtube__get_public_channel',
				path: 'channels',
				params: { part: 'snippet,statistics', ...parseChannelRef(channel) },
				units: 1,
			}),
	)

	registerTool(
		server,
		ctx,
		'get_public_videos',
		`Get the public details of up to ${MAX_VIDEO_IDS} YouTube videos in one call: title, description, publish date, and view, like and comment counts, as the YouTube Data API returns them. Pass video ids (11 characters each), not URLs. Costs 1 quota unit for the whole batch; repeat reads within 15 minutes are served from a cache at no cost. Other creators' data: use it in this session, do not store it.`,
		{
			ids: z
				.array(
					z.string().regex(VIDEO_ID, 'A video id is 11 letters, digits, dashes or underscores.'),
				)
				.min(1)
				.max(MAX_VIDEO_IDS)
				.describe(`Video ids, 1 to ${MAX_VIDEO_IDS}.`),
		},
		({ ids }, client) =>
			youtubeRead(client, {
				tool: 'youtube__get_public_videos',
				path: 'videos',
				// Sorted and de-duplicated, so the same set in any order is one cache entry.
				params: { part: 'snippet,statistics', id: [...new Set(ids)].sort().join(',') },
				units: 1,
			}),
	)

	registerTool(
		server,
		ctx,
		'list_public_uploads',
		`List the uploads of any YouTube channel, newest first, a page at a time: video id, title, description and publish time for up to ${MAX_PAGE_SIZE} videos per page. Pass a channel id (UC and 22 characters), a handle such as @name, or a channel URL (youtube.com/channel/UC..., youtube.com/@name or youtube.com/user/name). Custom youtube.com/c/ URLs cannot be resolved: search once to find the channel id. When more uploads exist the response carries nextPageToken: pass it back as page_token. With published_after only uploads published on or after that date are returned, and nextPageToken is left out once the page reaches older videos. Read the details of the videos with get_public_videos. Costs 1 quota unit a page, plus 1 the first time the channel is looked up; repeat reads within 15 minutes are served from a cache at no cost. It never uses search, so it does not spend the search allowance. Other creators' data: use it in this session, do not store it.`,
		{
			channel: z
				.string()
				.trim()
				.min(1)
				.max(300)
				.describe('A channel id, a handle such as @name, or a channel URL.'),
			page_token: z
				.string()
				.optional()
				.describe('The nextPageToken from a previous response, to get the next page.'),
			published_after: z
				.string()
				.optional()
				.describe('Only uploads published on or after this date, for example 2026-06-03.'),
		},
		async ({ channel, page_token, published_after }, client) => {
			let after: number | undefined
			if (published_after !== undefined) {
				after = Date.parse(published_after)
				if (Number.isNaN(after)) {
					throw new YoutubeError({
						code: 'INVALID_INPUT',
						message: 'published_after must be a date such as 2026-06-03.',
					})
				}
			}
			const channels = await youtubeRead<{
				items?: Array<{ contentDetails?: { relatedPlaylists?: { uploads?: string } } }>
			}>(client, {
				tool: 'youtube__list_public_uploads',
				path: 'channels',
				params: { part: 'contentDetails', ...parseChannelRef(channel) },
				units: 1,
			})
			const uploads = channels.items?.[0]?.contentDetails?.relatedPlaylists?.uploads
			if (!uploads) {
				throw new YoutubeError({
					code: 'NOT_FOUND',
					message: 'No public YouTube channel with an uploads playlist was found for that input.',
				})
			}
			const params: Record<string, string> = {
				part: 'snippet,contentDetails',
				playlistId: uploads,
				maxResults: String(MAX_PAGE_SIZE),
			}
			if (page_token) params.pageToken = page_token
			const page = await youtubeRead<{
				nextPageToken?: string
				items?: Array<{
					snippet?: { title?: string; description?: string }
					contentDetails?: { videoId?: string; videoPublishedAt?: string }
				}>
			}>(client, {
				tool: 'youtube__list_public_uploads',
				path: 'playlistItems',
				params,
				units: 1,
			})
			// The uploads playlist runs newest first. Items with no publish time are private or
			// deleted videos: there is nothing public to list for them.
			const items = (page.items ?? []).flatMap((item) => {
				const { videoId, videoPublishedAt } = item.contentDetails ?? {}
				if (!videoId || !videoPublishedAt) return []
				return [
					{
						videoId,
						title: item.snippet?.title ?? '',
						description: item.snippet?.description ?? '',
						publishedAt: videoPublishedAt,
					},
				]
			})
			const videos =
				after === undefined ? items : items.filter((v) => Date.parse(v.publishedAt) >= after)
			const reachedOlder = videos.length < items.length
			return {
				videos,
				...(page.nextPageToken && !reachedOlder ? { nextPageToken: page.nextPageToken } : {}),
			}
		},
	)

	registerWriteTools(server, ctx)
	registerCaptionTools(server, ctx)
	registerUploadTools(server, ctx)
}

const objectIdField = z
	.string()
	.uuid()
	.describe(
		'The task, bet or flow this change is for. The approval card is posted on it, so the people on it see the request.',
	)
const noteField = z
	.string()
	.max(1000)
	.optional()
	.describe(
		'Why you want this change. Shown on the card as your note, apart from the exact request, which it never replaces.',
	)
const videoIdField = z.string().min(1).max(32).describe('The video id, for example dQw4w9WgXcQ.')

/** Every write tool only asks, and none of them calls Google: see lib/youtube/propose.ts. */
function registerWriteTools(server: McpServer, ctx: YoutubeMcpContext): void {
	const propose = (client: ProposeContext, common: ProposeCommon, request: ProposeInput) =>
		proposeYoutubeWrite(client, common, request)
	const write = { write: true }
	const held =
		'Holds the change for a person to approve and returns the id of the held request. It never changes anything on YouTube itself: the change goes out only after a person approves the card, and the request lapses after 7 days. Quota (50 units) is charged when it runs.'

	registerTool(
		server,
		ctx,
		'update_video_metadata',
		`Ask to change the title, description, tags, category or audio language of one of your own videos. Give only what should change; the rest stays as it is, including the audio language. audio_language sets the language spoken in the video (defaultAudioLanguage), for example da for a Danish video. ${held}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			title: z.string().min(1).max(100).optional().describe('New title, 100 characters at most.'),
			description: z
				.string()
				.max(5000)
				.optional()
				.describe('New description, 5000 characters at most.'),
			tags: z
				.array(z.string().min(1).max(100))
				.max(30)
				.optional()
				.describe('The full new list of tags.'),
			category_id: z.string().min(1).max(8).optional().describe('New YouTube category id.'),
			audio_language: z
				.string()
				.regex(
					/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/,
					'Use a language code such as da, en or pt-BR.',
				)
				.max(16)
				.optional()
				.describe(
					'Language spoken in the video, as a BCP-47 code such as da or en. Sets the audio language of the video.',
				),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'update_video_metadata', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'set_thumbnail',
		`Ask to set the thumbnail of one of your own videos to an image file in this workspace (PNG or JPEG, 2 MB at most). The image is fixed when you ask: if the file changes before a person approves, nothing is sent. ${held}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			file_id: z.string().uuid().describe('The id of the image file in this workspace.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'set_thumbnail', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'create_playlist',
		`Ask to create a playlist on the connected channel. It is private unless you say otherwise. ${held}`,
		{
			object_id: objectIdField,
			title: z.string().min(1).max(150).describe('Playlist title, 150 characters at most.'),
			description: z.string().max(5000).optional().describe('Playlist description.'),
			privacy_status: z.enum(['private', 'unlisted', 'public']).default('private'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'create_playlist', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'add_to_playlist',
		`Ask to add a video to one of your own playlists. ${held}`,
		{
			object_id: objectIdField,
			playlist_id: z.string().min(1).max(64).describe('The id of one of your playlists.'),
			video_id: videoIdField,
			position: z
				.number()
				.int()
				.min(0)
				.optional()
				.describe('Place in the playlist, counting from 0. Default: the end.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'add_to_playlist', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'post_comment',
		`Ask to post a top-level comment on a video. Limits for the whole workspace: 10 comments and replies a day, 3 a day on any one video, and never the same text twice. No comment may offer anything for likes, comments or subscribes. ${held}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			text: z.string().min(1).max(5000).describe('The comment, exactly as it should appear.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'post_comment', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'reply_to_comment',
		`Ask to reply to a comment. The video id is needed too, because replies count toward the same limits as comments: 10 a day for the workspace, 3 a day on any one video, and never the same text twice. ${held}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			comment_id: z.string().min(1).max(128).describe('The id of the comment to reply to.'),
			text: z.string().min(1).max(5000).describe('The reply, exactly as it should appear.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'reply_to_comment', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'like',
		`Ask to like a video. At most 20 likes a day for the workspace. ${held}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'like', args }),
		write,
	)

	const deleted =
		'Deleting cannot be undone. The server reads the real title from YouTube for the card, so what a person approves is what gets deleted.'

	registerTool(
		server,
		ctx,
		'delete_video',
		`Ask to PERMANENTLY delete one of your own videos. It cannot be undone, and its comments and statistics go with it. The card says so in capitals and shows the video's real title and id. At most 3 a day for the workspace. ${deleted} ${held}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'delete_video', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'delete_comment',
		`Ask to delete a comment: one on your own videos, or one you wrote. The card shows the comment's author and text as YouTube holds them. At most 20 a day for the workspace. ${deleted} ${held}`,
		{
			object_id: objectIdField,
			comment_id: z.string().min(1).max(128).describe('The id of the comment to delete.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'delete_comment', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'delete_playlist',
		`Ask to delete one of your own playlists. The videos in it stay on the channel. The card shows the playlist's real title and id. At most 3 a day for the workspace. ${deleted} ${held}`,
		{
			object_id: objectIdField,
			playlist_id: z.string().min(1).max(64).describe('The id of one of your playlists.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'delete_playlist', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'remove_from_playlist',
		`Ask to remove a video from one of your own playlists. Only the playlist entry goes: the video stays on the channel. The server finds the entry, and the call is refused if the video is not in the playlist. At most 20 a day for the workspace. ${held}`,
		{
			object_id: objectIdField,
			playlist_id: z.string().min(1).max(64).describe('The id of one of your playlists.'),
			video_id: videoIdField,
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'remove_from_playlist', args }),
		write,
	)
}

/** Caption writes. Each only asks: the change goes out after a person approves the card. */
function registerCaptionTools(server: McpServer, ctx: YoutubeMcpContext): void {
	const propose = (client: ProposeContext, common: ProposeCommon, request: ProposeInput) =>
		proposeYoutubeWrite(client, common, request)
	const write = { write: true }
	// Quota in the words: asking reads the channel and the video (about 2 units, plus the caption
	// list at 50 for a replace or delete). Running it is charged when a person approves.
	const held = (asking: string, running: number) =>
		`Holds the change for a person to approve and returns the id of the held request. It never changes anything on YouTube itself: the change goes out only after a person approves the card, and the request lapses after 7 days. Only videos on the connected channel. Asking costs ${asking} of quota; running it costs ${running} units when a person approves, out of the workspace's daily YouTube quota. Needs the youtube.force-ssl permission, like youtube__get_own_captions.`
	const captionFile = z
		.string()
		.uuid()
		.describe('The id of an SRT or VTT file in this workspace, 1 MB at most.')

	registerTool(
		server,
		ctx,
		'upload_caption',
		`Ask to add a caption track to one of your own videos from an SRT or VTT file. The file is fixed when you ask: if it changes before a person approves, nothing is sent. ${held('about 2 units', 400)}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			file_id: captionFile,
			language: z.string().min(2).max(16).describe('Language of the track, for example en or nb.'),
			name: z
				.string()
				.max(150)
				.optional()
				.describe('Track name shown to viewers. Leave out for none.'),
			is_draft: z
				.boolean()
				.optional()
				.describe('True to save the track as a draft that viewers cannot see. Default false.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'upload_caption', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'replace_caption',
		`Ask to replace the text of an existing caption track with an SRT or VTT file. The track keeps its language and name. caption_id is the track id youtube__get_own_captions returns. The file is fixed when you ask: if it changes before a person approves, nothing is sent. ${held('about 52 units', 450)}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			caption_id: z.string().min(1).max(128).describe('The id of the caption track to replace.'),
			file_id: captionFile,
			is_draft: z
				.boolean()
				.optional()
				.describe('Set to change whether the track is a draft. Default: as it is now.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'replace_caption', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'delete_caption',
		`Ask to delete a caption track from one of your own videos. caption_id is the track id youtube__get_own_captions returns. The card shows the track's language, read from YouTube. ${held('about 52 units', 50)}`,
		{
			object_id: objectIdField,
			video_id: videoIdField,
			caption_id: z.string().min(1).max(128).describe('The id of the caption track to delete.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'delete_caption', args }),
		write,
	)

	registerTool(
		server,
		ctx,
		'moderate_comment',
		`Ask to set the moderation status of one comment on your own channel: published (approve it), held_for_review (hide it until someone decides) or rejected (hide it for good). There is no separate spam call in YouTube: to treat a comment as spam, reject it, and set ban_author to also bar its author from commenting on the channel (only with rejected). The card shows the comment's author and text as YouTube has them now. ${held}`,
		{
			object_id: objectIdField,
			comment_id: z
				.string()
				.min(1)
				.max(128)
				.describe('The id of the comment, for example from youtube__list_held_comments.'),
			status: z.enum(['published', 'held_for_review', 'rejected']),
			ban_author: z
				.boolean()
				.optional()
				.describe('Also ban the comment author from the channel. Only with status rejected.'),
			note: noteField,
		},
		({ object_id, note, ...args }, client) =>
			propose(client, { object_id, note }, { tool: 'moderate_comment', args }),
		write,
	)
}

/** Part 5. An upload is private unless it asks for more, in one approval. Changing a private video later is a second request. */
function registerUploadTools(server: McpServer, ctx: YoutubeMcpContext): void {
	registerTool(
		server,
		ctx,
		'upload_video',
		'Prepare the upload of a Maskin video file to the connected YouTube channel. Nothing is sent yet: this holds the request and puts an approval card in front of the workspace owners. Set visibility to private (the default), unlisted or public, or set visibility public with publish_at to keep it private until a set time. One card, one approval: when a person approves, the server uploads the video with exactly that visibility and nothing else. The card shows it in capitals. To change a video that is already uploaded, use youtube__publish_video. Set ai_generated when the video is AI generated or altered. Returns an action id; read the result with youtube__get_upload_status.',
		uploadVideoInput,
		(args, client) => prepareUpload(client, args),
		{ write: true },
	)

	registerTool(
		server,
		ctx,
		'publish_video',
		'Ask for a private video on the connected channel to become unlisted, public, or public at a set time (publish_at, ISO 8601 with a time zone, in the future). Nothing is sent yet: a person approves the exact change on a card that shows the time. A time that has passed is refused, because YouTube would publish at once. Returns an action id.',
		publishVideoInput,
		(args, client) => prepareVisibilityChange(client, args),
		{ write: true },
	)

	registerTool(
		server,
		ctx,
		'get_upload_status',
		'How an upload or publish request stands: pending approval, approved and uploading (with bytes sent), executed (with the YouTube video id for an upload) or failed (with a result code). Never returns the request itself.',
		uploadStatusInput,
		(args, client) => readUploadStatus(client, args),
	)
}
