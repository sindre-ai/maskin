/**
 * Thin HTTP client for the LinkedIn v2 Messaging API. v1 paths
 * (`/api/v1/messages`, `/api/v1/chats*`) are gone — v2 puts `account_id` in
 * the URL path and renames the send-recipients field. See
 * https://developer.unipile.com/v2.0/docs/migration-messaging-api.
 *
 * Interface, not tight coupling — this is the seam the bet's architecture
 * paragraph names: swapping to Postpress or SocialAPI.ai only means writing a
 * second implementation of `LinkedInClient`. The route handler is the only
 * consumer, and it depends on the shape, not the concrete class.
 *
 * All methods return `LinkedInHttpResult` (raw status + body) rather than a
 * classified error, so the classification lives in one place — errors.ts.
 * That keeps this file dumb HTTP and every retry/taxonomy decision reviewable
 * in a single spot.
 */
import { INMAIL_CHAT_SPECIFICS, type LinkedInInmailCreditsQuery, inmailCreditsPath } from './inmail'
import {
	type LinkedInCancelRelationRequestPayload,
	type LinkedInListRelationRequestsQuery,
	cancelRelationRequestPath,
	listRelationRequestsPath,
} from './invitations'

export type LinkedInHttpResult<TBody = unknown> = {
	status: number
	body: TBody
	headers: Record<string, string>
}

export type LinkedInSendMessagePayload = {
	account_id: string
	recipient_urn: string
	body: string
	/**
	 * Optional attachments. Passed through to Unipile verbatim; each entry
	 * carries `send_mode` (native vs file) so the messaging surface can decide
	 * whether the file is inlined into the DM or delivered as a hosted link.
	 * The array shape (mixed-type refinement) is validated at the tool
	 * boundary — the client is dumb HTTP.
	 */
	attachments?: unknown[]
	/** Defaults to `DEFAULT_LINKEDIN_INBOX`. */
	inbox_id?: string
	/**
	 * Start the chat as a classic InMail, which spends one credit. Only `send_inmail` sets it.
	 * A wrong key is silently a plain chat start, so the body is pinned by a test (see inmail.ts).
	 */
	inmail?: boolean
}

export type LinkedInReplyPayload = {
	account_id: string
	thread_id: string
	body: string
	/** Same shape and meaning as on {@link LinkedInSendMessagePayload}; omitted when empty. */
	attachments?: unknown[]
}

export type LinkedInListConversationsQuery = {
	account_id: string
	cursor?: string
	limit?: number
	/** Defaults to `DEFAULT_LINKEDIN_INBOX`. */
	inbox_id?: string
}

/**
 * `GET /v2/{account_id}/users/{user_id}/chat` — reference: "Get a User Chat".
 * Resolves the existing 1-to-1 chat with one person. `user_id` is the
 * provider id (ACo...), not the public handle.
 */
export type LinkedInUserChatQuery = {
	account_id: string
	user_id: string
}

/**
 * LinkedIn's primary inbox. `GET /v2/{account_id}/inboxes` lists the rest
 * (CLASSIC_ARCHIVED, …); the primary one is what "my conversations" means and
 * is the only inbox this surface reads today.
 */
export const DEFAULT_LINKEDIN_INBOX = 'CLASSIC_PRIMARY'

/**
 * Response envelope LinkedIn v2 sends on message-send, per the v2 reference:
 *   - start-chat (`/inboxes/:id/chats/send`)  → { object: 'ChatStarted', chat_id, message_id }
 *   - in-chat send (`/chats/:id/messages/send`) → { object: 'MessageSent', message_id }
 *
 * `message_id` is `string | string[] | null` — an array when attachments are
 * delivered as separate messages, null when nothing was sent. `id` is kept
 * only as a tolerated alias; v2 does not emit it. The route's
 * `normalizeSendResponse` reads all three forms and never turns an
 * unreadable id on a 2xx into an error — the message is already gone.
 */
export type LinkedInSendMessageResponse = {
	object?: string
	chat_id?: string
	message_id?: string | string[] | null
	/** Not emitted by v2; tolerated alias only. */
	id?: string
	sent_at?: string
}

/**
 * The MCP-facing conversation shape. This is OUR contract with agents, not
 * LinkedIn's wire shape — v2 chats arrive as { id, user_id,
 * last_message_timestamp, unread_count, last_message } and are mapped onto
 * this by `normalizeListResponse` in the route. Keeping the two separate is
 * what let the v1→v2 wire change land without agents seeing a shape change.
 */
export type LinkedInConversation = {
	thread_id: string
	participants: Array<{ recipient_urn: string; display_name: string }>
	last_message_at: string
	unread_count: number
	preview: string
}

