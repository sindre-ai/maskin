import type {
	AccountDeletionPreview,
	ActorListItem,
	ActorResponse,
	AgentState,
	CreateFileCommentInput,
	DataQueryResult,
	DataQuerySpec,
	DisplaySettingsBody,
	FileCommentDto,
	FileProposalDto,
	FileRoundReceiver,
	FileUploadSession,
	FromSuggestedStep,
	ListLoopsResponse,
	LoopSummary,
	MessageSources,
	NeededTool,
	OauthAuthorizeParams,
	OauthGrantRow,
	OauthPreviewResponse,
	ObjectFacetsResponse,
	SafeMetadata,
	SearchResponse,
	SendRoundInput,
	SendRoundResponse,
	SuggestedStep,
	TriggerResponse,
	UpdateFileCommentInput,
	WorkspaceDeletionPreview,
} from '@maskin/shared'

export type {
	AccountDeletionPreview,
	ActorListItem,
	ActorResponse,
	AgentState,
	CreateFileCommentInput,
	DisplaySettingsBody,
	FileCommentDto,
	FileProposalDto,
	FileRoundReceiver,
	ListLoopsResponse,
	LoopSummary,
	OauthAuthorizeParams,
	OauthGrantRow,
	OauthPreviewResponse,
	SendRoundInput,
	SendRoundResponse,
	TriggerResponse,
	UpdateFileCommentInput,
	WorkspaceDeletionPreview,
}
import {
	DATA_QUERY_MAX_PAGE_SIZE,
	type ItemTypeProposal,
	type NextStepContinuation,
	parseRelativeBound,
} from '@maskin/shared'
import { getApiKey } from './auth'
import { API_BASE, SAME_ORIGIN_API_BASE } from './constants'
import { readEveryPage } from './data-query-pages'
import { reportApiFailure } from './faro'
import type { GithubLinkPreview } from './github-link'
import { limitConcurrency } from './limit-concurrency'
import { reportServerFailure, reportServerOk } from './server-reachability'
import type { LinkPreview } from './web-links'

import type {
	DailyBudget,
	DailyBudgetResponse,
	NotificationPreferencesResponse,
	ObjectPreview,
	SessionActiveRow,
	SessionStatsRow,
	TeachRequest,
	TeachResponse,
	UpdateNotificationPreferencesInput,
} from '@maskin/shared'

export interface DesktopConnectResponse {
	ticket: string
	// Path of the stream WebSocket on the API origin; the ticket goes in `?ticket=`.
	path: string
	password: string
}

export interface PlanCapContext {
	plan: string
	used: number
	cap: number
	period_end: number | null
}

export class ApiError extends Error {
	fieldErrors: Record<string, string[]>
	/** Structured error code from the backend's `{ error: { code, ... } }` body, e.g. `PLAN_CAP_EXCEEDED`. */
	code?: string
	/** Populated when `code === 'PLAN_CAP_EXCEEDED'` — the plan/used/cap/reset context for a typed upgrade CTA. */
	planCapContext?: PlanCapContext
	/** Populated on a 429 whose body carries `retry_after_seconds` (voice session mint). */
	retryAfterSeconds?: number
	/** Set on a flat `{ code, retryAfterMs }` body (the file-comments round route) — how long until a rate-limited call can be retried. */
	retryAfterMs?: number
	/** Seconds from the response's `Retry-After` header, when the server sent one (429s). */
	retryAfter?: number
	/** The verified return link on an OAuth authorize refusal, when the server sent one. Never built in the browser. */
	redirectUrl?: string
	/** On a 409 from accepting proposed changes: the changes that no longer match the file. */
	staleChangeIds?: string[]

	constructor(
		public status: number,
		message: string,
		fieldErrors?: Record<string, string[]>,
	) {
		super(message)
		this.name = 'ApiError'
		this.fieldErrors = fieldErrors ?? {}
	}

	hasFieldErrors(): boolean {
		return Object.keys(this.fieldErrors).length > 0
	}
}

const SERVICE_UNAVAILABLE_MESSAGE = 'Service unavailable. Please try again in a minute.'
const SERVICE_UNAVAILABLE_STATUSES = new Set([502, 503, 504])

type RequestOptions = {
	method?: string
	body?: unknown
	headers?: Record<string, string>
	workspaceId?: string
	/** Send/receive cookies cross-origin. Only the OAuth connect call needs
	 *  this: the server sets an HttpOnly nonce cookie there, and the callback
	 *  requires it back to prove the same browser started the flow. The cookie
	 *  is host-only and the callback lands on the page's own host, so a call
	 *  that sets this always goes to the page's host, never API_ORIGIN. */
	credentials?: RequestCredentials
	/** Lets the caller cancel the request (TanStack Query passes its abort signal here). */
	signal?: AbortSignal
	/** Keep the message of a structured 502/503/504 from our own API instead of the generic service text. */
	keepServerErrorMessage?: boolean
	/** Lets the request finish after the page is gone (tab closed, app backgrounded). */
	keepalive?: boolean
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
	const {
		method = 'GET',
		body,
		headers = {},
		workspaceId,
		credentials,
		signal,
		keepServerErrorMessage,
		keepalive,
	} = opts
	const apiKey = getApiKey()

	const reqHeaders: Record<string, string> = {
		// Marks this call as originating from the web UI so route-level
		// analytics (e.g. knowledge_object_created / _read) can attribute
		// `created_via` / `accessed_via` without inferring from actorType.
		// Overridable via `headers` for the (currently zero) callers that
		// need to spoof a different source.
		'X-Client-Source': 'ui',
		...headers,
	}

	if (apiKey) {
		reqHeaders.Authorization = `Bearer ${apiKey}`
	}
	if (workspaceId) {
		reqHeaders['X-Workspace-Id'] = workspaceId
	}
	if (body !== undefined) {
		reqHeaders['Content-Type'] = 'application/json'
	}

	let res: Response
	try {
		res = await fetch(`${credentials ? SAME_ORIGIN_API_BASE : API_BASE}${path}`, {
			method,
			headers: reqHeaders,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			...(credentials ? { credentials } : {}),
			...(signal ? { signal } : {}),
			...(keepalive ? { keepalive } : {}),
		})
	} catch (err) {
		// No status to report — offline, DNS, CORS or a dropped connection — but
		// the user still experienced a broken screen, so it belongs in Faro.
		reportApiFailure({ method, path, status: 0, code: 'NETWORK_ERROR' })
		if (err instanceof TypeError) {
			reportServerFailure()
			const unavailable = new ApiError(0, SERVICE_UNAVAILABLE_MESSAGE)
			unavailable.code = 'NETWORK_ERROR'
			throw unavailable
		}
		throw err
	}

	if (!res.ok) {
		const data = await res.json().catch(() => ({ error: res.statusText }))

		let fieldErrors: Record<string, string[]> | undefined
		let message: string
		let code: string | undefined
		let planCapContext: PlanCapContext | undefined
		let retryAfterMs: number | undefined
		let redirectUrl: string | undefined

		if (typeof data.code === 'string' && typeof data.message === 'string') {
			// Flat format used by the file-comments round route: { code, message, retryAfterMs? }
			message = data.message
			code = data.code
			if (typeof data.retryAfterMs === 'number') retryAfterMs = data.retryAfterMs
		} else if (typeof data.error === 'object' && data.error?.code) {
			// Structured error format: { error: { code, message, details?, suggestion? } }
			message = data.error.message
			code = data.error.code
			if (data.error.details && Array.isArray(data.error.details)) {
				fieldErrors = {}
				for (const detail of data.error.details) {
					const field = detail.field || '_root'
					if (!fieldErrors[field]) fieldErrors[field] = []
					fieldErrors[field].push(detail.message)
				}
			}
			if (code === 'PLAN_CAP_EXCEEDED') {
				planCapContext = {
					plan: data.error.plan,
					used: data.error.used,
					cap: data.error.cap,
					period_end: data.error.period_end ?? null,
				}
			}
		} else if (typeof data.error === 'string' && typeof data.error_description === 'string') {
			// OAuth authorize refusals: { error: <fixed code>, error_description, redirect_url? }
			message = data.error_description
			code = data.error
			if (typeof data.redirect_url === 'string') redirectUrl = data.redirect_url
		} else if (typeof data.error === 'string') {
			// TODO: Remove legacy string format fallback once all API responses use structured errors
			message = data.error
		} else {
			message = data.error?.message || res.statusText
		}

		// A gateway answering for a down backend (502/503/504) usually carries an
		// HTML or empty body and, over HTTP/2, no statusText — which surfaced as a
		// blank toast. Those statuses always get the friendly message, unless the
		// caller asked to keep a message our own API wrote (it sends a code).
		const ownMessage = keepServerErrorMessage && code !== undefined
		if ((SERVICE_UNAVAILABLE_STATUSES.has(res.status) && !ownMessage) || !message?.trim()) {
			message = SERVICE_UNAVAILABLE_MESSAGE
		}

		const err = new ApiError(res.status, message, fieldErrors)
		err.code = code
		err.planCapContext = planCapContext
		if (res.status === 429 && typeof data.retry_after_seconds === 'number') {
			err.retryAfterSeconds = data.retry_after_seconds
		}
		err.retryAfterMs = retryAfterMs
		err.redirectUrl = redirectUrl
		if (Array.isArray(data.staleChangeIds)) err.staleChangeIds = data.staleChangeIds
		const retryAfter = Number(res.headers.get('Retry-After'))
		if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfter = retryAfter
		// This is the single chokepoint for every /api call the UI makes, so a
		// non-2xx here is where a backend problem becomes visible to a user.
		// Method, path (query stripped), status and the structured error code
		// only — never the response body or the message, which are free text.
		reportApiFailure({ method, path, status: res.status, code })
		// A gateway answering for a down backend carries no code of ours; our own
		// API's 5xx does, and proves the server is up.
		if (SERVICE_UNAVAILABLE_STATUSES.has(res.status) && code === undefined) reportServerFailure()
		else reportServerOk()
		throw err
	}

	reportServerOk()
	// 204 No Content has no body to parse; `res.json()` would throw on it and a call
	// that worked would look failed.
	if (res.status === 204) return undefined as T
	return res.json()
}

/**
 * XHR-based file upload that reports byte-level progress via onProgress.
 * fetch() does not expose upload progress; we use this only for file uploads
 * where the user benefits from a real progress bar. Supports cancellation via
 * AbortSignal (mirrors fetch's contract).
 */
function uploadFileWithProgress(
	workspaceId: string,
	body: CreateFileInput,
	opts?: { onProgress?: (progress: number) => void; signal?: AbortSignal },
): Promise<FileDetail> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest()
		const url = `${API_BASE}/files`
		xhr.open('POST', url, true)
		const apiKey = getApiKey()
		if (apiKey) xhr.setRequestHeader('Authorization', `Bearer ${apiKey}`)
		xhr.setRequestHeader('X-Workspace-Id', workspaceId)
		xhr.setRequestHeader('Content-Type', 'application/json')

		xhr.upload.onprogress = (e) => {
			if (e.lengthComputable && opts?.onProgress) {
				opts.onProgress(e.loaded / e.total)
			}
		}
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300) {
				try {
					resolve(JSON.parse(xhr.responseText))
				} catch (err) {
					reject(new ApiError(xhr.status, `Invalid JSON response: ${String(err)}`))
				}
				return
			}
			let message = xhr.statusText
			let fieldErrors: Record<string, string[]> | undefined
			try {
				const data = JSON.parse(xhr.responseText)
				if (typeof data.error === 'object' && data.error?.message) {
					message = data.error.message
					if (Array.isArray(data.error.details)) {
						fieldErrors = {}
						for (const d of data.error.details) {
							const field = d.field || '_root'
							if (!fieldErrors[field]) fieldErrors[field] = []
							fieldErrors[field].push(d.message)
						}
					}
				} else if (typeof data.error === 'string') {
					message = data.error
				}
			} catch {
				// keep statusText
			}
			reject(new ApiError(xhr.status, message, fieldErrors))
		}
		xhr.onerror = () => reject(new ApiError(0, 'Network error'))
		xhr.onabort = () => reject(new ApiError(0, 'Upload aborted'))

		if (opts?.signal) {
			if (opts.signal.aborted) {
				xhr.abort()
				return
			}
			opts.signal.addEventListener('abort', () => xhr.abort(), { once: true })
		}

		xhr.send(JSON.stringify(body))
	})
}

// Objects
// ── Custom extensions ─────────────────────────────────────────────────────

export type ExtensionStatus = 'active' | 'disabled' | 'draft'

export interface ExtensionResponse {
	id: string
	workspaceId: string
	slug: string
	name: string
	status: ExtensionStatus
	mcpConfig: unknown | null
	webhookConfig: ExtensionWebhookConfig | null
	webhookToken: string | null
	webhookUrl: string | null
	/** True when a signing secret is stored. The secret itself is never returned. */
	hasSigningSecret: boolean
	/** True when an MCP API key is stored. The key itself is never returned. */
	hasMcpKey: boolean
	toolGrants: ExtensionToolGrants
	mcpLastError: string | null
	createdBy: string | null
	createdAt: string
	updatedAt: string
	/** Most recent committed delivery in the last 14 days. */
	lastDeliveryAt: string | null
	committedDeliveries: number
}

export type ExtensionToolEffect = 'allow' | 'deny'

/** Plain effect, or the object form that carries an expiry (not enforced yet). */
export type ExtensionToolGrant =
	| ExtensionToolEffect
	| { effect: ExtensionToolEffect; expires_at: string | null; grant_id: string }

/** agentId -> toolName -> grant. An agent with no entry is denied every tool. */
export type ExtensionToolGrants = Record<string, Record<string, ExtensionToolGrant>>

export interface ExtensionTool {
	name: string
	kind: 'read' | 'write'
	description?: string
}

export interface ExtensionGrants {
	toolGrants: ExtensionToolGrants
	tools: ExtensionTool[]
}

export interface ExtensionAttempted {
	windowDays: number
	agents: { agentId: string; tools: string[]; lastAttemptedAt: string }[]
}

export type ExtensionSignatureScheme =
	| 'hmac-sha256'
	| 'hmac-sha1'
	| 'timestamp'
	| 'ed25519'
	| 'standard-webhooks'
	| 'stripe'

export type LiteralOrPath = { literal: string } | { path: string }

/** The stdio server V1 runs: npx mcp-remote <url>, key passed as an Authorization header. */
export interface ExtensionMcpConfig {
	envKey: string
	server:
		| { type: 'stdio'; command: string; args: string[]; envFromCredential?: string }
		| { type: 'http'; url: string }
	autoInject: boolean
	credentialProvider: string
	tools: ExtensionTool[]
}

export type ExtensionMcpProbeResult =
	| { ok: true; tools: ExtensionTool[] }
	| {
			ok: false
			reason: 'rejected' | 'unreachable' | 'invalid' | 'blocked'
			message: string
	  }

export interface ExtensionWebhookConfig {
	signatureScheme: ExtensionSignatureScheme
	signatureHeader: string
	signaturePrefix?: string
	timestampHeader?: string
	timestampBodyTemplate?: string
	/** How the HMAC digest is written (hex when left out). Set through the API, not the form. */
	digestEncoding?: 'hex' | 'base64'
	/** Header carrying the delivery id (standard-webhooks). Set through the API, not the form. */
	idHeader?: string
	maxAgeSeconds?: number
	secretSource?: 'env' | 'credential'
	eventMap: {
		externalIdPath: string
		entityType: LiteralOrPath
		action: LiteralOrPath
		dataPath?: string
	}
	rateLimit?: { perMinute: number }
}

export interface VendorRecipe {
	slug: string
	displayName: string
	mcpConfig?: ExtensionMcpConfig
	webhookConfig?: Partial<ExtensionWebhookConfig>
	docsUrl: string
}

export interface CreateExtensionInput {
	slug: string
	name: string
	status?: ExtensionStatus
	mcp_config?: ExtensionMcpConfig | null
	webhook_config?: ExtensionWebhookConfig | null
	signing_secret?: string
	mcp_api_key?: string
}

export interface UpdateExtensionInput {
	name?: string
	status?: ExtensionStatus
	mcp_config?: ExtensionMcpConfig | null
	webhook_config?: ExtensionWebhookConfig | null
	signing_secret?: string
	mcp_api_key?: string
}

export interface ExtensionDeliveries {
	windowDays: number
	committed: number
	deliveries: { id: string; externalId: string; receivedAt: string; processedAt: string }[]
}

export type ExtensionSampleResult =
	| {
			ok: true
			event: { externalId: string; entityType: string; action: string; data: unknown }
	  }
	| { ok: false; field: string; message: string }

/**
 * A custom loop view can ask for dozens of sources at once, and each one is a database query on the
 * server's small shared pool. Sending them all together starves every other request, so they go
 * out a few at a time. The timeout starts when a request does, not while it waits its turn.
 */
const DATA_REQUESTS_AT_ONCE = 4

/**
 * Every group of a query. The server sends them a page at a time; this follows the cursors, so a
 * caller gets one complete answer. A page is cheap (after the first it is cut from a snapshot the
 * server holds), and the whole read holds one request slot, so a big answer never crowds out the
 * view's other sources. The timeout is per page: it bounds a stuck request, not the size of the data.
 */
const limitedDataQuery = limitConcurrency(
	DATA_REQUESTS_AT_ONCE,
	(workspaceId: string, spec: DataQuerySpec, opts?: { timeoutMs?: number }) => {
		const specParam = encodeURIComponent(JSON.stringify(spec))
		return readEveryPage((cursor) =>
			request<DataQueryResult>(
				`/data/query?spec=${specParam}&limit=${DATA_QUERY_MAX_PAGE_SIZE}${
					cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
				}`,
				{
					workspaceId,
					signal: opts?.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs),
				},
			),
		)
	},
)

/** Only a moving date (a relative bound or a time bucket) changes an answer with no write. */
function answerMovesWithTime(spec: DataQuerySpec) {
	if (spec.group_by && /^(created_at|updated_at)\.(hour|day|week|month)$/.test(spec.group_by)) {
		return true
	}
	return Object.values(spec.filters ?? {}).some(
		(v) => typeof v === 'string' && parseRelativeBound(v) !== null,
	)
}

const limitedNextChange = limitConcurrency(
	DATA_REQUESTS_AT_ONCE,
	async (workspaceId: string, spec: DataQuerySpec) => {
		// Nothing to wait for, so do not spend a request (and a database query) finding that out.
		if (!answerMovesWithTime(spec)) return { in_ms: null }
		return request<{ in_ms: number | null }>(
			`/data/next-change?spec=${encodeURIComponent(JSON.stringify(spec))}`,
			{ workspaceId },
		)
	},
)

/** How an Accounting flow takes receipts besides chat uploads (routes/receipt-intake.ts). */
export interface ReceiptIntakeStatus {
	email: {
		available: boolean
		enabled: boolean
		address: string | null
		allowed_senders: string[]
		default_sender: string | null
		accepted: number
		held: number
	}
	command: {
		upload_url: string
		keys: { id: string; last4: string; created_at: string; last_used_at: string | null }[]
	}
	limits: { daily_cap: number; max_file_bytes: number; file_types: string[] }
}

