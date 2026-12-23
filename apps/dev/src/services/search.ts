import type { Database } from '@maskin/db'
import {
	type ChatSearchIsValue,
	DIRECT_MESSAGE_ROW_TYPE,
	FILE_KIND_ROW_TYPES,
	SEARCH_SOURCE_GROUPS,
	START_CHAT_ROW_TYPE,
	STATUS_GROUP_KEYS,
	type SearchQuery,
	type SearchResponse,
	type SearchResultRow,
	type SearchSourceGroup,
	type StatusGroupKey,
	getStatusGroup,
} from '@maskin/shared'
import { type SQL, sql } from 'drizzle-orm'
import { logger } from '../lib/logger'
import {
	NAME_WHOLE_WORD_BONUS,
	NAME_WORD_PREFIX_BONUS,
	TITLE_COVERAGE_SCALE,
	TITLE_HIT_WEIGHT,
	TITLE_PHRASE_PREFIX_BONUS,
	tokenIlikePattern,
	tokenRegexEscape,
} from '../lib/search-rank'
import { canHaveTypo, titleTypoDistance } from '../lib/search-typo'
import { directPairKey } from './direct-chat'
import { frecencyBonusSql } from './search-opens'

/** A source that takes longer than this is reported as partial instead of failing the request. */
const SOURCE_TIMEOUT_MS = 5000
const MAX_TOKENS = 8
/**
 * Chats whose messages are searched: the caller's newest ones by last message. Older
 * chats are still found by title and people, but their messages are skipped and the
 * source is reported as partial.
 */
const CHAT_MESSAGE_SCAN_CAP = 2000
/** Safety bound on the counted rows (types x statuses x window flag, so tiny in practice). */
const MAX_AGGREGATE_ROWS = 5000
/** The hidden-by-default status, same literal as the objects routes. */
const ARCHIVED = 'archived'
/** The typo pass runs only when the strict search returned fewer rows than this (or the limit). */
const TYPO_PASS_BELOW = 5
/** Most rows a source loads for the typo pass. A source with more is reported as partial. */
const TYPO_CANDIDATE_CAP = 5000

/**
 * The filters of the chat list's search, already read out of the typed text (see
 * parseChatSearch). Values are lower-case. `workingIds` are the chats the caller
 * must be in for is:working, worked out before the search because that state is read from
 * sessions, not from a column.
 */
export interface ChatSearchFilter {
	agent: string[]
	from: string[]
	with: string[]
	team: string[]
	is: ChatSearchIsValue[]
	phrases: string[]
	exclude: string[]
	workingIds: string[]
}

export interface SearchContext {
	workspaceId: string
	callerId: string
	/** Only the chats source reads it: the other sources are left out when it is set. */
	chatFilter?: ChatSearchFilter
}

/** A chat in the candidate query (`c`) holds a participant whose name matches (and has a type, if given). */
function participantNamed(pattern: string, callerId: string, type?: 'agent'): SQL {
	return sql`EXISTS (
		SELECT 1 FROM conversation_participants fp
		INNER JOIN actors fa ON fa.id = fp.actor_id
		WHERE fp.conversation_id = c.id AND fp.left_at IS NULL
			AND fa.id <> ${callerId}${type ? sql` AND fa.type = ${type}` : sql``}
			AND fa.name ILIKE ${pattern}
	)`
}

/** A chat in the candidate query (`c`) holds a message written by who `from:` names. */
function writtenBy(value: string, callerId: string): SQL {
	if (value === 'me') {
		return sql`EXISTS (SELECT 1 FROM messages fm WHERE fm.conversation_id = c.id AND fm.actor_id = ${callerId} AND fm.deleted_at IS NULL)`
	}
	const actorTest =
		value === 'agent' || value === 'human'
			? sql`fa.type = ${value}`
			: sql`fa.name ILIKE ${tokenIlikePattern(value)}`
	return sql`EXISTS (
		SELECT 1 FROM messages fm
		INNER JOIN actors fa ON fa.id = fm.actor_id
		WHERE fm.conversation_id = c.id AND fm.deleted_at IS NULL AND ${actorTest}
	)`
}

/** The title or any message of the chat in the candidate query (`c`) holds the text. */
function chatHolds(text: string): SQL {
	const pattern = tokenIlikePattern(text)
	return sql`(c.title ILIKE ${pattern} OR EXISTS (
		SELECT 1 FROM messages pm WHERE pm.conversation_id = c.id AND pm.content ILIKE ${pattern}
	))`
}

function chatIdIn(ids: string[]): SQL {
	if (ids.length === 0) return sql`false`
	return sql`c.id IN (${sql.join(
		ids.map((id) => sql`${id}::uuid`),
		sql`, `,
	)})`
}

/**
 * The chat list's search filters as extra conditions on the candidate chats (`c`, the caller's own
 * participant row `cp`). Every condition is on the caller's own rows and chats, so another person's
 * Done or Later is never read. Nothing is added when no filter is set.
 */
function chatFilterClause(callerId: string, filter: ChatSearchFilter | undefined): SQL {
	if (!filter) return sql``
	const parts: SQL[] = []
	for (const v of filter.agent)
		parts.push(participantNamed(tokenIlikePattern(v), callerId, 'agent'))
	for (const v of filter.with) parts.push(participantNamed(tokenIlikePattern(v), callerId))
	for (const v of filter.from) parts.push(writtenBy(v, callerId))
	for (const v of filter.team) {
		parts.push(sql`(CASE WHEN jsonb_typeof(c.tags) = 'array' THEN EXISTS (
			SELECT 1 FROM jsonb_array_elements_text(c.tags) tg(tag) WHERE tg.tag ILIKE ${tokenIlikePattern(v)}
		) ELSE false END)`)
	}
	for (const v of filter.is) {
		if (v === 'unread') {
			parts.push(sql`EXISTS (
				SELECT 1 FROM messages um
				WHERE um.conversation_id = c.id AND um.actor_id <> ${callerId}
					AND um.id > COALESCE(cp.last_read_message_id, 0)
			)`)
		} else if (v === 'archived') {
			parts.push(sql`cp.archived`)
		} else if (v === 'later') {
			parts.push(sql`(cp.later_at IS NOT NULL AND cp.later_at >= c.last_message_at)`)
		} else {
			parts.push(chatIdIn(filter.workingIds))
		}
	}
	for (const v of filter.phrases) parts.push(chatHolds(v))
	for (const v of filter.exclude) parts.push(sql`NOT ${chatHolds(v)}`)
	return parts.length === 0 ? sql`` : sql` AND ${sql.join(parts, sql` AND `)}`
}

/**
 * One searchable source. `candidates` is a SELECT with scope applied but no text
 * match, returning exactly these columns: id, type, title, sub, body, status,
 * updated_at. Text match, ranking, counting and paging are generic and live in
 * runSource, so a source only says where its rows come from and which (type, status)
 * pairs it can hold.
 *
 * Correlated subqueries use literal table-qualified SQL, never Drizzle column
 * objects (known-pitfalls.md, the correlated-subquery entry).
 */
