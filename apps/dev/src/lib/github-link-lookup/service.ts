import { type KeyedTokenBucket, createKeyedTokenBucket } from '@maskin/mcp/rate-limit'

/**
 * Answers "what is the state of this GitHub pull request or issue" for a link shown in chat.
 *
 * The trust rule (tech spec 4.2): only this workspace's own active GitHub connection, picked by the
 * link's owner, ever answers. No connection, a connection without a stored owner login, any failed
 * read or a reply from another owner is the one "unavailable" shape, so a caller can never tell
 * "not connected" from "not found". The reply is built field by field and never forwards GitHub's
 * payload.
 */

export type LinkKind = 'pull' | 'issue'

export type LookupOutcome =
	| 'ok'
	| 'no_connection'
	| 'owner_mismatch'
	| 'not_found'
	| 'rate_limited'
	| 'upstream_error'
	| 'limiter'

export type LinkState = 'open' | 'merged' | 'closed' | 'draft'

export type LinkClient = 'web' | 'ios'

export interface LinkRef {
	owner: string
	repo: string
	kind: LinkKind
	number: number
}

export type LinkLookupReply =
	| {
			ok: true
			kind: LinkKind
			repo: string
			number: number
			title: string
			state: LinkState
			author: string
			headBranch?: string
			baseBranch?: string
			updatedAt: string
	  }
	| { ok: false }

/** The one reply for every failure. */
export const UNAVAILABLE: LinkLookupReply = { ok: false }

/** One active GitHub connection of the workspace, as far as this lookup needs it. */
export interface GithubConnection {
	id: string
	ownerLogin: string | null
}

export interface GithubLinkLookupDeps<Db> {
	/** This workspace's own active GitHub connection rows. Never rows of another workspace. */
	listConnections(db: Db, workspaceId: string): Promise<GithubConnection[]>
	/** An installation token minted from that row's stored credentials. Throws on failure. */
	mintToken(db: Db, connectionId: string): Promise<string>
	fetch(url: string, init: RequestInit): Promise<Response>
	/** One line per lookup: outcome class and client label only, never content. */
	record(entry: { outcome: LookupOutcome; client: LinkClient; cached: boolean }): void
	now?: () => number
	limiter?: KeyedTokenBucket
}

export const CACHE_TTL_MS = 60_000
export const CACHE_MAX_ENTRIES = 500
/** Spec 4.4: at most 30 uncached reads a minute per workspace. A bucket admits at most
 *  capacity + refillPerWindow in any one window, so 15 + 15 keeps the hard cap at 30. */
export const LIMITER_CAPACITY = 15
export const LIMITER_WINDOW_MS = 60_000
const GITHUB_API = 'https://api.github.com'
const READ_TIMEOUT_MS = 5_000

interface CacheEntry {
	reply: LinkLookupReply
	outcome: LookupOutcome
	expiresAt: number
}

/** Anything other than "ios" counts as web. */
export function normaliseClient(raw: string | undefined): LinkClient {
	return raw === 'ios' ? 'ios' : 'web'
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null
}

function lower(value: string): string {
	return value.toLowerCase()
}

type Built = { reply: LinkLookupReply; outcome: LookupOutcome }

const fail = (outcome: LookupOutcome): Built => ({ reply: UNAVAILABLE, outcome })

/** Builds the reply from GitHub's payload, key by key. Nothing else is read, so nothing else can leave. */
function buildReply(ref: LinkRef, payload: unknown): Built {
	const body = asRecord(payload)
	if (!body) return fail('upstream_error')

	// The response's own repository owner must be the link's owner (a rename or transfer redirects).
	let fullName: string | null
	if (ref.kind === 'pull') {
		fullName = asString(asRecord(asRecord(body.base)?.repo)?.full_name)
	} else {
		// An issues address that GitHub says is a pull request is not an issue.
		if ('pull_request' in body && body.pull_request != null) return fail('not_found')
		const repoUrl = asString(body.repository_url)
		fullName = repoUrl ? (repoUrl.split('/repos/')[1] ?? null) : null
	}
	const responseOwner = fullName?.split('/')[0]
	if (!fullName || !responseOwner) return fail('upstream_error')
	if (lower(responseOwner) !== lower(ref.owner)) return fail('owner_mismatch')

	const title = asString(body.title)
	const author = asString(asRecord(body.user)?.login)
	const updatedAt = asString(body.updated_at)
	const rawState = body.state
	if (!title || !author || !updatedAt || (rawState !== 'open' && rawState !== 'closed')) {
		return fail('upstream_error')
	}

	const base = { ok: true as const, kind: ref.kind, repo: fullName, number: ref.number }
	if (ref.kind === 'issue') {
		return {
			reply: { ...base, title, state: rawState, author, updatedAt },
			outcome: 'ok',
		}
	}
	const headBranch = asString(asRecord(body.head)?.ref)
	const baseBranch = asString(asRecord(body.base)?.ref)
	if (!headBranch || !baseBranch) return fail('upstream_error')
	let state: LinkState = rawState
	if (rawState === 'open' && body.draft === true) state = 'draft'
	else if (rawState === 'closed' && body.merged === true) state = 'merged'
	return {
		reply: { ...base, title, state, author, headBranch, baseBranch, updatedAt },
		outcome: 'ok',
	}
}