export const api = {
	// One pull request or issue of a GitHub account the workspace is connected to. The server reads
	// it; the browser never calls GitHub. Any failure is an `{ ok: false }` reply, never an error.
	githubLinkPreview: (
		workspaceId: string,
		target: { owner: string; repo: string; type: 'pull' | 'issue'; number: number },
	) =>
		request<GithubLinkPreview>(
			`/github-link-lookup?${new URLSearchParams({
				owner: target.owner,
				repo: target.repo,
				kind: target.type,
				number: String(target.number),
				client: 'web',
			})}`,
			{ workspaceId },
		),
	// The unified search endpoint: all five sources, true counts, AND matching.
	search: {
		query: (
			workspaceId: string,
			params: Record<string, string>,
			opts?: { signal?: AbortSignal },
		) => {
			const qs = Object.keys(params).length > 0 ? `?${new URLSearchParams(params)}` : ''
			return request<SearchResponse>(`/search${qs}`, { workspaceId, signal: opts?.signal })
		},
		/** Records that the caller opened a result from a search; it feeds their own ranking. */
		recordOpen: (workspaceId: string, entityId: string) =>
			request<void>('/search/opens', {
				method: 'POST',
				body: { entity_id: entityId },
				workspaceId,
				keepalive: true,
			}),
	},
	objects: {
		list: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<ObjectResponse[]>(`/objects${qs}`, { workspaceId })
		},
		// Exact totals under the list's filters — tab counts, group headers, filter chips.
		facets: (workspaceId: string, params: Record<string, string>) => {
			const qs = `?${new URLSearchParams(params)}`
			return request<ObjectFacetsResponse>(`/objects/facets${qs}`, { workspaceId })
		},
		board: (workspaceId: string, params: Record<string, string>) => {
			const qs = `?${new URLSearchParams(params)}`
			return request<BoardObjectResponse>(`/objects/board${qs}`, { workspaceId })
		},
		get: (id: string) => request<ObjectResponse>(`/objects/${id}`),
		graph: (id: string, workspaceId: string) =>
			request<ObjectGraphResponse>(`/objects/${id}/graph`, { workspaceId }),
		sessionActivity: (id: string, workspaceId: string) =>
			request<ObjectSessionActivityResponse>(`/objects/${id}/session-activity`, { workspaceId }),
		references: (id: string, workspaceId: string) =>
			request<KnowledgeReferencesResponse>(`/objects/${id}/references`, { workspaceId }),
		create: (workspaceId: string, data: CreateObjectInput) =>
			request<ObjectResponse>('/objects', { method: 'POST', body: data, workspaceId }),
		update: (id: string, data: UpdateObjectInput) =>
			request<ObjectResponse>(`/objects/${id}`, { method: 'PATCH', body: data }),
		// A person's yes to sending a drafted object exactly as it reads. Humans only; the
		// hash is the preview's `content_hash`, so a draft that changed since is refused.
		// From a chat card, `chat` names the chat and its agent, and the server tells that
		// agent to send.
		approve: (id: string, contentHash?: string, chat?: ChatCardRef) =>
			request<{ approval_id: number; preview: ObjectPreview }>(`/objects/${id}/approval`, {
				method: 'POST',
				body: { ...(contentHash ? { content_hash: contentHash } : {}), ...(chat ? { chat } : {}) },
			}),
		verify: (id: string, verified: boolean) =>
			request<ObjectResponse>(`/objects/${id}/verification`, {
				method: 'POST',
				body: { verified },
			}),
		undoWrite: (id: string, eventId: number) =>
			request<ObjectResponse>(`/objects/${id}/undo-write`, {
				method: 'POST',
				body: { eventId },
			}),
		delete: (id: string) => request<{ deleted: boolean }>(`/objects/${id}`, { method: 'DELETE' }),
		search: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<ObjectResponse[]>(`/objects/search${qs}`, { workspaceId })
		},
		migrateType: (workspaceId: string, body: MigrateObjectTypeInput) =>
			request<MigrateObjectTypeResponse>('/objects/migrate-type', {
				method: 'POST',
				body,
				workspaceId,
			}),
		bulkUpdate: (workspaceId: string, body: BulkUpdateObjectsInput) =>
			request<BulkUpdateObjectsResponse>('/objects/bulk-update', {
				method: 'POST',
				body,
				workspaceId,
			}),
		// Server-persisted star toggles (D5). Idempotent on both sides, no body,
		// actor derived from the API key. Response carries the resulting scalar
		// so an optimistic update can drop stale state on mismatch.
		star: (id: string, workspaceId: string) =>
			request<StarToggleResponse>(`/objects/${id}/star`, { method: 'POST', workspaceId }),
		unstar: (id: string, workspaceId: string) =>
			request<StarToggleResponse>(`/objects/${id}/star`, { method: 'DELETE', workspaceId }),
		// Ends the job's go-ahead. 404 when it has none (already taken back).
		takeBackGoAhead: (id: string, workspaceId: string) =>
			request<GoAhead>(`/objects/${id}/go-ahead`, { method: 'DELETE', workspaceId }),
		// A person's reading of one done-when line. Refused for an agent.
		setDoneWhenLine: (id: string, lineId: string, state: DoneWhenState, workspaceId: string) =>
			request<DoneWhen>(`/objects/${id}/done-when/lines/${lineId}`, {
				method: 'PATCH',
				body: { state },
				workspaceId,
			}),
	},

	account: {
		deletionPreview: (deleteSoleWorkspaces = false) =>
			request<AccountDeletionPreview>(
				`/account/deletion-preview${deleteSoleWorkspaces ? '?delete_sole_workspaces=true' : ''}`,
			),
		delete: (data: { password: string; delete_sole_workspaces?: boolean }) =>
			request<{ deleted: true }>('/account/delete', { method: 'POST', body: data }),
	},

	auth: {
		login: (data: LoginInput) =>
			request<ActorWithKey>('/auth/login', { method: 'POST', body: data }),
		forgotPassword: (email: string) =>
			request<{ ok: true }>('/auth/forgot-password', { method: 'POST', body: { email } }),
		resetPassword: (data: { token: string; password: string }) =>
			request<{ ok: true }>('/auth/reset-password', { method: 'POST', body: data }),
	},

	// Signing a keyboard-less device (Apple TV) in: the person types the code the TV shows. These
	// run as the signed-in person and carry no workspace, like the invite calls below.
	deviceAuth: {
		preview: (userCode: string) =>
			request<DeviceAuthPreview>(`/device-auth/preview?user_code=${encodeURIComponent(userCode)}`),
		approve: (userCode: string) =>
			request<{ ok: true }>('/device-auth/approve', {
				method: 'POST',
				body: { user_code: userCode },
			}),
		deny: (userCode: string) =>
			request<{ ok: true }>('/device-auth/deny', {
				method: 'POST',
				body: { user_code: userCode },
			}),
	},

	// Email invites. `preview` and `accept` are mounted outside the membership
	// middleware (the invitee isn't a member yet), so neither passes a
	// workspaceId: sending X-Workspace-Id on accept would trigger a membership
	// check on an actor who isn't a member.
	invites: {
		create: (data: CreateInviteInput) =>
			request<CreateInviteResponse>('/invites', { method: 'POST', body: data }),
		// The invite behind Send this to a colleague. Always a viewer invite: the server does not
		// take a role here, and it names the chat that holds the result.
		createFromResult: (data: CreateResultInviteInput) =>
			request<CreateInviteResponse>('/invites/from-result', { method: 'POST', body: data }),
		list: (workspaceId: string) =>
			request<PendingInviteListItem[]>(`/invites?workspaceId=${encodeURIComponent(workspaceId)}`),
		resend: (id: string) =>
			request<{ status: 'pending'; invite: InviteSummary }>(`/invites/${id}/resend`, {
				method: 'POST',
			}),
		revoke: (id: string) => request<{ revoked: true }>(`/invites/${id}`, { method: 'DELETE' }),
		preview: (token: string) =>
			request<InvitePreview>(`/invites/preview?token=${encodeURIComponent(token)}`),
		accept: (token: string, body?: AcceptInviteSignupInput) =>
			request<AcceptInviteResponse>(`/invites/${encodeURIComponent(token)}/accept`, {
				method: 'POST',
				body: body ?? {},
			}),
	},

	landingEvents: {
		emit: (events: Array<{ name: string; anonId: string; props?: Record<string, unknown> }>) =>
			request<void>('/public/landing-events', { method: 'POST', body: { events } }),
	},

	// Public landing-page handoffs. The /drafts endpoint is unauthenticated and
	// called from sindre.ai; only /claim is reachable from the web app.
	publicBetStrategist: {
		claim: (workspaceId: string, guestSessionId: string) =>
			request<{ claimed: Array<{ id: string; title: string | null; content: string | null }> }>(
				'/public/bet-strategist/claim',
				{ method: 'POST', body: { workspace_id: workspaceId, guestSessionId } },
			),
	},

	actors: {
		list: (workspaceId?: string) => request<ActorListItem[]>('/actors', { workspaceId }),
		get: (id: string) => request<ActorResponse>(`/actors/${id}`),
		/** What the actor can use: integrations (level, server attached) and saved credentials. */
		access: (id: string, workspaceId: string) =>
			request<AgentAccessView>(`/actors/${id}/access`, { workspaceId }),
		create: (data: CreateActorInput) =>
			request<ActorWithKey>('/actors', { method: 'POST', body: data }),
		update: (id: string, data: UpdateActorInput, workspaceId?: string) =>
			request<ActorResponse>(`/actors/${id}`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		regenerateApiKey: (id: string) =>
			request<{ api_key: string }>(`/actors/${id}/api-keys`, { method: 'POST' }),
		reset: (id: string, workspaceId: string) =>
			request<ActorResponse>(`/actors/${id}/reset`, { method: 'POST', workspaceId }),
		pause: (id: string, workspaceId: string) =>
			request<ActorResponse>(`/actors/${id}/pause`, { method: 'POST', workspaceId }),
		run: (id: string, workspaceId: string, body?: RunAgentInput) =>
			request<ActorResponse>(`/actors/${id}/run`, {
				method: 'POST',
				body: body ?? {},
				workspaceId,
			}),
		delete: (id: string, workspaceId: string) =>
			request<{ deleted: boolean }>(`/actors/${id}`, { method: 'DELETE', workspaceId }),
		uploadAvatar: async (id: string, file: File, workspaceId: string): Promise<ActorResponse> => {
			const apiKey = getApiKey()
			const formData = new FormData()
			formData.append('file', file)
			const res = await fetch(`${API_BASE}/actors/${id}/avatar`, {
				method: 'POST',
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
				},
				body: formData,
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({ error: res.statusText }))
				const raw =
					typeof data.error === 'object' ? data.error.message : data.error || res.statusText
				// Turn raw status codes into human-readable messages when the server
				// returns bare 413/415 without a helpful body (per T6 DoD).
				let message: string = raw
				if (res.status === 413) {
					message = 'Image is too large. Maximum size is 2 MB.'
				} else if (res.status === 415) {
					message = 'Unsupported image type. Upload a PNG or JPG.'
				} else if (res.status === 403) {
					message = 'Only workspace admins can upload avatars.'
				}
				throw new ApiError(res.status, message)
			}
			return res.json()
		},
	},

	workspaces: {
		list: () => request<WorkspaceWithRole[]>('/workspaces'),
		create: (data: { name: string }) =>
			request<WorkspaceResponse>('/workspaces', { method: 'POST', body: data }),
		update: (id: string, data: UpdateWorkspaceInput) =>
			request<WorkspaceResponse>(`/workspaces/${id}`, { method: 'PATCH', body: data }),
		createItemType: (id: string, data: ItemTypeProposal) =>
			request<CreatedItemType>(`/workspaces/${id}/item-types`, { method: 'POST', body: data }),
		members: {
			list: (workspaceId: string) =>
				request<MemberResponse[]>(`/workspaces/${workspaceId}/members`),
			add: (workspaceId: string, data: { actor_id: string; role?: string }) =>
				request<{ added: boolean }>(`/workspaces/${workspaceId}/members`, {
					method: 'POST',
					body: data,
				}),
			updateRole: (workspaceId: string, actorId: string, role: string) =>
				request<MemberResponse>(`/workspaces/${workspaceId}/members/${actorId}`, {
					method: 'PATCH',
					body: { role },
				}),
			remove: (workspaceId: string, actorId: string) =>
				request<{ removed: true }>(`/workspaces/${workspaceId}/members/${actorId}`, {
					method: 'DELETE',
				}),
		},
		deletionPreview: (workspaceId: string) =>
			request<WorkspaceDeletionPreview>(`/workspaces/${workspaceId}/deletion-preview`),
		delete: (workspaceId: string, confirmName: string) =>
			request<{ deleted: true }>(`/workspaces/${workspaceId}/delete`, {
				method: 'POST',
				body: { confirm_name: confirmName },
			}),
		transferOwnership: (workspaceId: string, newOwnerActorId: string) =>
			request<WorkspaceResponse>(`/workspaces/${workspaceId}/transfer-ownership`, {
				method: 'POST',
				body: { new_owner_actor_id: newOwnerActorId },
			}),
	},

	relationships: {
		list: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<RelationshipResponse[]>(`/relationships${qs}`, { workspaceId })
		},
		create: (workspaceId: string, data: CreateRelationshipInput) =>
			request<RelationshipResponse>('/relationships', {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		delete: (id: string, workspaceId: string) =>
			request<{ deleted: boolean }>(`/relationships/${id}`, {
				method: 'DELETE',
				workspaceId,
			}),
		/** Clear the pending flag on a possible-duplicate link so it reads as a normal duplicates link. */
		confirm: (id: string, workspaceId: string) =>
			request<RelationshipResponse>(`/relationships/${id}/confirm`, {
				method: 'POST',
				workspaceId,
			}),
	},

	loops: {
		list: (workspaceId: string) => request<ListLoopsResponse>('/loops', { workspaceId }),
		/** One flow, worked out on its own: the server skips the stats of every other flow. */
		get: (id: string, workspaceId: string, period?: { from: string; to: string }) =>
			request<ListLoopsResponse>(
				`/loops?id=${encodeURIComponent(id)}${
					period
						? `&period_from=${encodeURIComponent(period.from)}&period_to=${encodeURIComponent(period.to)}`
						: ''
				}`,
				{ workspaceId },
			),
		activity: (id: string, workspaceId: string) =>
			request<{ events: EventResponse[] }>(`/loops/${id}/activity`, { workspaceId }),
	},

	data: {
		query: limitedDataQuery,
		nextChange: limitedNextChange,
	},

	triggers: {
		list: (workspaceId: string, opts?: { promptPreview?: boolean }) =>
			request<TriggerResponse[]>(
				opts?.promptPreview ? '/triggers?prompt_preview=true' : '/triggers',
				{ workspaceId },
			),
		get: (id: string, workspaceId: string) =>
			request<TriggerResponse>(`/triggers/${id}`, { workspaceId }),
		/** The models a trigger in this workspace can be set to. */
		models: (workspaceId: string) =>
			request<{ id: string; displayName: string }[]>('/triggers/models', { workspaceId }),
		create: (workspaceId: string, data: CreateTriggerInput) =>
			request<TriggerResponse>('/triggers', { method: 'POST', body: data, workspaceId }),
		update: (id: string, workspaceId: string, data: UpdateTriggerInput) =>
			request<TriggerResponse>(`/triggers/${id}`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		delete: (id: string, workspaceId: string) =>
			request<{ deleted: boolean }>(`/triggers/${id}`, {
				method: 'DELETE',
				workspaceId,
			}),
	},

	/**
	 * Changes an agent asked for on a locked agent, trigger, item or flow, kept until a person approves or
	 * rejects them (bet "Lock items against agent changes").
	 */
	pendingItemChanges: {
		list: (
			workspaceId: string,
			filter: { entityType: PendingItemKind; entityId: string; status?: PendingItemStatus },
		) => {
			const query = new URLSearchParams({
				entity_type: filter.entityType,
				entity_id: filter.entityId,
			})
			if (filter.status) query.set('status', filter.status)
			return request<{ items: PendingItemChange[] }>(`/pending-item-changes?${query}`, {
				workspaceId,
			})
		},
		/** How many are waiting for one kind of item, and which items they are on. */
		count: (workspaceId: string, entityType: PendingItemKind) =>
			request<{ count: number; entity_ids: string[] }>(
				`/pending-item-changes/count?entity_type=${entityType}`,
				{ workspaceId },
			),
		approve: (id: string, workspaceId: string) =>
			request<{ id: string; status: 'approved' }>(`/pending-item-changes/${id}/approve`, {
				method: 'POST',
				workspaceId,
			}),
		reject: (id: string, workspaceId: string) =>
			request<{ id: string; status: 'rejected' }>(`/pending-item-changes/${id}/reject`, {
				method: 'POST',
				workspaceId,
			}),
	},

	/** Custom MCP servers: a workspace's own tool servers, shared with agents through grants. */
	customMcpServers: {
		get: (id: string, workspaceId: string) =>
			request<CustomMcpServerResponse>(`/custom-mcp-servers/${id}`, { workspaceId }),
		create: (workspaceId: string, body: { name: string; server: CustomMcpServerSpec }) =>
			request<CustomMcpServerResponse>('/custom-mcp-servers', {
				method: 'POST',
				body,
				workspaceId,
			}),
		update: (
			id: string,
			workspaceId: string,
			body: { name: string; server: CustomMcpServerSpec },
		) =>
			request<CustomMcpServerResponse>(`/custom-mcp-servers/${id}`, {
				method: 'PUT',
				body,
				workspaceId,
			}),
	},
	dineroReview: {
		log: (workspaceId: string, from: string, to: string) =>
			request<DineroReviewLog>(`/dinero-review?from=${from}&to=${to}`, { workspaceId }),
		reverse: (workspaceId: string, eventId: number) =>
			request<DineroReverseResult>('/dinero-review/reverse', {
				method: 'POST',
				body: { event_id: eventId },
				workspaceId,
			}),
		approve: (workspaceId: string, body: { from: string; to: string; figures_hash: string }) =>
			request<DineroReviewLog>('/dinero-review/approve', {
				method: 'POST',
				body,
				workspaceId,
			}),
		filingHandoff: (workspaceId: string, body: { from: string; to: string }) =>
			request<DineroFilingHandoff>('/dinero-review/filing-handoff', {
				method: 'POST',
				body,
				workspaceId,
			}),
		vatReport: (workspaceId: string, from: string, to: string) =>
			request<DineroVatReport>(`/dinero-review/vat-report?from=${from}&to=${to}`, { workspaceId }),
		vatCheckNote: (workspaceId: string, from: string, to: string) =>
			request<DineroVatCheckNote>(`/dinero-review/vat-check-note?from=${from}&to=${to}`, {
				workspaceId,
			}),
		vatReportCsv: async (workspaceId: string, from: string, to: string): Promise<Blob> => {
			const apiKey = getApiKey()
			const res = await fetch(`${API_BASE}/dinero-review/vat-report/csv?from=${from}&to=${to}`, {
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
				},
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({ error: res.statusText }))
				const message =
					typeof data.error === 'object' ? data.error.message : data.error || res.statusText
				throw new ApiError(res.status, message)
			}
			return res.blob()
		},
	},
	integrations: {
		list: (workspaceId: string) => request<IntegrationResponse[]>('/integrations', { workspaceId }),
		readme: (id: string, workspaceId: string) =>
			request<IntegrationReadme>(`/integrations/${id}/readme`, { workspaceId }),
		chatCapture: (workspaceId: string, body: ChatCaptureInput) =>
			request<ChatCaptureResponse>('/integrations/chat-capture', {
				method: 'POST',
				body,
				workspaceId,
			}),
		createByoApiKey: (workspaceId: string, body: { displayName: string; rawSecret: string }) =>
			request<{ integrationId: string }>('/integrations/byo-apikey', {
				method: 'POST',
				body,
				workspaceId,
			}),
		createByoLogin: (
			workspaceId: string,
			body: { displayName: string; username: string; password: string; email?: string },
		) =>
			request<{ integrationId: string }>('/integrations/byo-login', {
				method: 'POST',
				body,
				workspaceId,
			}),
		updateCredential: (
			id: string,
			workspaceId: string,
			body: {
				displayName?: string
				rawSecret?: string
				username?: string
				password?: string
				email?: string
				/** A key only: the sites its real value may go to. Replaces the list; empty clears it. */
				allowedSites?: string[]
				/** A key only: also swap the key into the URL query or the request body. */
				siteSubstitution?: { query: boolean; body: boolean }
			},
		) =>
			request<{ id: string; renamed: boolean; secretReplaced: boolean }>(
				`/integrations/${id}/update`,
				{ method: 'POST', body, workspaceId },
			),
		auditLog: (id: string, workspaceId: string, beforeId?: string) =>
			request<CredentialAuditLogPage>(
				`/integrations/${id}/audit-log${beforeId ? `?before_id=${beforeId}` : ''}`,
				{ workspaceId },
			),
		getGrants: (id: string, workspaceId: string) =>
			request<IntegrationGrants>(`/integrations/${id}/grants`, { workspaceId }),
		/** Replaces every explicit grant on an integration in one step. */
		replaceGrants: (id: string, workspaceId: string, grants: AgentGrant[]) =>
			request<{ grants: AgentGrant[] }>(`/integrations/${id}/grants`, {
				method: 'PUT',
				body: { grants },
				workspaceId,
			}),
		/** groupLevels left out keeps the groups already saved; null clears them. */
		setGrant: (
			id: string,
			workspaceId: string,
			actorId: string,
			access: AgentGrantAccess,
			groupLevels?: GroupLevels | null,
		) =>
			request<AgentGrant>(`/integrations/${id}/grants/${actorId}`, {
				method: 'PUT',
				body: groupLevels === undefined ? { access } : { access, groupLevels },
				workspaceId,
			}),
		/** Allow the agent whose session asked in a chat to use a saved credential, and restart it. */
		allowFromChat: (
			id: string,
			workspaceId: string,
			sessionId: string,
			scope: 'chat' | 'always' = 'always',
		) =>
			request<{ actorId: string; relaunch: 'stopped' | 'failed' }>(
				`/integrations/${id}/allow-from-chat`,
				{ method: 'POST', body: { sessionId, scope }, workspaceId },
			),
		/** Record that a person pressed Not now on an access card. Grants nothing, restarts nothing. */
		declineFromChat: (id: string, workspaceId: string, sessionId: string) =>
			request<{ actorId: string }>(`/integrations/${id}/decline-from-chat`, {
				method: 'POST',
				body: { sessionId },
				workspaceId,
			}),
		/**
		 * Allow the agent whose session asked in a chat to use a connected integration, and restart it.
		 * `agentId` gives it to another agent instead (a standing level only); that agent is restarted.
		 */
		allowAccess: (
			id: string,
			workspaceId: string,
			sessionId: string,
			level: 'read' | 'draft' | 'read_write',
			scope: 'chat' | 'always' = 'always',
			groups?: GroupLevels,
			agentId?: string,
		) =>
			request<{ actorId: string; changed: boolean; relaunch: 'stopped' | 'failed' }>(
				`/integrations/${id}/allow-access`,
				{
					method: 'POST',
					body: {
						sessionId,
						level,
						scope,
						...(groups && Object.keys(groups).length > 0 ? { groups } : {}),
						...(agentId ? { agentId } : {}),
					},
					workspaceId,
				},
			),
		/** Pick the one agent that owns an integration, or clear it with null. */
		setOwner: (id: string, workspaceId: string, actorId: string | null) =>
			request<{ ownerActorId: string | null }>(`/integrations/${id}/owner`, {
				method: 'PUT',
				body: { actorId },
				workspaceId,
			}),
		removeGrant: (id: string, workspaceId: string, actorId: string) =>
			request<{ actorId: string }>(`/integrations/${id}/grants/${actorId}`, {
				method: 'DELETE',
				workspaceId,
			}),
		removeChatGrant: (id: string, workspaceId: string, grantId: string) =>
			request<{ grantId: string }>(`/integrations/${id}/chat-grants/${grantId}`, {
				method: 'DELETE',
				workspaceId,
			}),
		/** defaultGroupLevels left out keeps the groups already saved; null clears them. */
		setDefaultAccess: (
			id: string,
			workspaceId: string,
			defaultAgentAccess: DefaultAgentAccess,
			defaultGroupLevels?: GroupLevels | null,
		) =>
			request<{ defaultAgentAccess: DefaultAgentAccess; defaultGroupLevels?: GroupLevels | null }>(
				`/integrations/${id}/default-access`,
				{
					method: 'PUT',
					body:
						defaultGroupLevels === undefined
							? { defaultAgentAccess }
							: { defaultAgentAccess, defaultGroupLevels },
					workspaceId,
				},
			),
		undo: (id: string, workspaceId: string) =>
			request<{ id: string; status: 'undone'; sessionEnded: boolean }>(`/integrations/${id}/undo`, {
				method: 'POST',
				workspaceId,
			}),
		remove: (id: string, workspaceId: string) =>
			request<{ id: string; status: 'undone'; sessionEnded: boolean }>(
				`/integrations/${id}/remove`,
				{ method: 'POST', workspaceId },
			),
		relaunch: (id: string, workspaceId: string) =>
			request<{ relaunch: 'stopped' | 'failed' }>(`/integrations/${id}/relaunch`, {
				method: 'POST',
				workspaceId,
			}),
		providers: () => request<ProviderInfo[]>('/integrations/providers'),
		/** The workspace's own sign-in app for a tool: its app id and whether one is saved, never the secret. */
		oauthApp: (workspaceId: string, provider: string) =>
			request<OAuthAppStatus>(`/integrations/${provider}/app`, { workspaceId }),
		saveOAuthApp: (
			workspaceId: string,
			provider: string,
			body: { clientId: string; clientSecret?: string; value?: string },
		) =>
			request<OAuthAppStatus>(`/integrations/${provider}/app`, {
				method: 'PUT',
				body,
				workspaceId,
			}),
		/** Removes the saved app. The server refuses while the tool is still connected. */
		deleteOAuthApp: (workspaceId: string, provider: string) =>
			request<void>(`/integrations/${provider}/app`, { method: 'DELETE', workspaceId }),
		connect: (
			workspaceId: string,
			provider: string,
			body?: {
				api_key?: string
				project_id?: string
				receive_subdomain?: string
				install_new_org?: boolean
				origin?: string
				// Deepdots signs in with these (the connect route stores nothing if they fail).
				email?: string
				password?: string
				// A self-hosted WordPress site signs in with these (nothing is stored if they fail).
				site_url?: string
				username?: string
				application_password?: string
				// iCloud signs in with these (nothing is stored if Apple refuses them).
				apple_id?: string
				app_password?: string
			},
		) =>
			request<{
				install_url?: string
				webhook_url?: string
				integration_id?: string
				// iCloud: which of mail, calendar and contacts accepted the login.
				services?: ICloudServiceChecks
				// Populated by Resend's two-call handshake (Task 2) — the domain-status
				// records the customer must add to their DNS plus the initial pending
				// verification state.
				dns_records?: ResendDnsRecord[]
				verification_status?: 'pending' | 'verified' | 'failed'
			}>(`/integrations/${provider}/connect`, {
				method: 'POST',
				body,
				workspaceId,
				// The response carries the Set-Cookie that binds this browser to the
				// OAuth `state`; without `include` it is dropped and the callback 400s.
				credentials: 'include',
			}),
		/** iCloud has no redirect, so the form says when a person starts. Pairs with the connected event. */
		icloudConnectStarted: (workspaceId: string) =>
			request<void>('/integrations/icloud/connect-started', { method: 'POST', workspaceId }),
		/** "Connect with Maskin" from the Skjald app: approve it for this workspace and get the redirect that carries the one-time code back. */
		skjaldAuthorize: (
			workspaceId: string,
			body: {
				state: string
				redirect_uri: string
				code_challenge: string
				code_challenge_method: 'S256'
			},
		) =>
			request<{ redirect_url: string; workspace_name: string }>('/integrations/skjald/authorize', {
				method: 'POST',
				body,
				workspaceId,
			}),
		resendDnsPrecheck: (workspaceId: string, domain: string) =>
			request<{ existing_mx: string[]; is_subdomain: boolean; warn: boolean }>(
				'/integrations/resend/dns-precheck',
				{ method: 'POST', body: { domain }, workspaceId },
			),
		complete: (id: string, workspaceId: string, secret: string) =>
			request<{ activated: boolean }>(`/integrations/${id}/complete`, {
				method: 'POST',
				body: { secret },
				workspaceId,
			}),
		disconnect: (id: string, workspaceId: string) =>
			request<{ deleted: boolean }>(`/integrations/${id}`, {
				method: 'DELETE',
				workspaceId,
			}),
		disconnectGoogle: (
			workspaceId: string,
			body: { email: string; scope: 'drive' | 'drive-meet' | 'google' },
		) =>
			request<{ disconnected: { id: string; provider: string }[] }>(
				'/integrations/google/disconnect',
				{ method: 'POST', body, workspaceId },
			),
		githubLinkable: (workspaceId: string) =>
			request<LinkableGithubInstallation[]>('/integrations/github/linkable', { workspaceId }),
		githubLink: (workspaceId: string, installationId: string) =>
			request<IntegrationResponse>('/integrations/github/link', {
				method: 'POST',
				body: { installation_id: installationId },
				workspaceId,
			}),
		githubPendingSelection: (workspaceId: string, integrationId: string) =>
			request<GithubPendingSelection>(`/integrations/github/pending-selection/${integrationId}`, {
				workspaceId,
			}),
		githubSelectInstallation: (
			workspaceId: string,
			integrationId: string,
			installationId: string,
		) =>
			request<IntegrationResponse>('/integrations/github/select-installation', {
				method: 'POST',
				body: { integration_id: integrationId, installation_id: installationId },
				workspaceId,
			}),
		slackConversations: (id: string, workspaceId: string, types?: string[]) => {
			const qs = types && types.length > 0 ? `?types=${types.join(',')}` : ''
			return request<SlackConversation[]>(`/integrations/${id}/slack/conversations${qs}`, {
				workspaceId,
			})
		},
		slackUsers: (id: string, workspaceId: string) =>
			request<SlackUser[]>(`/integrations/${id}/slack/users`, { workspaceId }),
		linkedinIdentities: (workspaceId: string) =>
			request<LinkedInIdentitySummary[]>('/integrations/linkedin-unipile/identities', {
				workspaceId,
			}),
		driveWatches: (workspaceId: string) =>
			request<DriveWatch[]>('/integrations/google-drive/watched-folders', { workspaceId }),
		stopDriveWatch: (workspaceId: string, folderId: string) =>
			request<{ ok: true; folderId: string }>(
				`/integrations/google-drive/watched-folders/${encodeURIComponent(folderId)}`,
				{ method: 'DELETE', workspaceId },
			),
	},

	notifications: {
		list: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<NotificationResponse[]>(`/notifications${qs}`, { workspaceId })
		},
		get: (id: string) => request<NotificationResponse>(`/notifications/${id}`),
		update: (id: string, data: UpdateNotificationInput) =>
			request<NotificationResponse>(`/notifications/${id}`, { method: 'PATCH', body: data }),
		respond: (id: string, response: unknown, workspaceId: string) =>
			request<NotificationResponse>(`/notifications/${id}/respond`, {
				method: 'POST',
				body: { response },
				workspaceId,
			}),
		delete: (id: string) =>
			request<{ deleted: boolean }>(`/notifications/${id}`, { method: 'DELETE' }),
	},

	/** The caller's own push preferences — per actor, not per workspace. */
	notificationPreferences: {
		get: () => request<NotificationPreferencesResponse>('/notification-preferences'),
		update: (data: UpdateNotificationPreferencesInput) =>
			request<NotificationPreferencesResponse>('/notification-preferences', {
				method: 'PUT',
				body: data,
			}),
	},

	skills: {
		list: (actorId: string, workspaceId: string) =>
			request<SkillListItem[]>(`/actors/${actorId}/skills`, { workspaceId }),
		get: (actorId: string, skillName: string, workspaceId: string) =>
			request<SkillDetail>(`/actors/${actorId}/skills/${skillName}`, { workspaceId }),
		save: (actorId: string, skillName: string, data: SaveSkillInput, workspaceId: string) =>
			request<SkillDetail>(`/actors/${actorId}/skills/${skillName}`, {
				method: 'PUT',
				body: data,
				workspaceId,
			}),
		delete: (actorId: string, skillName: string, workspaceId: string) =>
			request<{ ok: boolean }>(`/actors/${actorId}/skills/${skillName}`, {
				method: 'DELETE',
				workspaceId,
			}),
	},

	sessions: {
		create: (workspaceId: string, data: CreateSessionInput) =>
			request<SessionResponse>('/sessions', { method: 'POST', body: data, workspaceId }),
		get: (id: string, workspaceId: string) =>
			request<SessionResponse>(`/sessions/${id}`, { workspaceId }),
		list: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<SessionResponse[]>(`/sessions${qs}`, { workspaceId })
		},
		logs: (id: string, workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<SessionLogResponse[]>(`/sessions/${id}/logs${qs}`, { workspaceId })
		},
		input: (id: string, body: SessionInputBody, workspaceId: string) =>
			request<{ ok: true }>(`/sessions/${id}/input`, {
				method: 'POST',
				body,
				workspaceId,
			}),
		continue: (id: string, content: string, workspaceId: string) =>
			request<{ session_id: string }>(`/sessions/${id}/continue`, {
				method: 'POST',
				body: { content },
				workspaceId,
			}),
		/** Opens a session as a chat: makes its conversation the first time, then returns it. */
		chat: (id: string, workspaceId: string) =>
			request<{ conversation_id: string; created: boolean }>(`/sessions/${id}/chat`, {
				method: 'POST',
				workspaceId,
			}),
		stop: (id: string, workspaceId: string) =>
			request<SessionResponse>(`/sessions/${id}/stop`, { method: 'POST', workspaceId }),
		restart: (id: string, workspaceId: string) =>
			request<SessionResponse>(`/sessions/${id}/restart`, { method: 'POST', workspaceId }),
		pause: (id: string, workspaceId: string) =>
			request<SessionResponse>(`/sessions/${id}/pause`, { method: 'POST', workspaceId }),
		resume: (id: string, workspaceId: string) =>
			request<SessionResponse>(`/sessions/${id}/resume`, { method: 'POST', workspaceId }),
		usage: (
			workspaceId: string,
			params: { actor_id: string; from: string; to: string; bucket: 'hour' | 'day' | 'week' },
		) => {
			const qs = new URLSearchParams(params).toString()
			return request<SessionUsageResponse>(`/sessions/usage?${qs}`, { workspaceId })
		},
		stats: (workspaceId: string) => request<SessionStatsRow[]>('/sessions/stats', { workspaceId }),
		active: (workspaceId: string) =>
			request<SessionActiveRow[]>('/sessions/active', { workspaceId }),
	},

	events: {
		history: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<EventResponse[]>(`/events/history${qs}`, { workspaceId })
		},
		/**
		 * Up to `maxEvents` history rows, fetched in pages of the server's maximum
		 * page size. The endpoint rejects `limit` above 100 with a 400, so asking for
		 * 500 in one call (as the chat's Produced pane did) never returned anything.
		 */
		historyUpTo: async (workspaceId: string, params: Record<string, string>, maxEvents: number) => {
			const pageSize = 100
			const all: EventResponse[] = []
			for (let offset = 0; all.length < maxEvents; offset += pageSize) {
				const qs = new URLSearchParams({
					...params,
					limit: String(Math.min(pageSize, maxEvents - all.length)),
					offset: String(offset),
				})
				const page = await request<EventResponse[]>(`/events/history?${qs}`, { workspaceId })
				all.push(...page)
				if (page.length < pageSize) break
			}
			return all
		},
		create: (workspaceId: string, data: CreateCommentInput, idempotencyKey?: string) =>
			request<CreateCommentResponse>('/events', {
				method: 'POST',
				body: data,
				workspaceId,
				headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
			}),
		/** `POST /events/:id/answer-reason`: say why you skipped or held a decision card. */
		answerReason: (workspaceId: string, eventId: number, reason: string) =>
			request<EventResponse>(`/events/${eventId}/answer-reason`, {
				method: 'POST',
				body: { reason },
				workspaceId,
			}),
		/**
		 * `GET /events/export`: the workspace's history as one file of JSON lines, for an auditor.
		 * Owners and admins only. Optional dates are YYYY-MM-DD; whole seals are included.
		 */
		exportHistory: async (workspaceId: string, from?: string, to?: string): Promise<Blob> => {
			const apiKey = getApiKey()
			const query = new URLSearchParams()
			if (from) query.set('from', from)
			if (to) query.set('to', to)
			const qs = query.toString()
			const res = await fetch(`${API_BASE}/events/export${qs ? `?${qs}` : ''}`, {
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
				},
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({ error: res.statusText }))
				const message =
					typeof data.error === 'object' ? data.error.message : data.error || res.statusText
				throw new ApiError(res.status, message)
			}
			return res.blob()
		},
		/** `PATCH /events/:id`: change the text of a comment you wrote. */
		update: (workspaceId: string, eventId: number, content: string) =>
			request<EventResponse>(`/events/${eventId}`, {
				method: 'PATCH',
				body: { content },
				workspaceId,
			}),
	},

	imports: {
		create: async (workspaceId: string, file: File): Promise<ImportResponse> => {
			const apiKey = getApiKey()
			const formData = new FormData()
			formData.append('file', file)
			const res = await fetch(`${API_BASE}/imports`, {
				method: 'POST',
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
				},
				body: formData,
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({ error: res.statusText }))
				const message =
					typeof data.error === 'object' ? data.error.message : data.error || res.statusText
				throw new ApiError(res.status, message)
			}
			return res.json()
		},
		get: (id: string, workspaceId: string) =>
			request<ImportResponse>(`/imports/${id}`, { workspaceId }),
		list: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<ImportListItem[]>(`/imports${qs}`, { workspaceId })
		},
		updateMapping: (id: string, mapping: ImportMappingInput, workspaceId: string) =>
			request<ImportResponse>(`/imports/${id}/mapping`, {
				method: 'PATCH',
				body: { mapping },
				workspaceId,
			}),
		confirm: (id: string, workspaceId: string) =>
			request<ImportResponse>(`/imports/${id}/confirm`, { method: 'POST', workspaceId }),
	},

	/** The Claude connector: the consent page's check, approve and deny, and the person's own connections. */
	oauth: {
		preview: (params: OauthAuthorizeParams) =>
			request<OauthPreviewResponse>(
				`/oauth/authorize/preview?${new URLSearchParams(
					Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]),
				)}`,
			),
		approve: (body: OauthAuthorizeParams & { workspace_id: string }) =>
			request<{ redirect_url: string }>('/oauth/authorize/approve', { method: 'POST', body }),
		deny: (body: OauthAuthorizeParams & { workspace_id?: string }) =>
			request<{ redirect_url: string }>('/oauth/authorize/deny', { method: 'POST', body }),
		listGrants: () => request<OauthGrantRow[]>('/oauth/grants'),
		revokeGrant: (id: string) =>
			request<{ revoked: true }>(`/oauth/grants/${id}`, { method: 'DELETE' }),
	},
	claudeOauth: {
		import: (workspaceId: string, tokens: ClaudeOAuthImportInput) =>
			request<ClaudeOAuthExchangeResponse>('/claude-oauth/import', {
				method: 'POST',
				body: tokens,
				workspaceId,
			}),
		status: (workspaceId: string) =>
			request<ClaudeOAuthStatusResponse>('/claude-oauth/status', { workspaceId }),
		disconnect: (workspaceId: string, slot?: ClaudeOAuthSlot) =>
			request<{ success: boolean }>(
				slot ? `/claude-oauth?slot=${encodeURIComponent(slot)}` : '/claude-oauth',
				{
					method: 'DELETE',
					workspaceId,
				},
			),
		swap: (workspaceId: string) =>
			request<{ success: boolean }>('/claude-oauth/swap', { method: 'POST', workspaceId }),
		promote: (workspaceId: string, slot: ClaudeOAuthSlot) =>
			request<{ success: boolean }>('/claude-oauth/promote', {
				method: 'POST',
				body: { slot },
				workspaceId,
			}),
		rename: (workspaceId: string, slot: ClaudeOAuthSlot, nickname: string) =>
			request<{ success: boolean }>('/claude-oauth/nickname', {
				method: 'PATCH',
				body: { slot, nickname },
				workspaceId,
			}),
	},

	billing: {
		checkout: (workspaceId: string, body: BillingCheckoutInput) =>
			request<BillingCheckoutResponse>('/billing/checkout', {
				method: 'POST',
				body,
				workspaceId,
			}),
		buyCredits: (workspaceId: string, body: BillingBuyCreditsInput) =>
			request<BillingCheckoutResponse>('/billing/credits/checkout', {
				method: 'POST',
				body,
				workspaceId,
			}),
		usage: (workspaceId: string) =>
			request<BillingUsageResponse>('/billing/usage', { workspaceId }),
		/** The same period's spend split by agent (and model, flow); each split adds up to usd_cents_used. */
		usageBreakdown: (workspaceId: string) =>
			request<BillingUsageBreakdownResponse>('/billing/usage/breakdown', { workspaceId }),
		/**
		 * The Stripe customer portal for this workspace's customer. The address is
		 * minted per request, so there is no fixed portal link anywhere in the browser.
		 */
		portal: (workspaceId: string, body: BillingPortalInput) =>
			request<BillingPortalResponse>('/billing/portal', {
				method: 'POST',
				body,
				workspaceId,
			}),
		trial: {
			setup: (workspaceId: string) =>
				request<TrialSetupResponse>('/billing/trial/setup', { method: 'POST', workspaceId }),
			start: (workspaceId: string, setupIntentId: string) =>
				request<TrialStartResponse>('/billing/trial/start', {
					method: 'POST',
					body: { setup_intent_id: setupIntentId },
					workspaceId,
				}),
			// Looks only; nothing is used up until startWithPromo.
			checkPromo: (workspaceId: string, code: string) =>
				request<TrialPromoCheckResponse>('/billing/trial/promo/check', {
					method: 'POST',
					body: { code },
					workspaceId,
				}),
			startWithPromo: (workspaceId: string, code: string) =>
				request<TrialStartResponse>('/billing/trial/start', {
					method: 'POST',
					body: { promo_code: code },
					workspaceId,
				}),
		},
		cancel: (workspaceId: string) =>
			request<{ ok: true }>('/billing/cancel', { method: 'POST', workspaceId }),
		/** A member who cannot change the plan asks the billing owner and the admins to do it. */
		askOwner: (workspaceId: string) =>
			request<{ status: 'asked' | 'already_asked'; notified: number }>('/billing/ask-owner', {
				method: 'POST',
				body: {},
				workspaceId,
			}),
		dailyBudget: (workspaceId: string) =>
			request<DailyBudgetResponse>('/billing/daily-budget', { workspaceId }),
		setDailyBudget: (workspaceId: string, daily_budget: DailyBudget | null) =>
			request<DailyBudgetResponse>('/billing/daily-budget', {
				method: 'PUT',
				body: { daily_budget },
				workspaceId,
			}),
	},

	// The gate's decision records, read only: what the Why page draws.
	gateRecords: {
		list: (
			workspaceId: string,
			params?: { nobodyWatching?: boolean; cursor?: number | null; signal?: AbortSignal },
		) => {
			const qs = new URLSearchParams()
			if (params?.nobodyWatching) qs.set('nobody_watching', 'true')
			if (params?.cursor) qs.set('cursor', String(params.cursor))
			const query = qs.toString()
			return request<GateRecordListResponse>(`/gate-records${query ? `?${query}` : ''}`, {
				workspaceId,
				signal: params?.signal,
			})
		},
		why: (workspaceId: string, entityId: string) =>
			request<GateWhyChain>(`/gate-records/why/${encodeURIComponent(entityId)}`, { workspaceId }),
		replay: (workspaceId: string, eventId: number) =>
			request<GateReplayResult>(`/gate-records/${eventId}/replay`, { workspaceId }),
	},

	// The one autonomy page: the ladder, exception rows and the read-only edit preview.
	mandates: {
		/** The one access page: agents, things, one rung per agent and thing, the floors. */
		grantsPage: (workspaceId: string) =>
			request<GrantsPageResponse>('/mandates/grants-page', { workspaceId }),
		/** The Who may sheet for one thing: its rules with scope, caps and the card's sentence. */
		whoMay: (workspaceId: string, thingId: string) =>
			request<WhoMayResponse>(`/mandates/who-may?thing=${encodeURIComponent(thingId)}`, {
				workspaceId,
			}),
		/** Stop one agent, or every agent when agentId is null. A person only. */
		stop: (workspaceId: string, agentId: string | null) =>
			request<{ stopped: true; already_stopped: boolean; failed: string[] }>('/access/stop', {
				method: 'POST',
				body: { agent_id: agentId },
				workspaceId,
			}),
		/** Resume one agent, or the workspace Stop when agentId is null. Grants were never touched. */
		resume: (workspaceId: string, agentId: string | null) =>
			request<{ resumed: boolean }>('/access/resume', {
				method: 'POST',
				body: { agent_id: agentId },
				workspaceId,
			}),
		/** The switches of the new protections, each with its last-30-day would-have-stopped count. */
		protections: (workspaceId: string) =>
			request<AccessProtectionsResponse>('/access/protections', { workspaceId }),
		setProtection: (workspaceId: string, body: { protection: string; mode: 'shadow' | 'on' }) =>
			request<{ ok: true }>('/access/protections', { method: 'PUT', body, workspaceId }),
		turnAllProtectionsOn: (workspaceId: string) =>
			request<{ ok: true; turned_on: number }>('/access/protections/turn-all-on', {
				method: 'POST',
				body: {},
				workspaceId,
			}),
		/** The actions waiting in their window, then those settled in the last 7 days. */
		heldActions: (workspaceId: string) =>
			request<{ held_sends: HeldActionRow[] }>('/held-sends', { workspaceId }),
		/** What one agent did today against its caps, and what waits to go out. Any member. */
		activityToday: (workspaceId: string, agentId: string) =>
			request<ActivityTodayView>(`/access/agents/${encodeURIComponent(agentId)}/activity-today`, {
				workspaceId,
			}),
		/** Pick the limits of one agent. A field left out stays, null puts it back to the default. */
		setAgentLimits: (workspaceId: string, agentId: string, body: AgentLimitsBody) =>
			request<ActivityTodayView>(`/access/agents/${encodeURIComponent(agentId)}/limits`, {
				method: 'PUT',
				body,
				workspaceId,
			}),
		/** Cancel an action that is still waiting. A person only. */
		cancelHeldAction: (workspaceId: string, id: string) =>
			request<unknown>(`/held-sends/${encodeURIComponent(id)}/cancel`, {
				method: 'POST',
				body: {},
				workspaceId,
			}),
		/** Mark a sent action wrong: its rule drops to Ask. A person only. */
		markHeldActionWrong: (workspaceId: string, id: string) =>
			request<unknown>(`/held-sends/${encodeURIComponent(id)}/not-gone`, {
				method: 'POST',
				body: {},
				workspaceId,
			}),
		/** A person approves the changed tool definitions of one tool server. Never changes a rung. */
		approveToolChanges: (workspaceId: string, integrationId: string) =>
			request<{ cleared: string[] }>(`/mandates/tools/${integrationId}/approve-changes`, {
				method: 'POST',
				workspaceId,
			}),
		/** A person trusts a tool server as it is now. Stores each tool's pin. */
		trustToolServer: (workspaceId: string, integrationId: string) =>
			request<{ ok: true }>(`/mandates/tools/${integrationId}/trust`, {
				method: 'POST',
				workspaceId,
			}),
		/** Flags the changed or new tools of a tool server (the whole server when it runs in the container). */
		flagToolServer: (workspaceId: string, integrationId: string) =>
			request<{ flagged: string[] }>(`/mandates/tools/${integrationId}/flag`, {
				method: 'POST',
				body: {},
				workspaceId,
			}),
		/** Lifts every flag on a tool server. A person only. */
		liftToolFlag: (workspaceId: string, integrationId: string) =>
			request<{ lifted: string[] }>(`/mandates/tools/${integrationId}/lift-flag`, {
				method: 'POST',
				body: {},
				workspaceId,
			}),
		overview: (workspaceId: string) =>
			request<MandatesOverviewResponse>('/mandates/overview', { workspaceId }),
		saveRow: (workspaceId: string, body: MandateRowBody) =>
			request<{ id: string }>('/mandates/rows', { method: 'POST', body, workspaceId }),
		revokeRow: (workspaceId: string, id: string) =>
			request<{ ok: true }>(`/mandates/rows/${encodeURIComponent(id)}`, {
				method: 'DELETE',
				workspaceId,
			}),
		replayPreview: (workspaceId: string, body: MandateRowBody) =>
			request<MandateReplayPreview>('/mandates/replay-preview', {
				method: 'POST',
				body,
				workspaceId,
			}),
		/** The owner's one tap on a rehearsed run. Owner or admin only; never sends anything. */
		rehearsalVerdict: (workspaceId: string, body: MandateRehearsalVerdictBody) =>
			request<{ case_id: string }>('/rehearsal/verdict', {
				method: 'POST',
				body,
				workspaceId,
			}),
	},

	marketplaceLoops: {
		list: (params?: { type?: string; use_case?: string; q?: string }) => {
			const qs = params
				? `?${new URLSearchParams(
						Object.entries(params).filter(([, v]) => v !== undefined) as [string, string][],
					)}`
				: ''
			return request<MarketplaceLoopsListResponse>(`/marketplace/loops${qs}`)
		},
		get: (id: string) => request<MarketplaceLoopDetailResponse>(`/marketplace/loops/${id}`),
	},

	marketplaceItems: {
		install: (itemId: string, workspaceId: string) =>
			request<MarketplaceItemInstallResponse>(
				`/marketplace/items/${encodeURIComponent(itemId)}/install`,
				{
					method: 'POST',
					body: { workspaceId },
					workspaceId,
				},
			),
		installed: (workspaceId: string) =>
			request<MarketplaceItemsInstalledResponse>(
				`/marketplace/items/installed?workspaceId=${encodeURIComponent(workspaceId)}`,
				{ workspaceId },
			),
		uninstall: (itemId: string, workspaceId: string, keepProvisionedItems: boolean) =>
			request<{ deleted: boolean }>(`/marketplace/items/${encodeURIComponent(itemId)}/uninstall`, {
				method: 'DELETE',
				body: { workspaceId, keepProvisionedItems },
				workspaceId,
			}),
	},

	installedLoops: {
		list: (workspaceId: string) =>
			request<InstalledLoopsListResponse>(
				`/installed-loops?workspaceId=${encodeURIComponent(workspaceId)}`,
				{ workspaceId },
			),
		install: (workspaceId: string, loopId: string, source?: InstallSource) =>
			request<InstalledLoopInstallResponse>('/installed-loops', {
				method: 'POST',
				body: { loopId, workspaceId, ...(source ? { source } : {}) },
				workspaceId,
			}),
		fork: (workspaceId: string, installedLoopId: string) =>
			request<InstalledLoopForkResponse>(`/installed-loops/${installedLoopId}/fork`, {
				method: 'POST',
				workspaceId,
			}),
		uninstall: (workspaceId: string, installedLoopId: string, keepProvisionedItems: boolean) =>
			request<{ deleted: boolean }>(`/installed-loops/${installedLoopId}`, {
				method: 'DELETE',
				body: { keepProvisionedItems },
				workspaceId,
			}),
	},

	receiptIntake: {
		get: (workspaceId: string, loopId: string) =>
			request<ReceiptIntakeStatus>(`/receipt-intake/${loopId}`, { workspaceId }),
		updateEmail: (
			workspaceId: string,
			loopId: string,
			body: { enabled?: boolean; allowed_senders?: string[]; new_address?: boolean },
		) =>
			request<ReceiptIntakeStatus>(`/receipt-intake/${loopId}/email`, {
				method: 'PUT',
				body,
				workspaceId,
			}),
		createKey: (workspaceId: string, loopId: string) =>
			request<{ id: string; key: string; last4: string }>(`/receipt-intake/${loopId}/keys`, {
				method: 'POST',
				workspaceId,
			}),
		revokeKey: (workspaceId: string, loopId: string, keyId: string) =>
			request<ReceiptIntakeStatus>(`/receipt-intake/${loopId}/keys/${keyId}`, {
				method: 'DELETE',
				workspaceId,
			}),
	},

	briefing: {
		get: (workspaceId: string) => request<BriefingResponse>('/briefing', { workspaceId }),
		/** POST because it generates — one model call, only when asked for. */
		spoken: (workspaceId: string) =>
			request<SpokenBriefResponse>('/briefing/spoken', { method: 'POST', workspaceId }),
	},

	subscriptions: {
		subscribe: (workspaceId: string, entityType: string, entityId: string) =>
			request<{ subscribed: true }>('/subscriptions', {
				method: 'POST',
				body: { entity_type: entityType, entity_id: entityId },
				workspaceId,
			}),
		unsubscribe: (workspaceId: string, entityType: string, entityId: string) =>
			request<{ unsubscribed: true }>('/subscriptions', {
				method: 'DELETE',
				body: { entity_type: entityType, entity_id: entityId },
				workspaceId,
			}),
		subscribers: (workspaceId: string, entityType: string, entityId: string) => {
			const qs = new URLSearchParams({ entity_type: entityType, entity_id: entityId }).toString()
			return request<SubscribersResponse>(`/subscriptions/subscribers?${qs}`, { workspaceId })
		},
		markRead: (workspaceId: string, entityType: string, entityId: string, lastEventId: number) =>
			request<{ updated: true }>('/subscriptions/read', {
				method: 'POST',
				body: { entity_type: entityType, entity_id: entityId, last_event_id: lastEventId },
				workspaceId,
			}),
		markUnread: (workspaceId: string, entityType: string, entityId: string) =>
			request<{ updated: true }>('/subscriptions/unread', {
				method: 'POST',
				body: { entity_type: entityType, entity_id: entityId },
				workspaceId,
			}),
		unread: (workspaceId: string, entityType?: string, includeRecentlyRead?: boolean) => {
			const params = new URLSearchParams()
			if (entityType) params.set('entity_type', entityType)
			if (includeRecentlyRead) params.set('include_recently_read', 'true')
			const qs = params.toString()
			return request<UnreadResponse>(qs ? `/subscriptions/unread?${qs}` : '/subscriptions/unread', {
				workspaceId,
			})
		},
	},

	desktop: {
		// Idempotent: starts the workspace desktop if needed (slow the first time) and
		// returns a one-time ticket for the stream WebSocket plus the VNC password.
		// Every agent has its own computer: say whose.
		connect: (workspaceId: string, agentId: string) =>
			request<DesktopConnectResponse>(`/desktop/connect?agent_id=${encodeURIComponent(agentId)}`, {
				method: 'POST',
				workspaceId,
			}),
		remove: (workspaceId: string, agentId: string) =>
			request<{ removed: boolean }>(`/desktop?agent_id=${encodeURIComponent(agentId)}`, {
				method: 'DELETE',
				workspaceId,
			}),
		// Which agents have a computer and whether it is asleep. Never wakes one.
		list: (workspaceId: string) =>
			request<{ desktops: Array<{ agent_id: string; status: 'running' | 'suspended' }> }>(
				'/desktop',
				{ workspaceId },
			),
		// "Teach a task": hands a recorded demonstration to the chosen agent, which
		// writes a draft skill from it.
		teach: (workspaceId: string, body: TeachRequest) =>
			request<TeachResponse>('/desktop/teach', { method: 'POST', body, workspaceId }),
		// The recording is an input; the page deletes it once the agent's session ends.
		deleteTeaching: (workspaceId: string, recordingId: string, agentId: string) =>
			request<{ deleted: number }>(
				`/desktop/teach/${recordingId}?agent_id=${encodeURIComponent(agentId)}`,
				{ method: 'DELETE', workspaceId },
			),
	},

	forYou: {
		list: (workspaceId: string) => request<ForYouResponse>('/for-you', { workspaceId }),
		// Dismiss is its own record, separate from the read position: opening a page does not
		// retire a card, this does. Curated cards go by notification id, decision cards by the
		// comment that raised them.
		dismiss: (workspaceId: string, body: ForYouDismissBody) =>
			request<{ ok: true }>('/for-you/dismissals', { method: 'POST', body, workspaceId }),
		undismiss: (workspaceId: string, body: ForYouDismissBody) =>
			request<{ ok: true }>('/for-you/dismissals/undo', { method: 'POST', body, workspaceId }),
	},

	webPush: {
		// Per-actor, not per-workspace — no workspaceId. `public_key` is the VAPID application
		// server key (public by design); `enabled` is false when the server has no VAPID keys.
		config: () => request<{ enabled: boolean; public_key: string | null }>('/web-push/config'),
		subscribe: (body: {
			endpoint: string
			keys: { p256dh: string; auth: string }
			user_agent?: string
		}) => request<{ id: string }>('/web-push/subscriptions', { method: 'POST', body }),
		unsubscribe: (id: string) =>
			request<{ deleted: boolean }>(`/web-push/subscriptions/${id}`, { method: 'DELETE' }),
	},

	featureFlags: {
		// Per-actor, not per-workspace — no workspaceId. The backend resolves the
		// booleans; the tester actor id list never reaches the browser.
		get: () => request<{ flags: Record<string, boolean> }>('/feature-flags'),
	},

	transcriptions: {
		// Chat dictation: base64 WAV in, text out. Billed to the operator account,
		// so the workspace header is required (a read-only viewer is refused).
		create: (workspaceId: string, body: { audio: string; language?: string }) =>
			request<{ text: string }>('/transcriptions', {
				method: 'POST',
				body,
				workspaceId,
				// The route says which upstream failed (busy, account or key, timeout).
				keepServerErrorMessage: true,
			}),
	},

	voiceSessions: {
		// Reserves the caller's live-call slot for the caller-agent pair. No vendor
		// credential comes back: the connection to the vendor is made by the
		// server when the offer below is posted.
		create: (workspaceId: string, body: { agent_actor_id: string; conversation_id?: string }) =>
			request<{ voice_session_id: string }>('/voice-sessions', {
				method: 'POST',
				body,
				workspaceId,
			}),
		// Hands the browser's WebRTC offer to the server, which connects it to the
		// vendor and attaches its own tool connection. tools_available is false when
		// that attach failed; the call still runs, and the agent says tools are down.
		offer: (
			workspaceId: string,
			voiceSessionId: string,
			sdp: string,
			noiseReduction?: 'near_field' | 'far_field',
		) =>
			request<{ sdp: string; tools_available: boolean; persist_transcripts: boolean }>(
				`/voice-sessions/${voiceSessionId}/offer`,
				{
					method: 'POST',
					body: { sdp, ...(noiseReduction ? { noise_reduction: noiseReduction } : {}) },
					workspaceId,
				},
			),
		// Ends the call server-side: row status, ended_at, cost, voice_session_ended.
		// Idempotent, so a double hangup (End button then dialog close) is harmless.
		// Audio seconds are what this client measured; the server clamps them to
		// the call length.
		hangup: (
			workspaceId: string,
			voiceSessionId: string,
			body: {
				reason: 'user_hangup' | 'network_error'
				input_audio_seconds?: number
				output_audio_seconds?: number
			},
		) =>
			request<{
				voice_session_id: string
				status: string
				ended_reason: string | null
				ended_at: string | null
				duration_ms: number
				total_cost_usd: number | null
				conversation_id: string | null
			}>(`/voice-sessions/${voiceSessionId}/hangup`, { method: 'POST', body, workspaceId }),
	},

	userDisplaySettings: {
		list: (workspaceId: string) =>
			request<UserDisplaySettingsListResponse>('/user-display-settings', { workspaceId }),
		get: (workspaceId: string, objectType: string) =>
			request<UserDisplaySettingsResponse>(
				`/user-display-settings/${encodeURIComponent(objectType)}`,
				{ workspaceId },
			),
		upsert: (workspaceId: string, objectType: string, settings: DisplaySettingsBody) =>
			request<UserDisplaySettingsResponse>(
				`/user-display-settings/${encodeURIComponent(objectType)}`,
				{ method: 'PUT', body: { settings }, workspaceId },
			),
	},

	extensions: {
		list: (workspaceId: string) => request<ExtensionResponse[]>('/extensions', { workspaceId }),
		get: (workspaceId: string, id: string) =>
			request<ExtensionResponse>(`/extensions/${id}`, { workspaceId }),
		create: (workspaceId: string, data: CreateExtensionInput) =>
			request<ExtensionResponse>('/extensions', { method: 'POST', body: data, workspaceId }),
		update: (workspaceId: string, id: string, data: UpdateExtensionInput) =>
			request<ExtensionResponse>(`/extensions/${id}`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		recipes: (workspaceId: string) =>
			request<VendorRecipe[]>('/extensions/recipes', { workspaceId }),
		probeMcp: (workspaceId: string, data: { server_url: string; api_key?: string }) =>
			request<ExtensionMcpProbeResult>('/extensions/mcp/probe', {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		generateSecret: (workspaceId: string) =>
			request<{ secret: string }>('/extensions/generate-secret', { method: 'POST', workspaceId }),
		regenerateToken: (workspaceId: string, id: string) =>
			request<ExtensionResponse>(`/extensions/${id}/regenerate-token`, {
				method: 'POST',
				workspaceId,
			}),
		deliveries: (workspaceId: string, id: string) =>
			request<ExtensionDeliveries>(`/extensions/${id}/deliveries`, { workspaceId }),
		sample: (
			workspaceId: string,
			id: string,
			data: { payload: string; webhook_config?: ExtensionWebhookConfig },
		) =>
			request<ExtensionSampleResult>(`/extensions/${id}/sample`, {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		setAgentGrant: (
			workspaceId: string,
			id: string,
			agentId: string,
			tools?: Record<string, ExtensionToolEffect>,
		) =>
			request<ExtensionGrants>(`/extensions/${id}/grants/${agentId}`, {
				method: 'PUT',
				body: tools ? { tools } : {},
				workspaceId,
			}),
		revokeAgentGrant: (workspaceId: string, id: string, agentId: string) =>
			request<ExtensionGrants>(`/extensions/${id}/grants/${agentId}`, {
				method: 'DELETE',
				workspaceId,
			}),
		attempted: (workspaceId: string, id: string) =>
			request<ExtensionAttempted>(`/extensions/${id}/attempted`, { workspaceId }),
	},

	workspaceSkills: {
		list: (workspaceId: string) =>
			request<WorkspaceSkillListItem[]>(`/workspaces/${workspaceId}/skills`, { workspaceId }),
		get: (workspaceId: string, name: string) =>
			request<WorkspaceSkillDetail>(`/workspaces/${workspaceId}/skills/${name}`, { workspaceId }),
		create: (workspaceId: string, data: CreateWorkspaceSkillInput) =>
			request<WorkspaceSkillDetail>(`/workspaces/${workspaceId}/skills`, {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		update: (workspaceId: string, name: string, data: UpdateWorkspaceSkillInput) =>
			request<WorkspaceSkillDetail>(`/workspaces/${workspaceId}/skills/${name}`, {
				method: 'PUT',
				body: data,
				workspaceId,
			}),
		delete: (workspaceId: string, name: string) =>
			request<{ deleted: boolean }>(`/workspaces/${workspaceId}/skills/${name}`, {
				method: 'DELETE',
				workspaceId,
			}),
		upload: async (
			workspaceId: string,
			file: File,
			opts?: { skillId?: string },
		): Promise<WorkspaceSkillUploadResult> => {
			const apiKey = getApiKey()
			const formData = new FormData()
			formData.append('file', file)
			const qs = opts?.skillId ? `?skillId=${encodeURIComponent(opts.skillId)}` : ''
			const res = await fetch(`${API_BASE}/workspaces/${workspaceId}/skills/upload${qs}`, {
				method: 'POST',
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
				},
				body: formData,
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({ error: res.statusText }))
				const message =
					typeof data.error === 'object' ? data.error.message : data.error || res.statusText
				throw new ApiError(res.status, message)
			}
			return res.json()
		},
		listFiles: (workspaceId: string, skillId: string) =>
			request<WorkspaceSkillFileEntry[]>(`/workspaces/${workspaceId}/skills/${skillId}/files`, {
				workspaceId,
			}),
		download: async (
			workspaceId: string,
			skillId: string,
		): Promise<{ blob: Blob; filename: string }> => {
			const apiKey = getApiKey()
			const res = await fetch(`${API_BASE}/workspaces/${workspaceId}/skills/${skillId}/download`, {
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
				},
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({ error: res.statusText }))
				const message =
					typeof data.error === 'object' ? data.error.message : data.error || res.statusText
				throw new ApiError(res.status, message)
			}
			const disposition = res.headers.get('content-disposition') ?? ''
			// Prefer the RFC 5987 filename* parameter (UTF-8) over the ASCII fallback
			// so non-ASCII skill names round-trip cleanly.
			const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1]
			const ascii = /filename="([^"]+)"/.exec(disposition)?.[1]
			const filename = (utf8 ? decodeURIComponent(utf8) : ascii) ?? `${skillId}.zip`
			return { blob: await res.blob(), filename }
		},
		listForActor: (actorId: string) =>
			request<AttachedWorkspaceSkill[]>(`/actors/${actorId}/workspace-skills`),
		attach: (actorId: string, workspaceSkillId: string) =>
			request<AttachedWorkspaceSkill>(`/actors/${actorId}/workspace-skills`, {
				method: 'POST',
				body: { workspaceSkillId },
			}),
		detach: (actorId: string, workspaceSkillId: string) =>
			request<{ deleted: boolean }>(`/actors/${actorId}/workspace-skills/${workspaceSkillId}`, {
				method: 'DELETE',
			}),
	},

	conversations: {
		list: (workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<ConversationListResponse>(`/conversations${qs}`, { workspaceId })
		},
		get: (id: string, workspaceId: string) =>
			request<ConversationDetailResponse>(`/conversations/${id}`, { workspaceId }),
		create: (workspaceId: string, data: CreateConversationInput, opts?: { keepalive?: boolean }) =>
			request<ConversationDetailResponse>('/conversations', {
				method: 'POST',
				body: data,
				workspaceId,
				...opts,
			}),
		update: (id: string, workspaceId: string, data: UpdateConversationInput) =>
			request<ConversationDetailResponse>(`/conversations/${id}`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		/** Deletes a chat for everyone (soft: an admin can restore it for 30 days). Creator or admin only. */
		remove: (id: string, workspaceId: string) =>
			request<void>(`/conversations/${id}`, { method: 'DELETE', workspaceId }),
		addParticipants: (id: string, workspaceId: string, actorIds: string[]) =>
			request<ConversationParticipantResponse[]>(`/conversations/${id}/participants`, {
				method: 'POST',
				body: { actor_ids: actorIds },
				workspaceId,
			}),
		removeParticipant: (id: string, actorId: string, workspaceId: string) =>
			request<void>(`/conversations/${id}/participants/${actorId}`, {
				method: 'DELETE',
				workspaceId,
			}),
		messages: (id: string, workspaceId: string, params?: Record<string, string>) => {
			const qs = params ? `?${new URLSearchParams(params)}` : ''
			return request<MessagesListResponse>(`/conversations/${id}/messages${qs}`, { workspaceId })
		},
		postMessage: (
			id: string,
			workspaceId: string,
			data: PostMessageInput,
			opts?: { keepalive?: boolean },
		) =>
			request<MessageResponse>(`/conversations/${id}/messages`, {
				method: 'POST',
				body: data,
				workspaceId,
				...opts,
			}),
		editMessage: (id: string, workspaceId: string, messageId: number, data: EditMessageInput) =>
			request<MessageResponse>(`/conversations/${id}/messages/${messageId}`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		// agentId scopes the retry to one agent ("Redo this response"); omitted,
		// every participant re-evaluates ("Ask agents to respond again").
		retryMessage: (id: string, workspaceId: string, messageId: number, agentId?: string) =>
			request<{ retried: boolean }>(
				`/conversations/${id}/messages/${messageId}/retry${agentId ? `?agent_id=${agentId}` : ''}`,
				{
					method: 'POST',
					workspaceId,
				},
			),
		// Answers a question card without posting a message: the answer is saved on the card and the
		// agent is told. 409 when the card was answered already.
		answerQuestionCard: (
			id: string,
			workspaceId: string,
			messageId: number,
			answers: MessageQuestionAnswer['answers'],
		) =>
			request<{ question_answered: MessageQuestionAnswered; delivered: boolean }>(
				`/conversations/${id}/messages/${messageId}/answer`,
				{ method: 'POST', body: { answers }, workspaceId },
			),
		// Idempotent: reacting with an emoji you already used changes nothing.
		reactToMessage: (id: string, workspaceId: string, messageId: number, emoji: string) =>
			request<void>(`/conversations/${id}/messages/${messageId}/reactions`, {
				method: 'PUT',
				body: { emoji },
				workspaceId,
			}),
		unreactToMessage: (id: string, workspaceId: string, messageId: number, emoji: string) =>
			request<void>(
				`/conversations/${id}/messages/${messageId}/reactions?emoji=${encodeURIComponent(emoji)}`,
				{ method: 'DELETE', workspaceId },
			),
		// The sender takes a saved page preview off their message (`removed`) or puts it back
		// (`ready`). Only the sender may; everyone then sees the address as a chip.
		setLinkPreviewStatus: (
			id: string,
			workspaceId: string,
			messageId: number,
			url: string,
			status: 'removed' | 'ready',
		) =>
			request<void>(`/conversations/${id}/messages/${messageId}/link-previews`, {
				method: 'PATCH',
				body: { url, status },
				workspaceId,
			}),
		updateMe: (id: string, workspaceId: string, data: UpdateConversationParticipantStateInput) =>
			request<ConversationParticipantStateResponse>(`/conversations/${id}/me`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		// Threads the caller started or replied in, across their conversations.
		// With conversationId: every thread of that one chat, not only the caller's own.
		replyThreads: (workspaceId: string, params?: { limit?: number; conversationId?: string }) => {
			const search = new URLSearchParams()
			if (params?.limit) search.set('limit', String(params.limit))
			if (params?.conversationId) search.set('conversation_id', params.conversationId)
			const qs = search.size > 0 ? `?${search.toString()}` : ''
			return request<ReplyThreadListResponse>(`/conversations/threads${qs}`, { workspaceId })
		},
		markThreadRead: (id: string, workspaceId: string, rootId: number, lastReadMessageId: number) =>
			request<{ last_read_message_id: number }>(
				`/conversations/${id}/messages/${rootId}/thread/read`,
				{
					method: 'PUT',
					body: { last_read_message_id: lastReadMessageId },
					workspaceId,
				},
			),
	},

	files: {
		list: (
			workspaceId: string,
			params?: {
				q?: string
				ids?: string[]
				kind?: 'briefing'
				/** Narrow to files carrying these tags; `tags_match` picks all (default) or any. */
				tags?: string[]
				tags_match?: FileTagMatch
				limit?: number
				offset?: number
			},
		) => {
			if (!params) return request<FileListItem[]>('/files', { workspaceId })
			const { ids, tags, ...rest } = params
			const searchParams = new URLSearchParams(
				Object.entries(rest).reduce<Record<string, string>>((acc, [k, v]) => {
					if (v !== undefined && v !== '') acc[k] = String(v)
					return acc
				}, {}),
			)
			if (ids?.length) searchParams.set('ids', ids.join(','))
			if (tags?.length) searchParams.set('tags', tags.join(','))
			const qs = searchParams.size > 0 ? `?${searchParams}` : ''
			return request<FileListItem[]>(`/files${qs}`, { workspaceId })
		},
		/** Every tag in use in the workspace with how many files carry it, most-used first. */
		tags: (workspaceId: string) => request<FileTagCount[]>('/files/tags', { workspaceId }),
		/** Renames a tag on every file in the workspace. Fails if the new name is already a tag. */
		renameTag: (workspaceId: string, data: { from: string; to: string }) =>
			request<FileTagChangeResult>('/files/tags/rename', {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		/** Folds one tag into another on every file in the workspace. */
		mergeTags: (workspaceId: string, data: { from: string; into: string }) =>
			request<FileTagChangeResult>('/files/tags/merge', {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		/** Signs a PDF with a drawn signature and saves the signed copy next to it. Never changes the original. */
		sign: (workspaceId: string, id: string, signaturePng: string) =>
			request<SignedFile>(`/files/${id}/sign`, {
				method: 'POST',
				body: { signature_png: signaturePng },
				workspaceId,
				keepServerErrorMessage: true,
			}),
		get: (workspaceId: string, id: string) => request<FileDetail>(`/files/${id}`, { workspaceId }),
		/** The stored bytes of a file, streamed from the API. Used when `get` left the content out. */
		raw: async (workspaceId: string, id: string, signal?: AbortSignal): Promise<ArrayBuffer> => {
			const apiKey = getApiKey()
			const res = await fetch(`${API_BASE}/files/${id}/raw`, {
				headers: {
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
					'X-Workspace-Id': workspaceId,
					'X-Client-Source': 'ui',
				},
				...(signal ? { signal } : {}),
			})
			if (!res.ok) throw new ApiError(res.status, res.statusText)
			return res.arrayBuffer()
		},
		create: (workspaceId: string, data: CreateFileInput) =>
			request<FileDetail>('/files', { method: 'POST', body: data, workspaceId }),
		createWithProgress: (
			workspaceId: string,
			data: CreateFileInput,
			opts?: { onProgress?: (progress: number) => void; signal?: AbortSignal },
		) => uploadFileWithProgress(workspaceId, data, opts),
		startUpload: (
			workspaceId: string,
			data: { name: string; mime_type: string; size_bytes: number; description?: string | null },
		) => request<FileUploadSession>('/files/uploads', { method: 'POST', body: data, workspaceId }),
		completeUpload: (
			workspaceId: string,
			uploadId: string,
			parts: { part_number: number; etag: string }[],
		) =>
			request<FileDetail>(`/files/uploads/${uploadId}/complete`, {
				method: 'POST',
				body: { parts },
				workspaceId,
			}),
		abortUpload: (workspaceId: string, uploadId: string) =>
			request<{ aborted: boolean }>(`/files/uploads/${uploadId}`, {
				method: 'DELETE',
				workspaceId,
			}),
		update: (workspaceId: string, id: string, data: UpdateFileInput) =>
			request<FileDetail>(`/files/${id}`, { method: 'PATCH', body: data, workspaceId }),
		delete: (workspaceId: string, id: string) =>
			request<{ deleted: boolean }>(`/files/${id}`, { method: 'DELETE', workspaceId }),
	},

	fileProposals: {
		listOpen: (workspaceId: string, fileId: string) =>
			request<{ proposals: FileProposalDto[] }>(`/files/${fileId}/proposals?status=open`, {
				workspaceId,
			}),
		accept: (
			workspaceId: string,
			fileId: string,
			proposalId: string,
			changeId: string,
			appliedText?: string,
		) =>
			request<unknown>(`/files/${fileId}/proposals/${proposalId}/changes/${changeId}/accept`, {
				method: 'POST',
				body: appliedText === undefined ? {} : { applied_text: appliedText },
				workspaceId,
			}),
		reject: (workspaceId: string, fileId: string, proposalId: string, changeId: string) =>
			request<unknown>(`/files/${fileId}/proposals/${proposalId}/changes/${changeId}/reject`, {
				method: 'POST',
				workspaceId,
			}),
		// All or nothing on the server: a stale change refuses the whole accept with a 409.
		acceptAll: (workspaceId: string, fileId: string, proposalId: string, changeIds: string[]) =>
			request<unknown>(`/files/${fileId}/proposals/${proposalId}/changes/accept`, {
				method: 'POST',
				body: { change_ids: changeIds },
				workspaceId,
			}),
		rejectAll: (workspaceId: string, fileId: string, proposalId: string, changeIds: string[]) =>
			request<unknown>(`/files/${fileId}/proposals/${proposalId}/changes/reject`, {
				method: 'POST',
				body: { change_ids: changeIds },
				workspaceId,
			}),
	},

	fileComments: {
		list: (workspaceId: string, fileId: string, params?: { roundId?: string }) => {
			const qs = params?.roundId ? `?roundId=${encodeURIComponent(params.roundId)}` : ''
			return request<FileCommentDto[]>(`/files/${fileId}/comments${qs}`, { workspaceId })
		},
		create: (workspaceId: string, fileId: string, data: CreateFileCommentInput) =>
			request<FileCommentDto>(`/files/${fileId}/comments`, {
				method: 'POST',
				body: data,
				workspaceId,
			}),
		update: (
			workspaceId: string,
			fileId: string,
			commentId: string,
			data: UpdateFileCommentInput,
		) =>
			request<FileCommentDto>(`/files/${fileId}/comments/${commentId}`, {
				method: 'PATCH',
				body: data,
				workspaceId,
			}),
		// The flow and chat a round can go to besides the items the file is attached to.
		receivers: (workspaceId: string, fileId: string) =>
			request<{ receivers: FileRoundReceiver[] }>(`/files/${fileId}/comments/receivers`, {
				workspaceId,
			}),
		sendRound: (workspaceId: string, fileId: string, data: SendRoundInput) =>
			request<SendRoundResponse>(`/files/${fileId}/comments/rounds`, {
				method: 'POST',
				body: data,
				workspaceId,
			}),
	},
	// Reversible deletes: the Trash view lists deleted rows and restores them inside the
	// 30 day window. Restore is a writer action.
	trash: {
		list: (workspaceId: string) => request<TrashListResponse>('/trash', { workspaceId }),
		restore: (workspaceId: string, id: string) =>
			request<{ restored: boolean; kind: TrashRow['kind']; entityId: string }>(
				`/trash/${id}/restore`,
				{ method: 'POST', workspaceId },
			),
	},
}

/** One deleted row in the Trash view, without its full body. */
export interface TrashRow {
	id: string
	kind: 'object' | 'file' | 'trigger' | 'relationship' | 'workspace_skill'
	/** Human label: Flow, Item, File, Trigger, Link, Skill. */
	kindLabel: string
	entityId: string
	title: string
	subtitle: string | null
	deletedAt: string
	purgeAt: string
	deletedBy: { id: string; name: string } | null
}

export interface TrashListResponse {
	rows: TrashRow[]
	total: number
	trash_retention_days: number
}

/**
 * A slot id — a position in the workspace's Claude failover chain. The first
 * two keep their historical names (`primary`, `backup`); the rest are
 * `slot_3` … `slot_10`. Iterate `ClaudeOAuthStatusResponse.chain` rather than
 * assuming which ids exist.
 */
export type ClaudeOAuthSlot = string

export interface ClaudeOAuthSlotInfo {
	slot: ClaudeOAuthSlot
	/** Position in the failover chain — 0 is the one sessions try first. */
	position: number
	subscription_type?: string
	expires_at: number
	fingerprint?: string
	nickname?: string
	/** When this subscription was last rejected, and the classified reason. */
	failure_at?: number
	failure_reason?: string
}

export interface ClaudeOAuthExchangeResponse {
	success: boolean
	slot?: ClaudeOAuthSlot
	subscription_type?: string
	expires_at: number
	nickname?: string
}

export interface ClaudeOAuthStatusResponse {
	connected: boolean
	subscription_type?: string
	expires_at?: number
	valid: boolean
	/** Per-slot info keyed by slot id; `chain` gives the failover order. */
	slots: Record<string, ClaudeOAuthSlotInfo | undefined>
	chain: ClaudeOAuthSlot[]
	/** How many more subscriptions this workspace can connect. */
	slots_remaining: number
	active_slot: ClaudeOAuthSlot
	last_primary_failure_at?: number
	last_classified_reason?: string
	last_backup_failure_at?: number
	last_backup_classified_reason?: string
}

export interface ClaudeOAuthImportInput {
	accessToken: string
	refreshToken: string
	expiresAt: number
	subscriptionType?: string
	scopes?: string[]
	/** A slot id to overwrite, or `new` to append to the chain. */
	slot?: ClaudeOAuthSlot | 'new'
	nickname?: string
}

export type BillingPlan = 'trial' | 'starter' | 'standard' | 'pro' | 'team' | 'ultra' | 'enterprise'
export type BillingStatus = 'active' | 'past_due' | 'canceled' | 'incomplete'

export interface BillingCheckoutInput {
	plan: 'starter' | 'standard' | 'pro' | 'ultra'
	/** Total user seats to bill. Omitted means the server uses the current human member count. */
	seat_count?: number
	success_url: string
	cancel_url: string
}

export interface BillingCheckoutResponse {
	url: string
	session_id: string
}

export interface BillingPortalInput {
	/** Where Stripe returns the customer when they close the portal. */
	return_url: string
}

export interface BillingPortalResponse {
	url: string
}

export interface BillingBuyCreditsInput {
	/** Whole kroner, at least 50. */
	amount_dkk: number
	success_url: string
	cancel_url: string
}

export interface LinkedInIdentityAddonLine {
	count: number
	// Per-identity monthly price as Stripe charges it, in the currency's minor
	// unit. Null together when the Stripe price could not be read.
	unit_price_cents: number | null
	currency: string | null
	monthly_total_cents: number | null
	// The free trial on the add-on's own Stripe subscription; null when it is not trialing.
	trial?: StripeTrial | null
}

export interface TrialSetupResponse {
	client_secret: string
	publishable_key: string
}

export interface TrialPromoCheckResponse {
	valid: boolean
	// Days the trial lasts with this code; null when it is not valid.
	trial_days: number | null
}

export interface TrialStartResponse {
	trial_state: 'started'
	// Unix seconds.
	trial_ends_at: number | null
}

export interface BillingUsageResponse {
	plan: BillingPlan
	status: BillingStatus
	// Actual dollar cost incurred this period, in USD cents — see
	// apps/dev/src/routes/billing.ts.
	usd_cents_used: number
	hard_cap_usd_cents: number | null
	period_start: number | null
	period_resets_in_ms: number | null
	stripe_customer_id: string | null
	stripe_subscription_id: string | null
	credit_balance_cents: number
	// Always false now that the top-up is closed; the "Buy usage credits" entry
	// points are hidden on false.
	credit_topup_available: boolean
	// Per connected LinkedIn identity/month, priced from Stripe, shown as its own SKU on the plan
	// surface — see apps/dev/src/lib/linkedin-addon.ts. Null when the workspace has no
	// connected linkedin-unipile credentials or is enterprise. Deliberately separate from
	// `credit_balance_cents` and `usd_cents_used`: connectivity and inference
	// are billed as distinct lines.
	linkedin_identity_addon: LinkedInIdentityAddonLine | null
	// Card-at-sign-up trial: null on every workspace that did not go through the card step.
	trial_state?: 'awaiting_card' | 'started' | null
	// Only for a plain member who cannot change the plan, in a workspace with the
	// ask-billing-owner flag: who to ask. Absent for everyone else.
	ask_owner?: { owner_name: string | null }
	// A paid plan that starts with a Stripe trial: when it ends and the first charge as Stripe
	// reports it. Null when the subscription is not trialing. `status` still reads active.
	trial?: StripeTrial | null
}

export interface StripeTrial {
	// Unix seconds.
	ends_at: number
	// Null when no charge is coming or Stripe could not say.
	first_charge: {
		amount_minor: number
		// The same invoice before VAT; equals amount_minor when Stripe added no VAT.
		amount_excl_tax_minor: number
		// Lowercase ISO 4217 code.
		currency: string
	} | null
}

export interface BillingUsageSplit {
	rows: { id: string | null; name: string; usd_cents: number }[]
	/** Everything past the top rows, so rows plus this add up to usd_cents_used. */
	other_usd_cents: number
}

export interface BillingUsageBreakdownResponse {
	usd_cents_used: number
	by_model: BillingUsageSplit
	by_agent: BillingUsageSplit
	by_flow: BillingUsageSplit
}

// Types derived from backend response schemas
/** The open or blocked next step on an object, as the single-object read returns it. */
export interface NextStep {
	id: string
	object_id: string
	action: string
	owner_id: string | null
	due_at: string
	status: 'open' | 'blocked'
	blocked_on_object_id: string | null
	blocked_on_actor_id: string | null
	blocked_on_decision_comment_id: number | null
	blocked_reason: string | null
	/** What an open step due far away waits on, in one sentence. */
	waits_for?: string | null
	created_at: string
	updated_at: string
}

/** A person's yes to keep going on a job without asking for each step, as the detail read returns it. */
export interface GoAhead {
	id: string
	object_id: string
	granted_by: string
	granted_by_name: string
	via: 'chat' | 'card'
	message_id: number | null
	granted_at: string
}

export type DoneWhenChecker = 'code' | 'checker' | 'person'
export type DoneWhenState = 'true' | 'false' | 'cannot_tell' | 'not_checked'

/** What an agent proposes on a decision card: lines a person approves before work starts. */
export interface DoneWhenBlock {
	questions?: string[]
	lines: Array<{
		text: string
		checked_by: DoneWhenChecker
		needs_yes?: boolean
		reading?: string
		comparison?: string
	}>
}

/** A job's done-when list as the detail read returns it: the approved list, else the draft. */
export interface DoneWhen {
	object_id: string
	status: 'draft' | 'approved'
	version: number
	approved_by: string | null
	approved_by_name: string | null
	approved_at: string | null
	lines: Array<{
		id: string
		position: number
		text: string
		checked_by: DoneWhenChecker
		needs_yes: boolean
		reading: string | null
		comparison: string | null
		state: DoneWhenState
		state_set_at: string | null
	}>
	true_count: number
	total: number
}

export interface ObjectResponse {
	id: string
	workspaceId: string
	type: string
	title: string | null
	content: string | null
	status: string
	metadata: SafeMetadata | null
	driver: string | null
	activeSessionId: string | null
	// D2 · Working-ring predicate. Lifecycle state of the session pointed at by
	// `activeSessionId`, hydrated by a bounded batch lookup on list/detail so
	// the row can gate the ring on 'running' only — `activeSessionId` stays
	// non-null through pending/starting/paused, which would flicker the ring.
	// `null` when there is no active session, `undefined` on legacy list
	// surfaces (e.g. board) that don't hydrate it — clients read both as "no
	// ring".
	active_session_state?: string | null
	// Status of the newest session of a claimed (in progress or in review) object with no live
	// session. List and graph connected objects only, one batch lookup. A failed one reads as stalled.
	last_session_state?: string | null
	// Newest session started for this object. Detail endpoint only (the graph's connected objects
	// omit it); null when there is none or the caller may not read it.
	last_session?: {
		id: string
		status: string
		agent_id: string
		started_at: string | null
		failure_reason: string | null
		chat_id: string | null
		created_by_actor_id: string
	} | null
	createdBy: string
	createdAt: string | null
	updatedAt: string | null
	// Populated by detail / graph routes only — list routes omit to avoid N+1.
	is_subscribed?: boolean
	unread_count?: number
	subscriber_count?: number
	// Per-viewer starred flag. The list handler + detail + graph hydrate it via
	// a single secondary query (see `star-state` service on the backend). Other
	// endpoints — create / update / verify / undo-write / bulk — omit it, so
	// the field is optional here and every reader defaults to `false`.
	is_starred_by_me?: boolean
	// Detail endpoint only: present when `metadata.kind` is something an integration
	// delivers (an email, a LinkedIn message). Computed on read, never stored.
	preview?: ObjectPreview | null
	// Detail endpoint only: the open or blocked next step, null when there is none.
	next_step?: NextStep | null
	// Detail endpoint only, tasks: the runs the platform started on its own today and why it last
	// stopped. Null when it never decided anything for the task.
	continuation?: NextStepContinuation | null
	// Detail endpoint only: the job's live go-ahead, null when there is none or the job is closed.
	go_ahead?: GoAhead | null
	// Detail endpoint only: the job's done-when list, null when it has none.
	done_when?: DoneWhen | null
}

export interface StarToggleResponse {
	is_starred_by_me: boolean
	starred_at: string | null
}

export interface BoardObjectColumn {
	id: string
	label: string
	value: string
	total: number
	objects: ObjectResponse[]
}

export interface BoardObjectResponse {
	columns: BoardObjectColumn[]
}

export interface SubscribersResponse {
	actors: Array<{ id: string; type: string; name: string }>
}

export interface UnreadItem {
	entity_type: string
	entity_id: string
	unread_count: number
	// Count of unread events on the entity that actually @-mention the viewer.
	// Not rendered: the feed is mentions-only, so this equals unread_count on
	// every card except an onboarding_session, and a "Mentioned" pill would sit
	// on nearly all of them. The card shows the mention itself instead.
	mentioning_unread_count: number
	// Highest attention score (1-5) among the entity's unread comments. null
	// when no unread comment carries a score — sorts below scored comments in
	// the Priority sort.
	max_unread_attention: number | null
	latest_event_id: number | null
	latest_activity_at: string | null
	object?: ObjectResponse
	// The comment that put this item in the feed. Absent only for entities with
	// no joined event payload (a subscription whose events were pruned).
	latest_mention?: LatestMention
	// Set for an item the Chief of Staff curated. Its headline and rationale are what the card
	// shows when there is no source comment to lead with.
	// notification_id is what Dismiss names for it; absent for a decision card, which is dismissed
	// by its comment instead.
	curated?: {
		headline: string
		rationale: string | null
		notification_id?: string | null
		session_id?: string | null
	}
}

export interface LatestMentionDecisionOption {
	label: string
	consequences: string[]
	recommended?: boolean
	/** The option that sends or otherwise reaches real people. */
	destructive?: boolean
	/** Tapping this option changes the status of an object (the one the card is on by default). */
	set_status?: { status: string; object_id?: string }
	/** The option the agent carries out if nobody answers by the card's `expires_at`. */
	default_on_silence?: boolean
	/** Tapping this option approves the done-when list on the card, as the person who tapped. */
	approve_done_when?: boolean
}

/**
 * The text an agent proposes to send, shown above the buttons. The feed fills
 * `body` from the draft object's current description, so it is always present
 * here; `object_id` says which object it came from.
 */
export interface LatestMentionDecisionDraft {
	/** The projection of the object behind the draft, when it is a kind an integration delivers. */
	preview?: ObjectPreview
	/** Only in `drafts`: the agent's key for this message, echoed back in the reply. */
	id?: string
	object_id?: string
	/** The card is about a file (an HTML page, a document, a picture); the card draws the file. */
	file_id?: string
	file?: { id: string; name: string; mime_type: string; size_bytes: number }
	label?: string
	to?: string
	body?: string
}

export interface LatestMentionDecision {
	title: string
	summary: string
	ask?: string
	options: LatestMentionDecisionOption[]
	/** When the ask runs out. With `default_on_silence` on an option, what happens then. */
	expires_at?: string
	draft?: LatestMentionDecisionDraft
	/** One card, several messages: each shows as its own preview with Send and Skip. */
	drafts?: LatestMentionDecisionDraft[]
	/** The done-when list the agent proposes: questions on top, then the tagged lines. */
	done_when?: DoneWhenBlock
}

export interface LatestMention {
	event_id: number
	actor_id: string | null
	created_at: string
	// The whole comment body, not a preview.
	content: string
	// The run that wrote the comment; null when a person wrote it. Analytics only.
	session_id?: string | null
	attention: number | null
	// Present only when the agent asked for a structured decision. The card
	// renders its options as the buttons the reader taps.
	decision: LatestMentionDecision | null
}

export interface UnreadResponse {
	items: UnreadItem[]
}

/** One item on the Chief of Staff's For You list (`GET /api/for-you`). */
export interface ForYouItem {
	/** Null for a decision card an agent addressed to the person directly. */
	notification_id: string | null
	source: 'curated' | 'decision'
	rank: number
	/** What marking the item read moves the read position to. Null when there is nothing to mark. */
	latest_event_id: number | null
	headline: string
	rationale: string | null
	created_at: string | null
	entity_type: 'object' | null
	entity_id: string | null
	session_id: string | null
	object?: ObjectResponse
	latest_mention?: LatestMention
}

export interface ForYouDismissBody {
	notification_id?: string
	source_comment_id?: number
}

export interface ForYouResponse {
	items: ForYouItem[]
}

export interface BriefingResponse {
	workspace_id: string
	markdown: string
}

/**
 * The human-facing brief. `script` is spoken prose written by the workspace's
 * default agent — no markdown, no ids, nothing for the client to strip.
 */
export interface SpokenBriefResponse {
	workspace_id: string
	headline: string
	script: string
	mentioned_ids: string[]
	generated_at: string
	/** Who wrote it. `agent` only when the model actually produced the script. */
	source: 'agent' | 'fallback'
	/** Served from the day's cache rather than written just now — orthogonal to
	 *  `source`, since a cached brief still has an author. */
	cached: boolean
	/** Null whenever `source` is `fallback`, so the UI cannot credit an agent
	 *  that didn't write the prose. */
	agent: { id: string; name: string } | null
	model: string | null
}

export interface UserDisplaySettingsResponse {
	object_type: string
	name: string
	settings: DisplaySettingsBody
	updated_at: string
}

export interface UserDisplaySettingsListResponse {
	items: UserDisplaySettingsResponse[]
}

export interface CreateObjectInput {
	id?: string
	type: string
	title?: string
	content?: string
	status: string
	metadata?: SafeMetadata
	driver?: string
}

export interface UpdateObjectInput {
	title?: string
	content?: string
	status?: string
	metadata?: SafeMetadata
	driver?: string | null
	/** A status change made from a chat card: the server tells the agent behind it. */
	chat?: ChatCardRef
	/** Apply only if the object is still in this status; if it moved on, nothing is written and the answer is a 409. */
	expected_status?: string
}

/** The chat a card sits in and the agent whose message holds it. */
export interface ChatCardRef {
	conversation_id: string
	agent_id: string
}

export interface BulkUpdateObjectsInput {
	ids: string[]
	patch: {
		status?: string
		driver?: string | null
		metadata?: SafeMetadata
	}
}

export interface BulkUpdateObjectsResult {
	id: string
	ok: boolean
	error?: string
}

export interface BulkUpdateObjectsResponse {
	results: BulkUpdateObjectsResult[]
}

export interface MigrateObjectTypeInput {
	fromType: string
	mode: 'migrate' | 'delete'
	toType?: string
	statusMap?: Record<string, string>
}

export interface MigrateObjectTypeResponse {
	mode: 'migrate' | 'delete'
	fromType: string
	toType?: string
	count: number
}

export interface ActorWithKey extends ActorResponse {
	api_key: string
	// Set when the actor is created with `auto_create_workspace` (default for
	// humans on signup). Used by the signup → guest-draft handoff to pick the
	// workspace to claim into.
	workspace_id?: string
}

export interface LoginInput {
	email: string
	password: string
}

export interface CreateActorInput {
	id?: string
	type: 'human' | 'agent'
	name: string
	email?: string
	password?: string
	description?: string
	system_prompt?: string
	tools?: Record<string, unknown>
	llm_provider?: string
	llm_config?: Record<string, unknown>
	// Agents only: the workspace the new agent is born into (the caller must be a
	// member). Humans sign up without it.
	workspace_id?: string
	// Humans only: this client shows the card step after sign-up.
	card_step?: boolean
}

export interface UpdateActorInput {
	name?: string
	email?: string
	description?: string
	system_prompt?: string
	tools?: Record<string, unknown>
	memory?: Record<string, unknown>
	llm_provider?: string
	llm_config?: Record<string, unknown>
	/** Your own default workspace; null clears it. */
	default_workspace_id?: string | null
	/** The address an agent sends email from. Only a human workspace admin or owner may set it. */
	mailbox?: string | null
	/** The Lock switch: while true an agent cannot change this agent. Only a person can set it. */
	edit_locked?: boolean
	/** Agents only. Replaces the whole list: up to 10 tags of 40 characters. */
	tags?: string[]
}

export interface RunAgentInput {
	action_prompt?: string
}

export interface WorkspaceResponse {
	id: string
	name: string
	settings: Record<string, unknown>
	/** Whether a BYO key is stored. The keys themselves are never returned. */
	llm_configured?: { anthropic: boolean; openai: boolean; custom_llm: boolean }
	/** Last four characters of each stored key, for a workspace admin or owner only. */
	llm_key_hints?: { anthropic: string | null; openai: string | null; custom_llm: string | null }
	enterprise: boolean
	// Single accountable human payer for this workspace's plan — read-only,
	// server-set. See apps/dev/src/lib/workspace-capacity.ts.
	billingOwnerId: string | null
	createdBy: string | null
	createdAt: string | null
	updatedAt: string | null
}

export interface WorkspaceWithRole extends WorkspaceResponse {
	role: string
	/** People in the workspace, including the caller — the workspace menu's sub-line. */
	memberCount: number
	/** True for the workspace the caller chose as their default in Settings. */
	isDefault: boolean
	/** Whether the caller is on our own team. Only used to mark analytics events. */
	isTeam: boolean
	/** Whether this workspace is one of ours. Only used to mark analytics events. */
	internal: boolean
	/** Whether this workspace has an active paid plan. Only used to mark analytics events. */
	paying: boolean
}

export interface UpdateWorkspaceInput {
	name?: string
	settings?: Record<string, unknown>
}

/** What POST /workspaces/:id/item-types answers: the type as it was stored. */
export interface CreatedItemType {
	id: string
	display_name: string
	statuses: string[]
	properties: { name: string; type: string; required: boolean; values?: string[] }[]
}

export interface InviteSummary {
	id: string
	email: string
	role: string
	expiresAt: string
}

export interface PendingInviteListItem extends InviteSummary {
	invitedByActorId: string
	invitedByName: string
	createdAt: string
}

export interface CreateInviteInput {
	workspaceId: string
	email: string
	role: 'member' | 'viewer'
}

export interface CreateResultInviteInput {
	workspaceId: string
	email: string
	conversationId: string
}

export type CreateInviteResponse = { status: 'pending'; invite: InviteSummary }

export interface DeviceAuthPreview {
	client: 'tvos'
	device_name: string | null
	created_at: string
}

export interface InvitePreview {
	status: 'pending'
	workspaceId: string
	workspaceName: string
	inviterName: string
	inviteEmail: string
	expiresAt: string
}

export interface AcceptInviteSignupInput {
	email: string
	password: string
	name?: string
}

// New-signup accepts return the new actor (carrying its api_key); authenticated
// accepts return only the ids.
// conversationId is set only when the invite was sent from a first-routine result: the chat that
// holds it, which the person who accepted has been added to.
export type AcceptInviteResponse =
	| { actor: ActorWithKey; workspaceId: string; conversationId?: string }
	| { workspaceId: string; actorId: string; conversationId?: string }

export interface MemberResponse {
	actorId: string
	role: string
	joinedAt: string | null
	name: string
	type: string
}

export interface RelationshipResponse {
	id: string
	sourceType: string
	sourceId: string
	sourceTitle?: string | null
	targetType: string
	targetId: string
	targetTitle?: string | null
	type: string
	// S2 · edge-level context the writer hook persists at CREATE time.
	// A `conversation → session` `spawned` edge carries `{ messageId }` so
	// the Origin block can build a deep-link into the chat at the exact
	// spawning message.
	metadata?: Record<string, unknown> | null
	createdBy: string
	createdAt: string | null
}

/** One session started for an object (GET /objects/:id/session-activity), newest first. */
export interface ObjectSessionActivityRow {
	session_id: string
	agent_id: string
	status: string
	started_at: string | null
	finished_at: string | null
	outcome: 'completed' | 'failed' | 'timeout' | 'stopped' | null
	failure_reason: string | null
	/** The latest comment the session posted on the object. Null when it posted none. */
	result: { event_id: number; text: string } | null
	/** False once the session's logs are past the 30 day cleanup. */
	logs_kept: boolean
}

export interface ObjectSessionActivityResponse {
	sessions: ObjectSessionActivityRow[]
}

export interface ObjectGraphResponse {
	object: ObjectResponse
	relationships: RelationshipResponse[]
	connected_objects: ObjectResponse[]
	events: EventResponse[]
	/** Files this object references — attached via a relationship endpoint
	 *  OR referenced from a comment's `data.attachmentFileIds`. The FE builds
	 *  its `fileMap` off this so file endpoints render as first-class rows in
	 *  the Related tab without a follow-up round-trip. Optional for
	 *  back-compat with older test fixtures; the server always emits it. */
	files?: GraphFileSummary[]
}

/** Compact file summary carried on `ObjectGraphResponse.files`. Not the same
 *  shape as `FileListItem`/`FileDetail` — this omits storageKey/description
 *  and adds the pre-minted viewer `url`. Matches the backend's
 *  `fileSummarySchema`. */
export interface GraphFileSummary {
	id: string
	name: string
	mimeType: string
	sizeBytes: number
	url: string
}

export interface KnowledgeReferencesResponse {
	window_days: number
	unique_contexts: number
}

export interface CreateRelationshipInput {
	source_type: string
	source_id: string
	target_type: string
	target_id: string
	type: string
}

/** An 'object' is an item of any type, a flow included. */
export type PendingItemKind = 'agent' | 'trigger' | 'object' | 'skill'
export type PendingItemStatus = 'pending' | 'approved' | 'rejected' | 'void'

/** One field of a change waiting for a person: the stored value now and the one asked for. */
export interface PendingItemFieldChange {
	field: string
	old: unknown
	/** Null for a reset, which puts the agent back to its factory values. */
	new: unknown
}

export interface PendingItemChange {
	id: string
	entity_type: PendingItemKind
	entity_id: string
	operation: string
	status: PendingItemStatus
	proposed_by: string | null
	proposed_by_name: string | null
	proposed_at: string
	resolved_by: string | null
	resolved_at: string | null
	changes: PendingItemFieldChange[]
}

export interface CreateTriggerInput {
	name: string
	type: 'cron' | 'event' | 'reminder'
	config: Record<string, unknown>
	action_prompt: string
	target_actor_id?: string
	enabled?: boolean
}

export interface UpdateTriggerInput {
	name?: string
	config?: Record<string, unknown>
	action_prompt?: string
	target_actor_id?: string
	enabled?: boolean
	/** The Lock switch: while true an agent cannot change this trigger. Only a person can set it. */
	edit_locked?: boolean
}

/** One DNS record the customer must add to verify the sending / receiving
 *  half of a Resend domain. Priority is only populated for MX. Status flips
 *  from `pending` → `verified` (or `failed`) as the domain-verifier job (Task
 *  5) polls Resend's per-record domain-status API. Mirrored into
 *  `config.resend.dns_records` on the integration row by the connect handler,
 *  which is what the resume affordance rehydrates from. */
export interface ResendDnsRecord {
	record: 'SPF' | 'DKIM' | 'MX'
	type: string
	name: string
	value: string
	priority?: number
	status: 'pending' | 'verified' | 'failed'
	ttl?: number
}

export interface ToolServerHealth {
	state: 'failed' | 'needs-auth' | 'absent'
	reason: string
	/** ISO time of the session that reported it. */
	at: string
}

export interface IntegrationReadme {
	integrationId: string
	provider: string
	name: string
	owner: { actorId: string; name: string } | null
	defaultAgentAccess: DefaultAgentAccess
	tools: { name: string; kind: 'read' | 'write'; description: string | null }[] | null
	note: string | null
	markdown: string
}

export interface IntegrationResponse {
	id: string
	workspaceId: string
	provider: string
	status: string
	externalId: string | null
	config: Record<string, unknown>
	/** The member this install belongs to, for actor-scoped providers
	 *  (linkedin-unipile). Null for workspace-wide providers like GitHub. */
	actorId: string | null
	createdBy: string
	createdAt: string | null
	updatedAt: string | null
	/** Scopes this install's token lacks that the provider now requires. Names only. */
	missingScopes?: string[]
	/** True when `missingScopes` is non-empty — reconnecting re-consents and fixes it. */
	needsReconnect?: boolean
	/** Scopes the install's token response carried. Names only, never the token. */
	grantedScopes?: string[]
	/** What the latest session that tried to start this tool server found. Null once a later session connected it. */
	toolServerHealth?: ToolServerHealth | null
	/** Keychain: where the credential came from. Never the value. */
	source?: string
	/** Keychain: for source chat_capture, the session the key was pasted into. */
	originSessionId?: string | null
	/** Keychain: how the credential is held. Absent from a server that predates it. */
	providerMode?: 'registered' | 'byo_apikey' | 'byo_login' | 'byo_oauth'
	/** Keychain: the name the member gave it. Null for the registered providers. */
	displayName?: string | null
	/** What an agent with no grant of its own may do. Keychain credentials are always 'none'. */
	defaultAgentAccess?: DefaultAgentAccess
	/** Levels set for action groups (LinkedIn posts), for agents with no grant of their own. */
	defaultGroupLevels?: GroupLevels | null
	/** The action groups this provider has. Empty or absent when it has none. */
	actionGroups?: ActionGroup[]
	/** Explicit per-agent grants. For a Keychain credential these are the only agents with access. */
	agentGrants?: AgentGrant[]
	/** The one agent a person picked to own the integration. Null until then. */
	ownerActorId?: string | null
	/** Saved credentials shared with an agent for one chat only. */
	chatGrants?: Array<{
		id: string
		actorId: string
		conversationId: string
		expiresAt: string | null
	}>
}

/** 'none' is an explicit no that beats a read default. A saved credential only uses read_write. */
export type AgentGrantAccess = 'none' | 'read' | 'draft' | 'read_write'

/** What an agent with no grant of its own gets. */
export type DefaultAgentAccess = 'read' | 'draft' | 'read_write' | 'none'

/** The level of one named group of actions. Never 'none': the level for the integration does that. */
export type AgentGroupLevel = 'read' | 'draft' | 'read_write'

/** Group key to level. A group left out follows the level of the row. */
export type GroupLevels = Record<string, AgentGroupLevel>

/** One named group of actions a provider has, as the API lists it. */
export interface ActionGroup {
	key: string
	label: string
	/** Draft is a choice here. Without it the group takes Read or Full only. */
	draft: boolean
}

export interface AgentGrant {
	actorId: string
	access: AgentGrantAccess
	/** Levels set for action groups. Left out on a write: the groups already saved stay. */
	groupLevels?: GroupLevels | null
}

export interface IntegrationGrants {
	integrationId: string
	mode: 'keychain' | 'standard'
	defaultAgentAccess: DefaultAgentAccess
	grants: AgentGrant[]
}

export interface CredentialAuditEntry {
	id: string
	actorId: string
	sessionId: string | null
	outboundTarget: string | null
	action: 'read' | 'create' | 'undone' | 'rotated' | 'sweeper_activated' | 'scope_changed'
	source: string
	readAt: string
}

export interface CredentialAuditLogPage {
	integrationId: string
	source: string
	originSessionId: string | null
	entries: CredentialAuditEntry[]
	nextBeforeId: string | null
}

export type ChatCaptureProvider = 'cloudflare' | 'github' | 'stripe' | 'slack' | 'openai-style'

interface ChatCaptureBase {
	sessionId: string
	displayName: string
	/** Agents that may use it. Omit for the default (the session's agent). [] means unassigned. */
	agentIds?: string[]
	/** The secret was typed into a card an agent asked for, not the composer. */
	fromCard?: boolean
}

export type ChatCaptureInput = ChatCaptureBase &
	(
		| {
				providerMode: 'byo_apikey'
				/** manual: the user typed the ! prefix, so nothing was detected. */
				detectedProvider: ChatCaptureProvider | 'manual'
				rawSecret: string
		  }
		| { providerMode: 'byo_login'; username: string; password: string }
	)

export interface ChatCaptureResponse {
	integrationId: string
	/** Null for a capture from an agent's card: active straight away, nothing to undo. */
	undoExpiresAt: string | null
	undoUrl: string | null
	/** stopped: the old session is gone, post the marker message to respawn it. failed: it may still be running. */
	relaunch: 'stopped' | 'failed'
}

/** One watched Drive folder, as the Folder watches section lists it. Optional
 *  fields are null when the watch has no stored value for them. */
export interface DriveWatch {
	folderId: string
	name: string
	path: string | null
	addedAt: string | null
	lastFiredAt: string | null
	integrationId: string
	/** Google account (email) of the Drive connection the watch lives on. */
	account: string | null
	/** Enabled triggers whose filter names this folder; empty when none do. */
	triggers: Array<{ id: string; name: string }>
}

/** A GitHub App installation the current actor can bind to this workspace,
 *  because they already reach it from one of their workspaces. */
/** Installations a GitHub user proved they can reach, awaiting their choice.
 *  Parked on a `pending` integration row by the connect callback when the user
 *  can access more than one — see POST /integrations/github/select-installation. */
export interface GithubPendingSelection {
	integrationId: string
	installations: Array<{ installationId: string; ownerLogin: string | null }>
}

export interface LinkableGithubInstallation {
	installationId: string
	ownerLogin: string | null
	alreadyLinked: boolean
}

export interface ProviderEventDefinition {
	entityType: string
	actions: string[]
	label: string
}

export interface OAuthAppStatus {
	configured: boolean
	clientId?: string
	/** The customer's own address or tenant, for a tool that has one. Not secret. */
	value?: string
	updatedAt?: string
	/** The URL the vendor's app must list as its callback. */
	callbackUrl: string
}

/** What Apple said to the login for each iCloud service at connect. */
export type ICloudServiceCheck = 'ok' | 'rejected' | 'unreachable'
export interface ICloudServiceChecks {
	mail: ICloudServiceCheck
	calendar: ICloudServiceCheck
	contacts: ICloudServiceCheck
}

export interface ProviderInfo {
	name: string
	displayName: string
	authType: 'oauth2' | 'oauth2_custom' | 'api_key' | 'manual'
	events: ProviderEventDefinition[]
	externalIdDisplay?: 'email' | 'installation'
	/** The vendor wants the workspace's own sign-in app: ask for its id and secret before Connect. */
	customerApp?: boolean
	/** With customerApp: the app has no secret (a public client), so the form does not ask for one. */
	customerAppPublic?: boolean
	/** With customerApp: the tool lives at an address that differs per customer, asked for in the form. */
	customerValue?: { label: string; placeholder: string; help?: string }
	mcp?: {
		envKey: string
		autoInject: boolean
		server?:
			| { type: 'stdio'; command: string; args: string[]; env?: Record<string, string> }
			| { type: 'http'; url: string; headers?: Record<string, string> }
	}
}

export interface SlackConversation {
	id: string
	name: string
	is_private: boolean
	is_im: boolean
	is_mpim: boolean
	is_channel: boolean
	is_member: boolean
}

export interface SlackUser {
	id: string
	name: string
	real_name: string
	is_bot: boolean
}

/**
 * One connected LinkedIn identity (personal profile OR admined company page)
 * for a workspace. Rendered by the agent MCP panel as one Quick Add button
 * per row — clicking writes an mcpServers entry keyed on `instanceSlug` that
 * points at `/api/integrations/linkedin-unipile/mcp/${instanceSlug}`, so only
 * this identity's tools land on the agent.
 */
export interface LinkedInIdentitySummary {
	instanceSlug: string
	displayName: string
	identityType: 'personal' | 'company_page'
	identitySlug: string
	unipileAccSlug: string
	integrationId: string
}

export interface NotificationResponse {
	id: string
	workspaceId: string
	type: string
	title: string
	content: string | null
	metadata: SafeMetadata | null
	sourceActorId: string
	targetActorId: string | null
	objectId: string | null
	sessionId: string | null
	status: string
	resolvedAt: string | null
	createdAt: string | null
	updatedAt: string | null
}

export interface UpdateNotificationInput {
	status?: 'pending' | 'seen' | 'resolved' | 'dismissed'
	metadata?: SafeMetadata
}

export interface SkillListItem {
	name: string
	description: string
	size_bytes: number | null
	updated_at: string | null
}

export interface SkillDetail extends SkillListItem {
	content: string
	frontmatter: Record<string, unknown>
}

export interface SaveSkillInput {
	description: string
	content: string
	frontmatter?: Record<string, unknown>
}

export interface WorkspaceSkillListItem {
	id: string
	workspaceId: string
	name: string
	description: string | null
	storageKey: string
	sizeBytes: number
	isValid: boolean
	// Optional so a row from a backend that hasn't shipped T2 yet still types — falsy
	// values fall through to the single-file render path.
	isFolder?: boolean
	fileCount?: number | null
	/** True while a person has Lock on: an agent's change waits for a person to approve it. */
	edit_locked?: boolean
	createdBy: string | null
	createdAt: string
	updatedAt: string
}

export interface WorkspaceSkillDetail extends WorkspaceSkillListItem {
	content: string
}

export interface WorkspaceSkillUploadResult extends WorkspaceSkillDetail {
	error: { kind: string; message: string } | null
}

export interface WorkspaceSkillFileEntry {
	relativePath: string
	sizeBytes: number
}

export interface AttachedWorkspaceSkill extends WorkspaceSkillListItem {
	attachedAt: string
}

export interface CreateWorkspaceSkillInput {
	name: string
	content: string
}

export interface UpdateWorkspaceSkillInput {
	name?: string
	/** Left out when only the Lock switch is sent. */
	content?: string
	edit_locked?: boolean
}

export interface FileListItem {
	id: string
	workspaceId: string
	name: string
	description: string | null
	/** What the file is for. `briefing` puts an HTML page in the For you row. */
	kind?: 'briefing' | null
	/** Lowercase labels; empty for a file with none. */
	tags: string[]
	mimeType: string
	sizeBytes: number
	storageKey: string
	createdBy: string
	createdAt: string
	updatedAt: string
}

export type FileTagMatch = 'all' | 'any'

export interface FileTagCount {
	tag: string
	count: number
}

/** The signed copy of a PDF, as POST /files/:id/sign returns it. */
export interface SignedFile {
	id: string
	name: string
	/** Signature pages in the signed copy, one per signing. */
	signature_pages: number
	url: string
}

export interface FileTagChangeResult {
	from: string
	to: string
	files_changed: number
}

export interface FileAnnotation {
	id: string
	pinNumber?: number
	selector: string
	bounds: { x: number; y: number; w: number; h: number }
	comment: string
	position?: { x: number; y: number }
}

export interface FileDetail extends FileListItem {
	content: string
	encoding: 'base64' | 'utf8'
	url: string
	annotations: FileAnnotation[]
	/** sha256 of the stored bytes, echoed as if_match so a save cannot overwrite a newer version. */
	contentHash?: string | null
	/** True for files too large to inline: `content` is empty, read the bytes from `downloadUrl`. */
	contentOmitted?: boolean
	/** Short-lived storage URL for the bytes of a file with `contentOmitted`. Expires; refetch the file for a fresh one. */
	downloadUrl?: string
}

export interface CreateFileInput {
	name: string
	description?: string | null
	mime_type: string
	content: string
	encoding?: 'base64' | 'utf8'
}

export interface UpdateFileInput {
	name?: string
	description?: string | null
	/** Replaces the whole tag list; [] clears it. */
	tags?: string[]
	mime_type?: string
	content?: string
	encoding?: 'base64' | 'utf8'
	annotations?: FileAnnotation[]
	/** The contentHash the caller loaded; a mismatch is refused with 409 and nothing is written. */
	if_match?: string
}

// Conversation entity fields are camelCase (Drizzle column names passed
// through `serialize()`, which only stringifies Dates — it does not
// snake_case). Only per-viewer computed fields (pinned, archived,
// unread_count, snippet, last_read_message_id) are literal keys added by the
// route handler, and those happen to already read as snake_case/plain words.
// See apps/dev/src/lib/openapi-schemas.ts (conversation*ResponseSchema).
export interface ConversationParticipantResponse {
	actorId: string
	actorName: string
	actorType: 'human' | 'agent' | 'system'
	joinedAt: string | null
	addedBy: string | null
}

export interface ConversationListItemResponse {
	id: string
	workspaceId: string
	title: string
	createdBy: string
	/** What the chat is about. A chat with a subject is a Topic chat. Null on a chat with none. */
	subjectType?: 'object' | 'loop' | null
	subjectId?: string | null
	/** Labels for grouping chats, for example a team name. Shared by every participant. */
	tags?: string[]
	/** Set on the direct message (DM) of a pair, null on every topical chat. The list tells the two apart by this alone. */
	directPairKey?: string | null
	lastMessageAt: string | null
	createdAt: string | null
	updatedAt: string | null
	pinned: boolean
	archived: boolean
	unread_count: number
	snippet: string | null
	/** Who wrote `snippet` — the list row prefixes the preview with their name. */
	snippet_actor_id: string | null
	snippet_actor_name: string | null
	participants: ConversationParticipantResponse[]
	/** Agents with an open turn in this chat right now — a chat session stays running between turns. */
	working_actor_ids: string[]
	/** An agent in this chat waits on the person (a session of this chat is waiting for input).
	 *  Absent from a server that predates the new chat list. */
	needs_you?: boolean
	/** Agents working in this chat, each with the session to open. Absent on an older server. */
	working?: ChatListWorking[]
	/** The caller's own Later flag. Cleared by the server when a new message arrives. */
	later?: boolean
	/** The last turn failed. `last_person_message_id` is the person's last message, the one Retry re-runs. */
	error?: ChatListError | null
	/** One half of a support chat: `customer` is the copy in the customer's workspace, `team` is ours.
	 *  Both show under the External pill. Null or absent on every other chat. */
	external?: 'customer' | 'team' | null
}

export interface ChatListWorking {
	agent_id: string
	session_id: string
}

export type ChatListErrorReason = 'usage_limit' | 'other' | 'connection'

export interface ChatListError {
	reason: ChatListErrorReason
	/** Null when the person never wrote in the chat: there is nothing to retry. */
	last_person_message_id: number | null
}

export interface ConversationListResponse {
	conversations: ConversationListItemResponse[]
	has_more: boolean
}

export interface ConversationDetailResponse {
	id: string
	workspaceId: string
	title: string
	createdBy: string
	lastMessageAt: string | null
	createdAt: string | null
	updatedAt: string | null
	pinned: boolean
	archived: boolean
	last_read_message_id: number | null
	// The loop this conversation belongs to, when it was started inside a loop
	// (Loop chip in the thread header links to it). Server-side field is not
	// wired yet; the frontend treats `null`/`undefined` as "no loop" and renders
	// no chip, so the payload can start emitting it without a client-side
	// change.
	loop_id?: string | null
	/** `customer` on the customer's copy of a support chat (the notice line shows), `team` on ours. */
	external?: 'customer' | 'team' | null
	participants: ConversationParticipantResponse[]
}

export interface ConversationParticipantStateResponse {
	pinned: boolean
	archived: boolean
	last_read_message_id: number | null
}

export interface MessageAttachment {
	file_id: string
	name?: string
	mime_type?: string
	size_bytes?: number
}

export interface MessageContextObject {
	id: string
	title?: string
	type?: string
}

export interface MessageContextNotification {
	id: string
	title?: string
}

export interface MessageFinalOutput {
	dedupe_key: string
	/** The chat message whose turn produced this output, when resolvable. */
	message_id?: number | null
	is_error?: boolean
	subtype?: string
	truncated?: boolean
	/** Reply was recovered from the turn's log because `result` came back blank. */
	recovered?: boolean
	/** Copied in from a background run when it was opened as a chat; its activity is in that run's log. */
	backfilled?: boolean
	/**
	 * How a failed turn was read: 'transient' means the model API blipped and
	 * the turn was replayed, 'permanent' means no replay would have helped.
	 * Mirrors messageFinalOutputSchema in packages/shared.
	 */
	error_kind?: 'transient' | 'permanent'
	/** The provider's own error text for a permanent failure; the message body stays plain. */
	error_detail?: string
	/** Replays spent before giving up on a transient failure. */
	retries?: number
	/**
	 * Why a transient failure was reported instead of replayed. 'unanswered' is
	 * the one kind with no `result` envelope behind it — see
	 * finalOutputsFromSession in use-conversation-activity.ts.
	 */
	retry?: 'unavailable' | 'undeliverable' | 'unanswered'
}

export interface MessageQuestionOption {
	label: string
	description?: string
	/** The agent's suggested choice. A label ending in "(Recommended)" counts too. */
	recommended?: boolean
}

export interface MessageQuestionItem {
	question: string
	header: string
	multi_select: boolean
	options: MessageQuestionOption[]
}

/** An agent's AskUserQuestion, surfaced into chat as selectable options. */
export interface MessageQuestion {
	session_id: string
	questions: MessageQuestionItem[]
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
}

/** An agent's request to connect an integration, surfaced into chat as a Connect card. */
export interface MessageIntegrationConnect {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	provider: string
}

/** A custom MCP server definition. Env and header values come back masked on read. */
export interface CustomMcpServerSpec {
	type?: 'stdio' | 'http'
	command?: string
	args?: string[]
	env?: Record<string, string>
	url?: string
	headers?: Record<string, string>
}

export interface CustomMcpServerResponse {
	id: string
	name: string
	server: CustomMcpServerSpec
}

/** An agent's request for a credential, surfaced into chat as a Keychain card. */
export interface MessageKeychainRequest {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	kind: 'api_key' | 'login'
	suggested_name?: string
	hint?: string
	/** Agents the asker said will use it; ticked on the card even when not in the chat. */
	target_agents?: Array<{ id: string; name: string }>
}

/** An agent's request to use an existing credential, surfaced into chat as an Allow card. */
/** What an agent can use: the one description every screen and the launch prompt share. */
export interface AgentAccessView {
	/** The Maskin MCP server: on every agent, read & write, and not changeable. */
	maskin_mcp: { name: string; access: 'read_write'; locked: true }
	/** May send from its own address (Resend write, send setting not deny) but has no mailbox. */
	mailbox_missing?: boolean
	integrations: Array<{
		integration_id: string
		provider: string
		name: string
		access: 'none' | 'read' | 'draft' | 'read_write'
		source: 'grant' | 'default'
		default_access: DefaultAgentAccess
		server_attached: boolean
		created_by: string
		/** 'tool_server': a custom MCP server, which is on or off for an agent. */
		kind: 'integration' | 'tool_server'
		/** Tool server Maskin sits in front of: Read / Read & write / No access, not just on or off. */
		gated: boolean
		/** The action groups the integration has, each with this agent's level for it. */
		groups?: Array<{
			key: string
			label: string
			draft: boolean
			level: 'none' | 'read' | 'draft' | 'read_write'
			/** 'group': a person set it for the group. 'integration': it follows the level above. */
			source: 'group' | 'integration'
		}>
	}>
	credentials: Array<{
		integration_id: string
		name: string
		kind: 'api_key' | 'login'
		has_access: boolean
		/** What an agent without its own entry gets: 'read' is every agent (Full access). */
		default_access: 'read' | 'none'
		/** 'always': a grant. 'this_chat': an Allow for the chat asked from. */
		scope: 'always' | 'this_chat' | null
		/** In how many chats it is shared with this agent, apart from any grant. */
		chat_count: number
		created_by: string
	}>
}

export interface MessageKeychainAccessRequest {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	integration_id: string
	credential_name: string
	kind: 'api_key' | 'login'
	hint?: string
}

/** An agent asking for more access to an integration that is connected, surfaced as a card. */
export interface MessageIntegrationAccessRequest {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	integration_id: string
	provider: string
	display_name: string
	/** What a build from before Draft sees: Read when the agent asked for Draft. Read `asked_level` first. */
	level: 'read' | 'draft' | 'read_write'
	/** The level the agent asked for. Absent on a card from before this field: then `level` is it. */
	asked_level?: 'read' | 'draft' | 'read_write'
	/** The action groups the agent asked for, each with the level it needs there. */
	groups?: Array<{ key: string; label: string; level: 'read' | 'draft' | 'read_write' }>
	reason?: string
	/** Set by the server: the card can also allow write for a few hours in this chat only. */
	chat_lift?: { hours: number; text: string; tool?: string }
}

/** An agent's card asking the person who connected an integration to pick its owner and set access. */
export interface MessageIntegrationOwnerRequest {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	integration_id: string
	provider: string
	display_name: string
	/** The person the card is for: the one who connected the integration. */
	for_actor_id: string
}

/** An agent asking the person to add a tool (MCP) server, surfaced as a card. Holds no secret. */
export interface MessageMcpServerRequest {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	name: string
	hint?: string
	type?: 'stdio' | 'http'
	command?: string
	args?: string[]
	url?: string
	/** Values the agent may know (not secret): a region, or a Keychain reference. */
	env?: Record<string, string>
	headers?: Record<string, string>
	/** Names the person types the value for in the card. */
	secret_env?: string[]
	secret_headers?: string[]
}

/** An agent asking the person to act on its own computer (the card opens it). */
export interface MessageComputerRequest {
	session_id: string
	/** The asker is a helper another agent started: answer its session, not the chat. */
	reply_to_session?: boolean
	task: string
}

/** Which card a message answers, and how. */
export interface MessageCardAnswer {
	message_id: number
	outcome: 'declined' | 'done'
}

/** Which options the human picked, posted back on their reply message. */
export interface MessageQuestionAnswer {
	question_message_id: number
	answers: Array<{ header: string; selected: string[] }>
}

/**
 * Backend-owned: set on a question card's own message when a person answers it from the card, so
 * the answer posts no message. When, by whom and what they picked.
 */
export interface MessageQuestionAnswered {
	at: string
	by_actor_id: string
	answers: Array<{ header: string; selected: string[] }>
}

export interface MessageMetadata {
	/** Backend-owned: the outside tool (a key such as claude_code) that wrote this through MCP, shown as "via Claude". */
	via?: string
	attachments?: MessageAttachment[]
	mentions?: string[]
	context_objects?: MessageContextObject[]
	context_notifications?: MessageContextNotification[]
	/** Backend-owned: what the server read from the pages linked on their own line, one entry per address. */
	link_previews?: LinkPreview[]
	/**
	 * Backend-owned; stripped from anything a client sends. 'final_output'
	 * marks an agent's automatically-posted end-of-turn reply, as opposed to
	 * one it posted mid-turn via the post_conversation_message MCP tool.
	 * 'voice' marks a transcript line written by the voice tool-proxy.
	 */
	source?: 'final_output' | 'voice'
	/** Backend-owned: the voice call a 'voice' message was transcribed from. */
	voice_session_id?: string
	final_output?: MessageFinalOutput
	/**
	 * Backend-owned; stripped from anything a client sends, so a forged message
	 * cannot put an official-looking prompt in an agent's mouth.
	 */
	question?: MessageQuestion
	/** Client-supplied: pairs a human's reply back to the question it answers. */
	question_answer?: MessageQuestionAnswer
	/** Backend-owned: the answer a person gave from the card itself, saved on the card with no message. */
	question_answered?: MessageQuestionAnswered
	/**
	 * Backend-owned; stripped from anything a client sends. An agent's request to
	 * connect an integration, rendered as a Connect card.
	 */
	integration_connect?: MessageIntegrationConnect
	/** Backend-owned: an agent's request for a credential, rendered as a Keychain card. */
	keychain_request?: MessageKeychainRequest
	/** Backend-owned: an agent's request to use an existing credential, rendered as a card. */
	keychain_access_request?: MessageKeychainAccessRequest
	/** Backend-owned: an agent's request for access to a connected integration, rendered as a card. */
	integration_access_request?: MessageIntegrationAccessRequest
	/** Backend-owned: an agent's request to add a tool (MCP) server, rendered as a card. */
	mcp_server_request?: MessageMcpServerRequest
	computer_request?: MessageComputerRequest
	/** Backend-owned: an agent's card to pick an integration's owner and set access. */
	integration_owner_request?: MessageIntegrationOwnerRequest
	/** Backend-owned: a helper's result handed to its sender; hidden from the chat. */
	helper_return?: string
	/** Client-supplied: marks this message as the person's answer to the card in message `message_id`. */
	card_answer?: MessageCardAnswer
	/** Client-supplied: a nudge to the agent from a card button; sent to the agent, not drawn in the chat. */
	hidden_from_chat?: true
	/** Backend-owned: an agent intro's first-step buttons, written once with the intro. */
	suggested_steps?: SuggestedStep[]
	/** Backend-owned: the providers an agent intro says the job needs, in the creator's order. */
	needed_tools?: NeededTool[]
	/** Backend-owned: how many trailing paragraphs of an intro the web drops when it draws the steps and tool rows. */
	plain_tail?: number
	/** Client-supplied: the intro step a message was sent from. */
	from_suggested_step?: FromSuggestedStep
}

export interface MessageResponse {
	id: number
	conversationId: string
	actorId: string
	actorName: string
	actorType: 'human' | 'agent'
	kind: 'message' | 'system'
	content: string
	metadata: MessageMetadata | null
	sessionId: string | null
	createdAt: string | null
	editedAt: string | null
	/**
	 * Sub-agent sessions spawned from this assistant message (bet/444b-handed-off-strip).
	 * Present on list_conversation_messages responses; empty for non-agent messages
	 * and for callers that are not participants of the conversation.
	 */
	spawned_sessions?: SpawnedSession[]
	/** The root this message replies under; null or absent on a top-level message. */
	threadRootId?: number | null
	/** A reply that was also sent to the main timeline. */
	threadAlsoInChannel?: boolean
	/** Reply summary on a top-level message that has replies; null when it has none. */
	thread?: ReplyThreadSummary | null
	/** Emoji reactions grouped by emoji, in the order each was first used. Present on list responses. */
	reactions?: MessageReaction[]
	/** Set when the author deleted the message; its content is then empty. */
	deletedAt?: string | null
	/** Where the figures in an agent's answer came from and how fresh they are. Absent when the agent named none. */
	sources?: MessageSources
}

export interface MessageReaction {
	emoji: string
	count: number
	/** The caller is one of the people who reacted. */
	reactedByMe: boolean
	actors: { actorId: string; actorName: string }[]
}

export interface ReplyThreadParticipant {
	actorId: string
	actorName: string
	actorType: string
}

export interface ReplyThreadSummary {
	replyCount: number
	lastReplyId: number
	lastReplyAt: string | null
	/** Replies by others newer than the caller's thread read cursor. */
	unreadCount: number
	participants: ReplyThreadParticipant[]
}

export interface ReplyThreadListItem {
	conversationId: string
	conversationTitle: string
	root: MessageResponse
	thread: ReplyThreadSummary
	lastReply: MessageResponse | null
}

export interface ReplyThreadListResponse {
	threads: ReplyThreadListItem[]
}

/**
 * One entry on the message-level `spawned_sessions` embed served by
 * `GET /conversations/:id/messages`. Casing matches the delegation-strip
 * contract: camelCase except `depends_on_session_ids`.
 */
export interface SpawnedSession {
	id: string
	status: string
	actorId: string
	actorName: string
	actionPrompt: string
	/** When the session was created: where its card sits in the chat's timeline. */
	createdAt: string | null
	startedAt: string | null
	completedAt: string | null
	durationMs: number | null
	result: unknown
	currentActivity: string | null
	depends_on_session_ids: string[]
	/** What the session is waiting on the person for; null when it is not waiting. */
	awaiting: { message_id: number; question: MessageQuestion } | null
	/** The session this one carries on (a follow-up to a helper that had ended). */
	continues_session_id?: string | null
}

/**
 * Payload of the `session.state_changed` SSE frame. Emitted alongside every
 * generic session event for a sub-session the caller can see. `snake_case`
 * matches the backend serialization; camelCase would break the parser.
 */
export interface SessionStateChangedPayload {
	session_id: string
	status: string
	duration_ms: number | null
	depends_on_session_ids: string[]
	result: unknown
	current_activity: string | null
}

export interface EditMessageInput {
	content: string
	/** Tagged ids after the edit. Left out: the message keeps the ids it has. */
	metadata?: { mentions: string[] }
}

export interface MessagesListResponse {
	messages: MessageResponse[]
	has_more: boolean
	/** Handoffs no message carries yet; present on the newest page only. */
	pending_handoffs?: SpawnedSession[]
}

export interface CreateConversationInput {
	title: string
	participant_actor_ids: string[]
	/** Open the pair's one direct message instead of a new topical chat. */
	direct?: boolean
	initial_message?: string
	initial_message_metadata?: MessageMetadata
}

export interface UpdateConversationInput {
	title: string
}

export interface UpdateConversationParticipantStateInput {
	pinned?: boolean
	archived?: boolean
	/** The caller's own Later flag: hides the chat until a new message arrives. */
	later?: boolean
	last_read_message_id?: number
	mark_unread?: boolean
}

export interface PostMessageInput {
	content: string
	metadata?: MessageMetadata
	session_id?: string
	/** Post as a reply under this top-level message. */
	thread_root_id?: number
	/** With thread_root_id: also show the reply in the main timeline. */
	also_in_channel?: boolean
}

export interface SessionConfigInput {
	/** Start the container with stdin attached so subsequent user turns can be delivered via the input route. */
	interactive?: boolean
	base_image?: string
	runtime?: 'claude-code' | 'codex' | 'custom'
	timeout_seconds?: number
	memory_mb?: number
	cpu_shares?: number
	env_vars?: Record<string, string>
	mcps?: Array<Record<string, unknown>>
}

export interface CreateSessionInput {
	actor_id: string
	action_prompt: string
	config?: SessionConfigInput
	auto_start?: boolean
	entry_agent_role?: string
	/** The trigger this run is for, so it keeps the trigger's name as its title. */
	trigger_id?: string
}

export interface SessionResponse {
	id: string
	workspaceId: string
	actorId: string
	triggerId: string | null
	status: string
	containerId: string | null
	actionPrompt: string
	config: Record<string, unknown> | null
	result: Record<string, unknown> | null
	snapshotPath: string | null
	startedAt: string | null
	completedAt: string | null
	timeoutAt: string | null
	createdBy: string
	createdAt: string | null
	updatedAt: string | null
	currentActivity: string | null
	/** The agent server the session runs on; null or absent for a session on the local host. Those on a server cannot be paused. */
	agentServerId?: string | null
	/** The thread (its root message id) a chat session answers in; null or absent for the main chat. */
	threadRootId?: number | null
	// Postgres `numeric` — serialized as a string; null until the session reports a cost.
	totalCostUsd?: string | number | null
	/** Verbose list only: when the session last logged a step. Null or absent means not working now. */
	last_step_at?: string | null
	/** The bet, task or insight this run started from. Null for a cron trigger, a direct start or a reply to a notification. */
	initiatedFromObjectId?: string | null
}

export interface SessionInputAttachment {
	kind: string
	id: string
	name?: string
	mime_type?: string
	size_bytes?: number
}

export interface SessionInputBody {
	content: string
	attachments?: SessionInputAttachment[]
	question_answer?: MessageQuestionAnswer
	card_answer?: MessageCardAnswer
}

export interface SessionLogResponse {
	id: number
	sessionId: string
	stream: string
	content: string
	createdAt: string | null
}

export interface SessionUsageBucketResponse {
	bucket: string
	session_count: number
	total_cost_usd: number
	input_tokens: number
	output_tokens: number
	cache_tokens: number
}

export interface SessionUsageResponse {
	buckets: SessionUsageBucketResponse[]
	totals: {
		session_count: number
		total_cost_usd: number
		input_tokens: number
		output_tokens: number
		cache_tokens: number
	}
}

export interface EventResponse {
	id: number
	workspaceId: string
	actorId: string
	action: string
	entityType: string
	entityId: string
	data: Record<string, unknown> | null
	createdAt: string | null
	/** Pre-formatted human-readable sentence (populated by /api/objects/:id/graph; absent on other event endpoints). */
	description?: string
}

/** `POST /events`: the comment, plus what happened when the reply was a tap on a status button. */
export interface CreateCommentResponse extends EventResponse {
	status_action?: {
		applied: boolean
		object_id: string
		status?: string
		reason?: 'moved_on' | 'not_found' | 'invalid_status'
		current_status?: string | null
	}
}

export interface CreateCommentInput {
	entity_id: string
	content: string
	mentions?: string[]
	parent_event_id?: number
	attachment_file_ids?: string[]
	/** Structured extras the backend already accepts on `POST /events`
	 *  (`createCommentSchema.metadata`, a `safeMetadataSchema` record). The UI
	 *  writes `{ refs: string[] }` from "Reference an object". Options for the
	 *  reader to pick from do not live here — that is `decision`. */
	metadata?: Record<string, unknown>
}

// Imports
export interface CsvOptions {
	delimiter?: ',' | ';' | '\t' | '|'
	encoding?: 'utf-8' | 'latin-1'
}

export interface ImportResponse {
	id: string
	workspaceId: string
	status: string
	fileName: string
	fileType: string
	totalRows: number | null
	processedRows: number
	successCount: number
	/** Rows that matched an existing object and were left alone */
	skippedCount: number
	/** Rows that matched an existing object and were merged into it */
	updatedCount: number
	errorCount: number
	mapping: ImportMappingInput | null
	preview: ImportPreview | null
	errors: ImportError[] | null
	source: string
	createdBy: string
	createdAt: string | null
	updatedAt: string | null
	completedAt: string | null
}

export type ImportListItem = Omit<ImportResponse, 'mapping' | 'preview' | 'errors'>

export interface ImportPreview {
	columns: string[]
	sampleRows: Record<string, string>[]
	totalRows: number
}

export interface ImportError {
	row: number
	column?: string
	message: string
	value?: string
}

export interface ColumnMappingInput {
	sourceColumn: string
	targetField: string
	transform: 'none' | 'date' | 'number' | 'boolean'
	skip: boolean
}

export interface TypeMappingInput {
	objectType: string
	columns: ColumnMappingInput[]
	defaultStatus?: string
	/** `title` or `metadata.<field>` — rows matching an existing object on this field aren't re-created */
	matchOn?: string
}

export interface RelationshipMappingInput {
	sourceType: string
	relationshipType: string
	targetType: string
}

export interface ImportMappingInput {
	typeMappings: TypeMappingInput[]
	relationships?: RelationshipMappingInput[]
	csvOptions?: CsvOptions
	/** What happens to a row that matches an existing object. Absent means `skip`. */
	onMatch?: 'skip' | 'update'
}

/** Which surface started an install; absent means the catalogue card. */
export type InstallSource = 'detail' | 'public_site'

export type MarketplaceItemType = 'actor' | 'trigger' | 'skill' | 'integration'

export interface MarketplaceLoopSummary {
	id: string
	name: string
	slug: string
	description: string
	version: string
	use_case: string | null
	item_types: MarketplaceItemType[]
	/** A listing that is one agent with no flow page: shown with an Agent label, opens a chat on install. */
	agent_only?: boolean
	created_at: string | null
	updated_at: string | null
}

export interface MarketplaceLoopItem {
	id: string
	loop_id: string
	item_type: MarketplaceItemType
	source_item_id: string
	item_snapshot: Record<string, unknown>
	created_at: string | null
}

export interface MarketplaceLoopCounts {
	total: number
	by_type: Record<MarketplaceItemType, number>
	by_use_case: Record<string, number>
}

export interface MarketplaceLoopsListResponse {
	loops: MarketplaceLoopSummary[]
	counts: MarketplaceLoopCounts
}

export interface MarketplaceLoopDetailResponse {
	loop: MarketplaceLoopSummary
	items: MarketplaceLoopItem[]
}

export interface MarketplaceItemInstallResponse {
	id: string
	item_type: MarketplaceItemType
	name: string
}

export interface MarketplaceItemInstalledEntry {
	marketplace_item_id: string
	entity_id: string
	entity_type: 'actor' | 'trigger' | 'skill' | 'integration'
}

export interface MarketplaceItemsInstalledResponse {
	items: MarketplaceItemInstalledEntry[]
}

export interface InstalledLoopRow {
	id: string
	workspaceId: string
	sourceLoopId: string
	objectId: string | null
	loopName: string
	installedVersion: string
	isLocked: boolean
	forkedAt: string | null
	installedAt: string | null
	updatedAt: string | null
	availableVersion: string
	hasUpdate: boolean
}

export interface InstalledLoopsListResponse {
	installs: InstalledLoopRow[]
}

export interface InstalledLoopInstallResponse {
	id: string
	workspaceId: string
	sourceLoopId: string
	objectId: string | null
	installedVersion: string
	isLocked: boolean
	forkedAt: string | null
	installedAt: string | null
	updatedAt: string | null
	provisioned: { actors: number; triggers: number; skills: number; integrations: number }
	/** Agent-only installs: the direct message where the agent says hello (null when it could not be opened). */
	chatId?: string | null
}

interface InstalledLoopForkResponse {
	id: string
	workspaceId: string
	sourceLoopId: string
	objectId: string | null
	installedVersion: string
	isLocked: boolean
	forkedAt: string | null
	installedAt: string | null
	updatedAt: string | null
	detached: { actors: number; triggers: number; skills: number; integrations: number }
}

export interface DineroReviewLine {
	description: string | null
	amount: number | null
	account: number | null
	counter_account: number | null
	vat_code: string | null
}

export interface DineroReceipt {
	file_name: string | null
	file_guid: string | null
	reference: string | null
}

export interface DineroVatEntry {
	event_id: number
	voucher_date: string | null
	description: string | null
	account: number | null
	amount_incl_vat: number
	vat_amount: number | null
	net_amount: number | null
	receipt: DineroReceipt | null
}

export interface DineroVatLine {
	vat_code: string | null
	direction: 'input' | 'output' | 'none' | 'unknown'
	rate: number | null
	lines: number
	amount_incl_vat: number
	vat_amount: number | null
	net_amount: number | null
	entries: DineroVatEntry[]
}

export interface DineroVatCheckNote {
	note: { id: string; title: string; created_at: string | null } | null
}

export interface DineroVatReport {
	from: string
	to: string
	lines: DineroVatLine[]
	totals: {
		input_vat: number
		output_vat: number
		complete: boolean
		uncalculated_lines: number
	}
	figures_hash: string
	notice: string
}

export interface DineroReviewItem {
	event_id: number
	at: string | null
	tool: string
	outcome: string
	booked: boolean
	voucher_date: string | null
	lines: DineroReviewLine[]
	receipt: DineroReceipt | null
	result: string | null
	reverses_event_id: number | null
	reversed_by_event_id: number | null
	can_reverse: boolean
	cannot_reverse_because: string | null
}

export interface DineroReviewLog {
	from: string
	to: string
	items: DineroReviewItem[]
	figures_hash: string
	approval: { approved_by: string; approved_at: string; figures_hash: string } | null
	truncated: boolean
}

export interface DineroFilingHandoff {
	from: string
	to: string
	approved_by: string
	approved_at: string
	figures_hash: string
	figures: DineroVatLine[]
	figures_note: string
	steps: string[]
	year_end_steps: string[]
	notice: string
}

export interface DineroReverseResult {
	outcome: 'success' | 'error'
	message: string | null
	reversal_event_id: number
}

// --- Gate records (the Why page). Same shapes as apps/dev/src/lib/mandates/why.ts and replay.ts.

export type GateInitiator = 'person' | 'routine' | 'agent' | 'unknown'
export type GateOutcomeValue = 'allow' | 'check' | 'ask' | 'refuse'

/** A link of the chain: either recorded with its value, or not recorded. */
export type GateLinked<T> = { recorded: true; value: T } | { recorded: false }

export interface GateRecordListItem {
	eventId: number
	at: string | null
	entityType: string
	entityId: string
	agentId: string | null
	kind: string | null
	outcome: GateOutcomeValue | null
	initiator: GateInitiator
	nobodyWatching: boolean
	rehearsed: boolean
}

export interface GateRecordListResponse {
	items: GateRecordListItem[]
	next_cursor: number | null
}

export interface GateWhyOutcome {
	eventId: number
	at: string | null
	outcome: string
	done: 'unverified' | 'reported' | 'confirmed' | 'verified'
	reference: string | null
}

export interface GateWhyRowChange {
	eventId: number
	at: string | null
	kind: 'dropped' | 'restored'
	rowId: string
	detail: string
}

export interface GateWhyDecision {
	eventId: number
	at: string | null
	outcome: GateOutcomeValue
	wording: { cause: string; changedBy: string; text: string }
	rehearsed: boolean
	initiator: GateInitiator
	nobodyWatching: boolean
	agent: GateLinked<{ id: string; name: string | null }>
	startedBy: GateLinked<{ eventId: number; action: string; at: string | null }>
	session: GateLinked<{
		id: string
		spawnedBySessionId: string | null
		conversationId: string | null
	}>
	model: GateLinked<{ provider: string | null; model: string | null }>
	rule: GateLinked<{
		rule: string
		rowId: string | null
		tier: string | null
		floorId: string | null
	}>
	check: GateLinked<{ result: string; sourceTag: string | null }>
	decidedBy: GateLinked<'gate'>
	shadow: GateLinked<'pass' | 'block' | 'unknown'>
	outcomes: GateWhyOutcome[]
	result: GateLinked<GateWhyOutcome>
	rowChanges: GateWhyRowChange[]
	replayable: boolean
	corrects: number | null
}

export interface GateWhyChain {
	entityId: string
	decisions: GateWhyDecision[]
}

export type GateReplayControl =
	| 'level'
	| 'row'
	| 'floor'
	| 'own_work'
	| 'initiator'
	| 'checker'
	| 'window'

export interface GateReplayRow {
	control: GateReplayControl
	before: string
	now: string
	differs: boolean
	note: string | null
}

export type GateReplayResult =
	| {
			status: 'ok'
			thenOutcome: GateOutcomeValue
			nowOutcome: GateOutcomeValue
			changed: boolean
			summary: string
			thenWording: string
			nowWording: string
			rows: GateReplayRow[]
	  }
	| { status: 'inputs_not_recorded'; message: string }

/** The one autonomy page's shapes. The ladder answer is the strictest of level and row. */
export type MandateRung = 'off' | 'read' | 'ask' | 'check' | 'do' | 'refuse' | 'unknown'

export interface MandateLadderCell {
	agentId: string
	agentName: string
	level: 'none' | 'read' | 'draft' | 'read_write'
	rung: MandateRung
	rungLabel: string
	cause: 'level' | 'default' | 'row' | 'read' | 'off' | 'refuse' | 'needs_full' | 'unknown'
	causeLabel: string
	rowId: string | null
}

export interface MandateLadderGroup {
	key: string
	label: string
	draft: boolean
	onlyReadOrFull: boolean
	cells: MandateLadderCell[]
}

export interface MandateLadderIntegration {
	integrationId: string
	provider: string
	name: string
	wholeIntegration: boolean
	groups: MandateLadderGroup[]
}

export interface MandateRowHistory {
	at: string
	kind: 'dropped' | 'restored'
	from: string | null
	to: string | null
	cause: string | null
	eventId: number
}

export interface MandateRowEffective {
	agentId: string
	agentName: string
	rung: MandateRung
	rungLabel: string
	cause: string
	causeLabel: string
}

/** The fixed rehearsal bar for a kind: 30 cases a person edited or rejected, and a false pass rate under the bar. */
export interface MandateRehearsalBar {
	needed: number
	falsePassBar: number
	hardCases: number
	judged: number
	falsePassRate: number | null
	allowed: boolean
	reason: string
}

export interface MandateRow {
	id: string
	agentId: string | null
	agentName: string | null
	kind: string
	kindLabel: string
	audience: MandateAudienceValue | null
	initiator: MandateInitiatorValue | null
	tier: MandateTierValue
	tierLabel: string
	source: string
	maxAmount: number | null
	maxPerDay: number | null
	actionTypes: string[] | null
	effective: MandateRowEffective[]
	history: MandateRowHistory[]
	/** Where this row's kind stands against the fixed rehearsal bar. */
	bar: MandateRehearsalBar
}

export interface MandateCheckerStat {
	kind: string
	kindLabel: string
	cases: number
	agreement: number
	falsePasses: number
	falseBlocks: number
	unknown: number
	hardCases: number
	judged: number
	falsePassRate: number | null
	bar: MandateRehearsalBar
}

/** The rehearsal count and false pass rate per kind, from rehearsed runs only. */
export interface MandateRehearsalStat {
	kind: string
	kindLabel: string
	cases: number
	pending: number
	hardCases: number
	judged: number
	falsePasses: number
	falsePassRate: number | null
}

/** One rehearsed run waiting for the owner's good, edit or reject tap. */
export interface MandatePendingRehearsal {
	caseId: string
	decisionEventId: number
	kind: string
	kindLabel: string
	tool: string | null
	flowId: string | null
	flowTitle: string | null
	agentId: string | null
	agentName: string | null
	proposedText: string
	createdAt: string
}

export interface MandateStandingRuleOffer {
	key: string
	agentId: string
	agentName: string
	kind: string
	kindLabel: string
	audience: MandateAudienceValue
	clean: number
	tier: MandateTierValue
}

export interface MandatePilotFlow {
	id: string
	title: string
}

export interface MandateOverviewGrant {
	integrationId: string
	agentId: string
	access: 'none' | 'read' | 'draft' | 'read_write'
	groupLevels: Record<string, 'read' | 'draft' | 'read_write'>
}

/** One held action, same shape as GET /api/held-sends (apps/dev/src/routes/held-sends.ts). */
export interface HeldActionRow {
	id: string
	object_id: string
	kind: string
	agent_id: string
	agent_name: string | null
	status: 'held' | 'claimed' | 'released' | 'cancelled' | 'asked' | 'failed'
	/** One honest sentence, shown unchanged: "Waiting, cancel until 14:20" or "Sent 14:20". */
	status_line: string
	/** The taps open now. Cancel only while it waits, Mark wrong only after it went. */
	actions: { cancel: boolean; mark_wrong: boolean }
	release_at: string
}

/** Same shape as GET /api/access/protections (apps/dev/src/routes/access-stops.ts). */
export interface AccessProtectionsResponse {
	protections: Array<{
		protection: string
		mode: 'shadow' | 'on'
		shadow_started_at: string | null
		decide_by: string | null
		would_have_stopped_30_days: number
		set_by: string | null
		set_at: string | null
		locked: boolean
	}>
}

/** Same shape as apps/dev/src/lib/mandates/grants-page.ts and the Mandat page's snapshot. */
export interface GrantsPageResponse {
	v: 1
	canEdit: boolean
	/** Every Stop that is on now. agent null is the Stop of the whole workspace. */
	stops: Array<{ agent: string | null; by: string | null; at: string; reason?: string | null }>
	agents: Array<{ id: string; name: string }>
	things: Array<{
		id: string
		capability: string
		name: string
		provider: string
		only: Array<'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'>
		hasGroupLevels: boolean
		tools: Array<{
			name: string
			tag: 'read' | 'change' | 'send' | 'spend' | 'delete'
			group: string | null
		}>
		groups: Array<{ key: string; label: string }>
		changedTools: string[]
		/** Only a tool server has one. */
		trust?: {
			state: 'trusted' | 'unknown' | 'changed' | 'flagged'
			label: string
			trustedBy: string | null
			trustedAt: string | null
			newTools: string[]
			flaggedTools: string[]
			declared: boolean
			unpinned: boolean
		}
	}>
	grants: Array<{
		agent: string
		thing: string
		rung: 'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'
		store: 'grants' | 'level'
		narrowedBy: number
		groupRungs: Record<string, 'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'>
		limits: Array<{
			rung: 'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'
			audience: string | null
			initiator: string | null
			maxAmount: number | null
			maxPerDay: number | null
			actionTypes: string[] | null
		}>
	}>
	stepUps: Array<{
		agent: string
		thing: string
		to: 'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'
		clean: number
		checkerAgreed: number | null
		boundPercent: number
	}>
	floors: Array<{ id: string; name: string }>
}

/** Same shape as apps/dev/src/lib/mandates/who-may.ts and the Mandat module's WhoMayData. */
export interface WhoMayResponse {
	v: 1
	canEdit: boolean
	thing: { id: string; name: string; provider: string }
	agents: Array<{ id: string; name: string }>
	capabilities: Array<{
		kind: string
		label: string
		tiers: Array<'ask' | 'check_then_do' | 'do_and_tell'>
		scopes: { audience: boolean; initiator: boolean }
		editable: boolean
		rules: Array<{
			id: string
			agentId: string | null
			agentName: string | null
			audience: 'internal' | 'existing_thread' | 'warm_contact' | 'first_contact' | 'public' | null
			initiator: 'person' | 'routine' | 'agent' | 'unknown' | null
			tier: 'ask' | 'check_then_do' | 'do_and_tell'
			maxAmount: number | null
			maxPerDay: number | null
			actionTypes: string[] | null
			source: string
			sentence: string
		}>
	}>
}

export interface MandatesOverviewResponse {
	canEdit: boolean
	agents: Array<{ id: string; name: string }>
	ladder: MandateLadderIntegration[]
	grants: MandateOverviewGrant[]
	rows: MandateRow[]
	floors: Array<{ id: string; label: string }>
	checker: MandateCheckerStat[]
	/** Rehearsal count and false pass rate per kind, from rehearsed runs only. */
	rehearsal: MandateRehearsalStat[]
	/** Runs waiting for the owner's verdict. Empty unless the caller may judge them. */
	rehearsals: MandatePendingRehearsal[]
	offers: MandateStandingRuleOffer[]
	pilot: MandatePilotFlow[]
	kindChoices: Array<{ kind: string; label: string }>
	limits: string[]
	notes: { off: string; groups: string; effective: string }
}

export type MandateTierValue = 'ask' | 'check_then_do' | 'do_and_tell'
export type MandateAudienceValue =
	| 'internal'
	| 'existing_thread'
	| 'warm_contact'
	| 'first_contact'
	| 'public'
export type MandateInitiatorValue = 'person' | 'routine' | 'agent' | 'unknown'

export interface MandateRowBody {
	agent_id: string | null
	kind: string
	audience: MandateAudienceValue | null
	initiator: MandateInitiatorValue | null
	tier: MandateTierValue
	max_amount: number | null
	max_per_day: number | null
	action_types?: string[] | null
	source?: 'person' | 'earned'
}

export interface MandateRehearsalVerdictBody {
	decision_event_id: number
	verdict: 'good' | 'edit' | 'reject'
	edited_text?: string
	reason?: string
}

export interface MandateReplayPreview {
	examined: number
	changed: number
	examples: Array<{
		eventId: number
		thenOutcome: GateOutcomeValue
		nowOutcome: GateOutcomeValue
		summary: string
	}>
	summary: string
}

/** One agent's day against its caps (GET /access/agents/:id/activity-today). Ids, kinds and counts only. */
export interface ActivityTodayView {
	agent_id: string
	day: string
	paused: boolean
	counts: { capability: string; tag: string; used: number; limit: number | null }[]
	spend: { used_kr: number; limit_kr: number | null }
	cancel_window_minutes: number
	/** What a person set. Null for a field left at its default. */
	set: {
		send_cap: number | null
		spend_cap: number | 'none' | null
		cancel_window_minutes: number | null
	}
	waiting: {
		id: string
		kind: string
		tool_name: string | null
		release_at: string
		status_line: string
		cancel: boolean
	}[]
	counted: { at: string; capability: string; tag: string; count: number }[]
}

export interface AgentLimitsBody {
	send_cap?: 10 | 20 | 50 | null
	spend_cap?: 500 | 2000 | 'none' | null
	cancel_window_minutes?: 1 | 5 | 15 | null
}