export interface SearchSource {
	key: SearchSourceGroup
	candidates: (ctx: SearchContext) => SQL
	/** Type keys that always appear in facets.types, zero count included. */
	fixedTypes: string[]
	/**
	 * Every (type, status) pair the source holds, whatever the text. Cheap (an
	 * index or a constant list), and it lets the filters be settled before the one
	 * text scan: it also gives facets.types its zero-count keys.
	 */
	statusPairs: (ctx: SearchContext) => SQL
	/**
	 * Optional. The candidates return NULL for `status` and this works it out instead, as a text
	 * expression over the candidate row `s`, so a costly status (the chat unread flag) is worked
	 * out for the rows that matched only, never for every row of the source. Any extra columns it
	 * reads are returned by the candidates too.
	 */
	lateStatus?: (ctx: SearchContext) => SQL
	/**
	 * A boolean over a candidate row (aliased `s`): true when the row passes the
	 * participants filter. A source without it never passes once a participant is
	 * picked. It is a flag, not a WHERE, so the relaxed counts can still ignore it.
	 */
	participantsOk?: (participants: string[]) => SQL
	/**
	 * The rows have no status of their own (people). Any status filter hides them,
	 * and they stay out of the status counts, so a chip never counts rows that
	 * disappear when it is picked.
	 */
	statusless?: boolean
	/**
	 * Optional deeper text, searched on top of title, body and sub. Needs the candidates
	 * to return a boolean `deep` column that says whether the row is inside the scan
	 * cap; rows outside it are not checked and make the source partial.
	 * `deepHit` is a boolean for one LIKE pattern over the candidate row `s`.
	 * `hitSnippet` is the text to show instead of the body for a matched row `m`: the
	 * newest piece of deep text holding any of the patterns, or null.
	 */
	deepHit?: (pattern: string) => SQL
	hitSnippet?: (patterns: string[]) => SQL
	/**
	 * Optional. The candidates with the words already applied, for the strict pass: every pattern
	 * must hit the title or the body, written on the table's own columns so an index can answer it.
	 * When a source has it and the query has words, runSource uses it instead of `candidates` and
	 * skips the generic match, so it must keep exactly the rows that match would. Sources with a
	 * sub line or deep text cannot use it.
	 */
	wordFiltered?: (ctx: SearchContext, patterns: string[]) => SQL
	/**
	 * Optional. A boolean: true when the source holds rows outside the deep scan cap. It counts the
	 * source's rows and nothing else, so the partial flag does not run `candidates` a second time
	 * (the people list and last message of every chat). Without it the flag reads `candidates`.
	 */
	overScanCap?: (ctx: SearchContext) => SQL
	/**
	 * Optional. The `sub` line is a list of names (the chat participants), so a word that hits one
	 * earns the title weight, plus a bonus for a whole-word or word-start name match.
	 */
	rankSub?: boolean
	/**
	 * Optional. The chat order under relevance sort: match tier, then open before archived, then the
	 * caller's frecency, then unread before read, then newest. The title score is not read, so a short
	 * title earns nothing (see orderBy).
	 */
	unreadFirst?: boolean
	/**
	 * Optional. The candidates return a `rank_title` column: the title as it counts for matching and
	 * ranking, empty for a title that is only a default. Every word match and tier then reads it
	 * instead of `title`, which is still the text shown.
	 */
	rankTitle?: boolean
	/**
	 * Optional. A type key that stands for every type of the source ('file' for the file kinds): a type
	 * filter holding it matches all of them, and its facet count is their sum. The source's own types
	 * are the bundle key, an underscore and a kind.
	 */
	bundleType?: string
	/** Optional. The `sub` line is only a label to show (never searched), so a word never matches it. */
	subNotSearched?: boolean
	/** Optional. The rows show no snippet, whatever the body holds (files are found by name and tags). */
	noSnippet?: boolean
}

/** The objects source rows (loops have their own source), optionally cut to the rows holding every word. */
function objectCandidates({ workspaceId }: SearchContext, patterns: string[] = []): SQL {
	const wordFilter = patterns.map(
		(pattern) => sql` AND (o.title ILIKE ${pattern} OR o.content ILIKE ${pattern})`,
	)
	return sql`
			SELECT o.id AS id, o.type AS type, COALESCE(o.title, '') AS title, NULL::text AS sub,
				o.content AS body, o.status AS status, o.updated_at AS updated_at
			FROM objects o
			WHERE o.workspace_id = ${workspaceId} AND o.type <> 'loop'${sql.join(wordFilter, sql``)}`
}

/** The title every new chat starts with. It names nothing, so a search never counts its words. */
const DEFAULT_CHAT_TITLE = 'new chat'