/**
 * v2 returns the page under `data`. `conversations`/`items` remain as
 * tolerated aliases; elements are raw wire chats, not `LinkedInConversation`.
 */
export type LinkedInListConversationsResponse = {
	data?: unknown[]
	items?: unknown[]
	conversations?: unknown[]
	next_cursor?: string
	cursor?: string
}

/** `GET /v2/{account_id}/chats/{chat_id}/messages` */
export type LinkedInListMessagesQuery = {
	account_id: string
	chat_id: string
	cursor?: string
	limit?: number
}

/** `GET /v2/{account_id}/users/me/relations` — the account's connections. */
export type LinkedInListRelationsQuery = {
	account_id: string
	cursor?: string
	limit?: number
}

/**
 * `POST /v2/{account_id}/linkedin/search`
 *
 * LinkedIn takes a LinkedIn search URL rather than structured filters, so the
 * caller supplies either `keywords` (we build the URL) or an explicit `url`
 * copied from a LinkedIn search the user already refined in the browser.
 */
export type LinkedInSearchPeopleQuery = {
	account_id: string
	keywords?: string
	url?: string
	cursor?: string
	limit?: number
}

/** `GET /v2/{account_id}/users/{identifier}` */
export type LinkedInGetProfileQuery = {
	account_id: string
	/**
	 * Public identifier ("janedoe"), provider id, or `me`. A member-shaped
	 * LinkedIn URN is accepted and reduced to its bare provider id before the
	 * request goes out — see `normalizeProfileIdentifier`.
	 */
	identifier: string
	/**
	 * Extra profile sections to pull, as Unipile v2 `with_sections` values (e.g.
	 * `linkedin_experience`). Omit for the base profile: the param is only sent
	 * when set, because LinkedIn may throttle section pulls and callers that do
	 * not need them should pay nothing.
	 */
	with_sections?: readonly string[]
}

/**
 * Member-shaped LinkedIn URN prefixes the provider hands back to callers.
 * `get_profile` round-trips whatever `search_people` / `list_connections`
 * surfaced, and those surface URNs — `urn:li:fsd_profile:<id>` off the
 * provider's own payloads, `urn:li:person:<id>` from fan-out/enumeration. The
 * `users/{identifier}` route accepts only the bare provider id or the public
 * handle, so a URN passed verbatim faults with `INVALID_INPUT`.
 */
const LINKEDIN_MEMBER_URN_PREFIXES = [
	'urn:li:fsd_profile:',
	'urn:li:person:',
	'urn:li:member:',
] as const

/**
 * Reduce a member identifier to the form `users/{identifier}` accepts: strip a
 * member-shaped LinkedIn URN prefix down to its bare provider id. Public
 * handles, bare provider ids, and `me` pass through untouched. Pure, so the
 * outgoing path can be asserted directly.
 */
export function normalizeProfileIdentifier(identifier: string): string {
	const trimmed = identifier.trim()
	for (const prefix of LINKEDIN_MEMBER_URN_PREFIXES) {
		if (trimmed.toLowerCase().startsWith(prefix)) return trimmed.slice(prefix.length)
	}
	return trimmed
}

/**
 * `GET /v2/{account_id}/linkedin/company/pages` — pages the connected LinkedIn
 * member admins, per spec §1.4 step 2. This is a v2 LinkedIn-specific route
 * (not the generic Unipile `pages` route) and returns one entry per admined
 * page. The live v2 body carries `object`, `id`, `name`, `mailbox_id` and
 * `messaging_enabled` only (verified against api.unipile.com on 2026-12-14);
 * the older v1 shape carried `object_urn` and `public_identifier` instead of
 * `id`, which is why the type below accepts both and the fan-out reader
 * derives the organization URN from `id` when `object_urn` is absent. The
 * R11-A connect-callback path calls it right after `getProfile('me')` and
 * hands each entry to `registerLinkedInMcpInstance(cfg)` (see spec §2 +
 * §1.4).
 */
export type LinkedInListManagedPagesQuery = {
	account_id: string
	cursor?: string
	limit?: number
}

/**
 * One admined page, in either the v2 shape or the older v1 shape. `id` is the
 * numeric company id the v2 list sends and the source of the organization URN
 * (`urn:li:organization:{id}`). `object_urn` and `public_identifier` are the
 * v1 fields; v2 returns `public_identifier` only from the single-company
 * profile call, so the reader falls back to `id` for the identity slug when
 * the list omits it. `messaging_enabled` gates the §2 messaging suite: pages
 * that are publish-only never get `__send_message`/`__reply` registered on
 * their instance.
 */
export type LinkedInManagedPage = {
	object?: 'CompanyPage' | 'ManagedCompanyPage'
	id?: string
	object_urn?: string
	public_identifier?: string
	/** v1 alias for `id`. */
	provider_id?: string
	name?: string
	mailbox_id?: string | null
	messaging_enabled?: boolean
}