export function createGithubLinkLookup<Db>(deps: GithubLinkLookupDeps<Db>) {
	const now = deps.now ?? Date.now
	const limiter =
		deps.limiter ??
		createKeyedTokenBucket({
			capacity: LIMITER_CAPACITY,
			windowMs: LIMITER_WINDOW_MS,
			now,
		})
	const cache = new Map<string, CacheEntry>()

	function remember(key: string, reply: LinkLookupReply, outcome: LookupOutcome) {
		// Re-inserting moves the key to the back, so the front is always the oldest entry.
		cache.delete(key)
		cache.set(key, { reply, outcome, expiresAt: now() + CACHE_TTL_MS })
		while (cache.size > CACHE_MAX_ENTRIES) {
			const oldest = cache.keys().next().value
			if (oldest === undefined) break
			cache.delete(oldest)
		}
	}

	async function resolve(db: Db, workspaceId: string, ref: LinkRef): Promise<Built> {
		// Only this workspace's rows, matched by the stored owner login, never by repo and never
		// through the repo-discovery path. A row without a login is unavailable, not a guess.
		const rows = await deps.listConnections(db, workspaceId)
		const connection = rows.find(
			(row) => row.ownerLogin !== null && lower(row.ownerLogin) === lower(ref.owner),
		)
		if (!connection) return fail('no_connection')

		if (!limiter.take(workspaceId).allowed) return fail('limiter')

		let token: string
		try {
			token = await deps.mintToken(db, connection.id)
		} catch {
			return fail('upstream_error')
		}

		const path = ref.kind === 'pull' ? 'pulls' : 'issues'
		const url = `${GITHUB_API}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(
			ref.repo,
		)}/${path}/${ref.number}`
		let response: Response
		try {
			response = await deps.fetch(url, {
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: 'application/vnd.github+json',
					'X-GitHub-Api-Version': '2022-11-28',
				},
				signal: AbortSignal.timeout(READ_TIMEOUT_MS),
			})
		} catch {
			return fail('upstream_error')
		}
		if (response.status === 404 || response.status === 410) return fail('not_found')
		if (response.status === 403 || response.status === 429) return fail('rate_limited')
		if (!response.ok) return fail('upstream_error')

		let payload: unknown
		try {
			payload = await response.json()
		} catch {
			return fail('upstream_error')
		}
		return buildReply(ref, payload)
	}

	return {
		/**
		 * The caller has already proven the actor is a member of `workspaceId`. The cache key carries
		 * the workspace id, so a reply never crosses workspaces.
		 */
		async lookup(
			db: Db,
			workspaceId: string,
			ref: LinkRef,
			client: LinkClient,
		): Promise<LinkLookupReply> {
			const key = `${workspaceId}|${lower(ref.owner)}/${lower(ref.repo)}|${ref.kind}|${ref.number}`
			const hit = cache.get(key)
			if (hit && hit.expiresAt > now()) {
				deps.record({ outcome: hit.outcome, client, cached: true })
				return hit.reply
			}

			const built = await resolve(db, workspaceId, ref)
			// Our own limiter answer is not GitHub's, and it clears as the bucket refills: not cached.
			if (built.outcome !== 'limiter') remember(key, built.reply, built.outcome)
			else cache.delete(key)
			deps.record({ outcome: built.outcome, client, cached: false })
			return built.reply
		},
		/** Test-only: the cache size. */
		_cacheSize: () => cache.size,
	}
}

export type GithubLinkLookup<Db> = ReturnType<typeof createGithubLinkLookup<Db>>