export const SEARCH_SOURCES: SearchSource[] = [
	{
		key: 'chats',
		fixedTypes: ['chat'],
		rankSub: true,
		unreadFirst: true,
		rankTitle: true,
		statusPairs: () => sql`
			SELECT 'chat'::text AS type, v.status AS status
			FROM (VALUES ('archived'), ('unread'), ('read')) AS v(status)`,
		candidates: ({ workspaceId, callerId, chatFilter }) => sql`
			SELECT c.id AS id,
				'chat'::text AS type,
				c.title AS title,
				(CASE WHEN lower(btrim(c.title)) = ${DEFAULT_CHAT_TITLE} THEN '' ELSE c.title END) AS rank_title,
				(SELECT string_agg(a.name, ', ' ORDER BY a.name)
					FROM conversation_participants cp2
					INNER JOIN actors a ON a.id = cp2.actor_id
					WHERE cp2.conversation_id = c.id AND cp2.left_at IS NULL) AS sub,
				lm.content AS body,
				NULL::text AS status,
				cp.archived AS archived,
				cp.last_read_message_id AS last_read,
				c.last_message_at AS updated_at,
				(row_number() OVER (ORDER BY c.last_message_at DESC NULLS LAST, c.id)
					<= ${CHAT_MESSAGE_SCAN_CAP}) AS deep
			FROM conversations c
			INNER JOIN conversation_participants cp
				ON cp.conversation_id = c.id AND cp.actor_id = ${callerId} AND cp.left_at IS NULL
			LEFT JOIN LATERAL (
				SELECT m.content FROM messages m
				WHERE m.conversation_id = c.id
				ORDER BY m.id DESC
				LIMIT 1
			) lm ON true
			WHERE c.workspace_id = ${workspaceId} AND c.deleted_at IS NULL${chatFilterClause(callerId, chatFilter)}`,
		// The unread flag looks into the messages of the chat, so it is worked out for the matched
		// chats only (the candidates carry what it reads).
		lateStatus: ({ callerId }) => sql`CASE
			WHEN s.archived THEN 'archived'
			WHEN EXISTS (
				SELECT 1 FROM messages um
				WHERE um.conversation_id = s.id
					AND um.actor_id <> ${callerId}
					AND um.id > COALESCE(s.last_read, 0)
			) THEN 'unread'
			ELSE 'read'
		END`,
		// The same chats the candidates number for the cap, counted without the per-chat lookups.
		overScanCap: ({ workspaceId, callerId }) => sql`(
			SELECT count(*) > ${CHAT_MESSAGE_SCAN_CAP}
			FROM conversations c
			INNER JOIN conversation_participants cp
				ON cp.conversation_id = c.id AND cp.actor_id = ${callerId} AND cp.left_at IS NULL
			WHERE c.workspace_id = ${workspaceId} AND c.deleted_at IS NULL
		)`,
		// The chat must hold every picked actor (still a member, not left).
		participantsOk: (participants) =>
			sql.join(
				participants.map(
					(actorId) => sql`EXISTS (
						SELECT 1 FROM conversation_participants cpf
						WHERE cpf.conversation_id = s.id AND cpf.actor_id = ${actorId} AND cpf.left_at IS NULL
					)`,
				),
				sql` AND `,
			),
		// Any message of the chat, not only the latest one.
		deepHit: (pattern) => sql`EXISTS (
			SELECT 1 FROM messages dm
			WHERE dm.conversation_id = s.id AND dm.content ILIKE ${pattern}
		)`,
		hitSnippet: (patterns) => sql`(
			SELECT left(hm.content, 160) FROM messages hm
			WHERE hm.conversation_id = m.id
				AND (${sql.join(
					patterns.map((pattern) => sql`hm.content ILIKE ${pattern}`),
					sql` OR `,
				)})
			ORDER BY hm.id DESC
			LIMIT 1
		)`,
	},
	{
		key: 'loops',
		fixedTypes: ['loop'],
		statusPairs: ({ workspaceId }) => sql`
			SELECT DISTINCT o.type AS type, o.status AS status FROM objects o
			WHERE o.workspace_id = ${workspaceId} AND o.type = 'loop'`,
		candidates: ({ workspaceId }) => sql`
			SELECT o.id AS id, o.type AS type, COALESCE(o.title, '') AS title, NULL::text AS sub,
				o.content AS body, o.status AS status, o.updated_at AS updated_at
			FROM objects o
			WHERE o.workspace_id = ${workspaceId} AND o.type = 'loop'`,
	},
	{
		key: 'agents',
		fixedTypes: ['agent'],
		statusPairs: ({ workspaceId }) => sql`
			SELECT DISTINCT 'agent'::text AS type, a.agent_state AS status FROM actors a
			INNER JOIN workspace_members wm ON wm.actor_id = a.id AND wm.workspace_id = ${workspaceId}
			WHERE a.type = 'agent'`,
		candidates: ({ workspaceId }) => sql`
			SELECT a.id AS id, 'agent'::text AS type, a.name AS title, NULL::text AS sub,
				a.description AS body, a.agent_state AS status,
				GREATEST(a.updated_at, a.agent_state_updated_at) AS updated_at
			FROM actors a
			INNER JOIN workspace_members wm ON wm.actor_id = a.id AND wm.workspace_id = ${workspaceId}
			WHERE a.type = 'agent'`,
	},
	{
		key: 'people',
		fixedTypes: ['person'],
		statusless: true,
		statusPairs: () => sql`SELECT 'person'::text AS type, 'member'::text AS status`,
		// The member dialog shows the name and the email, so both are searchable: the
		// email rides in the sub line, which the generic match already reads.
		candidates: ({ workspaceId }) => sql`
			SELECT a.id AS id, 'person'::text AS type, a.name AS title, a.email AS sub,
				NULL::text AS body, 'member'::text AS status, a.updated_at AS updated_at
			FROM actors a
			INNER JOIN workspace_members wm ON wm.actor_id = a.id AND wm.workspace_id = ${workspaceId}
			WHERE a.type = 'human'`,
	},
	{
		key: 'objects',
		fixedTypes: [],
		statusPairs: ({ workspaceId }) => sql`
			SELECT DISTINCT o.type AS type, o.status AS status FROM objects o
			WHERE o.workspace_id = ${workspaceId} AND o.type <> 'loop'`,
		candidates: (ctx) => objectCandidates(ctx),
		// The trigram indexes on objects.title and objects.content (migrations 0129, 0130) answer this
		// filter. COALESCE(title, '') would hide the title column from them, so the raw columns are used.
		wordFiltered: (ctx, patterns) => objectCandidates(ctx, patterns),
	},
	{
		key: 'automations',
		fixedTypes: ['automation'],
		statusPairs: () => sql`
			SELECT 'automation'::text AS type, v.status AS status
			FROM (VALUES ('on'), ('off')) AS v(status)`,
		candidates: ({ workspaceId }) => sql`
			SELECT t.id AS id, 'automation'::text AS type, t.name AS title, t.type AS sub,
				t.action_prompt AS body,
				CASE WHEN t.enabled THEN 'on' ELSE 'off' END AS status,
				t.updated_at AS updated_at
			FROM triggers t
			WHERE t.workspace_id = ${workspaceId}`,
	},
	{
		key: 'files',
		fixedTypes: [...FILE_KIND_ROW_TYPES],
		bundleType: 'file',
		statusless: true,
		subNotSearched: true,
		noSnippet: true,
		// A file has no status: any status filter hides files and they stay out of the status counts.
		statusPairs: () => sql`
			SELECT v.type AS type, 'file'::text AS status
			FROM (VALUES ${sql.join(
				FILE_KIND_ROW_TYPES.map((type) => sql`(${type}::text)`),
				sql`, `,
			)}) AS v(type)`,
		// Found by name or tag, never by what is inside. The sub line is the label the row shows (kind
		// and size) and the body carries the tags for the generic match. The same workspace rule as the
		// Files list: every file of the workspace.
		candidates: ({ workspaceId }) => sql`
			SELECT f.id AS id,
				(CASE
					WHEN f.mime_type LIKE 'image/%' THEN 'file_image'
					WHEN f.mime_type IN ('text/html', 'application/xhtml+xml') THEN 'file_html'
					WHEN f.mime_type IN (
						'application/pdf', 'text/markdown', 'text/plain', 'application/rtf', 'text/rtf',
						'application/msword',
						'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
						'application/vnd.oasis.opendocument.text'
					) THEN 'file_document'
					ELSE 'file_other'
				END) AS type,
				f.name AS title,
				((CASE
					WHEN f.mime_type LIKE 'image/%' THEN 'Image'
					WHEN f.mime_type IN ('text/html', 'application/xhtml+xml') THEN 'HTML page'
					WHEN f.mime_type = 'application/pdf' THEN 'PDF'
					WHEN f.mime_type = 'text/markdown' THEN 'Markdown'
					WHEN f.mime_type IN (
						'application/msword',
						'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
					) THEN 'Word'
					WHEN f.mime_type = 'text/plain' THEN 'Text'
					ELSE 'File'
				END) || ', ' || (CASE
					WHEN f.size_bytes < 1024 THEN f.size_bytes::text || ' B'
					WHEN f.size_bytes < 1048576 THEN round(f.size_bytes / 1024.0)::bigint::text || ' KB'
					WHEN f.size_bytes < 1073741824 THEN round(f.size_bytes / 1048576.0, 1)::text || ' MB'
					ELSE round(f.size_bytes / 1073741824.0, 1)::text || ' GB'
				END)) AS sub,
				array_to_string(f.tags, ' ') AS body,
				'file'::text AS status,
				f.updated_at AS updated_at
			FROM files f
			WHERE f.workspace_id = ${workspaceId}`,
	},
]

/** Lower-cased distinct words, at most MAX_TOKENS. No stopwords and no minimum length. */
export function searchTokens(q: string | undefined): string[] {
	if (!q) return []
	const words = q.toLowerCase().split(/\s+/).filter(Boolean)
	return [...new Set(words)].slice(0, MAX_TOKENS)
}
/** The title of the candidate row `s` as it counts for matching and ranking (see rankTitle). */
function titleExpr(source: SearchSource): SQL {
	return source.rankTitle ? sql`s.rank_title` : sql`s.title`
}

/** A text expression for the status of a candidate row `s`: the source's own late one, or its column. */
function statusExpr(source: SearchSource, ctx: SearchContext): SQL {
	return source.lateStatus ? source.lateStatus(ctx) : sql`s.status`
}