export type LinkedInListManagedPagesResponse = {
	object?: string
	data?: LinkedInManagedPage[]
	next_cursor?: string
}

/**
 * `POST /v2/{account_id}/users/me/relation-requests` — send a LinkedIn
 * connection invitation to a member.
 *
 * `user_id` is the LinkedIn provider id of the target member — the same
 * opaque id that `recipient_urn` carries elsewhere on this interface (from
 * `linkedin_search_people`, `linkedin_list_connections`, etc.). Pass it
 * through verbatim.
 *
 * `message` is the optional invite note. LinkedIn enforces the length limit
 * server-side (currently 200 chars on the wire); we deliberately do NOT
 * pre-validate here so a wire-side limit change surfaces as a normal
 * `INVALID_INPUT` classification rather than a client-side rejection that
 * lies about the real constraint.
 */
export type LinkedInConnectionRequestPayload = {
	account_id: string
	user_id: string
	message?: string
}

/**
 * Response envelope LinkedIn v2 sends on a successful connection request.
 * Fields are optional because the API surface is thinner than messaging —
 * some tenants get `{ object: 'UserInvitationSent', invitation_id }`, others
 * a bare 200 with no body. The operation layer treats a 2xx as success
 * regardless.
 */
export type LinkedInConnectionRequestResponse = {
	object?: string
	invitation_id?: string
	sent_at?: string
}

/** Every paged v2 read returns its page under `data` with a `next_cursor`. */
export type LinkedInPagedResponse = {
	data?: unknown[]
	next_cursor?: string
}

// ── Content / community verbs (Task 7b) ──────────────────────────────────
//
// LinkedIn v2 uses one create-post endpoint (`POST /posts`) for both personal
// and business-page publishes; `post_as` selects the page URN when publishing
// as a page. `comment_as` is the equivalent for commenting from a page — not
// wired in v1 of this bet (the six content tools shape shipping now covers
// personal-profile commenting; page commenting is a follow-on).
//
// Every payload flows straight into a JSON body — no client-side clamping of
// `text` length, no client-side URN validation. The 3000-char LinkedIn limit
// is enforced by LinkedIn/LinkedIn and surfaces as a LINKEDIN_POST_TOO_LONG
// classification (see errors.ts). Trusting the caller here keeps the seam
// thin: the moment we start validating shape locally, changing LinkedIn's
// rules requires a client update rather than an operations-layer one.

/**
 * One tag in a post, edit, comment or reply. `{{0}}` in the text is replaced by the first
 * entry's name and made a clickable tag, `{{1}}` by the second, and so on. This is Unipile's
 * documented shape for comments; the same shape is sent on posts and edits, where the public
 * docs say nothing, so it is unverified there. Left out of the body when there are no tags, so a
 * plain-text call sends exactly what it always did.
 */
export type LinkedInMention = {
	name: string
	profile_id: string
}

export type LinkedInPublishPostPayload = {
	account_id: string
	text: string
	mentions?: LinkedInMention[]
	/**
	 * Present when publishing as a business page. Callers hold the company URN
	 * (`urn:li:organization:12345`); `publishPost` reduces it to the plain id
	 * (`12345`) the v2 route takes — see `normalizePostAs`.
	 */
	post_as?: string
	attachments?: unknown[]
	can_read?: string
	can_comment?: string
	quoted_post_id?: string
	specifics?: Record<string, unknown>
}

/**
 * `PATCH /v2/{account_id}/posts/{post_id}` — LinkedIn v2 edit-post.
 *
 * LinkedIn v2 only lets an author mutate `text` and `can_comment` on a post
 * already published — attachments are FROZEN at publish (see the spec §3.1 /
 * §4.2 rationale). No `post_as`: R11-A pre-scopes the acting identity, so the
 * URL's `account_id` is already the right one and LinkedIn refuses edits from
 * a different author with POST_NOT_FOUND.
 */
export type LinkedInEditPostPayload = {
	account_id: string
	post_id: string
	text?: string
	mentions?: LinkedInMention[]
	can_comment?: 'anyone' | 'connections' | 'no_one'
}

/**
 * `DELETE /v2/{account_id}/posts/{post_id}` — LinkedIn v2 delete-post.
 *
 * Irreversible on LinkedIn's side. LinkedIn returns 204 on success; a SECOND
 * call for the same post_id returns POST_NOT_FOUND, which the operations
 * layer treats as a successful no-op.
 */
export type LinkedInDeletePostPayload = {
	account_id: string
	post_id: string
}

