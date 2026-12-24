import { createHmac } from 'node:crypto'

/**
 * The one place that talks to Meta's Graph API. Pinned to one version: Meta drops fields between
 * versions (v26 deprecates some Page fields and Page reach insights), so a version change is a
 * deliberate edit here, after reading the changelog, never a silent drift.
 */
export const META_GRAPH_VERSION = 'v27.0'
export const META_GRAPH_HOST = 'https://graph.facebook.com'
export const META_FETCH_TIMEOUT_MS = 20_000

/** What kind of failure Meta reported, so the agent is told what to do and the event can count it. */
export type MetaErrorKind =
	| 'rate_limit'
	| 'window_closed'
	| 'token_invalid'
	| 'permission'
	| 'invalid_request'
	| 'unavailable'
	| 'other'

export interface MetaApiError {
	kind: MetaErrorKind
	/** Meta's own error code, as text, or the HTTP status when Meta sent none. Never message text. */
	code: string
	subcode: string | null
	/** A plain sentence for the agent. Names Meta's code. */
	message: string
	status: number
}

type RawError = { code?: unknown; error_subcode?: unknown; message?: unknown; type?: unknown }

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002, 80003, 80004, 80005, 80006, 80008])
const PERMISSION_CODES = new Set([3, 10, 200, 299, 100000])
// 10 with subcode 2018278 is Instagram's "outside the allowed window"; 551 is a Messenger user
// who is not reachable; 131047 is WhatsApp's "more than 24 hours since the customer last wrote".
const WINDOW_SUBCODES = new Set([2018278, 2534022, 2018108])

/** Turns a Graph error body into one failure with a kind, Meta's code and a sentence that says what to do. */
export function classifyMetaError(status: number, body: unknown): MetaApiError {
	const raw = ((body as { error?: RawError } | null)?.error ?? {}) as RawError
	const code = typeof raw.code === 'number' ? raw.code : null
	const subcode = typeof raw.error_subcode === 'number' ? raw.error_subcode : null
	const codeText = code !== null ? String(code) : String(status)
	const subText = subcode !== null ? String(subcode) : null
	const withCode = (sentence: string) =>
		`${sentence} (Meta error ${codeText}${subText ? `, subcode ${subText}` : ''}.)`

	if (code === 190 || status === 401) {
		return {
			kind: 'token_invalid',
			code: codeText,
			subcode: subText,
			status,
			message: withCode(
				'Meta rejected the saved token: it expired or was revoked. Ask a person to reconnect Meta under Settings, Integrations. Do not retry.',
			),
		}
	}
	if ((code !== null && RATE_LIMIT_CODES.has(code)) || status === 429) {
		return {
			kind: 'rate_limit',
			code: codeText,
			subcode: subText,
			status,
			message: withCode(
				'Meta is limiting how fast this account can call it. Wait before trying again.',
			),
		}
	}
	if (
		(subcode !== null && WINDOW_SUBCODES.has(subcode)) ||
		code === 131047 ||
		code === 551 ||
		(code === 10 && subcode === 2018278)
	) {
		return {
			kind: 'window_closed',
			code: codeText,
			subcode: subText,
			status,
			message: withCode(
				'The reply window for this customer is closed or they cannot be reached. Free text is not allowed now. Do not retry the same message.',
			),
		}
	}
	if (code !== null && PERMISSION_CODES.has(code)) {
		return {
			kind: 'permission',
			code: codeText,
			subcode: subText,
			status,
			message: withCode(
				'Meta says this token lacks the permission or role for that call. A person has to fix it in the Meta app or business settings.',
			),
		}
	}
	if (status >= 500 || code === 1 || code === 2) {
		return {
			kind: 'unavailable',
			code: codeText,
			subcode: subText,
			status,
			message: withCode('Meta is busy or down right now. Nothing was changed. Try again later.'),
		}
	}
	if (status >= 400 && status < 500) {
		const reason =
			typeof raw.message === 'string' ? raw.message.replace(/\s+/g, ' ').slice(0, 300) : ''
		return {
			kind: 'invalid_request',
			code: codeText,
			subcode: subText,
			status,
			message: withCode(`Meta refused the request${reason ? `: ${reason}` : ''}.`),
		}
	}
	return {
		kind: 'other',
		code: codeText,
		subcode: subText,
		status,
		message: withCode('Meta answered with an unexpected error.'),
	}
}