/** Does the word hit the deep text of the candidate row `s`? Only rows inside the scan cap are checked. */
function deepHitExpr(source: SearchSource, pattern: string): SQL {
	return source.deepHit
		? sql`(CASE WHEN s.deep THEN ${source.deepHit(pattern)} ELSE false END)`
		: sql`false`
}

/**
 * Every word must hit the title, the sub line, the body or the deep text (AND across words). It is a
 * plain WHERE over the candidate row `s`, written cheapest first, so the database stops at the first
 * part that holds: a row that misses the first word is never read again for the next words, and the
 * body (the costly read, it is large) is only looked at when the title and the sub line missed.
 */
function matchCondition(tokens: string[], source: SearchSource, hasDeep: boolean): SQL {
	if (tokens.length === 0) return sql`true`
	const perToken = tokens.map((token) => {
		const pattern = tokenIlikePattern(token)
		const deep = hasDeep ? sql` or ${deepHitExpr(source, pattern)}` : sql``
		const sub = source.subNotSearched ? sql`` : sql` or s.sub ilike ${pattern}`
		return sql`(${titleExpr(source)} ilike ${pattern}${sub} or s.body ilike ${pattern}${deep})`
	})
	return sql.join(perToken, sql` and `)
}

/**
 * What a word earns for hitting the names in the sub line of the candidate row `s`: the title
 * weight, plus a bonus when it is a whole word of a name or the start of one. Names are split
 * by ', ' in the list and by anything that is not a letter or digit inside a name.
 */
function nameScore(token: string, pattern: string): SQL {
	const escaped = tokenRegexEscape(token)
	const wordStart = `(^|[^[:alnum:]])${escaped}`
	return sql`(case
		when s.sub ~* ${`${wordStart}($|[^[:alnum:]])`} then ${TITLE_HIT_WEIGHT}::int + ${NAME_WHOLE_WORD_BONUS}::int
		when s.sub ~* ${wordStart} then ${TITLE_HIT_WEIGHT}::int + ${NAME_WORD_PREFIX_BONUS}::int
		when s.sub ilike ${pattern} then ${TITLE_HIT_WEIGHT}::int
		else 0 end)`
}

/** Match tiers, best first. The same idea as TeamLayout.searchTier on iOS, so the Chats list and search agree. */
const TIER_WHOLE_WORD = 0
const TIER_WORD_START = 1
const TIER_CONTAINS = 2
const TIER_BODY_ONLY = 3

/** A teammate's name must match at the start of a word (tier 0 or 1) to put their direct message first. */
const TEAMMATE_MAX_TIER = TIER_WORD_START
const YOU_PREFIX = 'You: '
/** The most a snippet may hold (the row schema cuts it at 160). */
const SNIPPET_MAX_LENGTH = 160

/** Regexes for a token at the start of a word, and for a whole word, in a title or a list of names. */
function wordPatterns(token: string) {
	const start = `(^|[^[:alnum:]])${tokenRegexEscape(token)}`
	return { start, whole: `${start}($|[^[:alnum:]])` }
}

/**
 * The match tier of the candidate row `s`: for each word, 0 a whole word of the title (or of a name in
 * the sub line of a source that ranks it), 1 the start of a word, 2 the letters inside a word, 3 a hit
 * only in the body (or the deep text). The row takes its worst word, so every word counts.
 */
function tierExpression(tokens: string[], source: SearchSource): SQL {
	if (tokens.length === 0) return sql`0`
	const title = titleExpr(source)
	const perToken = tokens.map((token) => {
		const pattern = tokenIlikePattern(token)
		const { start, whole } = wordPatterns(token)
		const sub = (condition: SQL) => (source.rankSub ? sql` or ${condition}` : sql``)
		return sql`(case
			when ${title} ~* ${whole}${sub(sql`s.sub ~* ${whole}`)} then ${TIER_WHOLE_WORD}::int
			when ${title} ~* ${start}${sub(sql`s.sub ~* ${start}`)} then ${TIER_WORD_START}::int
			when ${title} ilike ${pattern}${sub(sql`s.sub ilike ${pattern}`)} then ${TIER_CONTAINS}::int
			else ${TIER_BODY_ONLY}::int end)`
	})
	return sql`greatest(${sql.join(perToken, sql`, `)})`
}

/**
 * Same per-word formula as /api/objects/search: title hit plus coverage, body hit worth 1, and a
 * bonus when the word starts a word of the title. It reads the candidate row `s` and runs for the
 * matched rows only, so the second look at the title and body costs next to nothing.
 */
function scoreExpression(
	tokens: string[],
	source: SearchSource,
	hasDeep: boolean,
	ctx: SearchContext,
): SQL {
	if (tokens.length === 0) return sql`0`
	// Chats are ordered by tier, archive, frecency, unread and recency, never by the title score, so
	// every chat scores the same: just under a title that is the whole phrase, plus the caller's
	// frecency bonus. The score only places a chat among the other groups (a chat leads other rows of
	// the same tier, a perfect title hit of another kind leads it) and orders chats by frecency.
	if (source.unreadFirst) {
		return sql`${tokens.length * (TITLE_HIT_WEIGHT + TITLE_COVERAGE_SCALE + TITLE_PHRASE_PREFIX_BONUS - 1)}::int + ${frecencyBonus(ctx)}`
	}
	const perToken = tokens.map((token) => {
		const pattern = tokenIlikePattern(token)
		const body = hasDeep
			? sql`(s.body ilike ${pattern} or ${deepHitExpr(source, pattern)})`
			: sql`(s.body ilike ${pattern})`
		const name = source.rankSub ? nameScore(token, pattern) : sql`0`
		const wordStart = wordPatterns(token).start
		return sql`((case when s.title ilike ${pattern} then ${TITLE_HIT_WEIGHT}::int + floor(${TITLE_COVERAGE_SCALE}::int * ${token.length}::int / greatest(length(s.title), 1)) + (case when s.title ~* ${wordStart} then ${TITLE_PHRASE_PREFIX_BONUS}::int else 0 end) else 0 end) + ${name} + (case when ${body} then 1 else 0 end))`
	})
	return sql`${sql.join(perToken, sql` + `)} + ${frecencyBonus(ctx)}`
}

/**
 * The bonus for a result the caller opened from search before: their own decayed open count for
 * the candidate row `s`, times the points per open, capped. Only the caller's rows are read, and
 * only for a typed query (an empty query has no score at all).
 */
function frecencyBonus({ workspaceId, callerId }: SearchContext): SQL {
	return sql`coalesce((
		SELECT ${frecencyBonusSql()}
		FROM search_opens so
		WHERE so.workspace_id = ${workspaceId} AND so.actor_id = ${callerId} AND so.entity_id = s.id
	), 0)`
}

/**
 * The first 160 characters of a body. substr, not left: on a large body that is stored out of
 * line the database reads only the first piece for substr, but the whole body for left.
 */
const SNIPPET = sql`substr(s.body, 1, 160)`

/**
 * Tie-break between rows of the same match tier and score: what needs you first, then what is in
 * progress or new, then done, then archived (shown only when filtered in).
 */
const STATUS_GROUP_RANK: Record<StatusGroupKey, number> = {
	needs_you: 0,
	in_progress: 1,
	new: 1,
	done: 2,
	archived: 3,
}