export type LinkedInCommentOnPostPayload = {
	account_id: string
	post_id: string
	text: string
	mentions?: LinkedInMention[]
}

export type LinkedInReplyToCommentPayload = {
	account_id: string
	comment_id: string
	text: string
	mentions?: LinkedInMention[]
}

export type LinkedInReadPostCommentsQuery = {
	account_id: string
	post_id: string
	cursor?: string
	limit?: number
}

export type LinkedInRetrievePostQuery = {
	account_id: string
	post_id: string
}

export type LinkedInListReactionsQuery = {
	account_id: string
	post_id: string
	cursor?: string
	limit?: number
}

export type LinkedInCountCommentsQuery = {
	account_id: string
	post_id: string
}

/**
 * `DELETE /v2/accounts/{account_id}` — Unipile's account-level delete
 * (P3-B). Payload is the Unipile-issued account id (e.g. `acc_01m2abxf…`),
 * NOT the LinkedIn public slug in `integrations.unipile_acc_slug`.
 *
 * The route is NOT LinkedIn-scoped — it lives at the top-level `/v2/accounts`
 * surface and hangs off every connected provider (LinkedIn, Gmail, WhatsApp,
 * …). Grouped here because the LinkedIn-unipile provider is the only current
 * caller and the client is already the single place that owns the Unipile v2
 * wire shape; a future non-LinkedIn provider that needs the same call points
 * at the same seam rather than re-implementing it.
 *
 * Best-effort by design: the caller treats 404 (already deleted upstream) as
 * success and every other non-2xx as a log-and-continue so the local
 * disconnect never blocks on Unipile's response. See
 * `preDisconnect` in the linkedin-unipile registry entry.
 */
export type LinkedInDeleteAccountPayload = {
	account_id: string
}

/**
 * Response envelope Unipile sends on a successful account delete:
 *   `{ object: 'AccountDeleted' }` (200)
 * The object shape is documented; fields are optional so a tolerated body
 * drift ('object' missing) still parses without turning a 200 into an error.
 */
export type LinkedInDeleteAccountResponse = {
	object?: string
}

const LINKEDIN_ORGANIZATION_URN_PREFIX = 'urn:li:organization:'

/**
 * Reduce a company URN to the plain numeric id the v2 create-post route takes
 * in `post_as` (v2 "Create posts" guide, "Publish on behalf of a company":
 * `post_as: '123456'`). A plain id passes through. Pure, so the outgoing body
 * can be asserted directly.
 */
/** `{ mentions }` when there are tags, `{}` when there are none, so no empty array goes on the wire. */
function mentionsField(mentions: LinkedInMention[] | undefined): { mentions?: LinkedInMention[] } {
	return mentions && mentions.length > 0 ? { mentions } : {}
}

export function normalizePostAs(postAs: string): string {
	const trimmed = postAs.trim()
	if (trimmed.toLowerCase().startsWith(LINKEDIN_ORGANIZATION_URN_PREFIX)) {
		return trimmed.slice(LINKEDIN_ORGANIZATION_URN_PREFIX.length)
	}
	return trimmed
}

/**
 * The same post as multipart/form-data, for a body Unipile refused as too large. Each file goes
 * out as an `attachments[n]` file part (Unipile's "Create a Post" multipart format) and every
 * other field as a text part, nested values in bracket form (`mentions[0][name]`). Null when
 * there is nothing to send as a file, or an attachment is not one of ours (base64 content, type
 * and name), since that body could not be rebuilt faithfully.
 */
function buildPublishPostForm(body: Record<string, unknown>): FormData | null {
	const { attachments, ...fields } = body
	if (!Array.isArray(attachments) || attachments.length === 0) return null
	const files: Array<{ blob: Blob; filename: string }> = []
	for (const item of attachments) {
		const a = item as Record<string, unknown> | null
		if (
			!a ||
			typeof a.content !== 'string' ||
			typeof a.content_type !== 'string' ||
			typeof a.filename !== 'string'
		) {
			return null
		}
		files.push({
			blob: new Blob([Buffer.from(a.content, 'base64')], { type: a.content_type }),
			filename: a.filename,
		})
	}
	const form = new FormData()
	appendFormFields(form, fields)
	files.forEach((f, i) => {
		form.append(`attachments[${i}]`, f.blob, f.filename)
	})
	return form
}

function appendFormFields(form: FormData, value: unknown, prefix?: string): void {
	if (value === undefined || value === null) return
	if (typeof value === 'object') {
		for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
			appendFormFields(form, inner, prefix ? `${prefix}[${key}]` : key)
		}
		return
	}
	if (prefix) form.append(prefix, String(value))
}