/** Meta wants an appsecret_proof next to a token, so a leaked token alone cannot call the API. */
export function appSecretProof(token: string, appSecret: string): string {
	return createHmac('sha256', appSecret).update(token).digest('hex')
}

export type GraphResult<T> = { ok: true; data: T } | { ok: false; error: MetaApiError }

export interface GraphRequest {
	token: string
	/** With it, appsecret_proof is added. */
	appSecret?: string
	method?: 'GET' | 'POST' | 'DELETE'
	/** Path under the version, without a leading slash: "me/accounts". */
	path: string
	query?: Record<string, string | number | boolean | undefined>
	/** Sent as a JSON body. */
	body?: Record<string, unknown>
	fetchImpl?: typeof fetch
}

/** One Graph call. Never throws: a failure to reach Meta is an 'unavailable' result. */
export async function graphRequest<T = unknown>(req: GraphRequest): Promise<GraphResult<T>> {
	const url = new URL(`${META_GRAPH_HOST}/${META_GRAPH_VERSION}/${req.path.replace(/^\/+/, '')}`)
	for (const [key, value] of Object.entries(req.query ?? {})) {
		if (value !== undefined) url.searchParams.set(key, String(value))
	}
	if (req.appSecret)
		url.searchParams.set('appsecret_proof', appSecretProof(req.token, req.appSecret))
	let res: Response
	try {
		res = await (req.fetchImpl ?? fetch)(url, {
			method: req.method ?? 'GET',
			headers: {
				Authorization: `Bearer ${req.token}`,
				Accept: 'application/json',
				...(req.body ? { 'Content-Type': 'application/json' } : {}),
			},
			...(req.body ? { body: JSON.stringify(req.body) } : {}),
			signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS),
		})
	} catch {
		return {
			ok: false,
			error: {
				kind: 'unavailable',
				code: 'network',
				subcode: null,
				status: 0,
				message: 'The request to Meta did not complete. Nothing was changed. Try again later.',
			},
		}
	}
	let body: unknown = null
	try {
		body = await res.json()
	} catch {
		// A body that is not JSON is read as no body.
	}
	if (!res.ok) return { ok: false, error: classifyMetaError(res.status, body) }
	return { ok: true, data: body as T }
}

export interface TokenInfo {
	valid: boolean
	appId: string | null
	/** Unix milliseconds, or null when Meta says the token never expires. */
	expiresAt: number | null
	scopes: string[]
	type: string | null
}

/**
 * Reads what Meta knows about a token (debug_token), using the app's own id and secret as the
 * inspector. This is how the connect checks a pasted token and how the daily check reads expiry.
 * Meta writes expires_at 0 for a token that never expires.
 */
export async function inspectToken(input: {
	appId: string
	appSecret: string
	token: string
	fetchImpl?: typeof fetch
}): Promise<GraphResult<TokenInfo>> {
	const res = await graphRequest<{
		data?: {
			is_valid?: boolean
			app_id?: string
			expires_at?: number
			data_access_expires_at?: number
			scopes?: string[]
			type?: string
		}
	}>({
		token: `${input.appId}|${input.appSecret}`,
		path: 'debug_token',
		query: { input_token: input.token },
		fetchImpl: input.fetchImpl,
	})
	if (!res.ok) return res
	const d = res.data.data ?? {}
	return {
		ok: true,
		data: {
			valid: d.is_valid === true,
			appId: typeof d.app_id === 'string' ? d.app_id : null,
			expiresAt: typeof d.expires_at === 'number' && d.expires_at > 0 ? d.expires_at * 1000 : null,
			scopes: Array.isArray(d.scopes)
				? d.scopes.filter((s): s is string => typeof s === 'string')
				: [],
			type: typeof d.type === 'string' ? d.type : null,
		},
	}
}