/** The tie-break rank of `m.status`, worked out from the (type, status) pairs the source holds. */
function statusRankExpression(pairs: PairRow[]): SQL {
	const byRank = new Map<number, PairRow[]>()
	for (const pair of pairs) {
		const rank = STATUS_GROUP_RANK[getStatusGroup(pair.type, pair.status)]
		byRank.set(rank, [...(byRank.get(rank) ?? []), pair])
	}
	if (byRank.size <= 1) return sql`0::int`
	const branches = [...byRank].map(([rank, group]) => {
		const list = sql.join(
			group.map(({ type, status }) => sql`(${type}::text, ${status}::text)`),
			sql`, `,
		)
		return sql`when (m.type, m.status) in (${list}) then ${rank}::int`
	})
	return sql`(case ${sql.join(branches, sql` `)} else 0 end)`
}

function orderBy(sort: SearchQuery['sort'], source: SearchSource, statusRank: SQL): SQL {
	if (sort === 'recent') return sql`m.updated_at desc nulls last, m.id`
	if (sort === 'az') return sql`lower(m.title) asc, m.id`
	if (source.unreadFirst) {
		return sql`m.tier, (m.status = 'archived'), m.score desc, (m.status <> 'unread'), m.updated_at desc nulls last, m.id`
	}
	return sql`m.tier, m.score desc, ${statusRank}, m.updated_at desc nulls last, m.id`
}

interface PairRow {
	type: string
	status: string
}

interface AggregateRow {
	type: string
	status: string
	in_window: boolean
	/** False when the row misses the participants filter; always true with none picked. */
	p_ok: boolean
	n: number
}

interface RawRow {
	id: string
	type: string
	title: string
	sub: string | null
	snippet: string | null
	status: string
	updated_iso: string | null
	tier: number
	score: number
}

/** A title-only candidate row of the typo pass. */
interface TypoCandidate {
	id: string
	type: string
	title: string
	status: string
	updated_iso: string | null
	p_ok: boolean
}

/** What the typo pass reads for its title hits: the rest of the row, and the strict-pass verdict. */
interface TypoDetail {
	id: string
	sub: string | null
	snippet: string | null
	status: string
	strict: boolean
}

interface SourceResult {
	rows: SearchResultRow[]
	/** The match tier and score of each row, in the same order as `rows`. */
	ranks: Array<{ tier: number; score: number }>
	/** Matches after every filter, before the cap. */
	total: number
	/** The source skipped some of its deep text because it was over its scan cap. */
	truncated: boolean
	/** Text match only, minus the archive rule. */
	typeCounts: Map<string, number>
	/** Text match plus selected types, archive rule lifted. */
	statusCounts: Record<StatusGroupKey, number>
	/** Text match with every filter dropped (archive rule kept). */
	withoutFilters: number
	/** Text match plus selected types and participants (archive rule kept). */
	withoutStatuses: number
	knownTypes: string[]
	/** Title hits with a typo, found by the second pass. Empty when it did not run. */
	typoRows: TypoRow[]
}

interface TypoRow {
	row: SearchResultRow
	/** Typos in the title, fewest first. */
	distance: number
}

type Executor = Pick<Database, 'execute'>

async function rowsOf<T>(executor: Executor, query: SQL): Promise<T[]> {
	return (await executor.execute(query)) as unknown as T[]
}

/** A json column arrives parsed or as text depending on the driver settings. */
function jsonRows<T>(value: unknown): T[] {
	if (typeof value === 'string') return JSON.parse(value) as T[]
	return Array.isArray(value) ? (value as T[]) : []
}

function emptyStatusCounts(): Record<StatusGroupKey, number> {
	return { needs_you: 0, in_progress: 0, new: 0, done: 0, archived: 0 }
}

/** The type, status, archive and window rules of a query, as the checks every row goes through. */
function filterRules(query: SearchQuery, source: SearchSource) {
	const typeFilter = new Set(query.types ?? [])
	const statusFilter = new Set<StatusGroupKey>(query.statuses ?? [])
	const cutoff = query.updated_after ? new Date(query.updated_after).toISOString() : null
	const archivedVisible = statusFilter.has('archived')
	const { bundleType } = source
	return {
		cutoff,
		archivedHidden: (status: string) => status === ARCHIVED && !archivedVisible,
		bundleOf: (type: string) =>
			bundleType && type.startsWith(`${bundleType}_`) ? bundleType : null,
		typeOk: (type: string) =>
			typeFilter.size === 0 ||
			typeFilter.has(type) ||
			Boolean(bundleType && type.startsWith(`${bundleType}_`) && typeFilter.has(bundleType)),
		statusOk: (group: StatusGroupKey) =>
			statusFilter.size === 0 || (!source.statusless && statusFilter.has(group)),
		statusless: source.statusless === true,
	}
}

type FilterRules = ReturnType<typeof filterRules>

/** True for a candidate row (aliased `s`) that passes the participants filter; true for all with none picked. */
function participantsCondition(query: SearchQuery, source: SearchSource): SQL {
	const participants = query.participants ?? []
	if (participants.length === 0) return sql`true`
	// With a participant picked, a source that cannot filter by one never matches.
	return source.participantsOk ? source.participantsOk(participants) : sql`false`
}

/** Adds `n` rows of one (type, status, window) cell to the counts of a source. */
function tally(
	result: SourceResult,
	rules: FilterRules,
	row: { type: string; status: string; in_window: boolean; p_ok: boolean; n: number },
) {
	const { archivedHidden, typeOk, statusOk, cutoff, statusless, bundleOf } = rules
	const group = getStatusGroup(row.type, row.status)
	const hidden = archivedHidden(row.status)

	// The "search everything" count ignores the participants along with every other filter.
	if (row.status !== ARCHIVED) result.withoutFilters += row.n
	if (!row.p_ok) return

	if (!hidden) {
		result.typeCounts.set(row.type, (result.typeCounts.get(row.type) ?? 0) + row.n)
		// The bundle key counts every type of its source ('file' holds all the file kinds).
		const bundle = bundleOf(row.type)
		if (bundle) result.typeCounts.set(bundle, (result.typeCounts.get(bundle) ?? 0) + row.n)
	}
	if (typeOk(row.type) && !statusless) result.statusCounts[group] += row.n
	if (row.status !== ARCHIVED && typeOk(row.type)) result.withoutStatuses += row.n
	if (!hidden && typeOk(row.type) && statusOk(group) && (!cutoff || row.in_window)) {
		result.total += row.n
	}
}