export interface LinkedInClient {
	sendMessage(
		payload: LinkedInSendMessagePayload,
	): Promise<LinkedInHttpResult<LinkedInSendMessageResponse | Record<string, unknown>>>
	reply(
		payload: LinkedInReplyPayload,
	): Promise<LinkedInHttpResult<LinkedInSendMessageResponse | Record<string, unknown>>>
	listConversations(
		query: LinkedInListConversationsQuery,
	): Promise<LinkedInHttpResult<LinkedInListConversationsResponse | Record<string, unknown>>>
	getUserChat(query: LinkedInUserChatQuery): Promise<LinkedInHttpResult<Record<string, unknown>>>
	listMessages(
		query: LinkedInListMessagesQuery,
	): Promise<LinkedInHttpResult<LinkedInPagedResponse | Record<string, unknown>>>
	listRelations(
		query: LinkedInListRelationsQuery,
	): Promise<LinkedInHttpResult<LinkedInPagedResponse | Record<string, unknown>>>
	searchPeople(
		query: LinkedInSearchPeopleQuery,
	): Promise<LinkedInHttpResult<LinkedInPagedResponse | Record<string, unknown>>>
	getProfile(query: LinkedInGetProfileQuery): Promise<LinkedInHttpResult<Record<string, unknown>>>
	// Bet aff468ba · InMail credit balance; the reducers live in inmail.ts.
	getInmailCredits(
		query: LinkedInInmailCreditsQuery,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	getManagedCompanyPages(
		query: LinkedInListManagedPagesQuery,
	): Promise<LinkedInHttpResult<LinkedInListManagedPagesResponse | Record<string, unknown>>>
	sendConnectionRequest(
		payload: LinkedInConnectionRequestPayload,
	): Promise<LinkedInHttpResult<LinkedInConnectionRequestResponse | Record<string, unknown>>>
	// Bet aff468ba · sent invitations; the path builders live in invitations.ts.
	listRelationRequests(
		query: LinkedInListRelationRequestsQuery,
	): Promise<LinkedInHttpResult<LinkedInPagedResponse | Record<string, unknown>>>
	cancelRelationRequest(
		payload: LinkedInCancelRelationRequestPayload,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	// Task 7b content/community verbs — see notes above the payload types.
	publishPost(
		payload: LinkedInPublishPostPayload,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	commentOnPost(
		payload: LinkedInCommentOnPostPayload,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	replyToComment(
		payload: LinkedInReplyToCommentPayload,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	readPostComments(
		query: LinkedInReadPostCommentsQuery,
	): Promise<LinkedInHttpResult<LinkedInPagedResponse | Record<string, unknown>>>
	retrievePost(
		query: LinkedInRetrievePostQuery,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	listReactions(
		query: LinkedInListReactionsQuery,
	): Promise<LinkedInHttpResult<LinkedInPagedResponse | Record<string, unknown>>>
	countComments(
		query: LinkedInCountCommentsQuery,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	// R11-B destructive post CRUD.
	editPost(payload: LinkedInEditPostPayload): Promise<LinkedInHttpResult<Record<string, unknown>>>
	deletePost(
		payload: LinkedInDeletePostPayload,
	): Promise<LinkedInHttpResult<Record<string, unknown>>>
	// P3-B symmetric-disconnect + P3-H reconnect-orphan cleanup.
	deleteAccount(
		payload: LinkedInDeleteAccountPayload,
	): Promise<LinkedInHttpResult<LinkedInDeleteAccountResponse | Record<string, unknown>>>
}

/**
 * Build the LinkedIn people-search URL LinkedIn's search endpoint expects.
 * Exported so a test can pin the shape — an agent passes plain keywords and
 * must never have to know LinkedIn's URL format.
 */
export function buildPeopleSearchUrl(keywords: string): string {
	return `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keywords)}`
}

export type LinkedInHttpClientOptions = {
	baseUrl: string
	apiKey: string
	fetchImpl?: typeof fetch
}

/**
 * The fetch wrapper behind `createLinkedInHttpClient`, exported so a sibling
 * client (posts-reads.ts) shares the exact same auth headers, JSON handling and
 * result shape instead of copying them.
 */
export type LinkedInHttpCall = <T>(
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
	path: string,
	body?: unknown,
) => Promise<LinkedInHttpResult<T>>

export function createLinkedInHttpCall(options: LinkedInHttpClientOptions): LinkedInHttpCall {
	const baseUrl = options.baseUrl.replace(/\/+$/, '')
	const fetchFn = options.fetchImpl ?? fetch

	return async function call<T>(
		method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
		path: string,
		body?: unknown,
	): Promise<LinkedInHttpResult<T>> {
		const url = `${baseUrl}${path}`
		// A FormData body goes out as multipart. No Content-Type is set, so fetch adds its own with
		// the boundary; a hand-set one would break the body.
		const isForm = typeof FormData !== 'undefined' && body instanceof FormData
		const init: RequestInit = {
			method,
			headers: {
				'X-API-KEY': options.apiKey,
				Accept: 'application/json',
				...(body === undefined || isForm ? {} : { 'Content-Type': 'application/json' }),
			},
			body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
		}
		const response = await fetchFn(url, init)
		const headers: Record<string, string> = {}
		response.headers.forEach((value, key) => {
			headers[key] = value
		})
		const text = await response.text()
		let parsed: unknown = {}
		if (text.length > 0) {
			try {
				parsed = JSON.parse(text)
			} catch {
				parsed = { raw: text }
			}
		}
		return { status: response.status, body: parsed as T, headers }
	}
}

/**
 * Default fetch-based `LinkedInClient`. Reads LinkedIn's `X-API-KEY` auth
 * header and treats every response as JSON. `UNIPILE_BASE_URL` must NOT
 * include the `/v2` suffix — the path lives here so this client owns the
 * v1 → v2 migration surface in a single spot.
 */
export function createLinkedInHttpClient(options: LinkedInHttpClientOptions): LinkedInClient {
	const call = createLinkedInHttpCall(options)

	return {
		sendMessage(payload) {
			// v1: POST /api/v1/messages with { account_id, recipient, text }
			// v2: POST /v2/{account_id}/inboxes/{inbox_id}/chats/send with
			//     { users_ids, text }. `attendees_ids` → `users_ids` per the
			//     migration doc.
			//
			// NOT `/v2/{account_id}/chats/send` ("Start a Chat") — that is the
			// route for providers with no inbox concept. LinkedIn has inboxes,
			// so it answers 501 `api/not_implemented` there with "Use Start a
			// Chat in the given inbox endpoint", and every attempt to open a
			// NEW thread fails while replies into existing threads keep working.
			// Same trap as `listConversations` below; the correct route is the
			// "Start a Chat from Inbox" reference page.
			//
			// R11-B: `attachments` are folded into the same request body under
			// the wire field name Unipile v2 uses (`attachments`) — omitted
			// when empty/undefined so a text-only send stays identical to the
			// Phase 1 wire body agents and tests already exercise. Each
			// attachment carries its own `send_mode` (native vs file), so the
			// client does no per-entry rewriting.
			const inbox = encodeURIComponent(payload.inbox_id ?? DEFAULT_LINKEDIN_INBOX)
			const body: Record<string, unknown> = {
				users_ids: [payload.recipient_urn],
				text: payload.body,
			}
			if (payload.attachments && payload.attachments.length > 0) {
				body.attachments = payload.attachments
			}
			if (payload.inmail) body.specifics = INMAIL_CHAT_SPECIFICS
			return call(
				'POST',
				`/v2/${encodeURIComponent(payload.account_id)}/inboxes/${inbox}/chats/send`,
				body,
			)
		},
		reply(payload) {
			// v1: POST /api/v1/chats/{id}/messages with { account_id, text }
			// v2: POST /v2/{account_id}/chats/{chat_id}/messages/send with { text }
			// An approved message that carries a file adds `attachments`, folded in the same way
			// as on `sendMessage`; a text-only reply keeps its exact wire body.
			const body: Record<string, unknown> = { text: payload.body }
			if (payload.attachments && payload.attachments.length > 0) {
				body.attachments = payload.attachments
			}
			return call(
				'POST',
				`/v2/${encodeURIComponent(payload.account_id)}/chats/${encodeURIComponent(payload.thread_id)}/messages/send`,
				body,
			)
		},
		listConversations(query) {
			// v1: GET /api/v1/chats?account_id=…
			// v2: GET /v2/{account_id}/inboxes/{inbox_id}/chats?cursor=…&limit=…
			//
			// NOT `/v2/{account_id}/chats` — that route exists but LinkedIn does
			// not implement it, and LinkedIn answers 501 `api/not_implemented`
			// with "Use List inbox Chats endpoint for this provider." Verified
			// against api.unipile.com on 2026-09-04: the inbox route returns real
			// conversations for the same account the bare route rejects.
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const inbox = encodeURIComponent(query.inbox_id ?? DEFAULT_LINKEDIN_INBOX)
			return call(
				'GET',
				`/v2/${encodeURIComponent(query.account_id)}/inboxes/${inbox}/chats${qs ? `?${qs}` : ''}`,
			)
		},
		getUserChat(query) {
			// GET /v2/{account_id}/users/{user_id}/chat → { object: 'ChatLookup', data: [{ chat_id, inbox_id?, has_history? }] }
			const acc = encodeURIComponent(query.account_id)
			return call('GET', `/v2/${acc}/users/${encodeURIComponent(query.user_id)}/chat`)
		},
		listMessages(query) {
			// GET /v2/{account_id}/chats/{chat_id}/messages
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const acc = encodeURIComponent(query.account_id)
			const chat = encodeURIComponent(query.chat_id)
			return call('GET', `/v2/${acc}/chats/${chat}/messages${qs ? `?${qs}` : ''}`)
		},
		listRelations(query) {
			// GET /v2/{account_id}/users/me/relations
			//
			// NOT `/users/relations`: that path matches the `/users/{identifier}`
			// route and resolves "relations" as a profile name, answering 200
			// with a single unrelated person. A wrong-but-successful response is
			// worse than a 404 — it looks like it works.
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const acc = encodeURIComponent(query.account_id)
			return call('GET', `/v2/${acc}/users/me/relations${qs ? `?${qs}` : ''}`)
		},
		searchPeople(query) {
			// POST /v2/{account_id}/linkedin/search with a LinkedIn search URL.
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const acc = encodeURIComponent(query.account_id)
			const url = query.url ?? buildPeopleSearchUrl(query.keywords ?? '')
			return call('POST', `/v2/${acc}/linkedin/search${qs ? `?${qs}` : ''}`, { url })
		},
		getProfile(query) {
			// GET /v2/{account_id}/users/{identifier}; `me` returns the account's
			// own profile. Normalize first: callers round-trip the URN the
			// provider handed them, and this route rejects a URN passed verbatim
			// with INVALID_INPUT.
			const acc = encodeURIComponent(query.account_id)
			const identifier = normalizeProfileIdentifier(query.identifier)
			// Unipile encodes an array query param as one `with_sections` pair
			// per value.
			const params = new URLSearchParams()
			for (const section of query.with_sections ?? []) params.append('with_sections', section)
			const qs = params.toString()
			const path = `/v2/${acc}/users/${encodeURIComponent(identifier)}`
			return call('GET', qs ? `${path}?${qs}` : path)
		},
		getInmailCredits(query) {
			return call('GET', inmailCreditsPath(query.account_id))
		},
		getManagedCompanyPages(query) {
			// GET /v2/{account_id}/linkedin/company/pages — pages the connected
			// LinkedIn member currently admins. The R11-A connect-callback path
			// calls this once per credential; every entry becomes its own MCP
			// instance registered under `linkedin-{acc}-{page_public_identifier}`.
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const acc = encodeURIComponent(query.account_id)
			return call('GET', `/v2/${acc}/linkedin/company/pages${qs ? `?${qs}` : ''}`)
		},
		sendConnectionRequest(payload) {
			// POST /v2/{account_id}/users/me/relation-requests
			// Body carries `user_id` (LinkedIn provider id) and the optional
			// invite `message`. `message` is only serialised when present so a
			// null-vs-absent distinction on LinkedIn's side stays visible.
			const acc = encodeURIComponent(payload.account_id)
			const body: Record<string, unknown> = { user_id: payload.user_id }
			if (payload.message !== undefined) body.message = payload.message
			return call('POST', `/v2/${acc}/users/me/relation-requests`, body)
		},
		listRelationRequests(query) {
			// GET /v2/{account_id}/users/me/relation-requests?type=sent&offset=&limit=.
			// LinkedIn pages this with `offset`, not a cursor.
			return call('GET', listRelationRequestsPath(query))
		},
		cancelRelationRequest(payload) {
			// POST /v2/{account_id}/users/me/relation-requests/{request_id}/cancel.
			// The same call withdraws a sent invite and refuses a received one, so a
			// caller must have confirmed the id is in the sent list first.
			return call('POST', cancelRelationRequestPath(payload))
		},
		publishPost(payload) {
			// POST /v2/{account_id}/posts with {text, post_as?, ...}. Same endpoint
			// serves personal and business-page publish; `post_as` selects the page
			// when publishing as a page, as the plain company id, not the URN.
			// (`as_organization` is the v1.0 field name; v2 does not take it.)
			const { account_id, post_as, mentions, ...rest } = payload
			const withMentions = { ...rest, ...mentionsField(mentions) }
			const body = post_as ? { ...withMentions, post_as: normalizePostAs(post_as) } : withMentions
			const path = `/v2/${encodeURIComponent(account_id)}/posts`
			return call<Record<string, unknown>>('POST', path, body).then(async (result) => {
				// Unipile refuses a JSON body past about 1 MB with 413 "Use multipart body to send larger
				// files", and nothing is posted. Only that answer is retried, as multipart, so a post that
				// already goes through as JSON is sent exactly as before.
				if (result.status !== 413) return result
				const form = buildPublishPostForm(body)
				return form ? call<Record<string, unknown>>('POST', path, form) : result
			})
		},
		commentOnPost(payload) {
			// POST /v2/{account_id}/posts/{post_id}/comments with {text}.
			const acc = encodeURIComponent(payload.account_id)
			const post = encodeURIComponent(payload.post_id)
			return call('POST', `/v2/${acc}/posts/${post}/comments`, {
				text: payload.text,
				...mentionsField(payload.mentions),
			})
		},
		replyToComment(payload) {
			// POST /v2/{account_id}/comments/{comment_id}/replies with {text}.
			const acc = encodeURIComponent(payload.account_id)
			const comment = encodeURIComponent(payload.comment_id)
			return call('POST', `/v2/${acc}/comments/${comment}/replies`, {
				text: payload.text,
				...mentionsField(payload.mentions),
			})
		},
		readPostComments(query) {
			// GET /v2/{account_id}/posts/{post_id}/comments (offset paginated).
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const acc = encodeURIComponent(query.account_id)
			const post = encodeURIComponent(query.post_id)
			return call('GET', `/v2/${acc}/posts/${post}/comments${qs ? `?${qs}` : ''}`)
		},
		retrievePost(query) {
			// GET /v2/{account_id}/posts/{post_id}. Part of the get_post_engagement
			// fan-out: this fetches base post metadata alongside listReactions +
			// countComments.
			const acc = encodeURIComponent(query.account_id)
			const post = encodeURIComponent(query.post_id)
			return call('GET', `/v2/${acc}/posts/${post}`)
		},
		listReactions(query) {
			// GET /v2/{account_id}/posts/{post_id}/reactions (paginated). One leg
			// of the get_post_engagement fan-out — paginated because a viral post
			// can accumulate thousands of reactions and LinkedIn only returns them
			// one page at a time.
			const params = new URLSearchParams()
			if (query.cursor) params.set('cursor', query.cursor)
			if (typeof query.limit === 'number') params.set('limit', String(query.limit))
			const qs = params.toString()
			const acc = encodeURIComponent(query.account_id)
			const post = encodeURIComponent(query.post_id)
			return call('GET', `/v2/${acc}/posts/${post}/reactions${qs ? `?${qs}` : ''}`)
		},
		countComments(query) {
			// GET /v2/{account_id}/posts/{post_id}/comments?limit=1 as a stand-in
			// for a dedicated count endpoint — LinkedIn v2 exposes total via the
			// page envelope's `paging.total_count` on the same list route. The
			// operations layer reads that field rather than counting the items
			// returned. If LinkedIn ships a dedicated /comments/count route, only
			// this method needs to change.
			const acc = encodeURIComponent(query.account_id)
			const post = encodeURIComponent(query.post_id)
			return call('GET', `/v2/${acc}/posts/${post}/comments?limit=1`)
		},
		editPost(payload) {
			// PATCH /v2/{account_id}/posts/{post_id} with { text?, can_comment? }.
			// LinkedIn v2 refuses edits on a post authored by a different identity
			// with POST_NOT_FOUND (see errors.ts). Body carries ONLY the fields
			// the caller wants to change — omitted fields leave LinkedIn's stored
			// value alone. No `attachments`: LinkedIn v2 freezes those at publish.
			const acc = encodeURIComponent(payload.account_id)
			const post = encodeURIComponent(payload.post_id)
			const body: Record<string, unknown> = {}
			if (payload.text !== undefined) body.text = payload.text
			Object.assign(body, mentionsField(payload.mentions))
			if (payload.can_comment !== undefined) body.can_comment = payload.can_comment
			return call('PATCH', `/v2/${acc}/posts/${post}`, body)
		},
		deletePost(payload) {
			// DELETE /v2/{account_id}/posts/{post_id}. LinkedIn returns 204 on
			// success; a SECOND call for the same id returns POST_NOT_FOUND, which
			// the operations layer treats as a successful no-op (spec §5).
			const acc = encodeURIComponent(payload.account_id)
			const post = encodeURIComponent(payload.post_id)
			return call('DELETE', `/v2/${acc}/posts/${post}`)
		},
		deleteAccount(payload) {
			// DELETE /v2/accounts/{account_id}. Unipile-level (not LinkedIn-
			// scoped): the plural `accounts` segment sits at the v2 root, unlike
			// every other method here whose path starts with the account id.
			// Verified against api.unipile.com/v2/docs/json 2026-09-12
			// (operationId: `removeAccount`, pattern `^acc_(.*)$`). Response
			// envelope is `{ object: 'AccountDeleted' }` on 200; 404 is documented
			// as "Account not found" and the caller treats it as success (already
			// deleted upstream).
			return call('DELETE', `/v2/accounts/${encodeURIComponent(payload.account_id)}`)
		},
	}
}