async function runSource(
	executor: Executor,
	source: SearchSource,
	ctx: SearchContext,
	query: SearchQuery,
	tokens: string[],
): Promise<SourceResult> {
	const rules = filterRules(query, source)
	const { archivedHidden, typeOk, statusOk, cutoff } = rules

	// Settle the type and status filters first, from the (type, status) pairs the
	// source holds. That is cheap, and it means the one text scan below can both
	// count everything and pick the rows to return.
	const pairs = await rowsOf<PairRow>(executor, source.statusPairs(ctx))
	const knownTypes = [...source.fixedTypes]
	if (source.bundleType) knownTypes.push(source.bundleType)
	const passingPairs: PairRow[] = []
	for (const pair of pairs) {
		if (!knownTypes.includes(pair.type)) knownTypes.push(pair.type)
		if (
			!archivedHidden(pair.status) &&
			typeOk(pair.type) &&
			statusOk(getStatusGroup(pair.type, pair.status))
		) {
			passingPairs.push(pair)
		}
	}

	// Deep text only matters when there is a word to look for.
	const hasDeep = Boolean(source.deepHit) && tokens.length > 0
	// A source that filters the words inside its candidates has nothing left for the generic match.
	const wordFiltered = !hasDeep && tokens.length > 0 ? source.wordFiltered : undefined
	const match = wordFiltered ? sql`true` : matchCondition(tokens, source, hasDeep)
	const candidates = wordFiltered
		? wordFiltered(ctx, tokens.map(tokenIlikePattern))
		: source.candidates(ctx)
	const participantsOk = participantsCondition(query, source)
	const inWindow = cutoff ? sql`coalesce(s.updated_at > ${cutoff}::timestamptz, false)` : sql`true`
	const pairList = sql.join(
		passingPairs.map(({ type, status }) => sql`(${type}::text, ${status}::text)`),
		sql`, `,
	)
	const topFilter =
		passingPairs.length === 0
			? sql`false`
			: sql`(m.type, m.status) IN (${pairList}) AND m.in_window AND m.p_ok`
	const ordering = orderBy(query.sort, source, statusRankExpression(passingPairs))
	// The snippet of a returned row is the deep text that hit, when the row had its
	// deep text checked; otherwise the body.
	const pickedSnippet =
		hasDeep && source.hitSnippet
			? sql`coalesce(CASE WHEN m.deep THEN ${source.hitSnippet(tokens.map(tokenIlikePattern))} END, m.snippet)`
			: sql`m.snippet`
	const truncatedFlag = !hasDeep
		? sql`false`
		: source.overScanCap
			? source.overScanCap(ctx)
			: sql`(SELECT coalesce(bool_or(NOT t.deep), false) FROM (${source.candidates(ctx)}) t)`

	// One scan. m keeps the rows where every word hits, checked cheapest part first and in
	// order, and works out score and status for those rows only. Both the counts and the top
	// rows read m.
	const [raw] = await rowsOf<{ aggregate: unknown; top_rows: unknown; truncated: boolean }>(
		executor,
		sql`WITH m AS (
				SELECT s.id, s.type, s.title, s.sub, ${SNIPPET} AS snippet, ${statusExpr(source, ctx)} AS status,
					s.updated_at, (${participantsOk}) AS p_ok,
					${hasDeep ? sql`s.deep,` : sql``}
					${scoreExpression(tokens, source, hasDeep, ctx)} AS score,
					${tierExpression(tokens, source)} AS tier,
					${inWindow} AS in_window
				FROM (${candidates}) s
				WHERE ${match}
			),
			counted AS (
				SELECT m.type, m.status, m.in_window, m.p_ok, count(*)::int AS n
				FROM m GROUP BY 1, 2, 3, 4 LIMIT ${MAX_AGGREGATE_ROWS}
			),
			picked AS (
				SELECT m.id, m.type, m.title, m.sub, ${pickedSnippet} AS snippet, m.status,
					to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_iso,
					m.tier, m.score,
					row_number() OVER (ORDER BY ${ordering}) AS rn
				FROM m
				WHERE ${topFilter}
				ORDER BY ${ordering}
				LIMIT ${query.limit}
			)
			SELECT (SELECT coalesce(json_agg(counted), '[]'::json) FROM counted) AS aggregate,
				(SELECT coalesce(json_agg(picked ORDER BY picked.rn), '[]'::json) FROM picked) AS top_rows,
				${truncatedFlag} AS truncated`,
	)

	const result: SourceResult = {
		rows: [],
		ranks: [],
		total: 0,
		truncated: raw?.truncated === true,
		typeCounts: new Map(),
		statusCounts: emptyStatusCounts(),
		withoutFilters: 0,
		withoutStatuses: 0,
		knownTypes,
		typoRows: [],
	}

	for (const row of jsonRows<AggregateRow>(raw?.aggregate)) tally(result, rules, row)

	const topRows = jsonRows<RawRow>(raw?.top_rows)
	result.ranks = topRows.map(({ tier, score }) => ({ tier, score }))
	result.rows = topRows.map((row) => ({
		id: row.id,
		group: source.key,
		type: row.type,
		title: row.title,
		sub: row.sub,
		snippet: row.snippet && !source.noSnippet ? row.snippet : null,
		status: row.status,
		statusGroup: getStatusGroup(row.type, row.status),
		updatedAt: row.updated_iso,
	}))
	return result
}

/**
 * Each source holds a pooled connection for the length of its transaction, and a search is sent on
 * every keystroke of the command palette. All sources at once meant one search took up to six
 * connections of the pool of 20; three at a time keeps the rest for everyone else, and the sources
 * are short.
 */
export const SEARCH_MAX_CONCURRENT_SOURCES = 3

/** Like Promise.allSettled over `items`, but with at most `limit` running at once. Order is kept. */
export async function settleWithLimit<T, R>(
	items: T[],
	limit: number,
	run: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	const results = new Array<PromiseSettledResult<R>>(items.length)
	let next = 0
	const worker = async () => {
		while (next < items.length) {
			const i = next++
			try {
				results[i] = { status: 'fulfilled', value: await run(items[i] as T) }
			} catch (reason) {
				results[i] = { status: 'rejected', reason }
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
	return results
}

/** Each source runs in its own transaction so the statement timeout is scoped to it. */
async function runSourceWithTimeout(
	db: Database,
	source: SearchSource,
	ctx: SearchContext,
	query: SearchQuery,
	tokens: string[],
): Promise<SourceResult> {
	const startedAt = Date.now()
	let queuedMs = 0
	try {
		const result = await db.transaction(async (tx) => {
			// Time spent waiting for a pooled connection before the transaction began.
			queuedMs = Date.now() - startedAt
			await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(SOURCE_TIMEOUT_MS))}`)
			return runSource(tx, source, ctx, query, tokens)
		})
		logger.info('Search source timing', {
			source: source.key,
			workspaceId: ctx.workspaceId,
			words: tokens.length,
			durationMs: Date.now() - startedAt,
			queuedMs,
			rows: result.rows.length,
			total: result.total,
			truncated: result.truncated,
		})
		return result
	} catch (error) {
		logger.info('Search source timing', {
			source: source.key,
			workspaceId: ctx.workspaceId,
			words: tokens.length,
			durationMs: Date.now() - startedAt,
			queuedMs,
			failed: true,
		})
		throw error
	}
}

/**
 * Second pass for a query the strict search answered with few rows. Loads the newest
 * TYPO_CANDIDATE_CAP titles of the source and keeps the ones where every word is found in the
 * title with a typo or two ("mgnus" finds "Magnus"). Names and titles only, never the body.
 * A hit the strict pass already counted (its words sit in the title, body or sub line) is
 * dropped, so nothing is counted twice. The hits join the counts and facets through the same
 * tally as the strict rows. Returns true when the source holds more than the cap, so some
 * titles were not looked at.
 */
async function runTypoPass(
	db: Database,
	source: SearchSource,
	ctx: SearchContext,
	query: SearchQuery,
	tokens: string[],
	result: SourceResult,
): Promise<boolean> {
	const rules = filterRules(query, source)
	const startedAt = Date.now()
	const { truncated, hits } = await db.transaction(async (tx) => {
		await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(SOURCE_TIMEOUT_MS))}`)
		// Titles only: the sub line, the body snippet and a late status are read for the hits below.
		const candidates = await rowsOf<TypoCandidate>(
			tx,
			sql`SELECT s.id, s.type, s.title, ${source.lateStatus ? sql`NULL::text` : sql`s.status`} AS status,
					to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_iso,
					(${participantsCondition(query, source)}) AS p_ok
				FROM (${source.candidates(ctx)}) s
				WHERE ${titleExpr(source)} <> ''
				ORDER BY s.updated_at DESC NULLS LAST, s.id
				LIMIT ${TYPO_CANDIDATE_CAP + 1}`,
		)
		const fuzzy: Array<{ raw: TypoCandidate; distance: number }> = []
		for (const raw of candidates.slice(0, TYPO_CANDIDATE_CAP)) {
			const distance = titleTypoDistance(tokens, raw.title)
			if (distance !== null) fuzzy.push({ raw, distance })
		}

		// For the title hits only: the rest of the row, and whether the strict pass already counted
		// it (its words sit in the title, body or sub line).
		const details = new Map<string, TypoDetail>()
		if (fuzzy.length > 0) {
			const ids = sql.join(
				fuzzy.map(({ raw }) => sql`${raw.id}`),
				sql`, `,
			)
			const rows = await rowsOf<TypoDetail>(
				tx,
				sql`SELECT s.id, s.sub, ${SNIPPET} AS snippet, ${statusExpr(source, ctx)} AS status,
						(${matchCondition(tokens, source, Boolean(source.deepHit))}) AS strict
					FROM (${source.candidates(ctx)}) s
					WHERE s.id IN (${ids})`,
			)
			for (const row of rows) details.set(row.id, row)
		}
		return {
			truncated: candidates.length > TYPO_CANDIDATE_CAP,
			hits: fuzzy.flatMap(({ raw, distance }) => {
				const detail = details.get(raw.id)
				if (!detail || detail.strict) return []
				return [
					{
						raw: { ...raw, sub: detail.sub, snippet: detail.snippet, status: detail.status },
						distance,
					},
				]
			}),
		}
	})

	logger.info('Search typo pass source timing', {
		source: source.key,
		workspaceId: ctx.workspaceId,
		durationMs: Date.now() - startedAt,
		typoHits: hits.length,
		truncated,
	})

	for (const { raw, distance } of hits) {
		const inWindow = rules.cutoff
			? raw.updated_iso !== null && new Date(raw.updated_iso) > new Date(rules.cutoff)
			: true
		tally(result, rules, {
			type: raw.type,
			status: raw.status,
			in_window: inWindow,
			p_ok: raw.p_ok,
			n: 1,
		})
		const group = getStatusGroup(raw.type, raw.status)
		if (
			!raw.p_ok ||
			rules.archivedHidden(raw.status) ||
			!rules.typeOk(raw.type) ||
			!rules.statusOk(group) ||
			!inWindow
		) {
			continue
		}
		result.typoRows.push({
			distance,
			row: {
				id: raw.id,
				group: source.key,
				type: raw.type,
				title: raw.title,
				sub: raw.sub,
				snippet: raw.snippet && !source.noSnippet ? raw.snippet : null,
				status: raw.status,
				statusGroup: group,
				updatedAt: raw.updated_iso,
			},
		})
	}
	return truncated
}

/** A CRM contact: an object of type contact. */
function isContact(row: SearchResultRow): boolean {
	return row.group === 'objects' && row.type === 'contact'
}

function compareRows(sort: 'recent' | 'az') {
	return (a: SearchResultRow, b: SearchResultRow): number => {
		if (sort === 'az') {
			const byTitle = a.title.localeCompare(b.title, undefined, {
				sensitivity: 'base',
				numeric: true,
			})
			if (byTitle !== 0) return byTitle
		} else if (a.updatedAt !== b.updatedAt) {
			if (a.updatedAt === null) return 1
			if (b.updatedAt === null) return -1
			return a.updatedAt < b.updatedAt ? 1 : -1
		}
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
	}
}

/**
 * Runs the typo pass on every answered source when the strict search found few rows, and adds
 * the hits to each source's result. A source whose pass fails or hits the candidate cap is
 * listed in `partial`; its strict answer stays.
 */
async function addTypoHits(
	db: Database,
	ctx: SearchContext,
	query: SearchQuery,
	tokens: string[],
	ok: Array<{ source: SearchSource; result: SourceResult }>,
	partial: SearchSourceGroup[],
): Promise<boolean> {
	if (!tokens.some(canHaveTypo)) return false
	// Below this many strict rows (and below the limit, so every strict row was returned).
	const strictRows = ok.reduce((sum, { result }) => sum + result.total, 0)
	if (strictRows >= Math.min(TYPO_PASS_BELOW, query.limit)) return false

	const startedAt = Date.now()
	const outcomes = await Promise.allSettled(
		ok.map(({ source, result }) => runTypoPass(db, source, ctx, query, tokens, result)),
	)
	logger.info('Search typo pass', {
		workspaceId: ctx.workspaceId,
		durationMs: Date.now() - startedAt,
		strictRows,
		typoRows: ok.reduce((sum, { result }) => sum + result.typoRows.length, 0),
	})
	outcomes.forEach((outcome, i) => {
		const source = (ok[i] as (typeof ok)[number]).source
		if (outcome.status === 'fulfilled') {
			if (outcome.value) partial.push(source.key)
			return
		}
		partial.push(source.key)
		logger.warn('Search typo pass failed', {
			source: source.key,
			workspaceId: ctx.workspaceId,
			error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
		})
	})
	return true
}

interface DirectChatRow {
	id: string
	pair_key: string
	last_content: string | null
	last_actor_id: string | null
	updated_iso: string | null
}

interface RankedRow {
	row: SearchResultRow
	rank: { tier: number; score: number }
}

/**
 * The launcher puts a teammate's direct message (DM) first when the words match their name.
 * `ranked` is the answer so far, best first. Returns the rows to lead with, and the ids of the
 * rows they replace (the person row of a teammate, and the chat itself when it was already listed),
 * so nobody shows twice. A teammate with no DM yet leads as a person row of type START_CHAT.
 * A failed lookup leaves the answer as it was.
 */
async function teammateLeadRows(
	db: Database,
	ctx: SearchContext,
	ranked: RankedRow[],
): Promise<{ lead: SearchResultRow[]; replaced: Set<string> }> {
	const teammates = ranked.filter(
		({ row, rank }) =>
			row.group === 'people' && rank.tier <= TEAMMATE_MAX_TIER && row.id !== ctx.callerId,
	)
	const none = { lead: [], replaced: new Set<string>() }
	if (teammates.length === 0) return none

	let chats: DirectChatRow[]
	try {
		// The DM is the stored one per pair (direct_pair_key), never a topical chat with the same two
		// people, and only while both are still in it and nobody else is.
		const keys = sql.join(
			teammates.map(({ row }) => sql`${directPairKey(ctx.callerId, row.id)}`),
			sql`, `,
		)
		chats = await rowsOf<DirectChatRow>(
			db,
			sql`SELECT c.id AS id, c.direct_pair_key AS pair_key, lm.content AS last_content,
					lm.actor_id AS last_actor_id,
					to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_iso
				FROM conversations c
				INNER JOIN conversation_participants me
					ON me.conversation_id = c.id AND me.actor_id = ${ctx.callerId} AND me.left_at IS NULL
				LEFT JOIN LATERAL (
					SELECT m.content, m.actor_id FROM messages m
					WHERE m.conversation_id = c.id
					ORDER BY m.id DESC
					LIMIT 1
				) lm ON true
				WHERE c.workspace_id = ${ctx.workspaceId} AND c.deleted_at IS NULL
					AND c.direct_pair_key IN (${keys})
					AND (
						SELECT count(*) FROM conversation_participants p
						WHERE p.conversation_id = c.id AND p.left_at IS NULL
					) = 2`,
		)
	} catch (error) {
		logger.warn('Search direct message lookup failed', {
			workspaceId: ctx.workspaceId,
			error: error instanceof Error ? error.message : String(error),
		})
		return none
	}

	const byKey = new Map(chats.map((chat) => [chat.pair_key, chat]))
	const lead: SearchResultRow[] = []
	const replaced = new Set<string>()
	for (const { row } of teammates) {
		replaced.add(row.id)
		const chat = byKey.get(directPairKey(ctx.callerId, row.id))
		if (!chat) {
			lead.push({ ...row, type: START_CHAT_ROW_TYPE })
			continue
		}
		replaced.add(chat.id)
		const sent = chat.last_actor_id === ctx.callerId ? YOU_PREFIX : ''
		const text = chat.last_content
			? `${sent}${chat.last_content}`.slice(0, SNIPPET_MAX_LENGTH)
			: null
		lead.push({
			id: chat.id,
			group: 'chats',
			type: DIRECT_MESSAGE_ROW_TYPE,
			title: row.title,
			sub: null,
			snippet: text,
			status: 'read',
			statusGroup: getStatusGroup('chat', 'read'),
			updatedAt: chat.updated_iso,
		})
	}
	return { lead, replaced }
}

/**
 * Keeps at most `perGroup` rows of each source group, then fills the free room (up to `limit`)
 * with the rows that were left out. `rows` come in their final order and keep it.
 */
function capPerGroup(rows: SearchResultRow[], perGroup: number, limit: number): SearchResultRow[] {
	const seen = new Map<SearchSourceGroup, number>()
	const keep = new Set<SearchResultRow>()
	for (const row of rows) {
		const n = seen.get(row.group) ?? 0
		seen.set(row.group, n + 1)
		if (n < perGroup) keep.add(row)
	}
	for (const row of rows) {
		if (keep.size >= limit) break
		keep.add(row)
	}
	return rows.filter((row) => keep.has(row))
}

/**
 * Runs the seven sources in parallel and folds them into one response. A source
 * that throws or times out is left out of every count and listed in `partial`. A
 * source that hit its scan cap keeps its counts and is listed in `partial` too.
 * `sources` is a parameter so a test can swap in a failing one.
 */
export async function runSearch(
	db: Database,
	ctx: SearchContext,
	query: SearchQuery,
	sources: SearchSource[] = SEARCH_SOURCES,
): Promise<SearchResponse> {
	const startedAt = Date.now()
	const tokens = searchTokens(query.q)
	const settled = await settleWithLimit(sources, SEARCH_MAX_CONCURRENT_SOURCES, (source) =>
		runSourceWithTimeout(db, source, ctx, query, tokens),
	)

	const partial: SearchSourceGroup[] = []
	const ok: Array<{ source: SearchSource; result: SourceResult }> = []
	settled.forEach((outcome, i) => {
		const source = sources[i] as SearchSource
		if (outcome.status === 'fulfilled') {
			ok.push({ source, result: outcome.value })
			if (outcome.value.truncated) partial.push(source.key)
			return
		}
		partial.push(source.key)
		logger.warn('Search source failed', {
			source: source.key,
			workspaceId: ctx.workspaceId,
			error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
		})
	})

	const strictMs = Date.now() - startedAt
	const typoPassRan = await addTypoHits(db, ctx, query, tokens, ok, partial)

	const typeFacets: Record<string, number> = {}
	const statusFacets = emptyStatusCounts()
	let total = 0
	let withoutFilters = 0
	let withoutStatuses = 0
	for (const { result } of ok) {
		for (const type of result.knownTypes) typeFacets[type] ??= 0
		for (const [type, n] of result.typeCounts) typeFacets[type] = (typeFacets[type] ?? 0) + n
		for (const key of STATUS_GROUP_KEYS) statusFacets[key] += result.statusCounts[key]
		total += result.total
		withoutFilters += result.withoutFilters
		withoutStatuses += result.withoutStatuses
	}

	let results: SearchResultRow[]
	if (query.sort === 'rel') {
		// Best match tier first across every group, then score, then open before done before archived.
		// Ties keep the fixed group order and each source's own order (newest first): the sort is
		// stable over rows listed group by group.
		const order = (key: SearchSourceGroup) => SEARCH_SOURCE_GROUPS.indexOf(key)
		const byGroup = ok.slice().sort((a, b) => order(a.source.key) - order(b.source.key))
		// Typo hits come after every exact hit, closest spelling first.
		const typoRows = byGroup
			.flatMap(({ result }) => result.typoRows)
			.sort((a, b) => a.distance - b.distance)
			.map(({ row }) => row)
		const exactRanked = byGroup
			.flatMap(({ result }) =>
				result.rows.map((row, i) => ({
					row,
					rank: result.ranks[i] as { tier: number; score: number },
				})),
			)
			.sort(
				(a, b) =>
					a.rank.tier - b.rank.tier ||
					b.rank.score - a.rank.score ||
					STATUS_GROUP_RANK[a.row.statusGroup] - STATUS_GROUP_RANK[b.row.statusGroup],
			)
		// The launcher (per_group) with plain words: a teammate's name leads with their direct
		// message, kept out of the per-group cap, and CRM contacts go last.
		const launcherWords =
			query.per_group !== undefined &&
			tokens.length > 0 &&
			!query.types?.length &&
			!query.statuses?.length &&
			!query.participants?.length &&
			!query.updated_after
		const { lead, replaced } = launcherWords
			? await teammateLeadRows(db, ctx, exactRanked)
			: { lead: [], replaced: new Set<string>() }
		const exactRows = exactRanked.map(({ row }) => row).filter((row) => !replaced.has(row.id))
		const ordered = launcherWords
			? [...exactRows.filter((row) => !isContact(row)), ...exactRows.filter(isContact)]
			: exactRows
		const shown = query.per_group
			? capPerGroup(ordered, query.per_group, Math.max(query.limit - lead.length, 0))
			: ordered
		results = [...lead, ...shown, ...typoRows].slice(0, query.limit)
	} else {
		// The top N of a union is inside the union of each source's top N.
		const sort = query.sort
		const sorted = (rows: SearchResultRow[]) => rows.sort(compareRows(sort))
		results = [
			...sorted(ok.flatMap(({ result }) => result.rows)),
			...sorted(ok.flatMap(({ result }) => result.typoRows.map(({ row }) => row))),
		].slice(0, query.limit)
	}

	logger.info('Search timing', {
		workspaceId: ctx.workspaceId,
		words: tokens.length,
		totalMs: Date.now() - startedAt,
		strictMs,
		typoPassRan,
		results: results.length,
		partial,
	})

	return {
		results,
		total,
		capped: total > results.length,
		facets: { types: typeFacets, statuses: statusFacets },
		relaxed: { withoutFilters, withoutStatuses },
		partial,
	}
}
